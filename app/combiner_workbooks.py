"""Workbook snapshots with optimistic saves; first worksheet feeds existing Combiner rows."""
import hashlib
import json
import math
import combiner_store as store

MAX_BYTES = 4 * 1024 * 1024


def clean(snapshot):
    if not isinstance(snapshot, dict): raise ValueError('A workbook must be an object.')
    raw = json.dumps(snapshot, ensure_ascii=False, allow_nan=False)
    if len(raw.encode('utf-8')) > MAX_BYTES: raise ValueError('Workbook is larger than 4 MB.')
    def safe(value, depth=0):
        if depth > 50: raise ValueError('Workbook structure is too deeply nested.')
        if isinstance(value, dict):
            if any(k in ('__proto__', 'constructor', 'prototype') for k in value): raise ValueError('Invalid workbook key.')
            for v in value.values(): safe(v, depth+1)
        elif isinstance(value, list):
            for v in value: safe(v, depth+1)
    safe(snapshot)
    charts = snapshot.get('plannerCharts', [])
    if not isinstance(charts, list) or len(charts) > 20: raise ValueError('A workbook can contain at most 20 charts.')
    for chart in charts:
        if not isinstance(chart, dict) or chart.get('type') not in ('bar', 'line', 'pie') or not isinstance(chart.get('sheetId'), str) or not isinstance(chart.get('range'), str) or len(chart['range']) > 30 or not isinstance(chart.get('title'), str) or len(chart['title']) > 120:
            raise ValueError('Invalid workbook chart.')
    order, sheets = snapshot.get('sheetOrder'), snapshot.get('sheets')
    if not isinstance(order, list) or not 1 <= len(order) <= 20 or any(not isinstance(sid,str) for sid in order) or len(set(order)) != len(order) or not isinstance(sheets, dict):
        raise ValueError('A workbook needs between 1 and 20 worksheets.')
    cells = 0
    for sid in order:
        sheet = sheets.get(sid)
        if not isinstance(sheet, dict) or sheet.get('id') != sid: raise ValueError('Invalid worksheet.')
        for key, limit in [('rowCount', 5000), ('columnCount', 256)]:
            count = sheet.get(key, 200 if key == 'rowCount' else 26)
            if type(count) is not int or not 1 <= count <= limit: raise ValueError(f'Worksheet {key} exceeds {limit}.')
        data = sheet.get('cellData', {})
        if not isinstance(data, dict): raise ValueError('Invalid worksheet cells.')
        for r, row in data.items():
            if not str(r).isascii() or not str(r).isdigit() or str(int(r)) != str(r) or int(r) >= sheet.get('rowCount', 200) or not isinstance(row, dict): raise ValueError('Invalid cell row.')
            for c, cell in row.items():
                if not str(c).isascii() or not str(c).isdigit() or str(int(c)) != str(c) or int(c) >= sheet.get('columnCount', 26) or not isinstance(cell, dict): raise ValueError('Invalid cell column.')
                if cell.get('v') is not None and not isinstance(cell['v'], (str, bool, int, float)): raise ValueError('Invalid cell value.')
                if len(str(cell.get('v', ''))) > 2000 or not isinstance(cell.get('f', ''), str) or len(cell.get('f', '')) > 8000:
                    raise ValueError('A cell value can have 2,000 characters and a formula 8,000.')
                cells += 1
                if cells > 100000: raise ValueError('A workbook can have at most 100,000 populated cells.')
    return json.loads(raw)


def value(cell):
    v = (cell or {}).get('v')
    if v is None: return ''
    if isinstance(v, bool): return 'TRUE' if v else 'FALSE'
    if isinstance(v, float) and v.is_integer(): return str(int(v))
    return str(v)


def primary(snapshot):
    return snapshot['sheets'][snapshot['sheetOrder'][0]].get('cellData', {})


def rows(snapshot, columns):
    data = primary(snapshot)
    headers = data.get('0', {})
    if [value(headers.get(str(n))).strip() for n in range(len(columns))] != [col['name'] for col in columns]:
        raise ValueError('Keep the first sheet headings aligned with the template. The author can change them in Template settings.')
    if any(int(n) >= len(columns) and value(cell).strip() for n, cell in headers.items()):
        raise ValueError('Add collection columns in Template settings before adding first-sheet headings.')
    result = []
    for r in sorted((int(k) for k in data if int(k) > 0)):
        row = data[str(r)]
        if any(int(n) >= len(columns) and (value(cell).strip() or cell.get('f')) for n, cell in row.items()):
            raise ValueError('Use the template columns on the first sheet; put extra calculations on another sheet.')
        cells = {col['id']: value(row.get(str(n))) for n, col in enumerate(columns)}
        if any(cells.values()): result.append({'cells': cells})
    if len(result) > store.MAX_ROWS: raise ValueError('The first sheet can contain at most 2,000 data rows.')
    return result


def revision(c, collection, team):
    row = c.execute('SELECT version FROM combiner_workbooks WHERE collection=? AND team=?', (collection['id'], team)).fetchone()
    data = [row['version'] if row else 0, store.visible_columns(collection['settings']),
            [(r['id'], r['version'], r['cells']) for r in store.rows_of(c, collection['id'], team)]]
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def table_snapshot(columns, records):
    data = {'0': {str(n): {'v':col['name'], 't':1} for n,col in enumerate(columns)}}
    for r, record in enumerate(records, 1):
        data[str(r)] = {str(n): cell(record['cells'].get(col['id'], ''), col) for n,col in enumerate(columns)}
    return {'id':'planner-workbook','name':'Team sheet','appVersion':'1.0.4','locale':'enUS','styles':{},'sheetOrder':['data'],
            'sheets':{'data':{'id':'data','name':'Sheet1','rowCount':max(200,len(records)+25),'columnCount':max(26,len(columns)),'cellData':data}}}


def cell(v, col):
    if col['type'] == 'number' and v:
        try:
            number = float(v)
            if math.isfinite(number): return {'v': number, 't':2}
        except ValueError: pass
    return {'v':v,'t':1}


def validation(c, collection, team):
    all_rows = store.rows_of(c, collection['id'])
    errors = store.validate(collection['settings'], all_rows)
    names = {col['id']:col['name'] for col in store.visible_columns(collection['settings'])}
    items = []
    for n, row in enumerate([r for r in all_rows if r['team']==team],2):
        for key, message in errors.get(row['id'],{}).items(): items.append({'row':n,'column':names.get(key,key),'message':message})
    return {'count':len(items),'items':items[:100]}


def get(c, collection, team):
    store.require_team(collection, team)
    saved = c.execute('SELECT * FROM combiner_workbooks WHERE collection=? AND team=?', (collection['id'], team)).fetchone()
    records = store.rows_of(c, collection['id'], team)
    columns = store.visible_columns(collection['settings'])
    current = revision(c, collection, team)
    snapshot = json.loads(saved['snapshot']) if saved else collection['settings'].get('workbook')
    snapshot = clean(snapshot) if snapshot else table_snapshot(columns, records)
    refreshed = bool(saved and saved['row_revision'] != current)
    template_matches = False
    if saved is None:
        try:
            template_matches = [r['cells'] for r in rows(snapshot, columns)] == [r['cells'] for r in records]
        except ValueError:
            pass
    if (saved is None and not template_matches) or refreshed:
        sheet = snapshot['sheets'][snapshot['sheetOrder'][0]]
        old = sheet.get('cellData', {})
        fresh = primary(table_snapshot(columns, records))
        # Preserve existing formula/style metadata when the corresponding table value is unchanged.
        for r, row in fresh.items():
            for n, data in row.items():
                previous = old.get(r, {}).get(n)
                if previous and value(previous) == value(data): row[n] = previous
                elif previous and previous.get('s') is not None: data['s'] = previous['s']
        sheet['cellData'] = fresh
        sheet['rowCount'] = max(sheet.get('rowCount', 200),len(records)+25)
    return {'workbook': snapshot, 'revision': current, 'refreshed': refreshed, 'validation':validation(c,collection,team)}


def save(c, collection, team, body, actor):
    store.require_team(collection, team)
    if collection['archived']: raise ValueError('Archived collections are read only.')
    if body.get('revision') != revision(c, collection, team):
        raise store.CombinerRefused('COMBINER_WORKBOOK_CONFLICT',409,'Someone changed this team workbook. Download your workbook before reloading to review their changes.')
    snapshot = clean(body.get('workbook'))
    records = rows(snapshot, store.visible_columns(collection['settings']))
    c.execute('DELETE FROM combiner_rows WHERE collection=? AND team=?',(collection['id'],team))
    if records: store.add_rows(c,collection,team,records,actor)
    c.execute('INSERT INTO combiner_workbooks(collection,team,snapshot,version,row_revision) VALUES (?,?,?,1,\'\') ON CONFLICT(collection,team) DO UPDATE SET snapshot=excluded.snapshot,version=version+1',
              (collection['id'],team,json.dumps(snapshot,ensure_ascii=False)))
    current = revision(c,collection,team)
    c.execute('UPDATE combiner_workbooks SET row_revision=? WHERE collection=? AND team=?',(current,collection['id'],team))
    c.execute('UPDATE combiner_collections SET updated=? WHERE id=?',(store.now(),collection['id']))
    return {'revision':current,'rows':len(records),'validation':validation(c,collection,team)}
