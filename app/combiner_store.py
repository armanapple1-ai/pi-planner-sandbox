"""Combiner: one table (a collection) that many teams fill, each in its own part; validation, combining and the log.

Cells are stored as text keyed by column id, so renaming a column keeps its data. Invalid values are kept
and marked (people may save half-finished work); the server is the only judge of what is invalid.
"""
import json
import re
import secrets
from datetime import datetime, timezone

from team_scope import TEAMS

TYPES = ('text', 'number', 'email', 'dropdown', 'multi')
MAX_COLUMNS, MAX_OPTIONS, MAX_ROWS, MAX_CELL, MAX_TEAMS = 40, 50, 2000, 2000, 60
# The same separators the old on-call script split banks on: , ، ؛ ; /
SEPARATORS = re.compile(r'[,،؛;/]')
EMAIL = re.compile(r'[^@\s<>",;]+@[^@\s<>",;]+\.[^@\s<>",;]+')
DIGITS = str.maketrans('۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩', '01234567890123456789')
NOT_FOUND = 'This collection is not available. It may have been archived or the link is wrong.'


class CombinerRefused(Exception):
    def __init__(self, code, status, message):
        super().__init__(message)
        self.code, self.status, self.message = code, status, message


class CombinerConflict(Exception):
    def __init__(self, message, current):
        super().__init__(message)
        self.current = current


def initialize(c):
    c.execute('CREATE TABLE IF NOT EXISTS combiner_workbooks (collection TEXT NOT NULL, team TEXT NOT NULL, snapshot TEXT NOT NULL, version INTEGER NOT NULL, row_revision TEXT NOT NULL, PRIMARY KEY(collection,team))')
    c.executescript('''
        CREATE TABLE IF NOT EXISTS combiner_collections (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
            settings TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS combiner_rows (
            id INTEGER PRIMARY KEY AUTOINCREMENT, collection TEXT NOT NULL, team TEXT NOT NULL,
            position REAL NOT NULL, cells TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
            updated TEXT NOT NULL, updated_by TEXT NOT NULL DEFAULT '');
        CREATE INDEX IF NOT EXISTS combiner_rows_team ON combiner_rows(collection, team, position);
        CREATE TABLE IF NOT EXISTS combiner_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT, collection TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL,
            action TEXT NOT NULL, part TEXT NOT NULL DEFAULT '', round TEXT NOT NULL DEFAULT '',
            row_count INTEGER NOT NULL DEFAULT 0, snapshot TEXT NOT NULL DEFAULT '[]');
    ''')


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def fold(value):
    return ' '.join(str(value or '').split()).casefold()


# ---------------------------------------------------------------- settings

def text(value, label, low, high):
    if value is None: value = ''
    if not isinstance(value, str): raise ValueError(f'{label} must be text.')
    value = value.strip()
    if len(value) < low: raise ValueError(f'{label} is required.' if low == 1 else f'{label} is too short.')
    if len(value) > high: raise ValueError(f'{label} must be at most {high} characters.')
    return value


def number_or_none(value, label):
    if value in (None, ''): return None
    if isinstance(value, bool): raise ValueError(f'{label} must be a number.')
    try: result = float(str(value).translate(DIGITS))
    except ValueError: raise ValueError(f'{label} must be a number.') from None
    if result != result or result in (float('inf'), float('-inf')): raise ValueError(f'{label} must be a number.')
    return result


def clean_column(raw, taken):
    if not isinstance(raw, dict): raise ValueError('Each column must be an object.')
    name = text(raw.get('name'), 'Column name', 1, 60)
    column_id = raw.get('id')
    if not (isinstance(column_id, str) and re.fullmatch(r'c[0-9a-z]{1,12}', column_id)) or column_id in taken:
        column_id = 'c' + secrets.token_hex(4)
    kind = raw.get('type', 'text')
    if kind not in TYPES: raise ValueError(f'Column "{name}" has an unknown type.')
    options, seen = [], set()
    for option in raw.get('options') or []:
        option = text(option, f'An option of "{name}"', 1, 100)
        if fold(option) in seen: continue
        seen.add(fold(option)); options.append(option)
    if len(options) > MAX_OPTIONS: raise ValueError(f'Column "{name}" can have at most {MAX_OPTIONS} options.')
    if kind == 'dropdown' and not options: raise ValueError(f'Dropdown column "{name}" needs at least one option.')
    column = {'id': column_id, 'name': name, 'type': kind, 'options': options if kind in ('dropdown', 'multi') else [],
              'required': bool(raw.get('required')), 'unique': bool(raw.get('unique')), 'hidden': bool(raw.get('hidden')),
              'min': None, 'max': None, 'default': ''}
    if kind == 'number':
        column['min'], column['max'] = number_or_none(raw.get('min'), f'Minimum of "{name}"'), number_or_none(raw.get('max'), f'Maximum of "{name}"')
        if column['min'] is not None and column['max'] is not None and column['min'] > column['max']:
            raise ValueError(f'Minimum of "{name}" is larger than its maximum.')
    default = raw.get('default') or ''
    if default:
        value, error = normalize(column, text(default, f'Default of "{name}"', 0, 200))
        if error: raise ValueError(f'Default of "{name}": {error}')
        column['default'] = value
    return column


def clean_settings(body, previous=None):
    """Settings from the author's form. Columns missing from the new list are kept hidden, never dropped."""
    previous = previous or {}
    raw_columns = body.get('columns')
    if not isinstance(raw_columns, list) or not raw_columns: raise ValueError('Add at least one column.')
    columns, taken, names = [], set(), set()
    for raw in raw_columns:
        column = clean_column(raw, taken)
        if not column['hidden']:
            if fold(column['name']) in names: raise ValueError(f'Two columns are named "{column["name"]}".')
            names.add(fold(column['name']))
        taken.add(column['id']); columns.append(column)
    for old in previous.get('columns', []):
        if old['id'] not in taken: columns.append({**old, 'hidden': True})
    visible = [c for c in columns if not c['hidden']]
    if not visible: raise ValueError('Add at least one column.')
    if len(columns) > MAX_COLUMNS: raise ValueError(f'A collection can have at most {MAX_COLUMNS} columns, including removed ones.')
    by_id = {c['id']: c for c in visible}

    def pick(key, kinds, label):
        value = body.get(key) or ''
        if not value: return ''
        if value not in by_id or by_id[value]['type'] not in kinds: raise ValueError(f'Choose a valid {label}.')
        return value

    teams = body.get('teams')
    if not isinstance(teams, list) or not teams: raise ValueError('Choose at least one team.')
    teams = list(dict.fromkeys(teams))
    if any(t not in TEAMS for t in teams) or len(teams) > MAX_TEAMS: raise ValueError('Choose teams from the configured team list.')
    status = pick('statusColumn', ('dropdown',), 'status column')
    split = pick('splitColumn', ('text', 'dropdown', 'multi', 'email', 'number'), 'split column')
    email = pick('emailColumn', ('email',), 'email column')
    names_ = [n for n in (body.get('nameColumns') or []) if n in by_id][:4]
    status_options = by_id[status]['options'] if status else []
    known = {fold(o): o for o in status_options}
    filter_values = [known[fold(v)] for v in (body.get('filterValues') or []) if isinstance(v, str) and fold(v) in known]
    colors = {}
    for key, value in (body.get('colors') or {}).items():
        if fold(key) in known and isinstance(value, str) and re.fullmatch(r'#[0-9A-Fa-f]{6}', value): colors[known[fold(key)]] = value.upper()
    raw_templates = body.get('templates') or {}
    if not isinstance(raw_templates, dict): raise ValueError('Email templates must be an object.')
    person = {}
    for key, value in (raw_templates.get('person') or {}).items():
        if fold(key) in known and isinstance(value, str) and value.strip(): person[known[fold(key)]] = text(value, f'Email for {key}', 0, 8000)
    templates = {'managerSubject': text(raw_templates.get('managerSubject'), 'Manager email subject', 0, 300),
                 'managerBody': text(raw_templates.get('managerBody'), 'Manager email', 0, 8000),
                 'personSubject': text(raw_templates.get('personSubject'), 'Person email subject', 0, 300),
                 'person': person}
    manager = [m.strip() for m in re.split(r'[;,\s]+', text(body.get('managerTo'), 'Manager email', 0, 500)) if m.strip()]
    if any(not EMAIL.fullmatch(m) for m in manager): raise ValueError('Manager email must be email addresses separated by ;')
    recipients = body.get('recipients', (previous or {}).get('recipients'))
    if recipients is not None:
        if not isinstance(recipients, list) or len(recipients) > 100: raise ValueError('Choose at most 100 company usernames.')
        if any(not isinstance(v, str) or not re.fullmatch(r'[\w.@-]{1,120}', v.strip()) for v in recipients):
            raise ValueError('Use company usernames, separated by semicolons.')
        recipients = list(dict.fromkeys(v.strip().casefold() for v in recipients))
    template_rows = body.get('templateRows', (previous or {}).get('templateRows', []))
    if not isinstance(template_rows, list) or len(template_rows) > (2000 if body.get('workbook', (previous or {}).get('workbook')) else 100) or any(not isinstance(r, dict) for r in template_rows):
        raise ValueError('A template can have at most 100 starter rows.')
    template_rows = [{key: text(value, 'Starter cell', 0, MAX_CELL) for key, value in row.items() if key in by_id} for row in template_rows]
    template_rows = [row for row in template_rows if any(row.values())]
    from combiner_workbooks import clean as clean_workbook, rows as workbook_rows
    workbook = body.get('workbook', (previous or {}).get('workbook'))
    if workbook is not None:
        workbook = clean_workbook(workbook)
        template_rows = [r['cells'] for r in workbook_rows(workbook, [col for col in columns if not col.get('hidden')])]
    return {'workbook':workbook, 'recipients': recipients, 'templateRows': template_rows, 'columns': columns, 'teams': teams, 'statusColumn': status, 'splitColumn': split, 'emailColumn': email,
            'nameColumns': names_, 'filterValues': filter_values, 'colors': colors, 'templates': templates,
            'managerTo': '; '.join(manager)}


# ---------------------------------------------------------------- cell values

def split_values(value):
    out, seen = [], set()
    for part in SEPARATORS.split(str(value or '')):
        part = ' '.join(part.split())
        if part and part.casefold() not in ('nan', 'none') and fold(part) not in seen:
            seen.add(fold(part)); out.append(part)
    return out


def normalize(column, value):
    """(stored text, error or None). Invalid input is kept as typed so nobody loses work."""
    if value is None: value = ''
    if isinstance(value, bool): value = str(value)
    if isinstance(value, (int, float)): value = repr(value) if isinstance(value, float) else str(value)
    if not isinstance(value, str): raise ValueError('Cell values must be text.')
    if len(value) > MAX_CELL: raise ValueError(f'A cell can hold at most {MAX_CELL} characters.')
    value = value.strip()
    kind = column['type']
    if value == '': return '', ('Required' if column.get('required') else None)
    if kind == 'number':
        plain = value.translate(DIGITS).replace('٬', '').replace('٫', '.')
        try: number = float(plain if re.fullmatch(r'[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?', plain) else 'x')
        except ValueError: return value, 'Not a number'
        stored = str(int(number)) if number.is_integer() and abs(number) < 1e15 else repr(number)
        if column.get('min') is not None and number < column['min']: return stored, f'Smaller than {column["min"]:g}'
        if column.get('max') is not None and number > column['max']: return stored, f'Larger than {column["max"]:g}'
        return stored, None
    if kind == 'email':
        return value, (None if EMAIL.fullmatch(value) else 'Not an email address')
    if kind == 'dropdown':
        found = next((o for o in column['options'] if fold(o) == fold(value)), None)
        return (found, None) if found else (value, 'Not in the list')
    if kind == 'multi':
        parts = split_values(value)
        if column['options']:
            known = {fold(o): o for o in column['options']}
            unknown = [p for p in parts if fold(p) not in known]
            parts = [known.get(fold(p), p) for p in parts]
            if unknown: return ', '.join(parts), f'Not in the list: {", ".join(unknown)}'
        return ', '.join(parts), None
    return value, None


def visible_columns(settings):
    return [c for c in settings['columns'] if not c['hidden']]


def validate(settings, rows):
    """{row id: {column id: message}} for every row of the collection (unique checks span all teams)."""
    columns = visible_columns(settings)
    errors = {row['id']: {} for row in rows}
    for column in columns:
        seen = {}
        for row in rows:
            stored, error = normalize(column, row['cells'].get(column['id'], ''))
            if error: errors[row['id']][column['id']] = error
            elif column['unique'] and stored:
                key = fold(stored)
                if key in seen:
                    first = seen[key]
                    errors[row['id']][column['id']] = f'Duplicate (also in {first["team"]})'
                    errors[first['id']].setdefault(column['id'], f'Duplicate (also in {row["team"]})')
                else: seen[key] = row
    return errors


# ---------------------------------------------------------------- collections

def row_payload(row, errors=None):
    cells = row['cells'] if isinstance(row['cells'], dict) else json.loads(row['cells'])
    return {'id': row['id'], 'team': row['team'], 'position': row['position'], 'cells': cells,
            'version': row['version'], 'updated': row['updated'], 'updatedBy': row['updated_by'],
            'errors': (errors or {}).get(row['id'], {})}


def load(c, collection_id, include_archived=True):
    row = c.execute('SELECT * FROM combiner_collections WHERE id=?', (str(collection_id),)).fetchone()
    if row is None or (row['archived'] and not include_archived): raise CombinerRefused('COMBINER_NOT_FOUND', 404, NOT_FOUND)
    return {'id': row['id'], 'owner': row['owner'], 'title': row['title'], 'description': row['description'],
            'settings': json.loads(row['settings']), 'created': row['created'], 'updated': row['updated'],
            'archived': bool(row['archived'])}


def rows_of(c, collection_id, team=None):
    sql, args = 'SELECT * FROM combiner_rows WHERE collection=?', [collection_id]
    if team is not None: sql, args = sql + ' AND team=?', args + [team]
    return [{**dict(r), 'cells': json.loads(r['cells'])} for r in c.execute(sql + ' ORDER BY team, position, id', args)]


def team_status(collection, rows, errors):
    status = {team: {'team': team, 'rows': 0, 'invalid': 0, 'updated': '', 'updatedBy': ''} for team in collection['settings']['teams']}
    for row in rows:
        entry = status.get(row['team'])
        if entry is None: continue
        entry['rows'] += 1
        entry['invalid'] += len(errors.get(row['id'], {}))
        if row['updated'] > entry['updated']: entry['updated'], entry['updatedBy'] = row['updated'], row['updated_by']
    return list(status.values())


def summary(c, collection):
    rows = rows_of(c, collection['id'])
    errors = validate(collection['settings'], rows)
    return {k: collection[k] for k in ('id', 'owner', 'title', 'description', 'updated', 'archived')} | {
        'teams': team_status(collection, rows, errors), 'rowCount': len(rows)}


def create(c, owner, body):
    title = text(body.get('title'), 'Title', 1, 120)
    description = text(body.get('description'), 'Description', 0, 2000)
    settings = clean_settings(body)
    collection_id, stamp = secrets.token_urlsafe(9), now()
    c.execute('INSERT INTO combiner_collections VALUES (?,?,?,?,?,?,?,0)',
              (collection_id, owner, title, description, json.dumps(settings, ensure_ascii=False), stamp, stamp))
    log(c, collection_id, owner, 'create')
    if settings['templateRows']:
        collection = load(c, collection_id)
        for team in settings['teams']:
            add_rows(c, collection, team, [{'cells': row} for row in settings['templateRows']], owner)
    return collection_id


def update(c, collection, actor, body):
    title = text(body.get('title'), 'Title', 1, 120)
    description = text(body.get('description'), 'Description', 0, 2000)
    settings = clean_settings(body, collection['settings'])
    c.execute('UPDATE combiner_collections SET title=?, description=?, settings=?, updated=?, archived=? WHERE id=?',
              (title, description, json.dumps(settings, ensure_ascii=False), now(), int(bool(body.get('archived'))), collection['id']))
    log(c, collection['id'], actor, 'settings')


def log(c, collection_id, actor, action, part='', round_='', snapshot=None):
    c.execute('INSERT INTO combiner_log(collection,at,by,action,part,round,row_count,snapshot) VALUES (?,?,?,?,?,?,?,?)',
              (collection_id, now(), actor, action, part, round_, len(snapshot or []), json.dumps(snapshot or [], ensure_ascii=False)))


def history(c, collection_id):
    return [{'at': r['at'], 'by': r['by'], 'action': r['action'], 'part': r['part'], 'round': r['round'], 'rows': r['row_count']}
            for r in c.execute('SELECT * FROM combiner_log WHERE collection=? ORDER BY id DESC LIMIT 200', (collection_id,))]


# ---------------------------------------------------------------- rows

def require_team(collection, team):
    if team not in collection['settings']['teams']:
        raise CombinerRefused('COMBINER_NOT_FOUND', 404, f'{team or "This team"} is not part of this collection.')


def clean_cells(collection, cells, base=None):
    if not isinstance(cells, dict): raise ValueError('Cells must be an object.')
    columns = {c['id']: c for c in visible_columns(collection['settings'])}
    result = dict(base or {})
    for key, value in cells.items():
        if key not in columns: continue
        result[key] = normalize(columns[key], value)[0]
    return result


def add_rows(c, collection, team, rows, actor, after=None):
    require_team(collection, team)
    if not isinstance(rows, list) or not rows: raise ValueError('Add at least one row.')
    count = c.execute('SELECT COUNT(*) FROM combiner_rows WHERE collection=? AND team=?', (collection['id'], team)).fetchone()[0]
    if count + len(rows) > MAX_ROWS: raise ValueError(f'A team can have at most {MAX_ROWS} rows.')
    defaults = {col['id']: col['default'] for col in visible_columns(collection['settings']) if col['default']}
    top = c.execute('SELECT MAX(position) FROM combiner_rows WHERE collection=? AND team=?', (collection['id'], team)).fetchone()[0] or 0
    stamp, created = now(), []
    for n, raw in enumerate(rows, 1):
        given = raw.get('cells', {}) if isinstance(raw, dict) else None
        cells = clean_cells(collection, given, defaults)
        cursor = c.execute('INSERT INTO combiner_rows(collection,team,position,cells,version,updated,updated_by) VALUES (?,?,?,?,1,?,?)',
                           (collection['id'], team, top + n, json.dumps(cells, ensure_ascii=False), stamp, actor))
        created.append(cursor.lastrowid)
    return created


def find_row(c, collection, row_id):
    row = c.execute('SELECT * FROM combiner_rows WHERE id=? AND collection=?', (row_id, collection['id'])).fetchone()
    if row is None: raise CombinerRefused('COMBINER_ROW_GONE', 404, 'This row was deleted by someone else. Reload the table.')
    return row


def update_row(c, collection, row_id, cells, version, actor):
    row = find_row(c, collection, row_id)
    require_team(collection, row['team'])
    if version != row['version']:
        raise CombinerConflict(f'{row["updated_by"] or "Someone"} changed this row while you were editing it.', row_payload(row))
    merged = clean_cells(collection, cells, json.loads(row['cells']))
    c.execute('UPDATE combiner_rows SET cells=?, version=version+1, updated=?, updated_by=? WHERE id=?',
              (json.dumps(merged, ensure_ascii=False), now(), actor, row_id))
    return find_row(c, collection, row_id)


def delete_row(c, collection, row_id):
    row = find_row(c, collection, row_id)
    require_team(collection, row['team'])
    c.execute('DELETE FROM combiner_rows WHERE id=?', (row_id,))


# ---------------------------------------------------------------- combining

def combine(collection, rows, filter_values=None, include_invalid=True):
    """Filter by status, drop exact duplicates, split by the split column. Parts sorted by name."""
    settings = collection['settings']
    columns = visible_columns(settings)
    errors = validate(settings, rows)
    status = settings['statusColumn']
    wanted = settings['filterValues'] if filter_values is None else filter_values
    wanted = {fold(v) for v in wanted or []}
    kept, invalid, seen, duplicates = [], [], set(), 0
    for row in rows:
        if row['team'] not in settings['teams']: continue
        if status and wanted and fold(row['cells'].get(status)) not in wanted: continue
        if errors.get(row['id']):
            invalid.append({**row_out(row), 'errors': errors[row['id']]})
            if not include_invalid: continue
        key = tuple(fold(row['cells'].get(col['id'])) for col in columns)
        if key in seen:
            duplicates += 1
            continue
        seen.add(key); kept.append(row)
    split = settings['splitColumn']
    parts, unassigned = {}, 0
    for row in kept:
        values = split_values(row['cells'].get(split)) if split else ['']
        if not values: unassigned += 1
        for value in values:
            entry = parts.setdefault(fold(value), {'name': value, 'rows': []})
            entry['rows'].append({**row_out(row), 'cells': {**row['cells'], **({split: value} if split else {})}})
    result = []
    for key in sorted(parts, key=lambda k: parts[k]['name'].casefold()):
        part = parts[key]
        counts = {}
        for row in part['rows']:
            value = row['cells'].get(status, '') if status else ''
            counts[value] = counts.get(value, 0) + 1
        result.append({**part, 'total': len(part['rows']), 'counts': counts})
    return {'parts': result, 'invalid': invalid, 'duplicates': duplicates, 'unassigned': unassigned,
            'columns': [{'id': c['id'], 'name': c['name'], 'type': c['type']} for c in columns]}


def row_out(row):
    return {'id': row['id'], 'team': row['team'], 'version': row['version'], 'cells': dict(row['cells'])}


def find_part(result, name):
    part = next((p for p in result['parts'] if fold(p['name']) == fold(name)), None)
    if part is None: raise CombinerRefused('COMBINER_NO_PART', 404, f'There are no rows for "{name}" any more. Combine again.')
    return part


def finish(c, collection, actor, part_name, round_, expected, filter_values, include_invalid):
    """Snapshot one part and reset its rows' status to the default, refusing if anything changed since combining."""
    status = collection['settings']['statusColumn']
    if not status: raise ValueError('Choose a status column in the collection settings before finishing a part.')
    default = next(c_['default'] for c_ in collection['settings']['columns'] if c_['id'] == status)
    part = find_part(combine(collection, rows_of(c, collection['id']), filter_values, include_invalid), part_name)
    current = {row['id']: row['version'] for row in part['rows']}
    if not isinstance(expected, list) or {int(r.get('id', 0)): r.get('version') for r in expected if isinstance(r, dict)} != current:
        raise CombinerRefused('COMBINER_CHANGED', 409, 'Rows changed since you combined. Combine again, check the files and drafts, then finish.')
    stamp = now()
    for row_id in current:
        row = find_row(c, collection, row_id)
        cells = json.loads(row['cells']); cells[status] = default
        c.execute('UPDATE combiner_rows SET cells=?, version=version+1, updated=?, updated_by=? WHERE id=?',
                  (json.dumps(cells, ensure_ascii=False), stamp, actor, row_id))
    log(c, collection['id'], actor, 'finish', part['name'], round_, part['rows'])
    return len(current)


# ---------------------------------------------------------------- the on-call starter

ON_CALL_TEMPLATES = {
    'managerSubject': 'گزارش تجمیعی آنکال / آنسایت - {part}',
    'managerBody': 'با سلام و احترام\nلیست تجمیعی آنکال آنسایت بانک {part} - {round} تقدیم حضورتان می‌گردد.\n'
                   'تعداد کل: {total} نفر\n- آنکال: {count:On call} نفر\n- آنسایت: {count:On site} نفر\nبا تشکر',
    'personSubject': '{round}',
    'person': {'On site': 'با سلام و احترام\n{name} عزیز\nخواهشمند است نسبت به حضور در شرکت در تاریخ ذکر شده اقدام فرمایید.\nبا توجه به {round}\nبا تشکر',
               'On call': 'با سلام و احترام\n{name} عزیز\nبا توجه به {round} خواهشمند است در تاریخ ذکر شده در دسترس باشید.\nبا تشکر'}}
