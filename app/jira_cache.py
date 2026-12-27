"""Saved copies of the Jira issues each person has read, so later reads ask Jira only for what was updated.

After the first read of an issue, reading it again by key (bulk_issues, RefreshClient.by_keys) sends one search
per few hundred keys:

    key in (<keys not saved yet>) OR (key in (<saved keys>) AND updated >= "-Nm")

where N covers the time since the oldest of those saved copies was last confirmed. Jira answers with the issues
that changed, each with all its current fields. Issues not saved yet, or saved without a field now needed, are read
in full in the same search (in their own search when the saved copies hold more fields, such as work logs). Jira
is asked not to refuse the search over a key it no longer knows (validateQuery false).

A saved key Jira left out is unchanged, or deleted, moved, or no longer visible to this account. One light search
(`key in (...)` with the `updated` field only) tells them apart: the saved copies of the keys it returns are used as
they are; the others count as not returned, as they would without saved copies, so a copy is never shown, kept as
visible or used to move a Story for an issue this account can no longer read. Such a copy is marked gone (GONE):
it is asked again like a key not saved yet, so it never widens N for the others, and is read in full if Jira
returns it again.

Copies are kept per Jira account, so on a shared server nobody is shown an issue their own account did not
return. Nothing is deleted: the copy of an issue deleted in Jira, or no longer permitted, stays saved.
Some values Jira can change without updating the issue are never served from here: callers pass fresh=True
(Change ranks).

Derived values that only change when the issue is updated (its full work-log list, its reopen count) are saved
the same way against the issue's `updated` time (derived / save_derived).
"""
from datetime import datetime, timezone
import json
import math
import threading

MARGIN_MINUTES = 5          # clock difference between this server and Jira, and Jira's index catching up
MAX_REFUSALS = 30           # searches Jira may refuse while one read is halved around unknown keys
LIGHT_FIELDS = ['updated']  # the light search for saved keys Jira left out
GONE = datetime(1970, 1, 1, tzinfo=timezone.utc)  # checked_at of a copy Jira no longer returns to this account
SCHEMA = '''
CREATE TABLE IF NOT EXISTS jira_issue_cache(person TEXT NOT NULL, key TEXT NOT NULL, fields TEXT NOT NULL,
  checked_at TEXT NOT NULL, PRIMARY KEY(person, key));
CREATE TABLE IF NOT EXISTS jira_derived_cache(person TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL,
  updated TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(person, key, kind));
'''
_READY = set()
_LOCK = threading.Lock()


def now():
    return datetime.now(timezone.utc).replace(microsecond=0)


class IssueStore:
    """One person's saved issues in the planner database. `connection()` is the server's SQLite context."""

    def __init__(self, connection, person):
        self.connection, self.person = connection, str(person or '').casefold()
        with _LOCK:
            if id(connection) not in _READY:
                with connection() as c: c.executescript(SCHEMA)
                _READY.add(id(connection))

    def load(self, keys):
        keys = sorted(set(keys)); found = {}
        with self.connection() as c:
            for start in range(0, len(keys), 500):
                part = keys[start:start + 500]
                rows = c.execute(f'SELECT key,fields,checked_at FROM jira_issue_cache WHERE person=? AND key IN ({",".join("?" * len(part))})',
                                 (self.person, *part))
                for row in rows:
                    found[row['key']] = (json.loads(row['fields']), datetime.fromisoformat(row['checked_at']))
        return found

    def save(self, issues, at, complete=False):
        """Remember issues read at `at`. complete: they carry every saved field, so the copy is current as of `at`;
        otherwise the new fields are added and the copy stays as old as its oldest part."""
        issues = [i for i in issues if isinstance(i, dict) and i.get('key') and isinstance(i.get('fields'), dict)]
        if not issues: return
        saved = {} if complete else self.load(i['key'] for i in issues)
        rows = []
        for issue in issues:
            fields, checked = dict(issue['fields']), at
            if issue['key'] in saved:
                old, old_at = saved[issue['key']]
                fields = {**old, **fields}; checked = min(old_at, at)
            rows.append((self.person, issue['key'], json.dumps(fields), checked.isoformat()))
        with self.connection() as c:
            c.executemany('INSERT INTO jira_issue_cache VALUES (?,?,?,?) ON CONFLICT(person,key) DO UPDATE SET '
                          'fields=excluded.fields,checked_at=excluded.checked_at', rows)

    def confirm(self, keys, at):
        """These saved copies were found unchanged at `at` (GONE: Jira no longer returns them)."""
        with self.connection() as c:
            c.executemany('UPDATE jira_issue_cache SET checked_at=? WHERE person=? AND key=?',
                          [(at.isoformat(), self.person, k) for k in keys])

    def derived(self, kind, key, updated):
        if not updated: return None
        with self.connection() as c:
            row = c.execute('SELECT value FROM jira_derived_cache WHERE person=? AND key=? AND kind=? AND updated=?',
                            (self.person, key, kind, str(updated))).fetchone()
        return json.loads(row['value']) if row else None

    def save_derived(self, kind, key, updated, value):
        if not updated: return
        with self.connection() as c:
            c.execute('INSERT INTO jira_derived_cache VALUES (?,?,?,?,?) ON CONFLICT(person,key,kind) DO UPDATE SET '
                      'updated=excluded.updated,value=excluded.value', (self.person, key, kind, str(updated), json.dumps(value)))


def store_of(client):
    """The IssueStore the session's Jira client carries, through a RefreshClient too, or None."""
    for candidate in (client, getattr(client, 'client', None)):
        store = getattr(candidate, 'issue_store', None)
        if isinstance(store, IssueStore): return store
    return None


def key_list(keys):
    return 'key in (' + ', '.join(json.dumps(k) for k in keys) + ')'


def chunks(keys, size, limit):
    """Keys in their given order, at most `size` per chunk and `limit` characters of keys."""
    chunk, length = [], 0
    for key in keys:
        if chunk and (len(chunk) >= size or length + len(key) + 4 > limit):
            yield chunk; chunk, length = [], 0
        chunk.append(key); length += len(key) + 4
    if chunk: yield chunk


def read_keys(client, needs, required, fresh=False, deadline=None):
    """Issues by key for RefreshClient.by_keys: (issues Jira returned, saved copies found unchanged, keys Jira
    did not return). `needs` maps each key to the fields still missing for it; `client` is the raw Jira client.
    fresh: every key is read from Jira, never from saved copies (the answers are still saved)."""
    from jira_client import Client, JiraError, READ_BATCH_SIZE, key_batches
    from jira_delta import KEY_QUERY_LIMIT, updated_since
    import time as clock
    list(key_batches(needs))  # refuses an invalid key, as before
    store = store_of(client)
    saved = store.load(needs) if store and not fresh else {}
    gone = {k for k, v in saved.items() if v[1] <= GONE}
    usable = {k: v for k, v in saved.items() if required <= set(v[0]) and k not in gone}
    options = {'page_size': 1000, 'validate': False} if isinstance(client, Client) else {}
    returned, served, missing, refused = [], [], set(), []

    def search(jql, fields):
        return client.search_all(jql, sorted(fields), **options)

    def refusal(error, part):
        """Whether to halve `part`: Jira itself answered HTTP 400 over a key (when it ignores validateQuery), or the
        answer went over the size limit. Any other failure, such as a login page or a redirect, is raised as it is."""
        if error.code == 'JIRA_TOO_LARGE':
            if len(part) == 1: raise error
            return True
        if error.code != 'JIRA_API_ERROR' or error.upstream != 400: raise error
        refused.append(part)
        if len(refused) > MAX_REFUSALS: raise error
        return True

    def present(keys):
        """The saved keys Jira still returns to this account (the light search)."""
        if not keys: return set()
        try:
            return {i.get('key') for i in search(key_list(keys), LIGHT_FIELDS)} & set(keys)
        except JiraError as error:
            refusal(error, keys)
            if len(keys) == 1: return set()
            return present(keys[:len(keys) // 2]) | present(keys[len(keys) // 2:])

    def ask(part):
        started = now()
        old = [k for k in part if k in usable]; new = [k for k in part if k not in usable]
        new_fields = set().union(*(needs[k] for k in new)) if new else set()
        old_fields = set().union(*(usable[k][0] for k in old)) | required if old else set()
        changed = ''
        if old:
            oldest = min(usable[k][1] for k in old)
            minutes = max(1, math.ceil((started - oldest).total_seconds() / 60)) + MARGIN_MINUTES
            changed = key_list(old) + ' AND ' + updated_since(minutes)
        try:
            if new and old and old_fields - new_fields:
                issues = search(key_list(new), new_fields) + search(changed, old_fields)
            elif new and old:
                issues = search(key_list(new) + ' OR (' + changed + ')', old_fields)
            else:
                issues = search(key_list(new), new_fields) if new else search(changed, old_fields)
        except JiraError as error:
            refusal(error, part)
            if len(part) > 1:
                ask(part[:len(part) // 2]); ask(part[len(part) // 2:]); return
            issues = None
        asked = set(part)
        found = {i['key']: i for i in issues or [] if i.get('key') in asked}
        absent = [k for k in old if k not in found]
        # A saved key Jira left out: unchanged if Jira still returns it, otherwise deleted, moved or hidden.
        here = present(absent) if issues is not None else set()
        if store:
            store.save([found[k] for k in old if k in found], started, complete=True)
            store.save([found[k] for k in new if k in found and k not in gone], started)
            store.save([found[k] for k in new if k in found and k in gone], started, complete=True)  # back again
            store.confirm([k for k in absent if k in here], started)
            store.confirm([k for k in absent if k not in here] + [k for k in new if k in saved and k not in found], GONE)
        returned.extend(found.values())
        served.extend({'key': k, 'fields': dict(usable[k][0])} for k in absent if k in here)
        missing.update(k for k in new if k not in found)
        missing.update(k for k in absent if k not in here)

    # Copies of a similar age share a search, so one old copy does not widen N for the rest.
    order = sorted(usable, key=lambda k: (usable[k][1], k)) + sorted(set(needs) - set(usable))
    for part in chunks(order, READ_BATCH_SIZE, KEY_QUERY_LIMIT):
        if deadline and clock.monotonic() > deadline: raise JiraError('Jira batch fetch timed out; retry the refresh.')
        ask(part)
    return returned, served, missing
