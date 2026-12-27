"""Sprint bugs: one configured team's Bugs in a chosen Jira sprint (its active sprint, or one of its previous
sprints), for the list under Planning's Sprint capacity chart.

Sprints follow the board-based model (Jira_Team_Board_Sprint_Integration_Spec.md): a sprint belongs to a
Jira board, not to a team, so a team's sprints are found through its boards. team_sprints.py finds those
boards from the Sprint field of the team's own issues and lists each board's sprints from the Jira Software
API (/rest/agile/1.0/board/{id}/sprint). Offered here: every active sprint, and the MAX_PREVIOUS most
recent closed sprints that hold the team's issues (a shared board's sprint without the team's work is not
offered). Sprint names are never read as Dev Stages; sprints are queried by their numeric id.

Bugs: "Related Teams" = <team> AND issuetype = Bug AND sprint in (<sprint ids>), every status, highest
priority first, at most MAX_BUGS issues (the total is still reported). Every Jira call uses the signed-in
person's own account, so only what that person can see is listed. Read-only: never writes to Jira. The sprint
list is kept in memory per person and team for SPRINT_TTL seconds (Refresh reads it again); nothing is saved.
"""
import threading
import re
import time

from bug_mode import SEVERITY_FIELD, find_field
from jira_client import JiraError
from team_scope import TEAMS, canonical_team, team_filter
from team_sprints import normalize, sprint_fields, team_sprints

ORDER = ' ORDER BY priority DESC, key ASC'
MAX_BUGS = 500
MAX_PREVIOUS = 12
SPRINT_TTL = 600
LOCK = threading.Lock()
SPRINTS = {}  # (person, team) -> (monotonic time, {'sprints': [...], 'warnings': [...]})


def jql(team, sprint_ids):
    return f'{team_filter(team)} AND issuetype = Bug AND sprint in ({", ".join(str(int(i)) for i in sprint_ids)})'


def _name(value):
    return (value or {}).get('name', '') if isinstance(value, dict) else ''


def _text(value):
    if isinstance(value, dict): return str(value.get('value') or value.get('name') or '')
    if isinstance(value, list): return ', '.join(filter(None, (_text(v) for v in value)))
    return '' if value is None else str(value)


def team_sprint_list(session, team, fresh=False):
    """{'sprints': [active..., previous newest first...], 'warnings': [...]} for this person and team."""
    person = str((session.get('info') or {}).get('username') or '').casefold()
    now = time.monotonic()
    with LOCK:
        hit = SPRINTS.get((person, team))
    if hit and not fresh and now - hit[0] < SPRINT_TTL:
        return hit[1]
    found = team_sprints(session, team)
    boards = {b['id']: b.get('name') or '' for b in found.get('boards') or []}
    keep = lambda s: {'id': s['id'], 'name': s.get('name') or f"Sprint {s['id']}", 'state': s['state'],
                      'startDate': s.get('startDate') or '', 'endDate': s.get('endDate') or '',
                      'completeDate': s.get('completeDate') or '', 'boardId': s.get('boardId'),
                      'boardName': boards.get(s.get('boardId'), ''), 'teamIssues': s.get('issues', 0)}
    active = [keep(s) for s in found['sprints'] if s['state'] == 'active']
    previous = [keep(s) for s in found['sprints'] if s['state'] == 'closed' and s.get('issues', 0) > 0][:MAX_PREVIOUS]
    listing = {'sprints': active + previous, 'allocationSprints': [keep(s) for s in found['sprints']], 'warnings': list(found.get('warnings') or [])}
    with LOCK:
        SPRINTS[(person, team)] = (time.monotonic(), listing)
    return listing


def chosen(listing, wanted):
    """The sprint ids for the request's `sprint`: 'active' (every active sprint) or one listed sprint id."""
    if wanted in (None, '', 'active'):
        return [s['id'] for s in listing['sprints'] if s['state'] == 'active']
    if type(wanted) is int or (isinstance(wanted, str) and wanted.isdigit()):
        sprint_id = int(wanted)
        if any(s['id'] == sprint_id for s in listing['sprints']):
            return [sprint_id]
    raise JiraError("Choose the active sprint or one of this team's previous sprints.")


def bug_row(issue, sprint_ids, severity_id, chosen_ids):
    f = issue.get('fields') or {}
    status = f.get('status') or {}
    priority = f.get('priority') or {}
    names = []
    for field in sprint_ids:
        values = f.get(field)
        for value in values if isinstance(values, list) else [values] if values else []:
            sprint = normalize(value)
            if sprint and sprint['id'] in chosen_ids and sprint.get('name') and sprint['name'] not in names:
                names.append(sprint['name'])
    row = {'key': str(issue.get('key', '')), 'summary': str(f.get('summary') or ''),
           'status': _name(status), 'statusCategory': str((status.get('statusCategory') or {}).get('key', '')),
           'priority': _name(priority), 'assignee': str((f.get('assignee') or {}).get('displayName') or ''),
           'created': str(f.get('created') or '')[:10], 'sprints': names}
    if severity_id: row['severity'] = _text(f.get(severity_id))
    return row


def handle(session, body=None, connection=None):
    """POST /api/jira/sprint-bugs {team, sprint?: 'active' | sprint id, refresh?: bool}:
    {team, sprints, sprint, sprintIds, bugs, total, truncated, severity, warnings, success, message}."""
    body = body or {}
    team = canonical_team(body.get('team'))
    if team not in TEAMS:
        raise JiraError('Select a configured team first.')
    listing = team_sprint_list(session, team, fresh=body.get('refresh') is True)
    if body.get('allocationStage') is not None:
        from sprint_allocation import for_stage
        group = body.get('capacityGroup')
        if group is not None and (not isinstance(group, str) or not re.fullmatch(r'[0-9a-f]{32}', group)):
            raise JiraError('Invalid allocation request group.')
        return for_stage(session, team, str(body.get('basket', '')), body['allocationStage'], listing, connection,
                         None if body.get('refresh') is True else group)
    wanted = body.get('sprint', 'active')
    ids = chosen(listing, wanted)
    result = {'success': True, 'team': team, 'sprints': listing['sprints'], 'warnings': listing['warnings'],
              'sprint': 'active' if wanted in (None, '', 'active') else ids[0], 'sprintIds': ids,
              'bugs': [], 'total': 0, 'truncated': False, 'severity': False}
    import org_config
    team_label = org_config.format_team_name(team)
    if not ids:
        result['message'] = f'{team_label} has no active Jira sprint. Choose a previous sprint. Jira has not been changed.'
        return result
    info = session.get('info') or {}
    sprint_ids = sprint_fields(info)
    severity = find_field(info.get('fields'), SEVERITY_FIELD)
    severity_id = severity['id'] if severity else ''
    fields = ['summary', 'status', 'priority', 'assignee', 'created', *sprint_ids, *([severity_id] if severity_id else [])]
    page = session['client'].request('/search', {'jql': jql(team, ids) + ORDER, 'startAt': 0, 'maxResults': MAX_BUGS,
                                                 'fields': fields, 'validateQuery': False})
    issues = page.get('issues') if isinstance(page, dict) else None
    total = page.get('total') if isinstance(page, dict) else None
    if not isinstance(issues, list) or type(total) is not int or total < 0:
        raise JiraError('Invalid Jira search response.')
    bugs = [bug_row(i, sprint_ids, severity_id, set(ids)) for i in issues if isinstance(i, dict) and i.get('key')]
    names = ', '.join(s['name'] for s in listing['sprints'] if s['id'] in ids)
    result.update(bugs=bugs, total=total, truncated=total > len(bugs), severity=bool(severity_id),
                  message=f'{total} bug{"" if total == 1 else "s"} of {team_label} in {names}'
                          + (f'; the first {len(bugs)} are listed' if total > len(bugs) else '') + '. Jira has not been changed.')
    if body.get('includeAllocation') is True:
        from sprint_allocation import read
        try:
            result['allocation'] = read(session, team, str(body.get('basket', '')), [s for s in listing['sprints'] if s['id'] in ids], connection)
        except JiraError as error:
            result['allocationError'] = str(error)
    return result
