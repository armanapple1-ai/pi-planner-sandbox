"""Team sprints: one configured team's Jira Software sprints (active, future and closed) and its active sprint.

PI Planner knows a team by its "Related Teams" value, not by a Jira board, so the boards are found from the
team's own issues: every value of an issue's Sprint field names the board the sprint belongs to (rapidViewId on
Jira Server/Data Center, boardId on newer Jira). Then each board's full sprint list is read from the Jira Software
API (/rest/agile/1.0/board/{id}/sprint). When that API is missing or refuses a board (a Kanban board has no
sprints), the sprints seen on the team's issues are still returned, with a warning. Read-only: never writes to Jira."""
import re
import time
from jira_client import JiraError
from team_scope import TEAMS, canonical_team, team_filter

# The team's issues updated in the last DAYS days name its boards; older boards are left out.
DAYS = 180
MAX_DAYS = 730
MAX_BOARDS = 10
PAGE = 50
MAX_PAGES = 40
DEADLINE_SECONDS = 120
STATES = ('active', 'future', 'closed')
# Jira Server writes a Sprint value as "com.atlassian.greenhopper.service.sprint.Sprint@1a2b[id=12,rapidViewId=34,...]".
SERVER_VALUE = re.compile(r'\[(.*)\]\s*$', re.S)
SERVER_KEYS = ('id', 'rapidViewId', 'state', 'name', 'startDate', 'endDate', 'completeDate', 'activatedDate',
               'sequence', 'goal')


def sprint_fields(info):
    """The ids of Jira fields named Sprint, from the connected session's field list."""
    return [f['id'] for f in (info or {}).get('fields', [])
            if str(f.get('name', '')).strip().casefold() == 'sprint' and re.fullmatch(r'[A-Za-z0-9_]+', str(f.get('id', '')))]


def blank(value):
    text = str(value or '').strip()
    return '' if text in ('<null>', 'null', 'None') else text


def parse_server_value(text):
    """{'id', 'boardId', 'state', 'name', ...} from a Jira Server Sprint string, or None."""
    match = SERVER_VALUE.search(text)
    if not match:
        return None
    body, found = match.group(1), {}
    # Values may hold commas (a name or goal), so each value runs up to the next known ",key=".
    keys = '|'.join(SERVER_KEYS)
    for m in re.finditer(rf'(?:^|,)({keys})=(.*?)(?=,(?:{keys})=|$)', body, re.S):
        found[m.group(1)] = m.group(2)
    if not re.fullmatch(r'\d+', found.get('id', '')):
        return None
    return {'id': int(found['id']), 'boardId': int(found['rapidViewId']) if re.fullmatch(r'\d+', found.get('rapidViewId', '')) else None,
            'state': blank(found.get('state')).lower(), 'name': blank(found.get('name')),
            'startDate': blank(found.get('startDate')), 'endDate': blank(found.get('endDate')),
            'completeDate': blank(found.get('completeDate')), 'goal': blank(found.get('goal'))}


def normalize(value, board_id=None):
    """One sprint as {'id', 'name', 'state', 'boardId', 'startDate', 'endDate', 'completeDate', 'goal'}, or None.
    Takes a Jira Server Sprint string, a Sprint field object, or a sprint from the Jira Software API."""
    if isinstance(value, str):
        sprint = parse_server_value(value)
    elif isinstance(value, dict) and re.fullmatch(r'\d+', str(value.get('id', ''))):
        board = value.get('originBoardId', value.get('boardId', value.get('rapidViewId')))
        sprint = {'id': int(value['id']), 'boardId': int(board) if re.fullmatch(r'\d+', str(board or '')) else None,
                  'state': blank(value.get('state')).lower(), 'name': blank(value.get('name')),
                  'startDate': blank(value.get('startDate')), 'endDate': blank(value.get('endDate')),
                  'completeDate': blank(value.get('completeDate')), 'goal': blank(value.get('goal'))}
    else:
        return None
    if not sprint:
        return None
    if sprint['boardId'] is None:
        sprint['boardId'] = board_id
    if sprint['state'] not in STATES:
        sprint['state'] = 'future' if not sprint['startDate'] else ('closed' if sprint['completeDate'] else 'active')
    return sprint


def sprints_on_issues(issues, fields):
    """{sprint id: sprint} from the issues' Sprint fields, each with 'issues': how many of the team's issues it holds."""
    found = {}
    for issue in issues:
        for field in fields:
            values = issue.get('fields', {}).get(field)
            for value in values if isinstance(values, list) else [values] if values else []:
                sprint = normalize(value)
                if not sprint:
                    continue
                kept = found.setdefault(sprint['id'], {**sprint, 'issues': 0})
                kept['issues'] += 1
    return found


def board_sprints(client, board_id, deadline):
    """Every sprint of one board from the Jira Software API, page by page."""
    out, start = [], 0
    for _ in range(MAX_PAGES):
        if time.monotonic() > deadline:
            raise JiraError('Jira took too long to list the board sprints. Retry.', code='JIRA_TIMEOUT', retryable=True)
        page = client.request(f'/agile/board/{board_id}/sprint?startAt={start}&maxResults={PAGE}')
        values = page.get('values') if isinstance(page, dict) else None
        if not isinstance(values, list):
            raise JiraError('Jira returned an invalid sprint list.')
        out += [s for s in (normalize(v, board_id) for v in values) if s]
        start += len(values)
        if page.get('isLast', True) or not values:
            return out
    return out


def board_name(client, board_id):
    try:
        board = client.request(f'/agile/board/{board_id}')
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED':
            raise
        return ''
    return blank(board.get('name')) if isinstance(board, dict) else ''


def order(sprints):
    """Active first (by start), then future (by start, undated last), then closed (newest first)."""
    sprints = list(sprints)
    opened = sorted((s for s in sprints if s['state'] != 'closed'),
                    key=lambda s: (s['state'] != 'active', s['startDate'] or '9999', s['id']))
    closed = sorted((s for s in sprints if s['state'] == 'closed'),
                    key=lambda s: (s['completeDate'] or s['endDate'] or s['startDate'] or '', s['id']), reverse=True)
    return opened + closed


def team_sprints(session, team, days=DAYS):
    client, warnings = session['client'], []
    fields = sprint_fields(session.get('info'))
    if not fields:
        raise JiraError('Jira has no Sprint field, so team sprints cannot be read.', code='NO_SPRINT_FIELD')
    deadline = time.monotonic() + DEADLINE_SECONDS
    issues = client.search_all(f'{team_filter(team)} AND Sprint is not EMPTY AND updated >= "-{days}d"', fields)
    seen = sprints_on_issues(issues, fields)
    counts = {}
    for s in seen.values():
        if s['boardId'] is not None:
            counts[s['boardId']] = counts.get(s['boardId'], 0) + s['issues']
    board_ids = sorted(counts, key=lambda b: (-counts[b], b))
    if len(board_ids) > MAX_BOARDS:
        warnings.append(f'The team\'s issues are on {len(board_ids)} boards; only the {MAX_BOARDS} with the most issues are listed.')
        board_ids = board_ids[:MAX_BOARDS]
    boards, merged, agile_missing = [], {}, False
    for board_id in board_ids:
        listed, note = None, ''
        if not agile_missing:
            try:
                listed = board_sprints(client, board_id, deadline)
            except JiraError as error:
                if error.code == 'JIRA_AUTH_REQUIRED':
                    raise
                if error.upstream == 404:
                    agile_missing = True
                note = str(error)
        if listed is None:
            listed = [s for s in seen.values() if s['boardId'] == board_id]
            if not agile_missing:
                warnings.append(f'Board {board_id}: Jira did not list its sprints ({note}); only sprints on the team\'s issues are shown.')
        for s in listed:
            merged.setdefault(s['id'], {**s, 'issues': seen.get(s['id'], {}).get('issues', 0)})
        boards.append({'id': board_id, 'name': '' if agile_missing else board_name(client, board_id), 'issues': counts[board_id],
                       'sprints': [s['id'] for s in order(listed)]})
    if agile_missing:
        warnings.append('This Jira does not answer the Jira Software board API, so only sprints on the team\'s issues are shown.')
    # Sprints whose board is unknown (no rapidViewId) still count.
    for s in seen.values():
        if s['boardId'] is None:
            merged.setdefault(s['id'], s)
    sprints = order(merged.values())
    active = [s for s in sprints if s['state'] == 'active']
    return {'team': team, 'days': days, 'boards': boards, 'sprints': sprints, 'active': active, 'warnings': warnings}


def handle(session, body, connection=None):
    """POST /api/jira/team-sprints {team, days?}: the team's boards, all their sprints, and the active sprint(s)."""
    team = canonical_team((body or {}).get('team'))
    if team not in TEAMS:
        raise JiraError('Select a configured team first.')
    days = (body or {}).get('days', DAYS)
    if type(days) is not int or not 1 <= days <= MAX_DAYS:
        raise JiraError(f'days must be a whole number from 1 to {MAX_DAYS}.')
    result = team_sprints(session, team, days)
    count, active = len(result['sprints']), result['active']
    now = ', '.join(s['name'] or str(s['id']) for s in active) if active else 'none'
    import org_config
    team_label = org_config.format_team_name(team)
    result['message'] = (f'Found {count} sprint{"" if count == 1 else "s"} on {len(result["boards"])} board'
                         f'{"" if len(result["boards"]) == 1 else "s"} for {team_label}; active: {now}. Jira has not been changed.')
    result['success'] = True
    return result
