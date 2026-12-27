"""What the PI Planner Desktop title bar (and later its tray) shows: the signed-in account, how many of
its own edits are not applied to Jira yet, and when each team and basket was last refreshed.

Read from SQLite only: no Jira call. The count comes from the verified server-side account and no
draft value leaves this module (docs/private-drafts.md).
"""
import hashlib
import json
import threading
import time
from pathlib import Path

import private_drafts


def database_id(path):
    """Which database file a server uses, as /api/health reports it: a hash of the resolved path (the
    path itself is not shown). desktop/desktop_state.py and desktop/electron/main/server.js compute the
    same value to reuse only a server on their own database."""
    # lower(), not casefold(): the same as JavaScript toLowerCase (server.js databaseId).
    resolved = str(Path(path).resolve()).lower()
    return hashlib.sha256(resolved.encode('utf-8')).hexdigest()[:16]


def unapplied_times(c, owner):
    """When each of the owner's drafts with a stage or field edit (for stories that still exist) was saved."""
    times = []
    for data, updated in c.execute(
            'SELECT d.data,d.updated_at FROM private_story_drafts d JOIN stories s ON s.key=d.issue_key WHERE d.owner=?',
            (private_drafts.account(owner),)):
        try:
            saved = json.loads(data)
        except ValueError:
            continue
        if isinstance(saved, dict) and (saved.get('stage') or saved.get('fields')):
            times.append(updated)
    return times


def unapplied(c, owner):
    return len(unapplied_times(c, owner))


def last_refresh(session):
    """The Jira session's latest finished refresh (jira_routes records it when an import completes,
    the header's one-step refresh included): which refresh, for which team and basket, how many stories
    left the basket, how many dependency warnings, and whether part of it failed. Counts only."""
    last = (session or {}).get('lastRefresh')
    if not isinstance(last, dict) or not last.get('id'):
        return None
    count = lambda value: value if isinstance(value, int) and value >= 0 else 0
    return {
        'id': str(last['id'])[:32],
        'team': str(last.get('team') or ''),
        'basket': str(last.get('basket') or ''),
        'label': str(last.get('label') or ''),
        'departures': count(last.get('departures')),
        'dependencyWarnings': count(last.get('dependencyWarnings')),
        'partial': bool(last.get('partial')),
    }


SEARCH_LIMIT = 20
SEARCH_CACHE_SECONDS = 15
_search_cache = {'database': None, 'at': 0.0, 'rows': None}
_search_lock = threading.Lock()


def saved_stories(c):
    """The saved stories (shared values), kept for a few seconds so typing in quick find doesn't read
    and parse every story on each key. Per database file; a story saved meanwhile shows within 15 s."""
    import workspace_store
    database = c.execute('PRAGMA database_list').fetchone()[2]
    now = time.monotonic()
    with _search_lock:
        cached = _search_cache
        if cached['rows'] is not None and cached['database'] == database and now - cached['at'] < SEARCH_CACHE_SECONDS:
            return cached['rows']
    rows = workspace_store.load_records(c, 'stories', owner=None)
    with _search_lock:
        _search_cache.update(database=database, at=now, rows=rows)
    return rows


def _key_order(key):
    project, _, number = str(key).partition('-')
    return (project, int(number) if number.isdigit() else 0, str(key))


def search(c, session, query):
    """Quick find: saved stories whose key or summary matches, keys first. Shared values only (no one's
    drafts), only what this Jira account may see, read from SQLite: no Jira call."""
    text = ' '.join(str(query or '').split())[:60]
    if not text:
        return []
    from jira_visibility import filter_workspace
    rows, _, _ = filter_workspace(session, saved_stories(c), [], [])
    wanted = text.casefold()
    ranked = []
    for row in rows:
        key = str(row.get('Issue Key') or '')
        summary = str(row.get('Summary') or '')
        if key.casefold().startswith(wanted):
            rank = 0
        elif wanted in key.casefold():
            rank = 1
        elif wanted in summary.casefold():
            rank = 2
        else:
            continue
        ranked.append((rank, _key_order(key), row))
    ranked.sort(key=lambda item: (item[0], item[1]))
    return [{
        'key': str(row.get('Issue Key') or ''), 'summary': str(row.get('Summary') or ''),
        'team': str(row.get('Team') or ''), 'basket': str(row.get('Basket') or ''),
        'status': str(row.get('Status') or ''), 'devStage': str(row.get('Dev Stage') or ''),
        'devTime': row.get('Dev Time') if isinstance(row.get('Dev Time'), (int, float)) else None,
        'type': str(row.get('Issue Type') or ''),
    } for _, _, row in ranked[:SEARCH_LIMIT]]


def status(c, access, session, temporary=False):
    from jira_routes import refreshed_times
    info = (session or {}).get('info') or {}
    times = unapplied_times(c, access['username'])
    return {
        'connected': True,
        'account': access['username'],
        'displayName': info.get('displayName') or access['username'],
        'unapplied': len(times),
        'unappliedSince': min(times) if times else None,
        'refreshed': refreshed_times(c),
        'lastRefresh': last_refresh(session),
        # Which version this account gets (edition.restricted): the desktop app hides full-only screens.
        'edition': 'temporary' if temporary else 'full',
    }
