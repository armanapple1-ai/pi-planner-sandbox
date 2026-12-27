"""Read-only sprint allocation by issue type, separate from TSR story budgets."""
import time
import math
import json
import re
from capacity_calculator import read_target
from jira_client import JiraError
from resource_capacity import CATALOG, basket_work_days, load, team_stage_days
from team_scope import team_filter

MAX_ISSUES = 5000

def number(value):
    if isinstance(value, bool) or value is None or str(value).strip() == '':
        return None
    try:
        value = float(value)
    except (ValueError, TypeError):
        return None
    return value if math.isfinite(value) and value >= 0 else None

def field_id(info, label):
    mapped = (info.get('mapping') or {}).get(label)
    if mapped:
        return mapped
    matches = [f['id'] for f in info.get('fields', []) if f.get('name', '').casefold() == label.casefold()]
    return matches[0] if len(matches) == 1 else None

def buffer_worklogs(session, team, basket, tasks, connection):
    """Task is the sprint buffer. Sum members' own logs, never aggregate timespent or Dev Time."""
    from sprint_view import resource_people
    from assignee_report import person, same_person
    with connection() as c:
        people = resource_people(c, team, basket, session)
    if not people:
        raise JiraError('Refresh team resources to identify whose buffer worklogs to count.')
    members = [{'ids': [str(p['id']).casefold()]} for p in people]
    client, deadline = session['client'], time.monotonic() + 60
    pending, visited, logs_seen, hours = list(tasks), set(), set(), 0
    while pending:
        if time.monotonic() > deadline or len(visited) >= MAX_ISSUES:
            raise JiraError('Buffer worklog read limit reached; allocation is unknown.')
        issue = pending.pop(0)
        key = str(issue.get('key') or '')
        if key in visited:
            continue
        if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+', key):
            raise JiraError('Jira returned an invalid buffer issue key.')
        visited.add(key)
        fields = issue.get('fields') or {}
        if not isinstance(fields.get('subtasks'), list):
            full = client.request(f'/issue/{key}?fields=subtasks,worklog,updated')
            fields = full.get('fields') or {}
        if not isinstance(fields.get('subtasks'), list):
            raise JiraError('Jira did not return the buffer subtask list.')
        pending.extend(fields['subtasks'])
        embedded = fields.get('worklog') or {}
        total, logs = embedded.get('total'), embedded.get('worklogs')
        if not (type(total) is int and total >= 0 and isinstance(logs, list) and len(logs) >= total):
            logs, start = [], 0
            while True:
                if time.monotonic() > deadline or start >= 10000:
                    raise JiraError('Buffer worklog read limit reached; allocation is unknown.')
                page = client.request(f'/issue/{key}/worklog?startAt={start}&maxResults=1000')
                batch, total = page.get('worklogs'), page.get('total')
                if not isinstance(batch, list) or type(total) is not int or total < 0:
                    raise JiraError('Jira returned invalid buffer worklogs.')
                logs.extend(batch); start += len(batch)
                if start >= total:
                    break
                if not batch:
                    raise JiraError('Jira returned incomplete buffer worklogs.')
        for log in logs:
            if not isinstance(log, dict):
                raise JiraError('Jira returned an invalid buffer worklog.')
            marker = (key, str(log.get('id') or json.dumps(log, sort_keys=True)))
            if marker in logs_seen:
                continue
            logs_seen.add(marker)
            author = person(log.get('author'))
            if not any(same_person(member, author) for member in members):
                continue
            seconds = number(log.get('timeSpentSeconds'))
            if seconds is None:
                raise JiraError('Jira returned invalid buffer logged time.')
            hours += seconds / 3600
    return hours, visited


def capacity_values(session, connection, team, basket, key, fields, group):
    from jira_routes import resource_fields
    scope = resource_fields(connection, session)
    # Access is serialized by the Jira session lock. Only cards from one Open all
    # action share this read. Individual cards and explicit retries always read Jira.
    if group is None:
        return read_target(session['client'], key, team, basket, scope, fields)
    signature = (group, team, basket, key, tuple(sorted(fields.items())),
                 tuple(scope.get('teams', [])), tuple(scope.get('baskets', [])))
    cache = session.setdefault('allocationCapacityReads', {})
    now = time.monotonic()
    if signature in cache and now - cache[signature][0] < 300:
        return cache[signature][1]
    values = read_target(session['client'], key, team, basket, scope, fields)
    if len(cache) >= 16:
        del cache[min(cache, key=lambda item: cache[item][0])]
    cache[signature] = (now, values)
    return values


def read(session, team, basket, sprints, connection, capacity_group=None):
    info = dict(session.get('info') or {})
    if connection:
        with connection() as c:
            saved = c.execute('SELECT value FROM metadata WHERE key=?', ('jira_config',)).fetchone()
        mapping = (json.loads(saved['value']) if saved else {}).get('mapping') or {}
        info['mapping'] = {**info.get('mapping', {}), **{k:v for k,v in mapping.items() if v}}
    import org_config
    team_label = org_config.format_team_name(team)
    group = next((r['Type'] for r in CATALOG if r.get('Related Teams') == team_label), 'Dev').casefold()
    effort = 'Test Time' if group in ('test', 'functional test') else 'Analysis Time' if group == 'analysis' else 'Dev Time'
    effort_id = field_id(info, effort)
    result = dict(effortField=effort, groups=[], missing=0, total=0, counted=0, truncated=False,
                  capacity=None, basketCapacity=None, reserves={}, warnings=[])
    ids = [s['id'] for s in sprints]
    if not ids:
        return result
    # Exact calendar boundaries only: Jira sprint names and ids never become Dev Stages.
    try:
        with connection() as c:
            config = load(c, basket)
        labels = ['Capacity', 'TSRCapacity', 'BasketBugCapacity', 'BugCapacity', 'BufferCapacity']
        fields = {label: field_id(info, label) for label in labels}
        fields = {label: fid for label, fid in fields.items() if fid}
        if 'Capacity' not in fields:
            raise JiraError('The Jira Capacity field is unavailable.')
        key = config['resourceKeys'].get(team, '')
        if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+', key):
            raise JiraError('Refresh team resources or select its Team issue first.')
        values = capacity_values(session, connection, team, basket, key, fields, capacity_group)
        result['basketCapacity'] = number(values.get(fields['Capacity']))
        if result['basketCapacity'] is None:
            result['warnings'].append('The Team issue has no valid total Capacity value.')
        schedule = config.get('schedule') or []
        matches = [[i for i, stage in enumerate(schedule)
                    if stage.get('gregorianStart') == str(s.get('startDate', ''))[:10]
                    and stage.get('gregorianEnd') == str(s.get('endDate', ''))[:10]] for s in sprints]
        indexes = [m[0] for m in matches if len(m) == 1]
        days = team_stage_days(config, team)
        denominator = number(basket_work_days(config, team, basket))
        if len(indexes) == len(sprints) and denominator and all(i < len(days) and number(days[i]) is not None for i in indexes):
            ratio = sum(number(days[i]) for i in set(indexes)) / denominator
            total = result['basketCapacity']
            result['capacity'] = total * ratio if total is not None else None
            result['reserves'] = {label: number(values.get(fid)) * ratio for label, fid in fields.items()
                                  if label != 'Capacity' and number(values.get(fid)) is not None}
        else:
            result['warnings'].append('Sprint capacity unknown: Jira dates do not exactly match the configured basket schedule.')
    except (JiraError, ValueError, KeyError) as error:
        result['warnings'].append('Total capacity unavailable: ' + str(error))
    if not effort_id:
        result['warnings'].append(effort + ' is not uniquely mapped; issue estimates are unknown.')
    groups, seen, start, expected, records = {}, set(), 0, None, []
    while start < MAX_ISSUES:
        page = session['client'].request('/search', {'jql': team_filter(team) + ' AND sprint in (' + ', '.join(str(int(i)) for i in ids) + ') ORDER BY key ASC',
            'startAt': start, 'maxResults': min(500, MAX_ISSUES-start),
            'fields': ['issuetype', 'status', 'subtasks', 'worklog', 'updated', *([effort_id] if effort_id else [])], 'validateQuery': False})
        issues = page.get('issues') if isinstance(page, dict) else None
        expected = page.get('total') if isinstance(page, dict) else None
        if not isinstance(issues, list) or type(expected) is not int or expected < 0:
            raise JiraError('Invalid Jira allocation response.')
        added = 0
        for issue in issues:
            key = issue.get('key')
            if not key or key in seen:
                continue
            seen.add(key); added += 1
            records.append(issue)
        start += len(issues)
        if start >= expected:
            break
        if not issues or not added:
            result['truncated'] = True
            break
    tasks = [i for i in records if str(((i.get('fields') or {}).get('issuetype') or {}).get('name', '')).casefold() in ('task', 'buffer')]
    child_keys = {str(child.get('key')) for task in tasks for child in ((task.get('fields') or {}).get('subtasks') or [])}
    if tasks:
        row = dict(type='Buffer', hours=0, missing=0, count=len(tasks), source='worklogs')
        groups['Buffer'] = row
        try:
            row['hours'], visited = buffer_worklogs(session, team, basket, tasks, connection)
            child_keys.update(visited - {i['key'] for i in tasks})
        except JiraError as error:
            row['missing'] = len(tasks)
            row['unknown'] = True
            result['warnings'].append('Buffer logged time unavailable: ' + str(error))
    for issue in records:
        f = issue.get('fields') or {}
        kind = str((f.get('issuetype') or {}).get('name') or 'Other')
        if kind.casefold() in ('task', 'buffer') or issue['key'] in child_keys:
            continue
        if str((f.get('status') or {}).get('name', '')).casefold() in ('cancelled', 'canceled'):
            continue
        row = groups.setdefault(kind, dict(type=kind, hours=0, missing=0, count=0))
        value = number(f.get(effort_id)) if effort_id else None
        row['count'] += 1
        row['missing'] += value is None
        row['hours'] += value or 0
    result.update(groups=sorted(groups.values(), key=lambda g: g['type'].casefold()),
                  total=sum(g['hours'] for g in groups.values()), missing=sum(g['missing'] for g in groups.values()),
                  counted=sum(g['count'] for g in groups.values()), truncated=result['truncated'] or start < (expected or 0))
    return result


def for_stage(session, team, basket, stage, listing, connection, capacity_group=None):
    """A capacity card selects a calendar interval; names never match Jira sprints."""
    if not re.fullmatch(r'\d+', basket) or not isinstance(stage, str):
        raise JiraError('Select a valid basket and sprint capacity card.')
    with connection() as c:
        config = load(c, basket)
    periods = [s for s in config.get('schedule', []) if s.get('stage') == stage]
    if len(periods) != 1:
        raise JiraError('No unique calendar interval is configured for this capacity card.')
    period = periods[0]
    start, end = period.get('gregorianStart'), period.get('gregorianEnd')
    if not start or not end:
        raise JiraError('This capacity card needs configured calendar dates.')
    matched = {s['id']: s for s in listing.get('allocationSprints', listing['sprints'])
               if str(s.get('startDate', ''))[:10] == start and str(s.get('endDate', ''))[:10] == end}
    result = dict(success=True, team=team, basket=basket, stage=stage,
                  sprints=list(matched.values()), sprintIds=list(matched))
    if not matched:
        return {**result, 'allocationError': 'No Jira sprint matches this box’s configured dates. Allocation is unknown.'}
    return {**result, 'allocation': read(session, team, basket, list(matched.values()), connection, capacity_group)}
