"""Read dated transitions of the mapped Jira Basket field for the selected team."""
import re

from jira_client import JiraError, TEAM_MAP, display_text, link_relations, resolve_parent, values
from team_scope import TEAMS, canonical_team, team_filter


def basket_member(value, basket):
    text = display_text(value).translate(str.maketrans('۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩', '01234567890123456789'))
    return bool(re.search(r'(?:^|[,;\[])\s*' + re.escape(basket) + r'(?=\s|$|[,;\]])', text))


def read_log(issue, client, warnings):
    key = issue['key']
    log = issue.get('changelog') or {}
    rows = log.get('histories') or []
    total = log.get('total', len(rows))
    if 'histories' in log and len(rows) == total:
        return rows, True
    # Some Jira versions truncate the search expansion. Read from offset zero since
    # expanded histories can be either the oldest or the newest entries.
    found = {}
    start = 0
    try:
        while True:
            page = client.request(f'/issue/{key}/changelog?startAt={start}&maxResults=100')
            batch = page.get('values', page.get('histories', []))
            if not batch or page.get('startAt', start) != start:
                break
            for history in batch:
                found[history['id']] = history
            start += len(batch)
            if start != len(found):
                break
            if page.get('isLast') or start == page.get('total'):
                return list(found.values()), True
    except JiraError as error:
        if error.status in (401,403,429) or error.retryable:
            raise
    except KeyError:
        pass
    warnings.append(f'{key}: Jira did not supply a complete change history. Some visits may be missing.')
    for history in rows:
        found[history.get('id',str(history))] = history
    return list(found.values()), False


def basket_events(issue, histories, complete, field_id, field_name, basket):
    edits = []
    for history in histories:
        for item in history.get('items', []):
            matches = item['fieldId'] == field_id if item.get('fieldId') else item.get('field','').casefold() == field_name.casefold()
            if matches:
                before = basket_member(item.get('fromString') or item.get('from'), basket)
                after = basket_member(item.get('toString') or item.get('to'), basket)
                edits.append((history.get('created',''), before, after))
    edits.sort()
    rows = [{'date':date,'action':'Entered' if after else 'Exited'} for date,before,after in edits if before != after]
    initial = edits[0][1] if edits else basket_member(issue['fields'].get(field_id), basket)
    if complete and initial:
        rows.insert(0, {'date':issue['fields'].get('created',''),'action':'Entered'})
    return rows


def handle(session, body, connection):
    from jira_routes import read_config
    team = canonical_team(body.get('team'))
    basket = str(body.get('basket') or '')
    if team not in TEAMS or not re.fullmatch(r'\d+', basket):
        raise JiraError('Select a configured team and a numeric basket for History.')
    mapping, rules = read_config(session, connection)
    field_id = mapping.get('Basket')
    if not field_id or not mapping.get('Related Teams'):
        raise JiraError('Map Basket and Related Teams in Settings before opening History.')
    field_name = next((f['name'] for f in session['info'].get('fields', []) if f['id'] == field_id), 'Basket')
    jql = f'issuetype = Story AND {team_filter(team)}'
    fields = sorted((set(mapping.values()) - {'', None, '__parent_links__'}) |
                    {'created','summary','issuetype','status','issuelinks','labels','assignee','priority'})
    issues = session['client'].search_all(jql, fields, page_size=50, expand=['changelog'])
    records, seen, warnings = [], set(), []
    for issue in issues:
        f = issue.get('fields') or {}
        key = issue.get('key', '')
        if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+', key) or key in seen:
            continue
        teams = {TEAM_MAP[v.casefold()] for v in values(f.get(mapping['Related Teams'])) if v.casefold() in TEAM_MAP}
        if (f.get('issuetype') or {}).get('name', '').casefold() != 'story' or team not in teams:
            continue
        histories, complete = read_log(issue, session['client'], warnings)
        events = basket_events(issue, histories, complete, field_id, field_name, basket)
        if not events and not basket_member(f.get(field_id), basket):
            continue
        parent, summary = '', ''
        try:
            parent, summary, _ = resolve_parent(f, mapping.get('Parent'))
        except JiraError as error:
            warnings.append(f'{key}: {error}')
        row = {name: display_text(f.get(fid)) for name, fid in mapping.items() if fid != '__parent_links__'}
        row.update({'Issue Key': key, 'Issue Type': 'Story', 'Summary': f.get('summary', ''),
                    'Team': team, 'Teams': sorted(teams), 'Change': parent, 'Change Summary': summary,
                    'Status': (f.get('status') or {}).get('name', ''), 'Labels': f.get('labels') or [],
                    'Assignee': (f.get('assignee') or {}).get('displayName', ''),
                    'basketEvents': events, 'Basket Label': display_text(f.get(mapping.get('Basket', ''))),
                    **link_relations(f, rules)})
        # This is a read-only snapshot: stale/mismatched stage values must not hide departed Stories.
        records.append(row)
        seen.add(key)
    records.sort(key=lambda row: row['Issue Key'])
    from jira_visibility import remember_visible
    remember_visible(session, seen)
    return {'success': True, 'team': team, 'basket': basket, 'field': field_name,
            'stories': records, 'warnings': warnings}
