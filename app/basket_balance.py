"""Basket balance (admins only): every team's basket Dev Time against its basket capacity, for the treemap.

Jira is read only when an admin presses the slow refresh, and it is read gently. Two searches and nothing else:
the basket's Team issues (for each team's TSRCapacity) and the basket's Stories, each asking only for the few
fields the balance needs (Related Teams, Dev Time, Status), with no dependency, Change, rank or resource-subtask
reads. Pages are small (PAGE_SIZE issues), one at a time, with a pause between them; the pause grows when Jira's
X-RateLimit numbers say little allowance is left, and a "slow down" answer (429) waits as long as Jira asks and
retries that page instead of failing. It takes longer than a normal refresh, which is the point.

The result is saved per basket in metadata ('basket_balance:<basket>') and read back without Jira. Planning data
(stories, capacities, resources) is never changed by this refresh. Read-only: never writes to Jira.
"""
import json
import time
from datetime import datetime, timezone

from jira_client import JiraError, TEAM_MAP, one, values
from team_scope import TEAMS, TEAM_GROUPS, TEAM_NAMES

# Development teams only: Analysis and Test teams have no Dev Time of their own to balance.
DEV_TEAMS = [team for team in TEAMS if TEAM_GROUPS.get(team) == 'Development']

PREFIX = 'basket_balance:'
PAGE_SIZE = 100              # issues per Jira search page (normal refreshes ask for 1000)
PAUSE_SECONDS = 2.0          # between two Jira requests of this refresh
SLOW_PAUSE_FACTOR = 4        # pause x4 while Jira reports less than LOW_REMAINING of its rate limit left
LOW_REMAINING = 0.25
RATE_LIMIT_RETRIES = 3       # 429 answers waited out per page before giving up
MAX_WAIT_SECONDS = 120
DEADLINE_SECONDS = 1800      # the whole refresh, pauses included (jira_routes.LONG_JOBS)
MAX_ISSUES = 10000
CANCELLED = ('cancelled', 'canceled')


def pause_seconds(rate_limit, pause=PAUSE_SECONDS):
    """The pause before the next request: longer while Jira says its allowance is running low."""
    try:
        remaining, limit = float(rate_limit['remaining']), float(rate_limit['limit'])
        if limit > 0 and remaining / limit < LOW_REMAINING: return pause * SLOW_PAUSE_FACTOR
    except (TypeError, KeyError, ValueError):
        pass
    return pause


def _rate_limit():
    from jira_governor import GOVERNOR
    return GOVERNOR.snapshot().get('jiraRateLimit')


def _page(client, payload, sleep):
    """One search page; a 429 waits for as long as Jira asks (bounded) and asks again."""
    for attempt in range(RATE_LIMIT_RETRIES + 1):
        try:
            return client.request('/search', payload)
        except JiraError as error:
            if error.code != 'JIRA_RATE_LIMITED' or attempt == RATE_LIMIT_RETRIES: raise
            sleep(min(MAX_WAIT_SECONDS, max(1, error.retry_after or 30)))


def gentle_search(client, jql, fields, page_size=PAGE_SIZE, pause=PAUSE_SECONDS, sleep=time.sleep, rate_limit=_rate_limit,
                  state=None):
    """Every issue matching jql, PAGE_SIZE at a time, pausing before each request after the first of the refresh."""
    state = state if state is not None else {}
    query = '(' + jql + ') ORDER BY key ASC'
    start, result, seen, expected = 0, [], set(), None
    while True:
        if state.get('requests'): sleep(pause_seconds(rate_limit(), pause))
        state['requests'] = state.get('requests', 0) + 1
        page = _page(client, {'jql': query, 'startAt': start, 'maxResults': page_size, 'fields': sorted(set(fields))}, sleep)
        issues, total = page.get('issues'), page.get('total')
        if not isinstance(issues, list) or type(total) is not int or total < 0 or page.get('startAt', start) != start:
            raise JiraError('Invalid Jira search response.')
        if total > MAX_ISSUES: raise JiraError(f'More than {MAX_ISSUES:,} issues match {jql}.')
        if expected is not None and expected != total: raise JiraError('Jira results changed during the slow refresh. Try again.')
        expected = total
        if not issues and start < total: raise JiraError('Jira returned an incomplete result. Try again.')
        for issue in issues:
            key = issue.get('key')
            if not isinstance(key, str) or not key or not isinstance(issue.get('fields'), dict): raise JiraError('Invalid Jira issue response.')
            if key in seen: raise JiraError('Jira results changed during the slow refresh. Try again.')
            seen.add(key); result.append(issue)
        start += len(issues)
        if start >= total: return result


def owner(teams, saved_team):
    """The one team a story counts for: the team it is saved under here, else the first in catalog order
    (as Refresh all teams stores it, basket_refresh.assign_team)."""
    if saved_team in teams: return saved_team
    return next(team for team in DEV_TEAMS if team in teams)


def hours(value):
    text = one(value, 'Dev Time')
    if text in ('', None): return None
    try: number = float(text)
    except (TypeError, ValueError): return None
    return number if number >= 0 else None


def tally(issues, related_field, dev_time_field, saved_teams):
    """Dev Time per team from the basket's Stories (cancelled ones left out, as the Capacity sidebar does)."""
    teams = {team: {'devTimeHours': 0.0, 'storyCount': 0, 'missingDevTime': 0} for team in DEV_TEAMS}
    skipped = cancelled = 0
    for issue in issues:
        f = issue.get('fields') or {}
        named = {TEAM_MAP[x.casefold()] for x in values(f.get(related_field)) if x.casefold() in TEAM_MAP} & set(DEV_TEAMS)
        if not named: skipped += 1; continue
        if str((f.get('status') or {}).get('name', '')).strip().casefold() in CANCELLED: cancelled += 1; continue
        row = teams[owner(named, saved_teams.get(issue['key']))]
        row['storyCount'] += 1
        try: effort = hours(f.get(dev_time_field))
        except ValueError: effort = None
        if effort is None: row['missingDevTime'] += 1
        else: row['devTimeHours'] += effort
    return teams, skipped, cancelled


def tsr_capacity(config, tsr):
    """Basket capacity from a TSRCapacity, as resource_capacity.effective spreads it over the basket's sprints:
    (hours over the sprints whose working days are known, number of sprints still unknown)."""
    days, work_days = config.get('stageDays') or [], config.get('devWorkDays')
    if tsr is None or not work_days: return None, len(days) or 8
    known = [d for d in days if d is not None]
    if not known: return None, len(days)
    return tsr * sum(known) / work_days, len(days) - len(known)


def team_issue_for(team, issues, configured_key, fields):
    from resource_capacity import team_matches
    if configured_key:
        return next((i for i in issues if i['key'] == configured_key), None), ''
    found = [i for i in issues if team_matches(team, i['fields'], fields)]
    import org_config
    if len(found) > 1: return None, f'{len(found)} Team issues match {org_config.format_team_name(team)}; choose one in Settings → Resource capacity.'
    return (found[0] if found else None), ''


def capacities(config, basket, label, fields, search):
    """Read each team's TSRCapacity from its Jira Team issue."""
    result = {}
    tsr_field = fields['tsr']
    wanted = ['summary', tsr_field, *fields['teams'], *fields['baskets']]
    issues = search('issuetype = Team AND Basket = ' + json.dumps(label, ensure_ascii=False), wanted)
    keys = config.get('resourceKeys') or {}
    missing = sorted({k for t, k in keys.items() if t in DEV_TEAMS and k} - {i['key'] for i in issues})
    if missing:
        # Keys chosen in Settings that the basket search did not return: one more read, still paced.
        issues += search('key in (' + ','.join(missing) + ')', wanted)
    for team in DEV_TEAMS:
        issue, warning = team_issue_for(team, issues, keys.get(team, ''), fields)
        tsr = None
        if issue:
            raw = issue['fields'].get(tsr_field)
            try: tsr = float(raw) if raw not in (None, '') else None
            except (TypeError, ValueError): tsr = None
            if tsr is None: warning = issue['key'] + ' has no TSRCapacity.'
        elif not warning:
            import org_config
            warning = f'No Team issue for {org_config.format_team_name(team)} in basket {basket}.'
        hours_, unknown = tsr_capacity(config, tsr)
        result[team] = {'capacityHours': hours_, 'capacitySource': 'TSRCapacity', 'unknownSprints': unknown,
                        'teamIssue': issue['key'] if issue else '', 'warning': warning}
    return result


def snapshot_key(basket): return PREFIX + basket


def read(c, basket):
    row = c.execute('SELECT value FROM metadata WHERE key=?', (snapshot_key(basket),)).fetchone()
    try: return json.loads(row['value']) if row else None
    except (TypeError, ValueError): return None


def lines(c):
    """Each line's name and teams (Trending → lines; each team belongs to one line), for one box per line."""
    if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trending_lines'").fetchone(): return []
    out = []
    for r in c.execute('SELECT data FROM trending_lines ORDER BY id'):
        try: line = json.loads(r['data'])
        except (TypeError, ValueError): continue
        out.append({'name': str(line.get('name', '')), 'teams': [t for t in line.get('teams', []) if t in DEV_TEAMS]})
    return [line for line in out if line['teams']]


def get_response(path, connection):
    from urllib.parse import parse_qs, urlsplit
    basket = parse_qs(urlsplit(path).query).get('basket', [''])[0]
    if not basket.isdigit(): return 400, {'error': 'Choose a basket.'}
    with connection() as c: return 200, {'basket': basket, 'snapshot': read(c, basket), 'lines': lines(c)}


def refresh(client, connection, session, body, sleep=time.sleep):
    import jira_routes as routes
    from jira_governor import GOVERNOR
    from resource_capacity import load
    started = time.monotonic()
    job = GOVERNOR.current_job(); before = job.requests if job else 0
    basket = str(body.get('basket', ''))
    label = routes.basket_value(client, connection, session, basket, str(body.get('basketLabel') or ''))
    mapping, _ = routes.read_config(session, connection)
    related, dev_time = mapping.get('Related Teams'), mapping.get('Dev Time')
    if not related or not dev_time: raise JiraError('Map Related Teams and Dev Time in Settings → Jira import first.')
    fields = routes.resource_fields(connection, session)
    state = {}
    search = lambda jql, wanted: gentle_search(client, jql, wanted, sleep=sleep, state=state)
    # Everything read here first, so no database connection stays open during the slow Jira reads.
    with connection() as c:
        config = load(c, basket)
        saved_teams = {r['key']: r['team'] for r in c.execute("SELECT key,json_extract(data,'$.Team') AS team FROM stories")}
    capacity = capacities(config, basket, label, fields, search)
    stories = search('Basket = ' + json.dumps(label, ensure_ascii=False) + ' AND issuetype = Story', [related, dev_time, 'status'])
    used, skipped, cancelled = tally(stories, related, dev_time, saved_teams)
    teams = []
    for team in DEV_TEAMS:
        row = {'team': team, 'name': TEAM_NAMES.get(team, team), **used[team], **capacity[team]}
        row['devTimeHours'] = round(row['devTimeHours'], 2)
        if row['capacityHours'] is not None: row['capacityHours'] = round(row['capacityHours'], 2)
        teams.append(row)
    snapshot = {'basket': basket, 'basketLabel': label, 'refreshedAt': datetime.now(timezone.utc).isoformat(timespec='seconds'),
                'refreshedBy': session['info'].get('displayName') or session['info'].get('username', ''),
                'seconds': round(time.monotonic() - started), 'jiraRequests': (job.requests - before) if job else state.get('requests', 0),
                'pageSize': PAGE_SIZE, 'pauseSeconds': PAUSE_SECONDS, 'storyCount': len(stories), 'skipped': skipped,
                'cancelled': cancelled, 'teams': teams}
    with connection() as c:
        c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                  (snapshot_key(basket), json.dumps(snapshot)))
        groups = lines(c)
    return {'success': True, 'snapshot': snapshot, 'lines': groups,
            'message': f"Basket {basket} balance refreshed: {len(stories)} Stories in {snapshot['jiraRequests']} gentle Jira requests "
                       f"over {snapshot['seconds']} s."}
