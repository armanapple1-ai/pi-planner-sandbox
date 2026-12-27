"""Private, revisioned CTO action drafts. Approval is recorded manually; only Apply writes Jira."""
import copy
import hashlib
import json
import re
import secrets
from datetime import datetime, timezone

from jira_client import JiraError
from meeting_notes import team_of
from mover import clean_key, read_change, parent_links

LABELS = ('BasketCandidate', 'BasketReason', 'BasketStatus', 'BasketDescription', 'Scope Change')


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def prefix(session, body):
    user = str(session['info'].get('username') or '').strip().casefold()
    basket = str(body.get('basket') or '')
    if not user or not re.fullmatch(r'\d{1,8}', basket):
        raise JiraError('Sign in and select a team and basket.')
    return 'cto_draft:' + hashlib.sha256(user.encode()).hexdigest() + ':' + team_of(body.get('team')) + ':' + basket + ':'


def load(c, name):
    row = c.execute('SELECT value FROM metadata WHERE key=?', (name,)).fetchone()
    if not row:
        raise JiraError('This draft is unavailable for your account, team and basket.', status=404)
    return json.loads(row[0])


def store(c, name, draft):
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              (name, json.dumps(draft, ensure_ascii=False)))


def revision(draft, body):
    if type(body.get('revision')) is not int or body['revision'] != draft['revision']:
        raise JiraError('The draft changed in another tab. Reopen it before continuing.', status=409)


def clean(raw):
    if not isinstance(raw, dict) or len(json.dumps(raw)) > 500000:
        raise JiraError('Invalid or oversized CTO draft.')
    rows = raw.get('rows') or []
    changes = raw.get('changes') or []
    if not isinstance(rows, list) or len(rows) > 100 or not isinstance(changes, list) or len(changes) > 100:
        raise JiraError('A draft supports up to 100 stories and 100 Changes.')
    saved_rows, keys = [], set()
    for row in rows:
        if not isinstance(row, dict) or row.get('direction') not in ('in', 'out'):
            raise JiraError('Invalid story direction.')
        if row.get('status') == 'loading':
            raise JiraError('Wait for the stories to finish loading before saving the draft.')
        key = clean_key(row.get('key'), 'story')
        if key in keys:
            raise JiraError('A story may appear only once in a draft.')
        keys.add(key)
        if row.get('issue') is not None and not isinstance(row['issue'], dict):
            raise JiraError('Invalid saved Story details.')
        saved_rows.append({k: copy.deepcopy(row.get(k)) for k in ('key', 'direction', 'reason', 'status', 'issue', 'error')})
        saved_rows[-1]['key'] = key
    plan, sources, moved = [], set(), set()
    for change in changes:
        if not isinstance(change, dict):
            raise JiraError('Invalid Change actions.')
        source = clean_key(change.get('source'), 'current')
        if source in sources:
            raise JiraError('Use one action group per current Change.')
        sources.add(source)
        target = clean_key(change['target'], 'target') if change.get('target') else ''
        move_keys = change.get('keys') or []
        fields = change.get('fields') or {}
        if not isinstance(move_keys, list) or not isinstance(fields, dict) or set(fields) - set(LABELS):
            raise JiraError('Invalid Change fields or story selection.')
        if any(not isinstance(v, str) or len(v) > 20000 for v in fields.values()):
            raise JiraError('Change field values must be text, up to 20,000 characters.')
        move_keys = list(dict.fromkeys(clean_key(k, 'story') for k in move_keys))
        eligible = {r['key'] for r in saved_rows if (r.get('issue') or {}).get('change') == source}
        if set(move_keys) - eligible or moved.intersection(move_keys):
            raise JiraError('Select only the draft stories belonging to this current Change.')
        if target == source:
            raise JiraError('The destination must be a different Change.')
        moved.update(move_keys)
        plan.append({'source': source, 'target': target, 'keys': move_keys, 'fields': fields})
    return {'title': str(raw.get('title') or 'CTO approval')[:200], 'approvalNote': str(raw.get('approvalNote') or '')[:2000], 'rows': saved_rows, 'changes': plan}


def field_meta(client, key):
    read_change(client, key)
    edit = client.request(f'/issue/{key}/editmeta').get('fields') or {}
    result = {}
    for label in LABELS:
        matches = [(fid, m) for fid, m in edit.items() if str(m.get('name') or '').replace(' ', '').casefold() == label.replace(' ', '').casefold()
                   and re.fullmatch(r'customfield_\d+', fid)]
        if len(matches) == 1 and 'set' in matches[0][1].get('operations', []):
            result[label] = {'id': matches[0][0], **matches[0][1]}
    return result


def encode(meta, value, label):
    """Only known edit-screen types; Assets use the existing batch creator's key payload."""
    schema = meta.get('schema') or {}
    typ = schema.get('type')
    if not value:
        if meta.get('required'):
            raise JiraError(f'{label} cannot be cleared.')
        return [] if typ == 'array' else None
    custom = str(schema.get('custom') or '').casefold()
    if any(x in custom for x in ('insight', 'rlabs', 'cmdb', 'assets')):
        if typ != 'array' or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+', value):
            raise JiraError(f'{label}: enter one CMDB object key, for example ASSET-1001.')
        return [{'key': value.upper()}]
    options = meta.get('allowedValues')
    if typ == 'option' or (typ == 'array' and schema.get('items') == 'option'):
        matches = [o for o in options or [] if not o.get('disabled') and value in (str(o.get('id')), str(o.get('value')), str(o.get('name')))]
        if len(matches) != 1 or not matches[0].get('id'):
            raise JiraError(f'{label}: choose a value from Jira’s available options.')
        option = {'id': str(matches[0]['id'])}
        return [option] if typ == 'array' else option
    if typ == 'string':
        return value
    raise JiraError(f'{label} uses an unsupported Jira field type; no changes were sent.')


def comparable(value):
    if isinstance(value, list):
        return sorted((comparable(v) for v in value), key=str)
    if isinstance(value, dict):
        for key in ('objectKey', 'key', 'id', 'value'):
            if value.get(key) is not None:
                return str(value[key])
    return value


def issue_fields(client, key, ids):
    issue = client.request(f'/issue/{key}?fields=' + ','.join(sorted(ids)))
    if issue.get('key') != key:
        raise JiraError('Jira returned a different Change.')
    return issue.get('fields') or {}


def prepare(session, draft, permissions):
    from batch_create import read_links
    rows = draft['rows']
    if not rows or any(r.get('status') != 'ready' or not str(r.get('reason') or '').strip() for r in rows):
        raise JiraError('Read every story and write its entry/exit reason before approval.')
    actions = []
    for group in draft['changes']:
        source, target, keys = group['source'], group['target'], group['keys']
        if target or keys:
            if not target or not keys:
                raise JiraError(f'{source}: select stories and their destination Change.')
            if 'screen:mover' not in permissions:
                raise JiraError('Mover access is required for story moves.', status=403)
            read_change(session['client'], source)
            read_change(session['client'], target)
            links = read_links(session['client'], keys)
            if any(not parent_links(links.get(k, []), source) for k in keys):
                raise JiraError(f'{source}: a selected story is no longer a child of this Change. Refresh the draft.')
            actions.append({'kind': 'move', 'source': source, 'target': target, 'keys': keys, 'state': 'pending'})
        if group['fields']:
            meta = field_meta(session['client'], source)
            payload = {}
            for label, value in group['fields'].items():
                if label not in meta:
                    raise JiraError(f'{source}: {label} is unavailable on your Jira edit screen.')
                payload[meta[label]['id']] = encode(meta[label], value, label)
            before = issue_fields(session['client'], source, payload)
            actions.append({'kind': 'fields', 'source': source, 'payload': payload, 'edits': group['fields'],
                            'before': {fid: before.get(fid) for fid in payload}, 'state': 'pending'})
    if not actions:
        raise JiraError('Add at least one move or Change field edit before marking this draft approved.')
    return actions


def handle(path, session, body, connection, permissions):
    base = prefix(session, body)
    action = body.get('action', 'list')
    if path.endswith('/fields'):
        key = clean_key(body.get('key'), 'current')
        meta = field_meta(session['client'], key)
        current = issue_fields(session['client'], key, [m['id'] for m in meta.values()]) if meta else {}
        from jira_client import display_text
        return {'fields': {label: {'options': [{'value': str(o.get('id') or ''), 'label': str(o.get('value') or o.get('name') or o.get('id'))}
                                             for o in m.get('allowedValues') or [] if not o.get('disabled')],
                                  'current': display_text(current.get(m['id'])),
                                  'cmdb': any(x in str((m.get('schema') or {}).get('custom', '')).casefold() for x in ('insight', 'rlabs', 'cmdb', 'assets'))}
                           for label, m in meta.items()}}
    if action == 'list' and not path.endswith('/apply'):
        with connection() as c:
            drafts = [json.loads(r[0]) for r in c.execute('SELECT value FROM metadata WHERE substr(key,1,?)=?', (len(base), base))]
        return {'drafts': sorted(drafts, key=lambda d: d['updatedAt'], reverse=True)}
    ident = str(body.get('id') or '')
    if ident and not re.fullmatch(r'[a-f0-9]{24}', ident):
        raise JiraError('Invalid draft ID.')
    if action == 'save' and not path.endswith('/apply'):
        fields = clean(body.get('draft'))
        with connection() as c:
            c.execute('BEGIN IMMEDIATE')
            old = load(c, base + ident) if ident else None
            if old:
                revision(old, body)
                if old['status'] in ('applying', 'applied', 'partial'):
                    raise JiraError('This draft has application history. Create a new draft to change its actions.', status=409)
            ident = ident or secrets.token_hex(12)
            draft = {**fields, 'id': ident, 'revision': (old or {}).get('revision', 0) + 1,
                     'status': 'draft', 'updatedAt': now(), 'actions': [], 'approvedAt': None}
            store(c, base + ident, draft)
        return {'draft': draft}
    name = base + ident
    with connection() as c:
        draft = load(c, name)
    revision(draft, body)
    if path.endswith('/apply'):
        if body.get('apply') is not True:
            raise JiraError('Use Apply approved actions to Jira.')
        return apply(session, connection, name, body, permissions)
    if action == 'approve':
        if draft['status'] not in ('draft', 'approved'):
            raise JiraError('This draft can no longer be approved.')
        actions = prepare(session, draft, permissions)
        with connection() as c:
            c.execute('BEGIN IMMEDIATE')
            latest = load(c, name)
            revision(latest, body)
            latest.update(status='approved', actions=actions, approvedAt=now(), approvedBy=session['info']['username'],
                          approvalNote=str(body.get('approvalNote') or '')[:2000], updatedAt=now(), revision=latest['revision'] + 1)
            store(c, name, latest)
        return {'draft': latest}
    raise JiraError('Unknown CTO draft action.')


def apply(session, connection, name, body, permissions):
    from mover import move
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        draft = load(c, name)
        revision(draft, body)
        if draft['status'] not in ('approved', 'partial') or not draft.get('approvedAt'):
            raise JiraError('Record CTO approval before applying this saved draft.', status=409)
        if any(a['kind'] == 'move' for a in draft['actions']) and 'screen:mover' not in permissions:
            raise JiraError('Mover access is required for story moves.', status=403)
        draft.update(status='applying', revision=draft['revision'] + 1, updatedAt=now())
        draft.pop('error', None)
        store(c, name, draft)
    # Check every remaining field edit before starting any new writes.
    try:
        for item in draft['actions']:
            if item['kind'] == 'fields' and item['state'] != 'done':
                current = issue_fields(session['client'], item['source'], item['payload'])
                if any(comparable(current.get(fid)) not in (comparable(item['before'][fid]), comparable(value)) for fid, value in item['payload'].items()):
                    raise JiraError(f'{item["source"]}: Jira fields changed since approval. Check Jira; no new actions were sent.')
        for item in draft['actions']:
            if item['state'] == 'done':
                continue
            item.update(state='running', error='')
            with connection() as c:
                store(c, name, draft)
            if item['kind'] == 'move':
                result = move(session, connection, {'from': item['source'], 'to': item['target'], 'keys': item['keys']})
                item['results'] = result['results']
                if any(r['state'] != 'moved' for r in result['results']):
                    raise JiraError('Some stories were not fully moved. Check each result in Jira before retrying.')
            else:
                payload = item['payload']
                current = issue_fields(session['client'], item['source'], payload)
                if any(comparable(current.get(fid)) not in (comparable(item['before'][fid]), comparable(v)) for fid, v in payload.items()):
                    raise JiraError('Change fields changed while applying. Check Jira before continuing.')
                if any(comparable(current.get(fid)) != comparable(v) for fid, v in payload.items()):
                    session['client'].request('/issue/' + item['source'], {'fields': payload}, method='PUT')
                checked = issue_fields(session['client'], item['source'], payload)
                if any(comparable(checked.get(fid)) != comparable(v) for fid, v in payload.items()):
                    raise JiraError('Jira did not confirm the saved Change fields. Check Jira before retrying.')
            item.update(state='done', completedAt=now())
            with connection() as c:
                store(c, name, draft)
        draft['status'] = 'applied'
    except Exception as error:
        draft['status'] = 'partial'
        draft['error'] = str(error)
        for item in draft['actions']:
            if item['state'] == 'running':
                item.update(state='error', error=str(error))
    draft.update(updatedAt=now(), revision=draft['revision'] + 1)
    with connection() as c:
        store(c, name, draft)
    return {'draft': draft}
