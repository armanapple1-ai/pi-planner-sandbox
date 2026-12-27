"""Batch issue creator: one Change (existing or new) and its child Stories, created in Jira with a
Parent-Child link from each Story to the Change, plus Story-to-Story links of any Jira link type.

Every key Jira returns is saved the moment it is created, so a retry only does what is missing and
never creates an issue twice. A create whose outcome is unknown (Jira did not answer) is marked
'uncertain' and is never retried automatically: the user types the key or says it wasn't created.
"""
import json
import re
import threading
import time
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit
from jira_client import JiraAuthError, JiraError, ISSUE_KEY_RE, key_batches

import org_config
_CREATABLE = org_config.creatable_types()
CHANGE = next((p for p in _CREATABLE if p[1] == 'Change'), ('CHG', 'Change'))
STORY = next((p for p in _CREATABLE if p[1] == 'Story'), ('DEV', 'Story'))
CHANGE_FIELDS = ['Summary', 'Customer', 'Business Service', 'Assignee', 'Primary Customer', 'Change Type']
STORY_FIELDS = ['Summary', 'Business Service', 'Reporter']
# Optional Story fields. When Jira's create screen lacks one, it is set right after creating the Story.
EXTRA_STORY_FIELDS = ['Description', 'Dev Time', 'Candidate']
SYSTEM_FIELDS = {'Summary': 'summary', 'Description': 'description', 'Assignee': 'assignee', 'Reporter': 'reporter'}
# Defaults are matched by name against Jira's own values; nothing else is hard-coded.
DEFAULTS = {'Customer': org_config.default_customer(), 'Assignee': 'APM', 'Primary Customer': 'Primary', 'Change Type': 'Normal'}
PARENT_WORD = 'parent'
MAX_STORIES = 100
MAX_LINKS = 400
META_SECONDS = 600
KNOWN_ISSUES = 500
KEY = re.compile(ISSUE_KEY_RE)
BATCH_ID = re.compile(r'[A-Za-z0-9_-]{8,64}')
CMDB_TEXT = re.compile(r'^(.*?)\s*\((' + ISSUE_KEY_RE + r')\)\s*$')
LINK_ORDER_KEY = 'batch_link_order'
TABLE = 'CREATE TABLE IF NOT EXISTS issue_batches (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, data TEXT NOT NULL)'
RUNNING = set()
RUNNING_LOCK = threading.Lock()


def now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


# ---------- Create screens ----------

def _paged(client, path):
    items, start = [], 0
    for _ in range(20):
        page = client.request(f'{path}?startAt={start}&maxResults=100')
        batch = page.get('values') if isinstance(page, dict) else None
        if not isinstance(batch, list):
            raise JiraError('Jira returned an unexpected create screen.')
        items += batch
        start += len(batch)
        total = page.get('total')
        if not batch or page.get('isLast') is True or (isinstance(total, int) and start >= total):
            return items
    return items


def screen_fields(client, project, type_name):
    """{fieldId: field} on Jira's create screen for this project and issue type."""
    try:
        types = _paged(client, f'/issue/createmeta/{project}/issuetypes')
        match = [t for t in types if str(t.get('name', '')).casefold() == type_name.casefold()]
        if not match:
            raise JiraError(f'You can’t create {type_name} issues in project {project}.', code='NO_CREATE_PERMISSION')
        fields = _paged(client, f'/issue/createmeta/{project}/issuetypes/{match[0]["id"]}')
        return {str(f['fieldId']): f for f in fields if isinstance(f, dict) and f.get('fieldId')}
    except JiraError as error:
        if error.code != 'JIRA_NOT_FOUND':
            raise
    # Jira before 8.4 only offers the older expanded form.
    meta = client.request(f'/issue/createmeta?projectKeys={project}&issuetypeNames={type_name}&expand=projects.issuetypes.fields')
    for item in (meta.get('projects') or []) if isinstance(meta, dict) else []:
        for kind in item.get('issuetypes') or []:
            if str(kind.get('name', '')).casefold() == type_name.casefold():
                return {str(k): dict(v, fieldId=str(k)) for k, v in (kind.get('fields') or {}).items() if isinstance(v, dict)}
    raise JiraError(f'You can’t create {type_name} issues in project {project}.', code='NO_CREATE_PERMISSION')


def field_kind(label, field):
    schema = field.get('schema') or {}
    if label == 'Summary':
        return 'text'
    if label == 'Description':
        return 'longtext'
    if label in ('Assignee', 'Reporter') or schema.get('type') == 'user':
        return 'user'
    if label == 'Dev Time':
        return 'number' if schema.get('type') in ('number', 'string') else 'unsupported'
    if field.get('allowedValues'):
        return 'option'
    custom = str(schema.get('custom', '')).casefold()
    if any(word in custom for word in ('insight', 'rlabs', 'cmdb', 'assets')):
        return 'cmdb'
    return 'unsupported'


def option_label(item):
    for name in ('value', 'name', 'label'):
        if item.get(name):
            return str(item[name])
    return str(item.get('id', ''))


def describe_screen(fields, labels, issue_name, optional=()):
    """The tab's fields on one create screen, and the problems that block creating there.
    Optional labels missing from the screen are left out; the caller decides what to do."""
    chosen, problems = {}, []
    for label in labels:
        field = fields.get(SYSTEM_FIELDS[label]) if label in SYSTEM_FIELDS else None
        if label not in SYSTEM_FIELDS:
            named = [f for f in fields.values() if str(f.get('name', '')).strip().casefold() == label.casefold()]
            field = named[0] if len(named) == 1 else None
            if len(named) > 1:
                problems.append(f'The {issue_name} create screen has more than one field named “{label}”.')
                continue
        if field is None:
            if label != 'Reporter' and label not in optional:  # without Reporter on screen, Jira makes you the reporter
                problems.append(f'The {issue_name} create screen in Jira has no “{label}” field.')
            continue
        kind = field_kind(label, field)
        if kind == 'unsupported':
            if label not in optional:
                problems.append(f'“{label}” on the {issue_name} create screen uses a field type this tab can’t fill.')
            continue
        schema = field.get('schema') or {}
        chosen[label] = {'id': str(field['fieldId']), 'kind': kind, 'required': bool(field.get('required')),
                         'array': schema.get('type') == 'array',
                         'options': [{'id': str(o.get('id', '')), 'label': option_label(o)}
                                     for o in field.get('allowedValues') or [] if isinstance(o, dict) and not o.get('disabled')]
                         if kind == 'option' else []}
    filled = {info['id'] for info in chosen.values()} | {'project', 'issuetype', 'reporter'}
    extra = sorted(str(f.get('name') or fid) for fid, f in fields.items()
                   if f.get('required') and not f.get('hasDefaultValue') and fid not in filled)
    if extra:
        problems.append(f'Jira requires fields on the {issue_name} create screen that this tab doesn’t fill: '
                        + ', '.join(extra) + '. Ask your Jira administrator, or create these issues in Jira.')
    return {'fields': chosen, 'problems': problems}


def cmdb_objects(raw):
    """CMDB (Assets) values as [{label, key}] from Jira's shapes and from 'Name (CMDB-1)' text."""
    items = raw if isinstance(raw, list) else [raw]
    found = []
    for item in items:
        if isinstance(item, dict):
            key = str(item.get('objectKey') or item.get('key') or '')
            label = str(item.get('label') or item.get('name') or item.get('displayValue') or item.get('value') or key)
            match = CMDB_TEXT.match(label)
            if not KEY.fullmatch(key) and match:
                label, key = match[1], match[2]
            if KEY.fullmatch(key):
                found.append({'label': CMDB_TEXT.sub(r'\1', label).strip() or key, 'key': key.upper()})
        elif isinstance(item, str):
            for part in item.split(';'):
                part = part.strip()
                match = CMDB_TEXT.match(part)
                if match:
                    found.append({'label': match[1].strip() or match[2], 'key': match[2].upper()})
                elif KEY.fullmatch(part):
                    found.append({'label': part.upper(), 'key': part.upper()})
    return found


def _collect(target, objects):
    for item in objects:
        target.setdefault(item['key'], item)


def known_values(client, meta, stories, warnings):
    """Customer / Business Service values already used on recent Changes and Stories."""
    known = {'Customer': {}, 'Change Business Service': {}, 'Story Business Service': {}}
    reads = [('Change', CHANGE, meta['change']['fields'], {'Customer': 'Customer', 'Business Service': 'Change Business Service'}),
             ('Story', STORY, meta['story']['fields'], {'Business Service': 'Story Business Service'})]
    for name, (project, kind), fields, targets in reads:
        ids = {fields[label]['id']: bucket for label, bucket in targets.items()
               if label in fields and fields[label]['kind'] == 'cmdb'}
        if not ids:
            continue
        try:
            page = client.request('/search', {'jql': f'project = {project} AND issuetype = {kind} ORDER BY created DESC',
                                              'startAt': 0, 'maxResults': KNOWN_ISSUES, 'fields': sorted(ids)})
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            warnings.append(f'Recent {name} values could not be read from Jira: {error}')
            continue
        for issue in page.get('issues') or []:
            for fid, bucket in ids.items():
                _collect(known[bucket], cmdb_objects((issue.get('fields') or {}).get(fid)))
    for story in stories:
        _collect(known['Story Business Service'], cmdb_objects(story.get('Business Service') or ''))
    return {bucket: sorted(values.values(), key=lambda o: (o['label'].casefold(), o['key'])) for bucket, values in known.items()}


def link_types(info):
    """(parent-child type or None, other link types) from the session's link type list."""
    parent, others = None, []
    for kind in info.get('linkTypes') or []:
        item = {'id': str(kind.get('id', '')), 'name': str(kind.get('name', '')),
                'inward': str(kind.get('inward', '')).strip(), 'outward': str(kind.get('outward', '')).strip()}
        if item['id'] == '10600' or item['name'].casefold() == 'parent-child':
            parent = item
        else:
            others.append(item)
    return parent, others


def load_options(session, connection, refresh=False):
    """Everything the tab needs, cached in the session for ten minutes."""
    cached = session.get('batchOptions')
    if cached and not refresh and time.monotonic() - cached['at'] < META_SECONDS:
        return cached['data']
    client = session['client']
    me = client.request('/myself')
    if not isinstance(me, dict) or not me.get('name'):
        raise JiraAuthError('Jira did not confirm your account. Please reconnect to Jira.')
    meta = {'change': describe_screen(screen_fields(client, *CHANGE), CHANGE_FIELDS, 'Change'),
            'story': describe_screen(screen_fields(client, *STORY), STORY_FIELDS + EXTRA_STORY_FIELDS, 'Story', EXTRA_STORY_FIELDS)}
    parent, others = link_types(session['info'])
    if parent is None:
        meta['story']['problems'].append('Jira has no Parent-Child link type, so Stories can’t be linked to a Change.')
    elif PARENT_WORD not in (parent['inward'].casefold(), parent['outward'].casefold()):
        meta['story']['problems'].append('The Parent-Child link type has no “parent” wording, so Stories can’t be linked to a Change.')
    with connection() as c:
        stories = [json.loads(r[0]) for r in c.execute('SELECT data FROM stories')]
    warnings = extra_fields(meta['story']['fields'], session['info'])
    data = dict(meta, user={'name': str(me['name']), 'displayName': str(me.get('displayName') or me['name'])},
                parentLink=parent, linkTypes=others, defaults=DEFAULTS, projects={'change': CHANGE[0], 'story': STORY[0]},
                known=known_values(client, meta, stories, warnings), warnings=warnings)
    session['batchOptions'] = {'at': time.monotonic(), 'data': data}
    return data


def yes_no(options, word):
    found = [o for o in options if o['label'].strip().casefold() == word]
    return found[0] if found else None


def extra_fields(fields, info):
    """Dev Time and Candidate: on the create screen, or else set right after creating (found by name)."""
    warnings = []
    for label in EXTRA_STORY_FIELDS:
        field = fields.get(label)
        if field and label == 'Candidate':
            if field['kind'] != 'option' or not yes_no(field['options'], 'yes'):
                warnings.append('Jira’s Candidate field has no “Yes” choice, so Candidate can’t be saved in Jira.')
                del fields[label]
                continue
            field['yes'] = yes_no(field['options'], 'yes')
            field['no'] = yes_no(field['options'], 'no')
        if field:
            field['after'] = False
            continue
        if label == 'Description':
            fields[label] = {'id': 'description', 'kind': 'longtext', 'required': False, 'array': False, 'options': [], 'after': True}
            continue
        named = [f for f in info.get('fields') or [] if str(f.get('name', '')).strip().casefold() == label.casefold()]
        if len(named) == 1 and re.fullmatch(r'customfield_\d+', str(named[0].get('id', ''))):
            fields[label] = {'id': named[0]['id'], 'kind': 'number' if label == 'Dev Time' else 'option', 'required': False,
                             'array': False, 'options': [], 'after': True}
        else:
            warnings.append(f'Jira has no single field named “{label}”, so {label} can’t be saved in Jira.')
    return warnings


def lookup_change(client, options, key):
    key = str(key or '').strip().upper()
    if not KEY.fullmatch(key):
        raise JiraError('Enter a Change key like CHG-1001.', code='INVALID_KEY')
    service = options['change']['fields'].get('Business Service', {}).get('id')
    try:
        issue = client.request(f'/issue/{key}?fields=' + ','.join(f for f in ('summary', 'issuetype', service) if f))
    except JiraError as error:
        if error.code == 'JIRA_NOT_FOUND':
            raise JiraError(f'{key} doesn’t exist in Jira, or you can’t see it.', code='CHANGE_NOT_FOUND') from None
        raise
    fields = issue.get('fields') or {}
    kind = str((fields.get('issuetype') or {}).get('name', ''))
    if kind.casefold() != CHANGE[1].casefold():
        raise JiraError(f'{key} is a {kind or "different issue type"}, not a Change.', code='NOT_A_CHANGE')
    objects = cmdb_objects(fields.get(service)) if service else []
    return {'key': str(issue.get('key') or key), 'summary': str(fields.get('summary') or ''),
            'businessService': objects[0] if objects else None}


# ---------- The plan ----------

def _value(where, label, info, raw, problems):
    kind = info['kind']
    if label == 'Candidate':
        return raw is True
    if kind == 'number':
        if raw in (None, ''):
            if info.get('required'):
                problems.append(f'{where}: enter the {label}.')
            return None
        try:
            number = float(raw)
        except (TypeError, ValueError):
            number = -1
        if not 0 <= number <= 1000000:
            problems.append(f'{where}: {label} must be a number of hours.')
            return None
        return number
    if kind == 'longtext':
        text = str(raw or '').strip()
        if not text:
            if info.get('required'):
                problems.append(f'{where}: enter a {label}.')
            return ''
        if len(text) > 32767:
            problems.append(f'{where}: {label} must be 32,767 characters or fewer.')
        return text
    if kind == 'text':
        text = str(raw or '').strip()
        if not text:
            problems.append(f'{where}: enter a {label}.')
        elif len(text) > 255:
            problems.append(f'{where}: {label} must be 255 characters or fewer.')
        return text
    if kind == 'user':
        name = str((raw or {}).get('name') or '').strip() if isinstance(raw, dict) else ''
        if not name or len(name) > 255:
            problems.append(f'{where}: choose a {label}.')
            return None
        return {'name': name, 'displayName': str(raw.get('displayName') or name).strip()[:255]}
    if kind == 'option':
        wanted = str((raw or {}).get('id') or '') if isinstance(raw, dict) else ''
        match = [o for o in info['options'] if o['id'] == wanted]
        if not match:
            problems.append(f'{where}: choose a {label}.')
            return None
        return dict(match[0])
    key = str((raw or {}).get('key') or '').strip().upper() if isinstance(raw, dict) else ''
    if not KEY.fullmatch(key):
        problems.append(f'{where}: choose a {label} from the list or type its CMDB key.')
        return None
    return {'label': str(raw.get('label') or key).strip()[:255], 'key': key}


def link_id(row, link):
    return f"{row}|{link['typeId']}|{link['wording'].casefold()}|{link['target']}"


def normalize_plan(plan, options):
    """Validated plan; raises JiraError listing every problem."""
    problems = []
    if not isinstance(plan, dict):
        raise JiraError('Send a batch to create.', code='BATCH_INVALID')
    batch_id = str(plan.get('id') or '')
    if not BATCH_ID.fullmatch(batch_id):
        raise JiraError('The batch has no valid id. Start a new batch.', code='BATCH_INVALID')
    raw_change = plan.get('change') if isinstance(plan.get('change'), dict) else {}
    mode = raw_change.get('mode')
    if mode == 'existing':
        key = str(raw_change.get('key') or '').strip().upper()
        if not KEY.fullmatch(key):
            problems.append('Change: enter an existing Change key like CHG-1001.')
        change = {'mode': 'existing', 'key': key, 'fields': {}}
    elif mode == 'new':
        problems += options['change']['problems']
        given = raw_change.get('fields') if isinstance(raw_change.get('fields'), dict) else {}
        change = {'mode': 'new', 'key': '', 'fields': {label: _value('Change', label, info, given.get(label), problems)
                                                        for label, info in options['change']['fields'].items()}}
    else:
        raise JiraError('Choose whether to use an existing Change or create a new one.', code='BATCH_INVALID')
    problems += options['story']['problems']
    raw_stories = plan.get('stories') if isinstance(plan.get('stories'), list) else []
    if not raw_stories:
        problems.append('Add at least one Story.')
    if len(raw_stories) > MAX_STORIES:
        raise JiraError(f'A batch can have up to {MAX_STORIES} Stories.', code='BATCH_INVALID')
    rows, stories = set(), []
    for raw in raw_stories:
        row = raw.get('row') if isinstance(raw, dict) else None
        if type(row) is not int or not 1 <= row <= 9999 or row in rows:
            raise JiraError('Each Story needs its own row number.', code='BATCH_INVALID')
        rows.add(row)
        given = raw.get('fields') if isinstance(raw.get('fields'), dict) else {}
        fields = {}
        for label, info in options['story']['fields'].items():
            if label == 'Reporter' and not given.get('Reporter'):
                fields[label] = dict(options['user'])
            else:
                fields[label] = _value(f'Story #{row}', label, info, given.get(label), problems)
        reporter = given.get('Reporter')
        if 'Reporter' not in options['story']['fields'] and isinstance(reporter, dict) and reporter.get('name') not in (None, '', options['user']['name']):
            problems.append(f'Story #{row}: the Story create screen has no Reporter field, so you are the reporter.')
        stories.append({'row': row, 'fields': fields, 'rawLinks': raw.get('links') if isinstance(raw.get('links'), list) else []})
    types = {t['id']: t for t in options['linkTypes']}
    total = 0
    for story in stories:
        links, seen = [], set()
        for raw in story.pop('rawLinks'):
            where = f'Story #{story["row"]} link'
            kind = types.get(str((raw or {}).get('typeId') or '')) if isinstance(raw, dict) else None
            wording = str((raw or {}).get('wording') or '').strip() if isinstance(raw, dict) else ''
            if not kind or wording.casefold() not in (kind['inward'].casefold(), kind['outward'].casefold()):
                problems.append(f'{where}: choose a link type.')
                continue
            wording = kind['outward'] if wording.casefold() == kind['outward'].casefold() else kind['inward']
            target = str(raw.get('target') or '').strip().upper()
            number = re.fullmatch(r'#(\d{1,4})', target)
            if number:
                if int(number[1]) not in rows:
                    problems.append(f'{where}: there is no Story #{number[1]}.')
                    continue
                if int(number[1]) == story['row']:
                    problems.append(f'{where}: a Story can’t link to itself.')
                    continue
            elif not KEY.fullmatch(target):
                problems.append(f'{where}: link to a row like #2 or an issue key like DEV-101.')
                continue
            link = {'typeId': kind['id'], 'wording': wording, 'target': target}
            if link_id(story['row'], link) in seen:
                continue
            seen.add(link_id(story['row'], link))
            links.append(link)
        total += len(links)
        story['links'] = links
    if total > MAX_LINKS:
        problems.append(f'A batch can have up to {MAX_LINKS} links.')
    if problems:
        raise JiraError('Fix these before creating: ' + ' '.join(problems[:8]) + (' …' if len(problems) > 8 else ''),
                        code='BATCH_INVALID', details={'problems': problems})
    return {'id': batch_id, 'change': change, 'stories': stories}


def fresh_link(link):
    return dict(link, state='pending', error='', targetKey='')


def fresh_extra():
    return {'state': 'pending', 'error': ''}


def merge(stored, plan):
    """The record to run: anything already created keeps its stored values and key."""
    if stored is None:
        return {'id': plan['id'], 'createdAt': now(), 'status': 'draft', 'closed': False, 'message': '',
                'change': dict(plan['change'], state='pending', error='', summary=''),
                'stories': [dict(s, key='', state='pending', error='', parent={'state': 'pending', 'error': ''}, extra=fresh_extra(),
                                 links=[fresh_link(l) for l in s['links']]) for s in plan['stories']]}
    record = dict(stored, message='')
    change = stored['change']
    if not (change.get('key') and change['state'] in ('created', 'existing')) and change['state'] != 'uncertain':
        record['change'] = dict(plan['change'], state='pending', error='', summary='')
    old = {s['row']: s for s in stored['stories']}
    stories = []
    for incoming in plan['stories']:
        before = old.pop(incoming['row'], None)
        locked = before and (before.get('key') or before['state'] == 'uncertain')
        story = dict(before) if locked else dict(incoming, key='', state='pending', error='', extra=fresh_extra(),
                                                  parent={'state': 'pending', 'error': ''})
        kept = {link_id(story['row'], l): l for l in (before or {}).get('links', []) if l['state'] in ('created', 'verified')}
        story['links'] = list(kept.values()) + [fresh_link(l) for l in incoming['links'] if link_id(story['row'], l) not in kept]
        stories.append(story)
    stories += [s for s in old.values() if s.get('key') or s['state'] == 'uncertain']  # can't un-create
    record['stories'] = sorted(stories, key=lambda s: s['row'])
    return record


# ---------- Storage ----------

def initialize(c):
    c.execute(TABLE)


def save(connection, record):
    record['updatedAt'] = now()
    with connection() as c:
        initialize(c)
        c.execute('INSERT INTO issue_batches VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, data=excluded.data',
                  (record['id'], record['updatedAt'], json.dumps(record)))


def load(connection, batch_id):
    with connection() as c:
        initialize(c)
        found = c.execute('SELECT data FROM issue_batches WHERE id=?', (batch_id,)).fetchone()
    return json.loads(found[0]) if found else None


def current(connection):
    with connection() as c:
        initialize(c)
        for (raw,) in c.execute('SELECT data FROM issue_batches ORDER BY updated_at DESC LIMIT 20'):
            record = json.loads(raw)
            if not record.get('closed'):
                return record
    return None


def link_order(connection):
    with connection() as c:
        found = c.execute('SELECT value FROM metadata WHERE key=?', (LINK_ORDER_KEY,)).fetchone()
    return found[0] if found and found[0] == 'swapped' else 'standard'


def set_link_order(connection, order):
    with connection() as c:
        c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', (LINK_ORDER_KEY, order))


# ---------- Jira writes ----------

def reason(error, fields):
    """Jira's own reason for a rejected create, with field ids shown as field names."""
    details = getattr(error, 'details', {}) or {}
    names = {info['id']: label for label, info in fields.items()}
    parts = [f'{names.get(k, k)}: {v}' for k, v in (details.get('errors') or {}).items()] + list(details.get('errorMessages') or [])
    return '; '.join(parts) or str(error)


def create_issue(client, target, fields, values, me):
    project, kind = target
    payload = {'project': {'key': project}, 'issuetype': {'name': kind}}
    for label, info in fields.items():
        value = values.get(label)
        if info.get('after'):
            continue
        if label == 'Candidate':
            choice = info['yes'] if value else info.get('no') if info.get('required') else None
            if choice:
                payload[info['id']] = [{'id': choice['id']}] if info['array'] else {'id': choice['id']}
            continue
        if value in (None, ''):
            continue
        if label == 'Reporter' and value['name'] == me['name']:
            continue  # Jira makes you the reporter; setting it would need Modify Reporter permission
        if info['kind'] in ('text', 'longtext'):
            payload[info['id']] = value
        elif info['kind'] == 'number':
            payload[info['id']] = float(value)
        elif info['kind'] == 'user':
            payload[info['id']] = {'name': value['name']}
        elif info['kind'] == 'option':
            payload[info['id']] = [{'id': value['id']}] if info['array'] else {'id': value['id']}
        else:
            payload[info['id']] = [{'key': value['key']}]
    result = client.request('/issue', {'fields': payload})
    key = str((result or {}).get('key') or '')
    if not KEY.fullmatch(key):
        raise JiraError('Jira did not return the new issue key.', code='JIRA_UNAVAILABLE')
    return key


def encode_after(label, meta, value):
    schema = meta.get('schema') or {}
    if label == 'Description':
        return str(value)
    if label == 'Dev Time':
        return float(value) if schema.get('type') == 'number' else str(value)
    yes = [o for o in meta.get('allowedValues') or [] if isinstance(o, dict) and option_label(o).strip().casefold() == 'yes']
    if not yes:
        raise JiraError('Jira’s Candidate field has no “Yes” choice.')
    return [{'id': str(yes[0]['id'])}] if schema.get('type') == 'array' else {'id': str(yes[0]['id'])}


def apply_extra(client, story, fields):
    """Set Dev Time / Candidate that the create screen couldn't take, on the Story just created."""
    after = {label: info for label, info in fields.items() if info.get('after')}
    wanted = {label: story['fields'].get(label) for label in after}
    wanted = {label: value for label, value in wanted.items() if value not in (None, '', False)}
    if not wanted:
        story['extra'] = {'state': 'none', 'error': ''}
        return
    try:
        edit = client.request(f'/issue/{story["key"]}/editmeta').get('fields') or {}
        payload = {}
        for label, value in wanted.items():
            meta = edit.get(after[label]['id'])
            if not meta or 'set' not in (meta.get('operations') or ['set']):
                raise JiraError(f'{label} isn’t on this Story’s edit screen in Jira.')
            payload[after[label]['id']] = encode_after(label, meta, value)
        client.request('/issue/' + story['key'], {'fields': payload}, method='PUT')
        story['extra'] = {'state': 'done', 'error': ''}
    except JiraAuthError:
        story['extra'] = {'state': 'failed', 'error': 'Your Jira session ended before ' + ' and '.join(wanted) + ' were set.'}
        raise
    except JiraError as error:
        story['extra'] = {'state': 'failed', 'error': ' and '.join(wanted) + ' couldn’t be set in Jira: ' + reason(error, {}) + ' Retry to try again.'}


def attempt(item, action, fields):
    """Run one create; record the outcome on item. Returns False when the run must stop."""
    try:
        item['key'] = action()
        item['state'], item['error'] = 'created', ''
        return True
    except JiraAuthError:
        item['state'], item['error'] = 'failed', 'Your Jira session ended before this was created.'
        raise
    except JiraError as error:
        if error.code == 'JIRA_UNAVAILABLE':
            item['state'] = 'uncertain'
            item['error'] = 'Jira didn’t answer, so it may or may not have created this issue. Check Jira before retrying.'
            return False
        item['state'], item['error'] = 'failed', reason(error, fields)
        return True


def read_links(client, keys):
    """Fresh {key: issuelinks} for these issues."""
    found = {}
    for batch in key_batches(keys):
        for issue in client.search_all('key in (' + ', '.join(json.dumps(k) for k in batch) + ')', ['issuelinks']):
            found[issue['key']] = list((issue.get('fields') or {}).get('issuelinks') or [])
    return found


def shows(links, wording, other):
    """Does an issue with these links show `wording` towards `other`?"""
    for link in links:
        kind = link.get('type') or {}
        for direction in ('outward', 'inward'):
            issue = link.get(direction + 'Issue')
            if isinstance(issue, dict) and issue.get('key') == other and str(kind.get(direction, '')).strip().casefold() == wording.casefold():
                return True
    return False


def ends(kind, a, wording, b):
    """(source, destination) so that `a` shows `wording` towards `b`. The source shows the outward wording."""
    return (a, b) if wording.casefold() == kind['outward'].casefold() else (b, a)


def opposite(kind, wording):
    return kind['inward'] if wording.casefold() == kind['outward'].casefold() else kind['outward']


def remember_side(snapshot, kind, issue, source, destination):
    """Record a new link as `issue` (one of its two ends) now sees it."""
    if issue == source:
        snapshot.setdefault(issue, []).append({'type': kind, 'outwardIssue': {'key': destination}})
    else:
        snapshot.setdefault(issue, []).append({'type': kind, 'inwardIssue': {'key': source}})


def remember(snapshot, kind, source, destination):
    remember_side(snapshot, kind, source, source, destination)
    remember_side(snapshot, kind, destination, source, destination)


class Stop(Exception):
    """Ends a run early after the current state has been recorded."""


class Linker:
    def __init__(self, client, connection, snapshot):
        self.client, self.connection, self.snapshot = client, connection, snapshot
        self.order = link_order(connection)
        self.checked = False

    def ensure(self, item, kind, a, wording, b):
        """Make `a` show `wording` towards `b`, once. Records the state on item."""
        if shows(self.snapshot.get(a, []), wording, b):
            item['state'], item['error'] = 'created', ''
            return
        source, destination = ends(kind, a, wording, b)
        first, second = (source, destination) if self.order == 'standard' else (destination, source)
        try:
            self.client.request('/issueLink', {'type': {'name': kind['name']}, 'inwardIssue': {'key': first}, 'outwardIssue': {'key': second}})
        except JiraAuthError:
            item['state'], item['error'] = 'failed', 'Your Jira session ended before this link was created.'
            raise
        except JiraError as error:
            item['state'] = 'failed'
            item['error'] = (f'{b} doesn’t exist in Jira, or you can’t see it.' if error.code == 'JIRA_NOT_FOUND'
                             else 'Jira didn’t answer. Retry to check and create this link.' if error.code == 'JIRA_UNAVAILABLE'
                             else reason(error, {}))
            if error.code == 'JIRA_UNAVAILABLE':
                raise Stop('Jira stopped answering while creating links. Retry when Jira is back; links are checked before they’re created again.')
            return
        item['state'], item['error'] = 'created', ''
        if self.checked or kind['inward'].casefold() == kind['outward'].casefold():
            remember(self.snapshot, kind, source, destination)
            return
        # The first link of a run is read back: it proves Jira puts the two issues the right way round.
        fresh = read_links(self.client, [a]).get(a, [])
        self.snapshot[a] = fresh
        if shows(fresh, wording, b):
            self.checked = True
            remember_side(self.snapshot, kind, b, source, destination)
            return
        if shows(fresh, opposite(kind, wording), b):
            set_link_order(self.connection, 'swapped' if self.order == 'standard' else 'standard')
            item['state'] = 'failed'
            item['error'] = (f'Jira made this link the wrong way round: {a} now shows “{opposite(kind, wording)}” {b}. '
                             f'Remove that link in Jira, then retry. The app has learned the right order and will create it correctly.')
            raise Stop('The first new link came out the wrong way round in Jira, so no more links were created. '
                       'Remove that one link in Jira, then retry.')
        item['state'], item['error'] = 'failed', 'Jira accepted this link but doesn’t show it. Check the issue in Jira.'
        raise Stop('Jira accepted a link but doesn’t show it, so no more links were created. Check Jira, then retry.')


def run(session, connection, plan):
    options = load_options(session, connection)
    plan = normalize_plan(plan, options)
    with RUNNING_LOCK:
        if plan['id'] in RUNNING:
            raise JiraError('This batch is already being created.', code='BATCH_RUNNING')
        RUNNING.add(plan['id'])
    try:
        record = merge(load(connection, plan['id']), plan)
        if record.get('closed'):
            raise JiraError('This batch was closed. Start a new batch.', code='BATCH_CLOSED')
        record['status'] = 'running'
        save(connection, record)
        try:
            _run(session['client'], connection, options, record)
        except Stop as stop:
            record['message'] = str(stop)
        except JiraAuthError:
            record['status'] = 'partial'
            record['message'] = 'Your Jira session ended. Reconnect to Jira, then retry; nothing already created will be created again.'
            save(connection, record)
            raise
        record['status'] = status(record)
        if not record['message']:
            record['message'] = summary(record)
        save(connection, record)
        return record
    finally:
        with RUNNING_LOCK:
            RUNNING.discard(plan['id'])


def _run(client, connection, options, record):
    me = options['user']
    change = record['change']
    if change['state'] == 'uncertain':
        raise Stop('Check Jira for the new Change first: type its key, or tell the app it wasn’t created.')
    if change['mode'] == 'existing' and change['state'] != 'existing':
        try:
            found = lookup_change(client, options, change['key'])
        except JiraError as error:
            if error.code in ('JIRA_AUTH_REQUIRED', 'JIRA_UNAVAILABLE'):
                raise
            change['state'], change['error'] = 'failed', str(error)
            raise Stop(f'{error} Nothing was created.')
        change.update(key=found['key'], summary=found['summary'], businessService=found['businessService'], state='existing', error='')
        save(connection, record)
    elif change['mode'] == 'new' and change['state'] in ('pending', 'failed'):
        fields = options['change']['fields']
        attempt(change, lambda: create_issue(client, CHANGE, fields, change['fields'], me), fields)
        change['summary'] = change['fields'].get('Summary', '')
        save(connection, record)
        if change['state'] != 'created':
            raise Stop('The Change wasn’t created, so no Stories were created. ' + change['error'])
    story_fields = options['story']['fields']
    for story in record['stories']:
        if story['state'] not in ('pending', 'failed'):
            continue
        keep_going = attempt(story, lambda: create_issue(client, STORY, story_fields, story['fields'], me), story_fields)
        save(connection, record)
        if not keep_going:
            raise Stop(f'Jira stopped answering while creating Story #{story["row"]}. Check Jira for it before retrying.')
    for story in record['stories']:
        if story['state'] == 'created' and (story.get('extra') or {}).get('state', 'pending') in ('pending', 'failed'):
            apply_extra(client, story, story_fields)
            save(connection, record)
    created = {s['row']: s['key'] for s in record['stories'] if s['state'] == 'created'}
    if not created:
        return
    parent = options['parentLink']
    types = {t['id']: t for t in options['linkTypes']}
    external = {l['target'] for s in record['stories'] for l in s['links'] if not l['target'].startswith('#')}
    linker = Linker(client, connection, read_links(client, sorted(set(created.values()))))
    for story in record['stories']:
        if story['row'] in created and story['parent']['state'] != 'verified':
            linker.ensure(story['parent'], parent, story['key'], PARENT_WORD, change['key'])
            save(connection, record)
    for story in record['stories']:
        for link in story['links']:
            if link['state'] == 'verified':
                continue
            if story['row'] not in created:
                link['state'], link['error'] = 'waiting', f'Waits for Story #{story["row"]} to be created.'
                continue
            target = created.get(int(link['target'][1:])) if link['target'].startswith('#') else link['target']
            if not target:
                link['state'], link['error'] = 'waiting', f'Waits for Story {link["target"]} to be created.'
                continue
            link['targetKey'] = target
            linker.ensure(link, types[link['typeId']], story['key'], link['wording'], target)
            save(connection, record)
    verify(client, record, parent, types, external)


def verify(client, record, parent, types, external):
    """Read every created Story back and confirm each link Jira says it has."""
    keys = sorted({s['key'] for s in record['stories'] if s['state'] == 'created'})
    fresh = read_links(client, keys)
    for story in record['stories']:
        if story['state'] != 'created':
            continue
        links = fresh.get(story['key'])
        if links is None:
            story['error'] = 'Jira didn’t return this Story when it was read back.'
            continue
        if story['parent']['state'] in ('created', 'verified'):
            ok = shows(links, PARENT_WORD, record['change']['key'])
            story['parent'] = {'state': 'verified' if ok else 'failed', 'error': '' if ok else 'Jira doesn’t show the Change as this Story’s parent.'}
        for link in story['links']:
            if link['state'] in ('created', 'verified'):
                ok = shows(links, link['wording'], link['targetKey'])
                link['state'], link['error'] = ('verified', '') if ok else ('failed', 'Jira doesn’t show this link.')


def status(record):
    stories = record['stories']
    if record['change']['state'] in ('created', 'existing') and all(
            s['state'] == 'created' and s['parent']['state'] == 'verified' and all(l['state'] == 'verified' for l in s['links'])
            and (s.get('extra') or {}).get('state', 'none') in ('none', 'done')
            for s in stories):
        return 'done'
    return 'partial'


def summary(record):
    made = sum(s['state'] == 'created' for s in record['stories'])
    change = record['change']
    head = f"Created {change['key']} and " if change['state'] == 'created' else f"Under {change['key']}: " if change.get('key') else ''
    if record['status'] == 'done':
        return f'{head}{made} Stor{"y" if made == 1 else "ies"}, all linked and checked in Jira.'
    return f'{head}{made} of {len(record["stories"])} Stories created. Some items need attention; retry does only what’s missing.'


def resolve(session, connection, body):
    """Settle an 'uncertain' create: the key Jira made, or confirmation that it wasn't created."""
    record = load(connection, str(body.get('id') or ''))
    if not record:
        raise JiraError('Batch not found.', code='BATCH_NOT_FOUND')
    target = body.get('target')
    item = record['change'] if target == 'change' else next((s for s in record['stories'] if s['row'] == target), None)
    if item is None or item['state'] != 'uncertain':
        raise JiraError('That item isn’t waiting for a check.', code='BATCH_INVALID')
    key = str(body.get('key') or '').strip().upper()
    if not key:
        item['state'], item['error'] = 'pending', ''
    else:
        if not KEY.fullmatch(key):
            raise JiraError('Enter an issue key like DEV-101.', code='INVALID_KEY')
        kind = CHANGE[1] if target == 'change' else STORY[1]
        try:
            issue = session['client'].request(f'/issue/{key}?fields=summary,issuetype')
        except JiraError as error:
            if error.code == 'JIRA_NOT_FOUND':
                raise JiraError(f'{key} doesn’t exist in Jira, or you can’t see it.', code='NOT_FOUND') from None
            raise
        found = str(((issue.get('fields') or {}).get('issuetype') or {}).get('name', ''))
        if found.casefold() != kind.casefold():
            raise JiraError(f'{key} is a {found or "different issue type"}, not a {kind}.', code='WRONG_TYPE')
        item['key'], item['state'], item['error'] = str(issue.get('key') or key), 'created', ''
    record['status'] = 'partial'
    record['message'] = 'Updated. Retry to finish the batch.'
    save(connection, record)
    return record


def handle(path, session, body, connection):
    """POST /api/jira/batch/*; runs under the Jira session lock."""
    if path == '/api/jira/batch/options':
        return load_options(session, connection, refresh=body.get('refresh') is True)
    if path == '/api/jira/batch/change':
        return lookup_change(session['client'], load_options(session, connection), body.get('key'))
    if path == '/api/jira/batch/run':
        return {'batch': run(session, connection, body.get('batch'))}
    if path == '/api/jira/batch/resolve':
        return {'batch': resolve(session, connection, body)}
    raise JiraError('Unknown batch operation.')


# ---------- Local routes (no Jira session) ----------

def get_response(path, connection):
    """GET /api/issue-batches/current or /api/issue-batches?id= → (status, payload)."""
    parts = urlsplit(path)
    if parts.path == '/api/issue-batches/current':
        return 200, {'batch': current(connection)}
    batch_id = parse_qs(parts.query).get('id', [''])[0]
    if parts.path != '/api/issue-batches' or not BATCH_ID.fullmatch(batch_id):
        return 404, {'error': 'Not found'}
    return 200, {'batch': load(connection, batch_id)}


def close(connection, body):
    record = load(connection, str(body.get('id') or ''))
    if not record:
        return {'message': 'Nothing to close.'}
    if record['id'] in RUNNING:
        raise ValueError('This batch is still being created.')
    record['closed'] = True
    save(connection, record)
    return {'message': 'Batch closed.'}


TEMPLATE_COLUMNS = ['Row', 'Type', 'Summary', 'Description', 'Business Service', 'Dev Time', 'Candidate', 'Reporter', 'Links',
                    'Change Key', 'Customer', 'Assignee', 'Primary Customer', 'Change Type']


def template(options=None, info=None):
    """The Excel template: a Batch sheet (read on import) and a Help sheet (ignored)."""
    from excel_export import workbook
    batch = [TEMPLATE_COLUMNS,
             ['', 'Change', '', '', '', '', '', '', '', '', DEFAULTS['Customer'], DEFAULTS['Assignee'], DEFAULTS['Primary Customer'], DEFAULTS['Change Type']],
             [1, 'Story', '', '', '', '', 'No', '', '', '', '', '', '', ''],
             [2, 'Story', '', '', '', '', 'No', '', '', '', '', '', '', ''],
             [3, 'Story', '', '', '', '', 'No', '', '', '', '', '', '', '']]
    _, others = link_types(info or {})
    wordings = sorted({w for t in others for w in (t['outward'], t['inward']) if w}, key=str.casefold)
    choices = lambda label: ', '.join(o['label'] for o in ((options or {}).get('change', {}).get('fields', {}).get(label, {}).get('options') or []))
    help_rows = [['Column', 'How to fill it'],
                 ['Row', 'Story number. Links refer to it as #1, #2 … Leave it empty on the Change row.'],
                 ['Type', 'Change (exactly one row) or Story.'],
                 ['Summary', 'Change row: the new Change summary. Story rows: the Story summary.'],
                 ['Description', 'Story rows: optional story description.'],
                 ['Business Service', f'A name used in Jira, e.g. {org_config.get("sampleBusinessService", "Customer Accounts")}, or Name (ASSET-1001), or just the CMDB key.'],
                 ['Dev Time', 'Story rows: development hours, e.g. 24. Optional.'],
                 ['Candidate', 'Story rows: Yes or No (empty means No).'],
                 ['Reporter', 'Story rows: Jira login name. Leave empty to be the reporter yourself.'],
                 ['Links', 'Story rows: wording then target, separated by ; — e.g. is blocked by #1; relates to DEV-101'],
                 ['Change Key', 'Change row: an existing Change key such as CHG-1001. Leave the other Change columns empty then.'],
                 ['Customer', f'Change row: a name used in Jira (default {DEFAULTS["Customer"]}) or its CMDB key.'],
                 ['Assignee', 'Change row: Jira login name (default APM).'],
                 ['Primary Customer', 'Change row: ' + (choices('Primary Customer') or 'Primary or Secondary') + ' (default Primary).'],
                 ['Change Type', 'Change row: ' + (choices('Change Type') or 'Normal, Standard, R&D or V&V') + ' (default Normal).'],
                 ['Link wordings', ', '.join(wordings) if wordings else 'Connect Jira and download the template again to list your Jira’s link wordings.'],
                 ['Importing', 'Import fills the Batch issue creator screen. Nothing is sent to Jira until you review and confirm.']]
    return workbook([('Batch', batch), ('Help', help_rows)])


def template_response(handler):
    """GET /api/jira/batch/template.xlsx: uses the Jira session only for link wordings and choices."""
    from jira_routes import LOCK, SESSIONS, token_from
    with LOCK:
        session = SESSIONS.get(token_from(handler))
    cached = (session or {}).get('batchOptions')
    return template(cached['data'] if cached else None, (session or {}).get('info'))


def parse_upload(raw, file_type):
    """POST /api/issue-batches/parse: the first sheet's rows, for the screen to check and fill in."""
    import csv
    import io
    if file_type == 'xlsx':
        from excel_reader import read_xlsx
        headers, rows = read_xlsx(raw)
    elif file_type == 'csv':
        reader = csv.DictReader(io.StringIO(raw.decode('utf-8-sig')))
        headers, rows = reader.fieldnames or [], list(reader)
    else:
        raise ValueError('Choose the .xlsx template (or a UTF-8 .csv with the same columns).')
    missing = [c for c in ('Type', 'Summary') if c not in headers]
    if missing:
        raise ValueError('This file isn’t the batch template. Missing columns: ' + ', '.join(missing) + '.')
    if len(rows) > 1000:
        raise ValueError(f'The template holds one Change and up to {MAX_STORIES} Stories.')
    return {'rows': [{column: str(row.get(column) or '').strip() for column in TEMPLATE_COLUMNS} for row in rows]}
