"""Combiner HTTP API: every /api/combiner route, behind PI Planner sign-in and the Combiner screen.

server.py hands requests here before general authorization (like Community); this module checks sign-in,
the Combiner screen and, for authoring, Manage combiner plus ownership through access_control.combiner_access.
"""
from urllib.parse import quote, unquote, urlsplit

import combiner_files as files
import combiner_store as store
import community_store
from community_files import Raw
from jira_client import JiraError
from team_scope import TEAMS

MAX_JSON = 8 * 1024 * 1024


def body_object(body):
    if body is None: return {}
    if not isinstance(body, dict): raise ValueError('Expected a JSON object.')
    return body


def whole(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, str)) or not str(value).isdigit() or len(str(value)) > 12:
        raise ValueError(f'{label} must be a number.')
    return int(value)


def handle(handler, method, connection, body=None):
    path = urlsplit(handler.path).path[len('/api/combiner'):].strip('/')
    try:
        from access_control import combiner_access
        who = combiner_access(handler, connection)
        body = body_object(body)
        with connection() as c:
            if method != 'GET': c.execute('BEGIN IMMEDIATE')
            return route(c, method, [unquote(p) for p in path.split('/')] if path else [], body, who)
    except JiraError as e: return e.status, e.payload()
    except store.CombinerConflict as e: return 409, {'error': str(e), 'code': 'COMBINER_CONFLICT', 'current': e.current}
    except store.CombinerRefused as e: return e.status, {'error': e.message, 'code': e.code}
    except (ValueError, TypeError, KeyError) as e: return 400, {'error': str(e).strip("'"), 'code': 'COMBINER_INVALID'}


def can_manage(who, collection):
    return who['isAdmin'] or (who['canManage'] and collection['owner'] == who['username'])


def can_open(who, collection):
    recipients = collection['settings'].get('recipients')
    return (who['isAdmin'] or collection['owner'].casefold() == who['username'].casefold()
            or recipients is None or who['username'].casefold() in recipients)


def require_manager(who, collection=None):
    if not who['canManage'] and not who['isAdmin']:
        raise JiraError('Creating and combining collections needs Manage combiner. Ask an admin.', code='ACCESS_DENIED', status=403)
    if collection is not None and not can_manage(who, collection):
        raise JiraError('Only the author of this collection (or an admin) can change or combine it.', code='ACCESS_DENIED', status=403)


def collection_payload(c, collection, who):
    rows = store.rows_of(c, collection['id'])
    errors = store.validate(collection['settings'], rows)
    return {**{k: collection[k] for k in ('id', 'owner', 'title', 'description', 'settings', 'created', 'updated', 'archived')},
            'teams': store.team_status(collection, rows, errors), 'canManage': can_manage(who, collection)}


def download(data, name, kind):
    return Raw(200, [('Content-Type', kind), ('Cache-Control', 'no-store'),
                     ('Content-Disposition', f"attachment; filename=\"download{name[name.rfind('.'):]}\"; filename*=UTF-8''{quote(name)}")], data)


def combine_options(body):
    values = body.get('filterValues')
    if values is not None and (not isinstance(values, list) or not all(isinstance(v, str) for v in values)):
        raise ValueError('Filter values must be a list of text.')
    round_ = body.get('round') or ''
    if not isinstance(round_, str) or len(round_) > 200: raise ValueError('Round note must be text of at most 200 characters.')
    return values, round_.strip(), body.get('includeInvalid', True) is not False


def route(c, method, parts, body, who):
    person, username = who['person'], who['username']
    me = community_store.get_person(c, person)
    if method == 'GET' and not parts:
        mine = me['team']
        collections = []
        for row in c.execute('SELECT id FROM combiner_collections WHERE archived=0 ORDER BY updated DESC').fetchall():
            collection = store.load(c, row['id'])
            if not can_open(who, collection): continue
            item = store.summary(c, collection)
            item['canManage'] = can_manage(who, {'owner': item['owner']})
            collections.append(item)
        archived = [store.summary(c, store.load(c, r['id'])) for r in c.execute(
            'SELECT id FROM combiner_collections WHERE archived=1 AND (owner=? OR ?) ORDER BY updated DESC LIMIT 50',
            (username, int(who['isAdmin']))).fetchall()]
        return 200, {'me': {**me, 'username': username, 'canCreate': who['canManage'] or who['isAdmin'], 'isAdmin': who['isAdmin']},
                     'teams': list(TEAMS), 'collections': collections, 'archived': archived,
                     'waiting': [x['id'] for x in collections if mine and any(t['team'] == mine for t in x['teams'])],
                     'starter': store.ON_CALL_TEMPLATES}
    if parts == ['files'] and method == 'GET':
        import combiner_explorer
        mine = me['team']
        visible = []
        for row in c.execute('SELECT id FROM combiner_collections ORDER BY updated DESC').fetchall():
            collection = store.load(c, row['id'])
            if not can_open(who, collection) or (collection['archived'] and not can_manage(who, collection)): continue
            visible.append(collection)
        return 200, {'me': {'team': mine, 'username': username, 'isAdmin': who['isAdmin']}, 'teams': list(TEAMS),
                     'files': combiner_explorer.files(c, visible, lambda x: can_manage(who, x))}
    if parts == ['me'] and method == 'PUT':
        return 200, community_store.set_team(c, person, body.get('team'))
    if not parts and method == 'POST':
        require_manager(who)
        return 201, {'id': store.create(c, username, body)}
    if not parts: return 404, {'error': 'Combiner route not found.', 'code': 'COMBINER_ROUTE'}

    collection = store.load(c, parts[0])
    if not can_open(who, collection): raise store.CombinerRefused('COMBINER_NOT_FOUND', 404, store.NOT_FOUND)
    rest = parts[1:]
    if collection['archived'] and not can_manage(who, collection): raise store.CombinerRefused('COMBINER_NOT_FOUND', 404, store.NOT_FOUND)
    if not rest and method == 'GET': return 200, collection_payload(c, collection, who)
    if not rest and method == 'PUT':
        require_manager(who, collection)
        store.update(c, collection, username, body)
        return 200, collection_payload(c, store.load(c, collection['id']), who)
    if len(rest) == 3 and rest[0] == 'teams' and rest[2] == 'workbook':
        import combiner_workbooks
        if method == 'GET': return 200, combiner_workbooks.get(c, collection, rest[1])
        if method == 'PUT': return 200, combiner_workbooks.save(c, collection, rest[1], body, person['name'])
    if len(rest) == 2 and rest[0] == 'teams':
        store.require_team(collection, rest[1])
        if method == 'GET':
            all_rows = store.rows_of(c, collection['id'])
            errors = store.validate(collection['settings'], all_rows)
            return 200, {'team': rest[1], 'rows': [store.row_payload(r, errors) for r in all_rows if r['team'] == rest[1]]}
    if len(rest) == 3 and rest[0] == 'teams' and rest[2] == 'rows' and method == 'POST':
        ids = store.add_rows(c, collection, rest[1], body.get('rows'), person['name'])
        return 201, rows_answer(c, collection, ids)
    if len(rest) == 2 and rest[0] == 'rows':
        row_id = whole(rest[1], 'Row')
        if method == 'PATCH':
            store.update_row(c, collection, row_id, body.get('cells'), body.get('version'), person['name'])
            return 200, rows_answer(c, collection, [row_id])
        if method == 'DELETE':
            store.delete_row(c, collection, row_id)
            return 200, {'deleted': row_id}
    if rest == ['log'] and method == 'GET':
        require_manager(who, collection)
        return 200, {'log': store.history(c, collection['id'])}
    if rest and rest[0] in ('combine', 'export', 'drafts', 'finish') and len(rest) == 1 and method == 'POST':
        require_manager(who, collection)
        values, round_, include_invalid = combine_options(body)
        if rest[0] == 'finish':
            reset = store.finish(c, collection, username, str(body.get('part', '')), round_, body.get('rows'), values, include_invalid)
            return 200, {'reset': reset}
        result = store.combine(collection, store.rows_of(c, collection['id']), values, include_invalid)
        if rest[0] == 'combine': return 200, result
        part = store.find_part(result, str(body.get('part', '')))
        if rest[0] == 'export':
            return download(files.xlsx(collection, part), files.file_name(collection, part['name'], round_, '.xlsx'), files.XLSX_TYPE)
        data, _ = files.drafts(collection, part, round_)
        return download(data, files.file_name(collection, part['name'], round_, ' - email drafts.zip'), 'application/zip')
    return 404, {'error': 'Combiner route not found.', 'code': 'COMBINER_ROUTE'}


def rows_answer(c, collection, ids):
    """The changed rows with validation recomputed over the whole collection (unique checks span teams)."""
    all_rows = store.rows_of(c, collection['id'])
    errors = store.validate(collection['settings'], all_rows)
    wanted = set(ids)
    return {'rows': [store.row_payload(r, errors) for r in all_rows if r['id'] in wanted]}
