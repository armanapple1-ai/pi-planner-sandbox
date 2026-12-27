"""Read-only Jira Sprint membership for Sprint Planning; no local draft or shared data writes."""
import json
import re
from datetime import datetime, timezone
from jira_client import JiraError
from sprint_allocation import field_id, number
from team_scope import TEAMS, canonical_team, team_filter
from team_sprints import normalize, sprint_fields
from sprint_bugs import team_sprint_list, _text


def read_rows(session, team, sprint_id, connection):
    info = dict(session.get('info') or {})
    if connection:
        with connection() as c:
            saved = c.execute('SELECT value FROM metadata WHERE key=?', ('jira_config',)).fetchone()
        mapping = (json.loads(saved['value']) if saved else {}).get('mapping') or {}
        info['mapping'] = {**info.get('mapping', {}), **{k: v for k, v in mapping.items() if v}}
    fields = sprint_fields(info)
    if not fields:
        raise JiraError('Jira has no Sprint field.', code='NO_SPRINT_FIELD')
    dev = field_id(info, 'Dev Time')
    if not dev:
        raise JiraError('Map a unique Dev Time field in Settings before reading sprint planned effort.')
    extra = {label: field_id(info, label) for label in ('Dev Stage', 'Business Service')}
    requested = ['summary', 'issuetype', 'status', 'assignee', 'labels', *fields, dev,
                 *[fid for fid in extra.values() if fid]]
    jql = team_filter(team) + f' AND sprint = {sprint_id} AND issuetype in (Story, Bug)'
    issues = session['client'].search_all(jql, requested)
    rows, seen = [], set()
    for issue in issues:
        key, f = issue.get('key'), issue.get('fields') or {}
        if not key or key in seen:
            continue
        seen.add(key)
        kind = str((f.get('issuetype') or {}).get('name') or '')
        if kind.casefold() not in ('story', 'bug'):
            continue
        memberships = {s['id'] for fid in fields for value in
                       (f.get(fid) if isinstance(f.get(fid), list) else [f.get(fid)])
                       if (s := normalize(value))}
        if sprint_id not in memberships:
            continue
        assignee = f.get('assignee') or {}
        status = f.get('status') or {}
        hours = number(f.get(dev))
        defaulted = kind.casefold() == 'bug' and hours is None
        rows.append({'Issue Key': str(key), 'Issue Type': kind, 'Summary': str(f.get('summary') or ''),
                     'Team': team, 'Assignee ID': str(assignee.get('name') or assignee.get('accountId') or assignee.get('key') or ''),
                     'Assignee': str(assignee.get('displayName') or assignee.get('name') or ''),
                     'Status': str(status.get('name') or ''), 'Labels': f.get('labels') or [],
                     'Dev Time': hours, 'Planned Hours': 4 if defaulted else hours,
                     'Bug Default Estimate': defaulted, 'Sprint IDs': sorted(memberships),
                     **{label: _text(f.get(fid)) for label, fid in extra.items() if fid}})
    return rows


def handle(session, body=None, connection=None):
    body = body or {}
    team = canonical_team(body.get('team'))
    if team not in TEAMS:
        raise JiraError('Select a configured team first.')
    listing = team_sprint_list(session, team, fresh=body.get('refresh') is True)
    sprints = listing.get('allocationSprints', listing.get('sprints', []))
    wanted = body.get('sprint')
    if wanted is not None and (isinstance(wanted, bool) or not re.fullmatch(r'[1-9]\d*', str(wanted))):
        raise JiraError('Select a Jira sprint from the list.')
    selected = next((s for s in sprints if str(s['id']) == str(wanted)), None) if wanted is not None else next(iter(sprints), None)
    if wanted is not None and not selected:
        raise JiraError('This sprint is not in the selected team’s Jira sprint list. Reload the list.')
    rows = read_rows(session, team, selected['id'], connection) if selected else []
    return {'success': True, 'team': team, 'sprints': sprints, 'selectedSprint': selected,
            'issues': rows, 'warnings': listing.get('warnings') or [],
            'fetchedAt': datetime.now(timezone.utc).isoformat(),
            'message': 'Jira Sprint membership and estimates read. Jira has not been changed.'}
