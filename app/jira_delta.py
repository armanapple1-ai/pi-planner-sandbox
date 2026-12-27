"""Changed-only refresh of one team and basket.

After a full refresh, the next refresh from the header sends Jira one search for what was updated since
(`updated >= "-Nm"`, relative, so Jira's and this server's time zones never matter):

    ((<team and basket filter> AND issuetype = Story) OR key in (<saved Stories>, <their saved dependency graph>))
        AND updated >= "-Nm"

(saved Stories: this person's baseline and the team and basket's Stories anyone saved here). Once Jira refuses it
over a saved key it no longer knows, the filter and the keys are asked apart from then on.

and sorts the answer here:
- Stories in the team and basket are saved as in a full refresh; Stories nobody touched keep their saved rows.
- Saved Stories that were updated but are no longer in the team and basket go to the usual reconciliation
  (jira_reconcile), which finds their Basket and Related Teams in the RefreshClient cache.
- Updated linked Stories and Bugs replace their dependency records (unsupported issue types keep a type tag);
  links on changed Stories are followed as in a full refresh, but records that did not
  change are not read again. Records saved without details that a changed Story reaches are asked again, as a
  full refresh would.
- An issue the search returns that was not asked for by key (the filter's own answer, or a saved issue Jira moved
  to another project, which answers under its new key) is imported only when its Basket and Related Teams put it
  in the team and basket. One whose Basket or Related Teams Jira's filter matched but this server cannot read (a
  second Basket, say) is imported, so the refresh reports it as a full refresh would.
- Full view: other teams' Stories under the team's Changes that were updated since; all of them again when a
  Change is new to the team. The records linked from those Stories are part of the saved graph above.
Change ranks are read for every Story, as in a full refresh: ranking a Change does not always update it.

The baseline is kept per person: on a shared server each account sees only what Jira returns to it, so one
person's refresh never stands in for another's.

Nothing is deleted. A full refresh runs only the first time, when the mapping, link rules, fields, filter or
Full view setting changed, for the team-wide (saved filter) refresh, and when a saved Story of the basket is
missing here. A Story deleted in Jira updates nothing, so it keeps its saved row.
"""
from datetime import datetime, timezone
import hashlib
import json
import math
import re
import sqlite3

from jira_client import (PARENT_LINKS, JiraError, ReadWarnings, dependency_snapshot, fetch_change_children,
                         fetch_dependencies, issue_detail_snapshot, linked_issue_snapshot, normalize, values)
from team_scope import canonical_team

MARGIN_MINUTES = 5          # clock difference between this server and Jira, and Jira's index catching up
KEY_BATCH_SIZE = 600        # keys per `key in (...)`; one page of 1000 always covers the answer
KEY_QUERY_LIMIT = 7000      # characters of keys, below search_all's 8,000-character JQL limit
STATE_PREFIX = 'jira_delta:'


def signature(jql, fields, mapping, rules):
    # Refresh the scope once so legacy Bug placeholders are replaced even if the Jira issues did not change.
    text = json.dumps({'v': 2, 'jql': jql, 'fields': sorted(fields), 'mapping': mapping, 'rules': rules}, sort_keys=True)
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def key_chunks(keys, size=KEY_BATCH_SIZE, limit=KEY_QUERY_LIMIT):
    chunk, length = [], 0
    for key in sorted(set(keys)):
        if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+', key): continue
        if chunk and (len(chunk) >= size or length + len(key) + 4 > limit):
            yield chunk; chunk, length = [], 0
        chunk.append(key); length += len(key) + 4
    if chunk: yield chunk


def updated_since(minutes):
    return f'updated >= "-{int(minutes)}m"'


def linked_keys(rows):
    return {key for row in rows for name in ('Predecessor', 'Successor')
            for key in re.split(r'[;,\s]+', row.get(name, '') or '') if key}


def saved_rows(connection):
    with connection() as c:
        return {r['key']: json.loads(r['data']) for r in c.execute('SELECT key,data FROM stories')}


def saved_records(connection):
    with connection() as c:
        return {r['key']: json.loads(r['data']) for r in c.execute('SELECT key,data FROM dependency_stories')}


def reachable(records, rows, limit=10000):
    """Keys the rows reach through Predecessor/Successor links, following the saved dependency records."""
    seen = {r.get('Issue Key') for r in rows}
    frontier = linked_keys(rows) - seen
    while frontier and len(seen) < limit:
        seen |= frontier
        frontier = linked_keys(records[k] for k in frontier if k in records) - seen
    return seen - {r.get('Issue Key') for r in rows}


def unavailable(records, keys):
    """The keys saved without details: no record, or one Jira did not return (not permitted, or not read). A linked
    Bug or Task saved with its summary was returned and is not among them; one saved with only its type (before
    linked Bugs kept their details) is asked again once."""
    return {k for k in keys if k not in records or (records[k].get('Dependency Unavailable') and not records[k].get('Summary'))}


def saved_graph(connection, keys, saved, limit=10000, records=None, extra=()):
    """(keys of the saved dependency records these saved Stories reach through Predecessor/Successor links,
    those of them saved without details), walked here in the database (no Jira call), so the one updates-only
    search covers the whole graph. extra: more saved records to walk from (Full view's other teams' Stories),
    left out of the graph themselves unless these Stories link to them."""
    records = saved_records(connection) if records is None else records
    own = [saved[k] for k in keys if k in saved]
    reach = reachable(records, own, limit)   # extra records these Stories link to stay in the graph
    graph = (reachable(records, own + [records[k] for k in extra if k in records], limit) | reach) - set(keys) - (set(extra) - reach)
    return graph, unavailable(records, graph)


def key_query(chunk):
    return 'key in (' + ', '.join(json.dumps(k) for k in chunk) + ')'


class Plan:
    """What one refresh of a team and basket asks Jira: everything (minutes is None) or what changed."""

    def __init__(self, team, scope, sig, started, person=''):
        self.team, self.scope, self.signature, self.started, self.person = team, scope, sig, started, person
        self.minutes = None; self.full_at = started; self.baseline = set(); self.changes = set(); self.known_changes = set()
        self.suspects = set(); self.updated_links = []; self.ranks = []; self.other_baskets = set()
        self.graph = set(); self.unread = set()   # the saved dependency graph; its records saved without details
        self.records = {}; self.stored = set(); self.full_view = False
        self.team_saved = set()   # changes only: the team and basket's Jira Stories anyone saved here (shared server)
        self.saved = {}; self.retyped = []   # saved Stories; linked records Jira now has as another issue type
        self.split = False   # Jira refused the combined search over a saved key: ask the filter and the keys apart

    @property
    def changes_only(self): return self.minutes is not None

    def stories(self, client, connection, jql, fields, mapping, rules, validate):
        """The Story issues to import: all of the team and basket's, or the ones updated since the baseline."""
        if not self.changes_only: return client.search(jql, fields)
        saved = self.saved = saved_rows(connection); self.records = saved_records(connection)
        # Full view: the saved records of other teams' Stories under the team's Changes, so their links are read too.
        # The team and basket's Stories someone else's refresh saved are asked too, so one that left the basket
        # is reconciled here as well; Jira returns only those this account can see.
        own = self.baseline | self.team_saved
        changes = {saved[k].get('Change') for k in own if k in saved} - {None, ''}
        children = {k for k, r in self.records.items() if r.get('Context') == 'change-child' and r.get('Change') in changes} \
            if self.full_view else set()
        self.graph, self.unread = saved_graph(connection, own, saved, records=self.records, extra=children)
        links = self.graph
        chunks = list(key_chunks(own | links)) or [[]]
        since = updated_since(self.minutes)
        found = []
        # The filter asks for Stories, as a full refresh does; the saved keys are asked whatever their type now, so
        # a linked Story Jira turned into a Bug or Task is saved as one.
        stories_only = '(' + jql + ') AND issuetype = Story'
        for number, chunk in enumerate(chunks):
            keys = key_query(chunk)
            if number == 0 and chunk and not self.split:
                try:
                    found += client.search_all('((' + stories_only + ') OR ' + keys + ') AND ' + since, fields)
                    continue
                except JiraError as error:
                    # Jira refused the search over a saved key it no longer knows (deleted, moved or hidden from
                    # this account): from now on the filter and the keys are asked apart, the keys without that check.
                    if error.code != 'JIRA_API_ERROR' or error.upstream != 400: raise
                    self.split = True
            if number == 0:
                found += client.search('(' + jql + ') AND ' + since, fields)
            if chunk:
                found += client.search_all(keys + ' AND ' + since, fields, validate=False)
        result, seen = [], set()
        for issue in found:
            key = issue.get('key')
            if key in seen: continue
            seen.add(key)
            kind = str((issue.get('fields', {}).get('issuetype') or {}).get('name', ''))
            if kind.casefold() not in ('', 'story'):
                # Another issue type now: a linked record is saved as that type, as a full refresh saves it; the
                # team's own saved Story is left as it is, as a full refresh's Story search leaves it out.
                if key in links:
                    if kind.casefold() == 'bug': self.updated_links.append(issue)
                    else: self.retyped.append(issue)
                continue
            if key not in own and key not in links:
                # The filter's own answer, or a saved issue Jira moved to another project (it answers under its new
                # key): imported only when its Basket and Related Teams put it in the team and basket.
                if self.member(issue, mapping, rules, validate): result.append(issue)
                else: self.updated_links.append(issue)
                continue
            try:
                row = normalize(issue, mapping, rules, validate, selected_team=self.team)
                belongs = row['Team'] == self.team and row.get('Basket', '') == self.scope
            except ValueError:
                # Still in the team and basket by those two fields: imported, so its error is reported as a
                # full refresh would report it.
                belongs = self.member(issue, mapping, rules, validate)
            if belongs: result.append(issue)
            elif key in own: self.suspects.add(key)
            else: self.updated_links.append(issue)
        return result

    def member(self, issue, mapping, rules, validate):
        """Whether the Story is in this team and basket, judged by its Basket and Related Teams alone. When those
        values are not valid (a second Basket, say) but still name the basket and the team, it is a member, so
        the import reports the error as a full refresh would."""
        try:
            row = normalize(issue, {name: mapping.get(name, '') for name in ('Basket', 'Related Teams')}, rules, validate,
                            selected_team=self.team)
        except ValueError:
            fields = issue.get('fields', {})
            try:
                baskets = {re.match(r'\s*(\d*)', b)[1] for b in values(fields.get(mapping.get('Basket', '')))}
                teams = {canonical_team(t) for t in values(fields.get(mapping.get('Related Teams', '')))}
            except ValueError:
                return True   # a value in a format Jira's filter matched and this server cannot read
            return self.scope in baskets and self.team in teams
        return row['Team'] == self.team and row.get('Basket', '') == self.scope

    def dependencies(self, client, rows, mapping, rules, validate):
        """Dependency records to save: the graph of the imported Stories, plus linked Stories updated since.
        Changes only: the walk starts at the changed Stories and changed records, and leaves out the team's
        saved Stories and every saved record Jira did not report as updated."""
        if not self.changes_only: return fetch_dependencies(client, rows, mapping, rules, validate)
        changed, notes = [], []
        for issue in self.updated_links:
            kind = str((issue.get('fields', {}).get('issuetype') or {}).get('name', ''))
            if kind.casefold() == 'story':
                row = dependency_snapshot(issue, mapping, rules, validate)
            elif kind.casefold() == 'bug':
                row = issue_detail_snapshot(issue, mapping)
            else:
                continue
            changed.append(row)
            if row.get('Dependency Warning'): notes.append(f"{row['Issue Key']}: {row['Dependency Warning']}")
        for issue in self.retyped:
            # A linked Task, …: saved with its summary and status for display, not planned or followed.
            changed.append(linked_issue_snapshot(issue, validate))
        start = rows + changed
        # Saved Stories that left the team and basket are archived; one still linked from the team's Stories is
        # read as a dependency record, as a full refresh would.
        own = (self.baseline | self.team_saved) - self.suspects
        linked = linked_keys([self.saved[k] for k in own if k in self.saved] + rows)
        known = own | (self.graph - self.unread - {r['Issue Key'] for r in start})
        # Records saved without details (not permitted, or Jira could not be read) that the changed Stories reach
        # through unchanged records are asked again, as a full refresh would; fetch_dependencies does not follow
        # the links of known records.
        behind = (unavailable(self.records, reachable(self.records, start)) | (self.suspects & linked)) \
            - known - {r['Issue Key'] for r in start}
        found, warnings = fetch_dependencies(client, start, mapping, rules, validate, known=known, extra=behind) \
            if start or behind else ([], [])
        found = [d for d in found if d['Issue Key'] not in own] + changed
        warnings = ReadWarnings(warnings)
        warnings.extend(notes)
        return found, warnings

    def children(self, client, connection, jql, rows, mapping, rules, validate, fields):
        """Full view: other teams' Stories under this team's Changes (all of them, or those updated since)."""
        saved = saved_rows(connection) if self.changes_only else {}
        primary = rows + [{'Issue Key': k, 'Change': saved[k].get('Change')} for k in self.baseline - {r['Issue Key'] for r in rows} if k in saved]
        self.changes = {r['Change'] for r in primary if r.get('Change')}
        if self.changes_only and self.changes <= self.known_changes:
            jql = '(' + jql + ') AND ' + updated_since(self.minutes)
        return fetch_change_children(client, jql, primary, mapping, rules, validate, fields)

    def rank_rows(self, connection, rows):
        """Stand-ins for the Stories not imported, so their Change ranks are read with the imported ones."""
        if not self.changes_only: return []
        imported = {r['Issue Key'] for r in rows}; saved = saved_rows(connection)
        self.ranks = [{'Issue Key': k, 'Change': saved[k]['Change']} for k in sorted(self.baseline - imported)
                      if k in saved and saved[k].get('Change')]
        return self.ranks

    def rank_patch(self):
        return {r['Issue Key']: [r.get('Change BacklogRank'), r.get('Change Summary'), r.get('Change Customer', ''),
                                 r.get('Change Target', '')] for r in self.ranks}

    def matched(self, rows):
        """Keys reconciliation treats as still in the team and basket. Changes only: every saved Story except
        those updated out of it, so reconciliation asks Jira about those alone (Stories someone else saved,
        which this account may not see, are left to their refresh). The team's Stories saved in other baskets
        are left to their own basket's refresh, as Refresh all teams does."""
        found = {r['Issue Key'] for r in rows} | self.other_baskets
        return found | (self.stored - self.suspects) if self.changes_only else found

    def state(self, rows, departures):
        keys = {r['Issue Key'] for r in rows}
        if self.changes_only: keys |= self.baseline - {d['key'] for d in departures}
        return {'key': state_key(self.team, self.scope, self.person), 'signature': self.signature,
                'at': self.started.isoformat(timespec='seconds'), 'fullAt': self.full_at.isoformat(timespec='seconds'),
                'keys': sorted(keys), 'changes': sorted(self.changes), **({'split': True} if self.split else {})}


def state_key(team, scope, person):
    return STATE_PREFIX + team + '|' + scope + ('|' + person if person else '')


def remember(c, state):
    """Inside the import's transaction: the baseline the next changes-only refresh starts from."""
    if not state: return
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              (state['key'], json.dumps({k: v for k, v in state.items() if k != 'key'})))


def patch_ranks(c, patch):
    """Inside the import's transaction: fresh Change fields on the Stories a changes-only refresh did not import.
    A preview made before Customer and Target were read has [rank, summary] only; those keep their saved values."""
    for key, values in (patch or {}).items():
        rank, summary = values[0], values[1]
        row = c.execute('SELECT data FROM stories WHERE key=?', (key,)).fetchone()
        if not row: continue
        data = json.loads(row['data'])
        new = {**data, 'Change BacklogRank': rank, **({'Change Summary': summary} if summary else {}),
               **({'Change Customer': values[2], 'Change Target': values[3]} if len(values) >= 4 else {})}
        if new != data: c.execute('UPDATE stories SET data=? WHERE key=?', (json.dumps(new), key))


def teams_of(text):
    try: found = json.loads(text) if text else []
    except ValueError: return set()
    return {canonical_team(t) for t in found} if isinstance(found, list) else set()


def plan(connection, team, scope, basket_scoped, jql, fields, mapping, rules, now=None, person=''):
    """The plan for this refresh, from this person's saved baseline. Asks Jira nothing."""
    started = (now or datetime.now(timezone.utc)).replace(microsecond=0)
    person = str(person or '').casefold()
    with connection() as c:
        row = c.execute('SELECT value FROM metadata WHERE key=?', (state_key(team, scope, person),)).fetchone()
        full_view = c.execute('SELECT value FROM metadata WHERE key=?', ('full_view',)).fetchone()
        try: archived = {r['key'] for r in c.execute('SELECT key FROM archived_stories')}
        except sqlite3.OperationalError: archived = set()
        saved = c.execute("SELECT key, json_extract(data,'$.Basket') AS basket, json_extract(data,'$.Team') AS team, "
                          "json_extract(data,'$.Teams') AS teams, json_extract(data,'$.Source') AS source FROM stories").fetchall()
    baskets = {r['key']: r['basket'] for r in saved}
    stored = set(baskets)
    # Turning Full view on or off changes what a refresh saves, so the next refresh after it is a full one.
    full_view = bool(full_view and full_view['value'] == '1')
    result = Plan(team, scope, signature(jql, fields, mapping, {**rules, '__fullView': full_view}), started, person)
    if not basket_scoped: return result
    result.other_baskets = {k for k, basket in baskets.items() if str(basket or '') != scope}
    result.stored = stored; result.full_view = full_view
    try:
        state = json.loads(row['value']) if row else None
        at = datetime.fromisoformat(state['at']); full_at = datetime.fromisoformat(state['fullAt'])
        # Stories someone else's refresh archived (they left the basket) leave this baseline too.
        keys = set(state['keys']) - (archived - stored)
    except (TypeError, ValueError, KeyError):
        return result
    if state.get('signature') != result.signature: return result
    if not (full_at <= at <= started): return result
    if not keys <= stored: return result          # a saved Story was removed here; read everything again
    result.minutes = math.ceil((started - at).total_seconds() / 60) + MARGIN_MINUTES
    result.full_at = full_at; result.baseline = keys; result.known_changes = set(state.get('changes') or [])
    result.split = bool(state.get('split'))
    result.team_saved = {r['key'] for r in saved if r['source'] == 'Jira' and str(r['basket'] or '') == scope
                         and (canonical_team(r['team']) == team or team in teams_of(r['teams']))}
    return result
