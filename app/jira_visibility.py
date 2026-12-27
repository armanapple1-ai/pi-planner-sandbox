"""Shared server: each person sees only the saved issues their own Jira account can see.

Stories are saved by whoever refreshed Jira, so the database can hold issues another person may not see
in Jira (another project, an issue security level). On the shared server every screen that shows saved
issues asks Jira, with the viewer's own account, which of those keys it returns, and leaves the rest out.

Answers are kept per person and asked again every RECHECK_MINUTES. That recheck runs in the background
as its own Jira action, while screens keep using the last answers, so nobody waits for it. Keys not asked
yet (a refresh just saved them) are asked on the next request, before it is answered. When Jira can't be asked, keys known to be visible stay
visible and keys never confirmed stay hidden. On the desktop nothing is filtered.
"""
import json
import threading
import time

from jira_client import JiraAuthError, JiraError, key_batches

RECHECK_MINUTES = 15
RETRY_FAILED_RECHECK_SECONDS = 60
LOCK = threading.Lock()
# Jira username (casefolded) -> {'visible': set, 'hidden': set, 'checked': monotonic time of the last full check}
KNOWN = {}


def enabled():
    import hosting
    return hosting.ACTIVE


def forget(person=None):
    with LOCK:
        if person is None: KNOWN.clear()
        else: KNOWN.pop(person, None)


def _ask(client, keys):
    """The keys of `keys` that Jira returns to this account. A query Jira rejects (an unknown or hidden
    key named in it) is split until each key is asked alone; a key Jira rejects alone is not visible."""
    visible = set()
    pending = [list(batch) for batch in key_batches(keys)]
    while pending:
        batch = pending.pop()
        try:
            page = client.request('/search', {'jql': 'key in (' + ', '.join(json.dumps(k) for k in batch) + ')',
                                              'startAt': 0, 'maxResults': len(batch), 'fields': ['issuetype'],
                                              'validateQuery': False})
        except JiraError as error:
            if error.code != 'JIRA_API_ERROR' or error.status != 400: raise
            if len(batch) > 1: pending += [batch[:len(batch) // 2], batch[len(batch) // 2:]]
            continue
        issues = page.get('issues') if isinstance(page, dict) else None
        if not isinstance(issues, list): raise JiraError('Invalid Jira search response.')
        visible |= {i.get('key') for i in issues if isinstance(i, dict)} & set(batch)
    return visible


def visible_keys(session, keys):
    """The subset of `keys` this session's Jira account can see (all of them on the desktop)."""
    keys = {k for k in keys if isinstance(k, str) and k}
    if not enabled() or not keys: return keys
    return account_visible_keys(session, keys)


def account_visible_keys(session, keys):
    """Verify saved investigation keys even on desktop, where cases may belong to another account."""
    if not session or not session.get('info', {}).get('username'):
        raise JiraAuthError()
    keys = set(keys)
    person = str(session['info'].get('username') or '').casefold()
    now = time.monotonic()
    with LOCK:
        entry = KNOWN.setdefault(person, {'visible': set(), 'hidden': set(), 'checked': now})
        ask = keys - entry['visible'] - entry['hidden']
        recheck = set()
        if now - entry['checked'] > RECHECK_MINUTES * 60 and not entry.get('rechecking'):
            recheck = keys - ask
            if recheck: entry['rechecking'] = True
        known_visible = set(entry['visible'])
    if recheck:
        threading.Thread(target=_recheck, args=(session, person, entry, recheck), daemon=True,
                         name='jira-visibility-recheck').start()
    if ask:
        try: found = _ask(session['client'], ask)
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED': raise
            print('Jira visibility check failed: ' + error.code, flush=True)
            return keys & known_visible
        with LOCK:
            entry['visible'] = (entry['visible'] - ask) | found
            entry['hidden'] = (entry['hidden'] - ask) | (ask - found)
            known_visible = set(entry['visible'])
    return keys & known_visible


def _recheck(session, person, entry, keys):
    """The periodic recheck, off the request path. On failure the last answers stay and it is tried again
    after RETRY_FAILED_RECHECK_SECONDS; answers for a person signed out meanwhile are dropped."""
    from jira_governor import GOVERNOR
    try:
        with GOVERNOR.job('visibility recheck'):
            found = _ask(session['client'], keys)
    except Exception as error:
        print('Jira visibility recheck failed: ' + str(getattr(error, 'code', '') or type(error).__name__), flush=True)
        with LOCK:
            entry['rechecking'] = False
            entry['checked'] = time.monotonic() - RECHECK_MINUTES * 60 + RETRY_FAILED_RECHECK_SECONDS
        return
    with LOCK:
        entry['rechecking'] = False
        if KNOWN.get(person) is not entry: return
        entry['visible'] = (entry['visible'] - keys) | found
        entry['hidden'] = (entry['hidden'] - keys) | (keys - found)
        entry['checked'] = time.monotonic()


def remember_visible(session, keys):
    """Keys Jira just returned to this session's own account (its refresh): visible, so the next screen
    load does not ask Jira about them again. The 15-minute full recheck still covers them."""
    keys = {k for k in keys if isinstance(k, str) and k}
    if not enabled() or session is None or not keys: return
    person = str(session['info'].get('username') or '').casefold()
    with LOCK:
        entry = KNOWN.setdefault(person, {'visible': set(), 'hidden': set(), 'checked': time.monotonic()})
        entry['visible'] |= keys
        entry['hidden'] -= keys


def require_visible(session, key):
    """Refuse an action on a saved issue this person can't see in Jira (shared server)."""
    if session is not None and key not in visible_keys(session, {key}):
        raise JiraError(f'{key} is not visible to your Jira account.', code='NOT_VISIBLE', status=404)


def filter_rows(session, rows, key='Issue Key'):
    if not enabled() or session is None: return rows
    allowed = visible_keys(session, {row.get(key) for row in rows})
    return [row for row in rows if row.get(key) in allowed]


def filter_row_lists(session, *lists, key='Issue Key'):
    """filter_rows for several lists with one question to Jira, so their keys share search batches."""
    if not enabled() or session is None: return lists
    allowed = visible_keys(session, {row.get(key) for rows in lists for row in rows})
    return tuple([row for row in rows if row.get(key) in allowed] for rows in lists)


RESOURCE_MAPS = ('resourceKeys', 'presetResourceKeys', 'jiraResourceKeys', 'manualResourceKeys')


def resource_keys(resources):
    """Include both Team issues and Resource children: aggregates can reveal hidden children."""
    keys = set()
    for state in resources.values():
        config = state.get('config') or {}
        for name in RESOURCE_MAPS:
            keys.update((config.get(name) or {}).values())
        for snapshot in (state.get('teams') or {}).values():
            keys.add(snapshot.get('resourceKey'))
            keys.update(p.get('resourceKey') for p in snapshot.get('people') or [])
    return keys


def filter_resources(session, resources, allowed=None):
    """Withhold a whole snapshot unless its Team and every Resource child are visible.

    Keeping partial totals or warnings would disclose data from the omitted people.
    Do not mutate the shared cache; this is a per-viewer response only.
    """
    if not enabled(): return resources
    if allowed is None:
        allowed = visible_keys(session, resource_keys(resources)) if session is not None else set()
    result = {}
    for basket, state in resources.items():
        config = dict(state.get('config') or {})
        for name in RESOURCE_MAPS:
            if name in config:
                config[name] = {team: key for team, key in (config[name] or {}).items() if key in allowed}
        teams = {}
        for team, snapshot in (state.get('teams') or {}).items():
            required = {snapshot.get('resourceKey')} | {p.get('resourceKey') for p in snapshot.get('people') or []}
            if required <= allowed:
                teams[team] = snapshot
        result[basket] = dict(state, config=config, teams=teams)
    return result


def filter_workspace(session, stories, dependencies, resources):
    """Batch saved issue and resource checks together for a single workspace load."""
    if not enabled(): return stories, dependencies, resources
    keys = {r.get('Issue Key') for rows in (stories, dependencies) for r in rows} | resource_keys(resources)
    allowed = visible_keys(session, keys) if session is not None else set()
    return ([r for r in stories if r.get('Issue Key') in allowed],
            [r for r in dependencies if r.get('Issue Key') in allowed],
            filter_resources(session, resources, allowed))


def filter_bugs(session, payload):
    """A saved Bug-mode snapshot without the bugs and stories this person can't see."""
    snapshot = payload.get('snapshot')
    if not enabled() or session is None or not isinstance(snapshot, dict): return payload
    bugs = snapshot.get('bugs') or {}
    edges = snapshot.get('edges') or []
    under = snapshot.get('underOthers') or []
    others = snapshot.get('otherStories') or {}
    reopens = snapshot.get('storyReopens') or {}
    keys = set(bugs) | {e.get('from') for e in edges} | {e.get('to') for e in edges} | set(others) \
        | {u.get('story') for u in under} | {u.get('bug') for u in under} | set(reopens)
    allowed = visible_keys(session, keys)
    snapshot = dict(snapshot,
                    bugs={k: v for k, v in bugs.items() if k in allowed},
                    edges=[e for e in edges if e.get('from') in allowed and e.get('to') in allowed],
                    other=[k for k in snapshot.get('other') or [] if k in allowed],
                    underOthers=[u for u in under if u.get('story') in allowed and u.get('bug') in allowed],
                    otherStories={k: v for k, v in others.items() if k in allowed},
                    storyReopens={k: v for k, v in reopens.items() if k in allowed})
    return dict(payload, snapshot=snapshot)
