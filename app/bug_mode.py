"""Bug mode, for one team and basket: (1) Bugs linked to the team's Stories ("relates to" / "is
blocked by"), followed through bug-to-bug links; then the team's other Bugs whose Defected Release
is the basket, (2) with no story link or (3) under other teams' Stories. Read-only: never writes to Jira."""
import json
import re
import time
from jira_client import READ_BATCH_SIZE, JiraError, RefreshClient, bulk_issues, fetch_reopen_counts_by_key, reopen_statuses, values
from team_scope import team_filter

LINK_WORDS = frozenset({'relates to', 'is blocked by'})
MAX_BUGS = 2000
DEADLINE_SECONDS = 240
ENV_FIELD = 'Environment Defected'
# The team's other bugs must have this basket in Defected Release; older setups name the field Environment Defected.
BASKET_FIELDS = ('Defected Release', ENV_FIELD)
# Read for the story situations in Bug mode (Critical / Blocker / Major).
SEVERITY_FIELD = 'Severity'
ISSUE_KEY = re.compile(r'[A-Za-z][A-Za-z0-9_]*-\d+')


def bug_links(issue):
    """(bug key, wording) for each link from this issue to a Bug, worded 'relates to' or
    'is blocked by' as read from this issue's side."""
    found = []
    for link in (issue.get('fields') or {}).get('issuelinks') or []:
        kind = link.get('type') or {}
        for direction in ('outward', 'inward'):
            other = link.get(direction + 'Issue')
            if not isinstance(other, dict):
                continue
            wording = str(kind.get(direction, '')).strip().casefold()
            issue_type = str(((other.get('fields') or {}).get('issuetype') or {}).get('name', '')).strip().casefold()
            key = str(other.get('key', ''))
            if issue_type == 'bug' and wording in LINK_WORDS and ISSUE_KEY.fullmatch(key):
                found.append((key, wording))
    return found


def story_links(issue):
    """(story key, wording) for each Story this Bug is under: the Story 'relates to' or 'is blocked
    by' the Bug, read from the Story's side, as bug_links reads it."""
    found = []
    for link in (issue.get('fields') or {}).get('issuelinks') or []:
        kind = link.get('type') or {}
        # The Story is the outward issue when the Bug's own side reads the outward wording.
        for direction, story_side in (('outward', 'inward'), ('inward', 'outward')):
            other = link.get(direction + 'Issue')
            if not isinstance(other, dict):
                continue
            wording = str(kind.get(story_side, '')).strip().casefold()
            issue_type = str(((other.get('fields') or {}).get('issuetype') or {}).get('name', '')).strip().casefold()
            key = str(other.get('key', ''))
            if issue_type == 'story' and wording in LINK_WORDS and ISSUE_KEY.fullmatch(key) and (key, wording) not in found:
                found.append((key, wording))
    return found


def find_field(fields, name):
    """The Jira field for this name: its pinned id when Jira has it (jira_catalog), else the single field
    with this name (case-insensitive), or None if missing or ambiguous."""
    from jira_catalog import resolve
    field_id = resolve(fields, name, lambda found: found.strip().casefold() == name.casefold())
    return next((f for f in fields or [] if str(f.get('id')) == field_id), None) if field_id else None


def _texts(fields, field_id):
    if not field_id:
        return []
    try:
        return values(fields.get(field_id))
    except JiraError:
        return []


def _text(fields, field_id):
    return '; '.join(_texts(fields, field_id))


def _priority_id(priority):
    raw = str((priority or {}).get('id', ''))
    return int(raw) if raw.isdigit() else None


def bug_record(issue, team_field, env_field, severity_field=''):
    f = issue.get('fields') or {}
    status = f.get('status') or {}
    priority = f.get('priority') or {}
    # Severity is only present when Jira's Severity field was read: a missing key means "not known", not blank.
    return {'key': issue['key'], 'summary': f.get('summary') or '', 'status': status.get('name', ''),
            'statusCategory': str((status.get('statusCategory') or {}).get('key', '')),
            'priority': priority.get('name', ''), 'priorityId': _priority_id(priority),
            'assignee': (f.get('assignee') or {}).get('displayName', ''),
            'team': _text(f, team_field), 'environment': _text(f, env_field),
            **({'severity': _text(f, severity_field)} if severity_field else {})}


def unavailable(key, reason):
    return {'key': key, 'summary': '', 'status': '', 'statusCategory': '', 'priority': '', 'priorityId': None,
            'assignee': '', 'team': '', 'environment': '', 'unavailable': True, 'warning': reason}


def _in_basket(text, basket):
    return bool(re.match(re.escape(basket) + r'(?!\d)', text or ''))


def basket_label(stories, basket):
    """The Basket label the team's Stories carry for this basket, e.g. '2603 (ASSET-1001)'."""
    for story in stories:
        label = str(story.get('Basket Label') or '')
        if story.get('Basket') == basket and _in_basket(label, basket):
            return label
    return ''


def fetch_bugs(client, info, stories, team, basket, team_field, limit=MAX_BUGS, deadline_seconds=DEADLINE_SECONDS, previous=None):
    """Snapshot of the team's Bugs for one basket. `client` has search_all(jql, fields).
    previous: the last saved snapshot. The team's Stories Jira does not return to this person (deleted, or hidden
    from their account) keep their bugs, links and reopen counts from it, as nothing saved is deleted; the shared
    snapshot is filtered per person when it is shown (jira_visibility.filter_bugs)."""
    cache = RefreshClient(client)
    env = next(filter(None, (find_field(info.get('fields'), name) for name in BASKET_FIELDS)), None)
    env_field = env['id'] if env else ''
    severity = find_field(info.get('fields'), SEVERITY_FIELD)
    severity_field = severity['id'] if severity else ''
    fields = [f for f in ['summary', 'status', 'priority', 'assignee', 'issuetype', 'issuelinks', 'updated', team_field, env_field, severity_field] if f]
    updated_at = {}  # issue key -> Jira `updated`, so saved reopen counts are reused while an issue is unchanged
    bugs, edges, seen_edges, warnings = {}, [], set(), []
    if not severity:
        warnings.append(f'No single Jira field named "{SEVERITY_FIELD}" was found, so story situations are not shown.')

    def add_edge(source, target, relation):
        if (source, target, relation) not in seen_edges:
            seen_edges.add((source, target, relation))
            edges.append({'from': source, 'to': target, 'relation': relation})

    story_keys = sorted({s['Issue Key'] for s in stories})
    linked = bulk_issues(cache, story_keys, ['issuelinks', 'updated'])
    updated_at.update({k: (i.get('fields') or {}).get('updated') for k, i in linked.items()})
    pending, visited = set(), set()
    unread = [key for key in story_keys if key not in linked]
    if unread:
        warnings.append(f"{len(unread)} of the team's Stories could not be read from Jira (deleted, or not visible to "
                        'your account); their last saved bugs are kept.')
    for key in story_keys:
        if key not in linked:
            continue
        for target, relation in bug_links(linked[key]):
            add_edge(key, target, relation)
            if target not in visited:
                visited.add(target)
                pending.add(target)
    # The Stories not read keep their last saved links. Their bugs are read again like any other (held); one Jira
    # does not return either keeps its last saved record and links (carried).
    previous = previous if isinstance(previous, dict) else {}
    old_bugs, old_edges = previous.get('bugs') or {}, previous.get('edges') or []
    held, carried = set(), set()

    def hold(sources):
        for edge in old_edges:
            if edge.get('from') in sources and edge.get('to') in old_bugs:
                add_edge(edge['from'], edge['to'], edge.get('relation'))
                if edge['to'] not in visited:
                    visited.add(edge['to']); pending.add(edge['to']); held.add(edge['to'])

    def keep(key, record):
        if key in held:
            bugs[key] = old_bugs[key]; carried.add(key); hold({key})
        else:
            bugs[key] = record
    hold(set(unread))

    deadline = time.monotonic() + deadline_seconds
    while pending:
        if len(bugs) >= limit or time.monotonic() > deadline:
            warnings.append(f'Bug fetch limit reached; {len(pending)} linked bugs were not loaded.')
            for key in sorted(pending):
                if key in held: bugs[key] = old_bugs[key]; carried.add(key)
                else: bugs[key] = unavailable(key, 'Not loaded: bug fetch limit reached.')
            break
        batch = sorted(pending)[:min(READ_BATCH_SIZE, limit - len(bugs))]
        pending.difference_update(batch)
        try:
            fetched = bulk_issues(cache, batch, fields)
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            warnings.append(f'Could not load {len(batch) + len(pending)} bugs: {error}')
            for key in [*batch, *sorted(pending)]:
                if key in held: bugs[key] = old_bugs[key]; carried.add(key)
                else: bugs[key] = unavailable(key, str(error))
            break
        for key in batch:
            issue = fetched.get(key)
            if not issue:
                keep(key, unavailable(key, 'Not returned by Jira: unavailable or not permitted.'))
                continue
            bugs[key] = bug_record(issue, team_field, env_field, severity_field)
            updated_at[key] = (issue.get('fields') or {}).get('updated')
            for target, relation in bug_links(issue):
                add_edge(key, target, relation)
                if target not in visited:
                    visited.add(target)
                    pending.add(target)

    # The team's other bugs for the basket: with no story link ('other'), or under another team's Story ('underOthers').
    other, under_others = [], []
    label = basket_label(stories, basket)
    if not env:
        warnings.append(f'No single Jira field named "Defected Release" (or "{ENV_FIELD}") was found, so unlinked team bugs are not shown.')
    elif not label:
        warnings.append(f'No Basket label is known for basket {basket}. Refresh Jira, then refresh bugs.')
    else:
        jql = f'issuetype = Bug AND {team_filter(team)} AND {json.dumps(env["name"])} = {json.dumps(label)}'
        try:
            found = client.search_all(jql, fields)
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            warnings.append('Unlinked team bugs could not be loaded: ' + str(error))
            found = []
        for issue in found:
            record = bug_record(issue, team_field, env_field, severity_field)
            if record['key'] in carried:  # under a Story not read: kept there, with what Jira returns now
                bugs[record['key']] = record; carried.discard(record['key'])
                updated_at[record['key']] = (issue.get('fields') or {}).get('updated')
                continue
            in_basket = any(_in_basket(value, basket) for value in _texts(issue.get('fields') or {}, env_field))
            if record['key'] in bugs or not in_basket:
                continue
            bugs[record['key']] = record
            updated_at[record['key']] = (issue.get('fields') or {}).get('updated')
            under = [(k, relation) for k, relation in story_links(issue) if k not in story_keys]
            under_others.extend({'story': k, 'bug': record['key'], 'relation': relation} for k, relation in under)
            if not under:
                other.append(record['key'])
    # How often each bug, and each of the team's Stories, was reopened. Only the bug view shows these.
    # Optional: without them the rows simply show no reopen tag.
    story_reopens = {}
    try:
        read = [key for key in story_keys if key in linked]
        counts, notes = saved_reopen_counts(client, [key for key, record in bugs.items() if not record.get('unavailable') and key not in carried] + read, updated_at)
        for key, record in bugs.items():
            if not record.get('unavailable') and key not in carried:
                record['reopenCount'] = counts.get(key, 0)
        old_reopens = previous.get('storyReopens') or {}
        story_reopens = {**{key: old_reopens[key] for key in unread if key in old_reopens}, **{key: counts.get(key, 0) for key in read}}
        warnings.extend(notes)
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED':
            raise
        warnings.append('Reopen counts could not be loaded: ' + str(error))
    return {'bugs': bugs, 'edges': edges, 'other': other, 'underOthers': under_others, 'storyReopens': story_reopens,
            'basketField': env['name'] if env else '',
            'severityField': severity['name'] if severity else '',
            'otherStories': other_stories(cache, under_others, team_field, warnings), 'warnings': warnings}


def saved_reopen_counts(client, keys, updated_at):
    """fetch_reopen_counts_by_key, asking Jira only about issues updated since this person last counted them:
    a reopen is a status change, which updates the issue (jira_cache). A count is kept with the reopen status
    names it was made with, so a count made while Jira's status list could not be read is made again."""
    from jira_cache import store_of
    store = store_of(client)
    kind = 'reopens:' + '|'.join(reopen_statuses(client)) if store else ''
    counts, ask = {}, []
    for key in keys:
        saved = store.derived(kind, key, updated_at.get(key)) if store else None
        if isinstance(saved, int): counts[key] = saved
        else: ask.append(key)
    found, notes = fetch_reopen_counts_by_key(client, ask) if ask else ({}, [])
    for key in ask:
        counts[key] = found.get(key, 0)
        # A history Jira cut short may hide reopens; count it again next time.
        if store and not any(note.startswith(key + ':') for note in notes):
            store.save_derived(kind, key, updated_at.get(key), counts[key])
    return counts, notes


def other_stories(cache, under_others, team_field, warnings):
    """Summary, status and team of the other teams' Stories the team's bugs are under."""
    keys = sorted({u['story'] for u in under_others})
    if not keys:
        return {}
    try:
        fetched = bulk_issues(cache, keys, [f for f in ['summary', 'status', 'issuetype', team_field] if f])
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED':
            raise
        warnings.append("Other teams' stories could not be loaded: " + str(error))
        fetched = {}
    found = {}
    for key in keys:
        f = (fetched.get(key) or {}).get('fields')
        status = (f or {}).get('status') or {}
        found[key] = {'key': key, 'summary': f.get('summary') or '', 'status': status.get('name', ''),
                      'statusCategory': str((status.get('statusCategory') or {}).get('key', '')),
                      'team': _text(f, team_field)} if f else {'key': key, 'summary': '', 'status': '', 'statusCategory': '',
                                                            'team': '', 'unavailable': True}
    return found


# ---------- Saved snapshots and requests ----------
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit
from team_scope import TEAMS, canonical_team

SNAPSHOT_TABLE = ('CREATE TABLE IF NOT EXISTS bug_snapshots (team TEXT, basket TEXT, data TEXT NOT NULL, '
                  'fetched_at TEXT NOT NULL, PRIMARY KEY (team, basket))')


def initialize(c):
    c.execute(SNAPSHOT_TABLE)


def save_snapshot(c, team, basket, snapshot, now=None):
    initialize(c)
    fetched_at = now or datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    c.execute('INSERT INTO bug_snapshots VALUES (?,?,?,?) ON CONFLICT(team, basket) '
              'DO UPDATE SET data=excluded.data, fetched_at=excluded.fetched_at',
              (team, basket, json.dumps(snapshot), fetched_at))
    return fetched_at


def load_snapshot(c, team, basket):
    initialize(c)
    found = c.execute('SELECT data, fetched_at FROM bug_snapshots WHERE team=? AND basket=?', (team, basket)).fetchone()
    return {'snapshot': json.loads(found[0]), 'fetchedAt': found[1]} if found else {'snapshot': None, 'fetchedAt': None}


def scope(team, basket):
    selected, basket = canonical_team(team), str(basket or '')
    if selected not in TEAMS or not re.fullmatch(r'\d+', basket):
        raise ValueError('Select a configured team and basket before loading bugs.')
    return selected, basket


def snapshot_response(path, connection):
    """GET /api/bugs?team=&basket= → (status, payload). Needs no Jira session."""
    params = parse_qs(urlsplit(path).query)
    try:
        team, basket = scope(params.get('team', [''])[0], params.get('basket', [''])[0])
    except ValueError as error:
        return 400, {'error': str(error)}
    with connection() as c:
        return 200, load_snapshot(c, team, basket)


def team_stories(c, team, basket):
    rows = [json.loads(r[0]) for r in c.execute('SELECT data FROM stories')]
    return sorted((s for s in rows if canonical_team(s.get('Team')) == team and str(s.get('Basket', '')) == basket),
                  key=lambda s: s['Issue Key'])


def handle_bugs(session, body, connection):
    """POST /api/jira/bugs: fetch fresh from Jira, save, return. Runs under the session lock."""
    try:
        team, basket = scope(body.get('team'), body.get('basket'))
    except ValueError as error:
        raise JiraError(str(error))
    with connection() as c:
        stories = team_stories(c, team, basket)
        saved = c.execute('SELECT value FROM metadata WHERE key=?', ('jira_config',)).fetchone()
    if not stories:
        raise JiraError('Refresh Jira first to load your Stories.', code='NO_STORIES')
    mapping = (json.loads(saved[0]) if saved else {}).get('mapping') or {}
    team_field = mapping.get('Related Teams') or session['info'].get('mapping', {}).get('Related Teams', '')
    with connection() as c: previous = load_snapshot(c, team, basket)['snapshot']
    snapshot = fetch_bugs(session['client'], session['info'], stories, team, basket, team_field, previous=previous)
    with connection() as c:
        fetched_at = save_snapshot(c, team, basket, snapshot)
    count = len(snapshot['bugs'])
    from jira_visibility import filter_bugs
    # The saved snapshot is the team's; this person is shown only what their Jira account can see.
    import org_config
    return filter_bugs(session, {'snapshot': snapshot, 'fetchedAt': fetched_at,
            'message': f'Loaded {count} bug{"" if count == 1 else "s"} for {org_config.format_team_name(team)} in basket {basket}. Jira has not been changed.'})
