"""Account-owned, resumable Epic cleanup. Create both Changes before moving direct children."""
import copy
import hashlib
import json
import re
import secrets
import threading
import time
from uuid import uuid4
from batch_create import CHANGE, CHANGE_FIELDS, DEFAULTS, cmdb_objects, create_issue, describe_screen, option_label, reason, screen_fields, _value, now
from jira_client import JiraError, bulk_issues
from mover import children, clean_key, move, read_change
from private_drafts import account

RUNNING = set()
LOCK = threading.Lock()
MAX_STORIES = 100
ASSETS_WORDS = ('insight', 'rlabs', 'cmdb', 'assets')
# The future (آتی) Change leaves the basket: after it is created and verified, its Basket-tab fields are set
# on Jira's edit screen. None clears the field. No comment is added.
FUTURE_BASKET_FIELDS = (('BasketCandidate', None), ('BasketReason', 'خروج تغییر محدوده'),
                        ('BasketDescription', 'خروج به علت Convert To Epic'), ('Scope Change', 'کلی'))


def owner(session):
    return account((session.get('info') or {}).get('username'))


def partition(rows, basket):
    groups = {'basket': [], 'future': [], 'other': []}
    for row in rows:
        if row.get('error') or str(row.get('type', '')).casefold() != 'story':
            groups['other'].append(row)
        elif str(row.get('status', '')).strip().casefold() in ('cancelled', 'canceled'):
            groups['basket'].append(row)
        elif row.get('basket') == basket:
            groups['basket'].append(row)
        elif not row.get('basket'):
            groups['future'].append(row)
        else:
            groups['other'].append(row)
    return groups


def _row_snapshot(row):
    return (
        str(row.get('type') or '').strip().casefold(),
        str(row.get('status') or '').strip().casefold(),
        str(row.get('basket') or '').strip(),
    )


def apply_assignments(record, assignments):
    """Validate and apply optional manual group overrides before persisting the cleanup job."""
    if assignments is None or assignments == {}:
        return record
    if not isinstance(assignments, dict):
        raise JiraError('Story assignments must be an object mapping issue keys to basket, future, or other.')
    valid = {'basket', 'future', 'other'}
    groups = {g['id']: g for g in record['groups']}
    entries = []
    by_key = {}
    for dest in ('basket', 'future'):
        for row in groups[dest]['rows']:
            key = str(row.get('key') or '').strip().upper()
            entries.append((key, dest, row))
            by_key[key] = row
    for row in record['untouched']:
        key = str(row.get('key') or '').strip().upper()
        entries.append((key, 'other', row))
        by_key[key] = row
    normalized = {}
    for raw_key, dest in assignments.items():
        key = str(raw_key).strip().upper()
        if not isinstance(dest, str) or dest not in valid:
            raise JiraError(f'Invalid cleanup destination for {key or "issue"}. Choose basket, future, or other.')
        row = by_key.get(key)
        if row is None:
            raise JiraError(f'{key or "Issue"} is not a direct child in this cleanup preview.')
        if row.get('error'):
            raise JiraError(f'{key} is not readable in Jira and cannot be reassigned.')
        if str(row.get('type', '')).casefold() != 'story':
            raise JiraError(f'Only Stories can be moved between cleanup groups; {key} is not a Story.')
        if key in normalized and normalized[key] != dest:
            raise JiraError(f'Conflicting cleanup destinations were provided for {key}.')
        normalized[key] = dest
    buckets = {'basket': [], 'future': [], 'other': []}
    for key, default_dest, row in entries:
        dest = normalized.get(key, default_dest)
        if dest == 'other':
            buckets['other'].append({k: v for k, v in row.items() if k not in ('state', 'message')})
        else:
            buckets[dest].append({**row, 'state': 'pending', 'message': ''})
    moving_count = len(buckets['basket']) + len(buckets['future'])
    if moving_count < 1:
        raise JiraError('At least one direct child Story must remain in the Basket or Future Change.')
    if moving_count > MAX_STORIES:
        raise JiraError(f'Epic cleaner supports up to {MAX_STORIES} Stories per cleanup.')
    groups['basket']['rows'] = buckets['basket']
    groups['future']['rows'] = buckets['future']
    record['untouched'] = buckets['other']
    return record


def stored(connection, actor, epic=None, basket=None, job_id=None):
    with connection() as c:
        row = c.execute('SELECT owner,data FROM epic_cleanup_jobs WHERE id=?' if job_id else
                        'SELECT owner,data FROM epic_cleanup_jobs WHERE epic=? AND basket=?',
                        (job_id,) if job_id else (epic, basket)).fetchone()
    if not row:
        return None
    if row[0] != actor:
        raise JiraError('This Epic/basket has a cleanup tracked by another Jira account. Ask that person to finish it before starting another.', status=409)
    return json.loads(row[1])


def save(connection, record):
    record['updatedAt'] = now()
    with connection() as c:
        c.execute('UPDATE epic_cleanup_jobs SET updated_at=?,data=? WHERE id=? AND owner=?',
                  (record['updatedAt'], json.dumps(record), record['id'], record['owner']))


def _same(a, b):
    """Persian option labels compared without spacing, hyphen, ZWNJ or Arabic/Persian letter-form differences."""
    def norm(v):
        v = str(v or '').replace('ي', 'ی').replace('ى', 'ی').replace('ك', 'ک').casefold()
        return re.sub(r'[\s\u200c\u200e\u200f_\-\u2013\u2014]+', '', v)
    return norm(a) == norm(b)


def set_future_basket(client, key):
    """Set the future Change's Basket fields through its edit screen; raise without writing if any cannot be set."""
    edit = (client.request(f'/issue/{key}/editmeta') or {}).get('fields') or {}
    payload, problems, clear_fids, field_labels = {}, [], [], {}
    for label, wanted in FUTURE_BASKET_FIELDS:
        found = [(fid, meta) for fid, meta in edit.items() if isinstance(meta, dict) and _same(meta.get('name'), label)]
        if len(found) != 1:
            problems.append(f'{key} has {"no" if not found else "more than one"} “{label}” field on its Jira edit screen.')
            continue
        fid, meta = found[0]
        if 'set' not in (meta.get('operations') or ['set']):
            problems.append(f'“{label}” on {key} cannot be set from the edit screen.')
            continue
        schema = meta.get('schema') or {}
        custom = str(schema.get('custom') or '').casefold()
        is_assets = any(word in custom for word in ASSETS_WORDS)
        array = schema.get('type') == 'array' or is_assets
        field_labels[fid] = label
        if wanted is None:
            payload[fid] = [] if array else None
            clear_fids.append(fid)
        elif meta.get('allowedValues'):
            match = [o for o in meta['allowedValues'] if isinstance(o, dict) and not o.get('disabled') and _same(option_label(o), wanted)]
            if len(match) != 1:
                problems.append(f'“{label}” on {key} has no “{wanted}” choice in Jira.')
                continue
            payload[fid] = [{'id': str(match[0]['id'])}] if schema.get('type') == 'array' else {'id': str(match[0]['id'])}
        elif schema.get('type') == 'string':
            payload[fid] = wanted
        else:
            problems.append(f'“{label}” on {key} uses a field type Epic cleaner cannot fill.')
    if problems:
        raise JiraError('Future Change basket fields need attention: ' + ' '.join(problems) + ' No Stories were moved.')
    if clear_fids:
        current = (client.request(f'/issue/{key}?fields=' + ','.join(clear_fids)) or {}).get('fields') or {}
        for fid in clear_fids:
            if current.get(fid) in (None, [], ''):
                payload.pop(fid, None)
    if not payload:
        return
    try:
        client.request(f'/issue/{key}', {'fields': payload}, method='PUT')
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED':
            raise
        detail = reason(error, {label: {'id': fid} for fid, label in field_labels.items()})
        raise JiraError(
            f'Could not set Basket fields on future Change {key}: {detail} No Stories were moved.',
            code=error.code, status=error.status, retryable=error.retryable,
            details=error.details, retry_after=error.retry_after, upstream=error.upstream,
        ) from None


def view(record):
    return {**{k: copy.deepcopy(v) for k, v in record.items() if k not in ('owner', 'createFields', 'createValues', 'signature')},
            'creationValues': copy.deepcopy(record['createValues']),
            'futureBasketFields': [{'label': label, 'value': value or ''} for label, value in FUTURE_BASKET_FIELDS]}


def create_plan(session, epic, prefix):
    """Inherit create values from the Epic; never guess a missing required business field."""
    client = session['client']
    meta = screen_fields(client, *CHANGE)
    epic_fields = [f for f in meta.values() if str(f.get('name', '')).strip().casefold() == 'epic link']
    if len(epic_fields) != 1:
        raise JiraError('The Change create screen must expose one Epic Link field before Epic cleanup can run.')
    epic_field = epic_fields[0]['fieldId']
    selected = {k: v for k, v in meta.items() if k != epic_field}
    described = describe_screen(selected, CHANGE_FIELDS, 'Change', CHANGE_FIELDS[1:])
    fields, problems = described['fields'], list(described['problems'])
    original = client.request(f'/issue/{epic}?fields=' + ','.join(fields[f]['id'] for f in fields))
    source = original.get('fields') or {}
    values = {'Summary': prefix, 'Epic Link': epic}
    for label, field in fields.items():
        if label == 'Summary':
            continue
        raw = source.get(field['id'])
        if field['kind'] == 'cmdb':
            objects = cmdb_objects(raw)
            raw = objects[0] if len(objects) == 1 else None
        elif field['kind'] == 'option':
            if not raw:
                raw = next((o for o in field['options'] if o['label'].casefold() == DEFAULTS.get(label, '').casefold()), None)
        elif field['kind'] == 'user' and not raw:
            raw = {'name': session['info']['username']}
        if not raw and not field['required']:
            continue
        values[label] = _value('New Change', label, field, raw, problems)
    if problems:
        raise JiraError('Change creation needs attention: ' + ' '.join(problems))
    fields['Epic Link'] = {'id': epic_field, 'kind': 'text'}
    return fields, values


def prepare(session, connection, body):
    epic = clean_key(body.get('epic'), 'Epic')
    basket = str(body.get('basket') or '').strip()
    if not re.fullmatch(r'\d+', basket):
        raise JiraError('Choose the numbered basket, for example 2603.')
    source = children(session, connection, {'key': epic})
    if source.get('basketMapped') is False:
        raise JiraError('Map the Basket field in Settings before cleaning an Epic; an unmapped Basket cannot be treated as empty.')
    if source['change']['type'].casefold() != 'epic':
        raise JiraError('Epic cleaner needs an Epic issue key, not a Change.')
    prefix = str(body.get('prefix') or source['change']['summary']).strip()
    if not prefix or len(prefix + '-' + basket) > 255 or len(prefix + '-آتی') > 255:
        raise JiraError('Use a non-empty name prefix short enough for both 255-character Change summaries.')
    groups = partition(source['children'], basket)
    if any(row.get('error') for row in source['children']):
        raise JiraError('Some child issues are not visible. Cleanup is blocked; check the Epic in Jira before trying again.')
    moving = groups['basket'] + groups['future']
    if not moving:
        raise JiraError('No direct child Stories match this cleanup. Other baskets and non-Story issues are left unchanged.')
    if len(moving) > MAX_STORIES:
        raise JiraError(f'Epic cleaner supports up to {MAX_STORIES} Stories per cleanup.')
    fields, values = create_plan(session, epic, prefix)
    record = {'id': uuid4().hex, 'owner': owner(session), 'epic': epic, 'epicSummary': source['change']['summary'],
              'basket': basket, 'prefix': prefix, 'includeOther': False,
              'createdAt': now(), 'state': 'preview', 'createFields': fields, 'createValues': values,
              'groups': [{'id': group, 'summary': prefix + '-' + suffix, 'key': '', 'state': 'pending', 'error': '',
                          'rows': [{**r, 'state': 'pending', 'message': ''} for r in groups[group]]}
                         for group, suffix in (('basket', basket), ('future', 'آتی'))],
              'untouched': groups['other'], 'warnings': source['warnings'], 'message': ''}
    record['signature'] = fingerprint(record)
    return record


def fingerprint(record):
    meaningful = {k: record[k] for k in ('epic', 'epicSummary', 'basket', 'prefix', 'includeOther', 'createFields', 'createValues', 'untouched')}
    meaningful['groups'] = [{k: g[k] for k in ('id', 'summary', 'rows')} for g in record['groups']]
    return hashlib.sha256(json.dumps(meaningful, sort_keys=True).encode()).hexdigest()


def preview(session, connection, body):
    actor = owner(session)
    epic = clean_key(body.get('epic'), 'Epic')
    basket = str(body.get('basket') or '').strip()
    existing = stored(connection, actor, epic, basket)
    if existing:
        return {'job': view(existing)}
    record = prepare(session, connection, body)
    token = secrets.token_urlsafe(24)
    session['epicCleanupPreview'] = {'token': token, 'at': time.monotonic(), 'record': record}
    return {'preview': view(record), 'token': token}


def verify_change(client, record, group, key):
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+', str(key)):
        raise JiraError('Enter a valid created Change issue key.')
    field = record['createFields']['Epic Link']['id']
    issue = client.request(f'/issue/{key}?fields=summary,issuetype,{field}')
    f = issue.get('fields') or {}
    epic = f.get(field)
    epic = epic.get('key') if isinstance(epic, dict) else epic
    if str((f.get('issuetype') or {}).get('name', '')).casefold() != 'change' or f.get('summary') != group['summary'] or epic != record['epic']:
        raise JiraError('The Change key does not match the reviewed summary, Change issue type and Epic Link. Nothing was moved.')


def execute(session, connection, record):
    client = session['client']
    record['state'] = 'running'; save(connection, record)
    try:
        # Both creations and their Epic Links must be confirmed before any Story is moved.
        for group in record['groups']:
            if group.get('key'):
                verify_change(client, record, group, group['key'])
                group.update(state='verified', error=''); save(connection, record)
                continue
            if group['state'] in ('creating', 'uncertain'):
                raise JiraError('A Change creation has an unknown outcome. Find its key in Jira and reconcile it below; cleanup will not create it again.')
            group.update(state='creating', error=''); save(connection, record)
            try:
                values = {**record['createValues'], 'Summary': group['summary']}
                group['key'] = create_issue(client, CHANGE, record['createFields'], values, session['info'])
                group['state'] = 'created'; save(connection, record)
            except JiraError as error:
                # Only a definite 4xx rejection is safe to retry; timeouts/5xx/unknown responses may have created it.
                safe = error.upstream is not None and 400 <= error.upstream < 500
                group.update(state='failed' if safe else 'uncertain', error=str(error)); save(connection, record)
                raise
            verify_change(client, record, group, group['key'])
            group['state'] = 'verified'; save(connection, record)
        # The future Change's Basket fields are set (idempotently, so resume can retry) before any Story moves.
        for group in record['groups']:
            if group['id'] == 'future' and not group.get('basketFieldsSet'):
                set_future_basket(client, group['key'])
                group['basketFieldsSet'] = True; save(connection, record)
        latest = children(session, connection, {'key': record['epic']})
        live = {r['key']: r for r in latest['children']}
        for group in record['groups']:
            for row in group['rows']:
                if row['state'] == 'moved':
                    continue
                current = live.get(row['key'])
                if current:
                    if _row_snapshot(current) != _row_snapshot(row):
                        row.update(state='failed', message='Basket/status or issue type changed since review. Left unchanged; check this story in Jira.');save(connection, record);continue
                row['state'] = 'moving'; save(connection, record)
                result = move(session, connection, {'from': record['epic'], 'to': group['key'], 'keys': [row['key']]})
                outcome = result['results'][0]
                row.update(state=outcome['state'], message=outcome.get('message', ''));save(connection, record)
        record['state'] = 'complete' if all(r['state'] == 'moved' for g in record['groups'] for r in g['rows']) else 'partial'
        record['message'] = 'Cleanup completed: both Changes and all Story moves were confirmed in Jira.' if record['state'] == 'complete' else 'Some Stories need attention. Confirmed Changes are kept; resume retries only unfinished moves.'
    except Exception as error:
        record['state'] = 'partial';record['message'] = str(error)
    finally:
        save(connection, record)
    return {'job': view(record)}


def run(session, connection, body):
    actor = owner(session)
    if body.get('jobId'):
        record = stored(connection, actor, job_id=str(body['jobId']))
        if not record:
            raise JiraError('Cleanup job not found.')
    else:
        saved = session.get('epicCleanupPreview') or {}
        if not body.get('token') or saved.get('token') != body['token'] or time.monotonic() - saved.get('at', 0) > 900:
            raise JiraError('Preview the cleanup again before running it.')
        record = copy.deepcopy(saved['record'])
        if record['owner'] != actor:
            raise JiraError('Jira account changed. Preview again.')
    context = (record['epic'], record['basket'])
    with LOCK:
        if context in RUNNING:
            raise JiraError('This cleanup is already running. Wait, then reload its status.', status=409)
        RUNNING.add(context)
    try:
        existing = stored(connection, actor, *context)
        if existing:
            record = existing
        else:
            fresh = prepare(session, connection, {'epic': record['epic'], 'basket': record['basket'], 'prefix': record['prefix'], 'includeOther': record['includeOther']})
            if fresh['signature'] != record['signature']:
                raise JiraError('The Epic, its children or Change create values changed. Preview again; nothing was created.')
            record = apply_assignments(record, body.get('assignments'))
            with connection() as c:
                c.execute('INSERT INTO epic_cleanup_jobs VALUES (?,?,?,?,?,?)', (record['id'], actor, *context, now(), json.dumps(record)))
        if record['state'] == 'complete':
            return {'job': view(record)}
        return execute(session, connection, record)
    finally:
        with LOCK:
            RUNNING.discard(context)


def resolve(session, connection, body):
    record = stored(connection, owner(session), job_id=str(body.get('jobId') or ''))
    if not record:
        raise JiraError('Cleanup job not found.')
    context = (record['epic'], record['basket'])
    with LOCK:
        if context in RUNNING:
            raise JiraError('Wait for the running cleanup before reconciling a key.', status=409)
        RUNNING.add(context)
    try:
        group = next((g for g in record['groups'] if g['id'] == body.get('group')), None)
        if not group or group.get('key') or group['state'] not in ('creating', 'uncertain'):
            raise JiraError('Only an unknown Change creation can be reconciled.')
        if body.get('notCreated') is True:
            group.update(state='pending', error='User checked Jira and explicitly confirmed that the Change was not created.');save(connection, record)
            return {'job': view(record)}
        key = str(body.get('key') or '').strip().upper()
        verify_change(session['client'], record, group, key)
        group.update(key=key, state='verified', error=''); save(connection, record)
        return {'job': view(record)}
    finally:
        with LOCK:
            RUNNING.discard(context)


def handle(path, session, body, connection):
    action = path.rsplit('/', 1)[-1]
    if action == 'preview': return preview(session, connection, body)
    if action == 'run': return run(session, connection, body)
    if action == 'resolve': return resolve(session, connection, body)
    raise JiraError('Unknown Epic cleanup action.')
