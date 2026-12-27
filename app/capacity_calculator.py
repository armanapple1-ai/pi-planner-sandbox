"""Read actual Team capacity; review coefficient writes and its Recalculation action."""
import math
import re
import secrets
import time

from jira_client import JiraError, ISSUE_KEY_RE
from resource_capacity import load, team_matches, field_values
from team_scope import TEAMS

COEFFICIENTS = {'tsr': 'BasketTsr', 'basketBug': 'BasketBug', 'bug': 'BugResource', 'buffer': 'BufferResource'}
HOURS = {'tsr': 'TSRCapacity', 'basketBug': 'BasketBugCapacity', 'bug': 'BugCapacity', 'buffer': 'BufferCapacity'}


def field_ids(session, labels):
    ids = {}
    for label in labels:
        matches = [f['id'] for f in session['info'].get('fields', []) if f.get('name', '').casefold() == label.casefold()
                   and re.fullmatch(r'customfield_\d+', f.get('id', '')) and (f.get('schema') or {}).get('type') == 'number']
        if len(matches) != 1:
            raise JiraError(f'Cannot uniquely map the numeric Jira field {label}. Reconnect to refresh Jira fields.')
        ids[label] = matches[0]
    return ids


def _optional_numeric_field(session, label):
    """Unique numeric customfield_<n> id for `label`, or '' when absent or ambiguous."""
    matches = [f['id'] for f in session['info'].get('fields', []) if str(f.get('name', '')).casefold() == label.casefold()
               and re.fullmatch(r'customfield_\d+', str(f.get('id', ''))) and (f.get('schema') or {}).get('type') == 'number']
    return matches[0] if len(matches) == 1 else ''


def _load_people(client, team_key, subtasks, plannable_id):
    """Read active Resource subtasks under `team_key` for editable Plannable values."""
    import jira_client
    if not isinstance(subtasks, list) or not 0 < len(subtasks) <= 500 or not plannable_id:
        return []
    keys = [str(s.get('key') or '').upper() for s in subtasks
            if isinstance(s, dict) and re.fullmatch(ISSUE_KEY_RE, str(s.get('key') or ''), re.ASCII)]
    if not keys:
        return []
    try:
        fetched = jira_client.bulk_issues(client, keys, ['parent', 'issuetype', 'status', 'assignee', plannable_id], fresh=True)
    except JiraError:
        return []
    people = []
    for rk in keys:
        sf = (fetched.get(rk) or {}).get('fields') or {}
        if ((sf.get('parent') or {}).get('key') != team_key
                or str((sf.get('issuetype') or {}).get('name') or '').strip().casefold() != 'resource'):
            continue
        if str((sf.get('status') or {}).get('name') or '').strip().casefold() == 'archived':
            continue
        raw = sf.get(plannable_id)
        if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw) or not 0 <= raw <= 1:
            continue
        person = sf.get('assignee') or {}
        name = str(person.get('displayName') or person.get('name') or rk)
        people.append({'resourceKey': rk, 'name': name, 'plannable': raw})
    return people


def load_capacity(session, body, connection):
    """Fresh, account-scoped read; never infer Capacity from TSR using a draft coefficient."""
    from jira_routes import resource_fields
    team, basket = body.get('team'), str(body.get('basket', ''))
    if team not in TEAMS or not re.fullmatch(r'\d+', basket):
        raise JiraError('Select a valid planner team and basket.')
    with connection() as c:
        key = load(c, basket)['resourceKeys'].get(team, '')
    if not re.fullmatch(ISSUE_KEY_RE, key):
        raise JiraError('Refresh team resources or choose its Team issue in Settings first.')
    ids = field_ids(session, ['Capacity', *COEFFICIENTS.values(), *HOURS.values()])
    fields = read_target(session['client'], key, team, basket, resource_fields(connection, session), ids, extra_fields=('subtasks',))

    def numeric(label, optional=False):
        value = fields.get(ids[label])
        if value is None and optional:
            return None
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            raise JiraError(f'{key}: Jira {label} is missing or invalid. Check the Team issue in Jira.')
        return value

    result = {'key': key, 'team': team, 'basket': basket, 'total': numeric('Capacity'),
              'coefs': {name: numeric(label) for name, label in COEFFICIENTS.items()},
              'hours': {name: numeric(label, optional=True) for name, label in HOURS.items()}}
    plannable_id = _optional_numeric_field(session, 'Plannable')
    people = _load_people(session['client'], key, fields.get('subtasks'), plannable_id) if plannable_id else []
    if people:
        result['people'] = people
    return result


def coefficients(raw):
    if not isinstance(raw, dict) or set(raw) != set(COEFFICIENTS):
        raise JiraError('Enter all four capacity coefficients.')
    if any(isinstance(v, bool) or not isinstance(v, (float, int)) or not math.isfinite(v) or not 0 <= v <= 1 for v in raw.values()):
        raise JiraError('Each coefficient must be between 0 and 1.')
    if abs(sum(raw.values()) - 1) >= 0.0005:
        raise JiraError('Balance the coefficients to 1 before applying to Jira.')
    return dict(raw)


def _validate_resources(raw):
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 100:
        raise JiraError('Invalid Resource Plannable entry.')
    seen, out = set(), []
    for entry in raw:
        if not isinstance(entry, dict):
            raise JiraError('Invalid Resource Plannable entry.')
        rkey = entry.get('key')
        if not isinstance(rkey, str) or not re.fullmatch(ISSUE_KEY_RE, rkey.strip(), re.ASCII):
            raise JiraError('Invalid Resource Plannable entry.')
        rkey = rkey.strip().upper()
        if rkey in seen:
            raise JiraError('Invalid Resource Plannable entry.')
        seen.add(rkey)
        val = entry.get('plannable')
        if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val) or not 0 <= val <= 1:
            raise JiraError("Each person's Plannable must be between 0 and 1.")
        out.append({'key': rkey, 'plannable': val})
    return out


def _read_resource(client, rkey, team_key, plannable_id):
    issue = client.request(f'/issue/{rkey}?fields=parent,issuetype,status,assignee,{plannable_id}')
    fields = (issue or {}).get('fields') or {}
    if (fields.get('parent') or {}).get('key') != team_key:
        raise JiraError(f'{rkey} is not a Resource subtask of {team_key}.')
    if str((fields.get('issuetype') or {}).get('name') or '').strip().casefold() != 'resource':
        raise JiraError(f'{rkey} is not a Jira Resource subtask.')
    if str((fields.get('status') or {}).get('name') or '').strip().casefold() == 'archived':
        raise JiraError(f'{rkey} is archived in Jira.')
    person = fields.get('assignee') or {}
    name = str(person.get('displayName') or person.get('name') or rkey)
    return fields.get(plannable_id), name


def read_target(client, key, team, basket, scope, ids, extra_fields=()):
    names = list(dict.fromkeys(['summary', 'issuetype', *scope['teams'], *scope['baskets'], *ids.values(), *extra_fields]))
    issue = client.request(f'/issue/{key}?fields=' + ','.join(names))
    fields = issue.get('fields') or {}
    if str((fields.get('issuetype') or {}).get('name', '')).casefold() != 'team':
        raise JiraError('The capacity target must be a Jira Team issue.')
    if not team_matches(team, fields, scope) or not any(re.match(r'^' + re.escape(basket) + r'(?:\s*\(|$)', v) for v in field_values(fields, scope['baskets'])):
        raise JiraError('The Jira Team issue does not match the selected team and basket.')
    return fields


def transition(client, key):
    found = [t for t in client.request(f'/issue/{key}/transitions').get('transitions', [])
             if str(t.get('name', '')).strip().casefold() == 'recalculation' and re.fullmatch(r'\d+', str(t.get('id', '')))]
    if len(found) != 1:
        raise JiraError('One available Recalculation transition is required. Check Jira workflow and transition permissions.')
    return str(found[0]['id'])


def handle(path, session, body, connection):
    from jira_routes import resource_fields
    if path.endswith('/load'):
        return load_capacity(session, body, connection)
    client = session['client']
    if path.endswith('/review'):
        session.pop('capacityReview', None)
        team, basket = body.get('team'), str(body.get('basket', ''))
        if team not in TEAMS or not re.fullmatch(r'\d+', basket):
            raise JiraError('Select a valid planner team and basket.')
        proposed = coefficients(body.get('coefs'))
        proposed_resources = _validate_resources(body.get('resources'))
        with connection() as c:
            key = load(c, basket)['resourceKeys'].get(team, '')
        if not re.fullmatch(ISSUE_KEY_RE, key):
            raise JiraError('Refresh team resources or choose its Team issue in Settings first.')
        ids = field_ids(session, COEFFICIENTS.values())
        scope = resource_fields(connection, session)
        extra = ('subtasks',) if proposed_resources else ()
        fields = read_target(client, key, team, basket, scope, ids, extra_fields=extra)
        editable = client.request(f'/issue/{key}/editmeta').get('fields', {})
        if any(i not in editable for i in ids.values()):
            raise JiraError('All four coefficients must be editable on this Team issue in Jira.')
        transition(client, key)
        resource_field, resource_before, resource_updates, resource_changes = '', {}, {}, []
        if proposed_resources:
            resource_field = field_ids(session, ['Plannable'])['Plannable']
            child_keys = {str(s.get('key') or '').upper() for s in (fields.get('subtasks') or []) if isinstance(s, dict)}
            for entry in proposed_resources:
                rkey, val = entry['key'], entry['plannable']
                if rkey not in child_keys:
                    raise JiraError(f'{rkey} is not a Resource subtask of {key}.')
                before_val, name = _read_resource(client, rkey, key, resource_field)
                r_editable = client.request(f'/issue/{rkey}/editmeta').get('fields', {})
                if resource_field not in r_editable:
                    raise JiraError(f'Plannable must be editable on {rkey} in Jira.')
                resource_before[rkey] = before_val
                resource_updates[rkey] = val
                resource_changes.append({'key': rkey, 'name': name, 'field': 'Plannable', 'before': before_val, 'after': val})
        before = {i: fields.get(i) for i in ids.values()}
        updates = {ids[label]: proposed[name] for name, label in COEFFICIENTS.items()}
        token = secrets.token_urlsafe(24)
        review_state = dict(token=token, at=time.monotonic(), key=key, team=team, basket=basket,
                            scope=scope, ids=ids, before=before, updates=updates)
        if resource_updates:
            review_state.update(resourceField=resource_field, resourceBefore=resource_before, resourceUpdates=resource_updates)
        session['capacityReview'] = review_state
        reply = {'token': token, 'key': key, 'changes': [{'field': label, 'before': before[ids[label]], 'after': proposed[name]}
                                                         for name, label in COEFFICIENTS.items()]}
        if resource_changes:
            reply['resourceChanges'] = resource_changes
        return reply
    review = session.pop('capacityReview', None)
    if not review or body.get('token') != review['token'] or time.monotonic() - review['at'] > 300:
        raise JiraError('Review the calculator changes again before applying.', code='CAPACITY_REVIEW_REQUIRED', status=409)
    key = review['key']
    fields = read_target(client, key, review['team'], review['basket'], review['scope'], review['ids'])
    if any(fields.get(i) != value for i, value in review['before'].items()):
        raise JiraError('Jira coefficients changed since review. Review again.', code='CAPACITY_CONFLICT', status=409)
    resource_updates = review.get('resourceUpdates') or {}
    resource_before = review.get('resourceBefore') or {}
    resource_field = review.get('resourceField') or ''
    if resource_updates:
        for rkey in resource_updates:
            current_val, _ = _read_resource(client, rkey, key, resource_field)
            if current_val != resource_before.get(rkey):
                raise JiraError(f'Jira Plannable changed on {rkey} since review. Review again.', code='CAPACITY_CONFLICT', status=409)
    action = transition(client, key)
    # No write retries: a failed response may have reached Jira already.
    saved_resources = []
    for rkey, val in resource_updates.items():
        try:
            client.request(f'/issue/{rkey}', {'fields': {resource_field: val}}, method='PUT')
            saved_resources.append(rkey)
        except JiraError as error:
            prefix = f'Saved Plannable on {", ".join(saved_resources)}, then ' if saved_resources else ''
            return {'success': False, **({'partial': True} if saved_resources else {}),
                    'message': f'{prefix}{rkey}: Plannable save was not confirmed; Team coefficients and Recalculation were not sent. Check Jira before retrying. {error}'}
    try:
        client.request(f'/issue/{key}', {'fields': review['updates']}, method='PUT')
    except JiraError as error:
        res_note = f'Plannable saved on {", ".join(saved_resources)}, but ' if saved_resources else ''
        return {'success': False, **({'partial': True} if saved_resources else {}),
                'message': f'{key}: {res_note}coefficient save was not confirmed; Recalculation was not sent. Check Jira before retrying. {error}'}
    try:
        client.request(f'/issue/{key}/transitions', {'transition': {'id': action}}, method='POST')
    except JiraError as error:
        return {'success': False, 'partial': True, 'message': f'{key}: coefficients saved, but Recalculation was not confirmed. Check Jira and run Recalculation there before retrying. {error}'}
    try:
        fresh = read_target(client, key, review['team'], review['basket'], review['scope'], review['ids'])
        if any(fresh.get(i) != value for i, value in review['updates'].items()):
            raise JiraError('Jira returned different coefficients.')
        for rkey, val in resource_updates.items():
            fresh_val, _ = _read_resource(client, rkey, key, resource_field)
            if isinstance(fresh_val, bool) or not isinstance(fresh_val, (int, float)) or abs(float(fresh_val) - float(val)) > 1e-6:
                raise JiraError(f'Jira returned different Plannable on {rkey}.')
    except JiraError as error:
        return {'success': False, 'partial': True, 'message': f'{key}: save and Recalculation accepted, but verification failed. Check Jira. {error}'}
    res_msg = f' and Plannable on {len(saved_resources)} {"resource" if len(saved_resources) == 1 else "resources"}' if saved_resources else ''
    return {'success': True, 'message': f'{key}: coefficients{res_msg} saved and Recalculation accepted by Jira. Use Reload from Jira for updated calculator hours; refresh Jira resources to update Planning capacity.'}
