"""Append-only field changes, committed atomically with the planner write."""
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
import json
import re
from urllib.parse import parse_qs, urlsplit

FIELDS = ('Summary', 'Business Service', 'Dev Time', 'Dev Stage', 'Status', 'Team',
          'Change', 'Predecessor', 'Successor', 'Assignee', 'Priority', 'Labels',
          'Analysis Stage', 'Test Stage', 'Basket', 'Basket Label', 'Relates',
          'Change Summary', 'Change BacklogRank', 'Issue Type', 'Reopen Count',
          'UI UX Requirement', 'UI UX Time', 'Analysis Level', 'Root Cause Description', 'Test Time', 'Planning Locked',
          'Candidate', 'Customer', 'ProductionGroup', 'Related Teams',
          'Description', 'Basket Plan Status')
CONTEXT = ContextVar('planner_history_context', default={
    'username': '', 'displayName': 'System', 'source': 'system'})


def source_for(path):
    if path in ('/api/import', '/api/story'): return 'file_import' if path == '/api/import' else 'create'
    if path == '/api/pending/discard': return 'cancel_pending'
    if path == '/api/stages/clear': return 'clear_stages'
    if path in ('/api/jira/apply-fields', '/api/jira/apply-stage', '/api/jira/apply-issue'): return 'jira_apply'
    if path.startswith('/api/jira/'): return 'jira_refresh'
    if path == '/api/basket-plan-change': return 'basket_plan'
    return 'planner_edit'


@contextmanager
def request_context(handler):
    from jira_routes import LOCK, SESSIONS, token_from
    with LOCK:
        session = SESSIONS.get(token_from(handler))
        info = session['info'] if session and not getattr(session['client'], 'invalid', False) else {}
        actor = {'username': info.get('username', ''),
                 'displayName': info.get('displayName') or info.get('username') or 'System',
                 'source': source_for(urlsplit(handler.path).path)}
    token = CONTEXT.set(actor)
    try: yield
    finally: CONTEXT.reset(token)


def value(raw, field):
    row = json.loads(raw)
    if field == 'Assignee':
        result = {'name': row.get('Assignee ID') or '', 'displayName': row.get('Assignee') or ''}
        if not any(result.values()): result = None
    else: result = row.get(field)
    return json.dumps(result, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def register(c):
    c.create_function('history_value', 2, value, deterministic=True)
    c.create_function('history_actor', 0, lambda: CONTEXT.get()['username'])
    c.create_function('history_name', 0, lambda: CONTEXT.get()['displayName'])
    c.create_function('history_source', 0, lambda: CONTEXT.get()['source'])
    c.create_function('history_time', 0, lambda: datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z'))


def initialize(c):
    c.executescript('''
      CREATE TABLE IF NOT EXISTS field_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, issue_key TEXT NOT NULL,
        field TEXT NOT NULL, old_value TEXT NOT NULL, new_value TEXT NOT NULL,
        actor_username TEXT NOT NULL, actor_name TEXT NOT NULL,
        changed_at TEXT NOT NULL, source TEXT NOT NULL, event TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS field_history_lookup ON field_history(issue_key,field,id);
      CREATE TRIGGER IF NOT EXISTS field_history_no_update BEFORE UPDATE ON field_history
        BEGIN SELECT RAISE(ABORT,'Field history is append-only.'); END;
      CREATE TRIGGER IF NOT EXISTS field_history_no_delete BEFORE DELETE ON field_history
        BEGIN SELECT RAISE(ABORT,'Field history is append-only.'); END;
    ''')
    # A field whitelist keeps credentials, pending originals and internal metadata out of history.
    fields = json.dumps([f for f in FIELDS if f not in ('Description', 'Basket Plan Status')]).replace("'", "''")
    columns = 'issue_key,field,old_value,new_value,actor_username,actor_name,changed_at,source,event'
    actor = 'history_actor(),history_name(),history_time(),history_source()'
    for table in ('stories', 'dependency_stories'):
        for event in ('INSERT', 'UPDATE'):
            old = '''COALESCE((SELECT h.new_value FROM field_history h
              WHERE h.issue_key=NEW.key AND h.field=f.value ORDER BY h.id DESC LIMIT 1),'null')''' if event == 'INSERT' else 'history_value(OLD.data,f.value)'
            new = 'history_value(NEW.data,f.value)'
            # Copying an already observed dependency into planned stories is not a new edit.
            condition = f'{old} != {new}'
            event_sql = f"CASE WHEN {old}='null' THEN 'initial' ELSE 'change' END" if event == 'INSERT' else "'change'"
            c.executescript(f'''CREATE TRIGGER IF NOT EXISTS history_{table}_{event.lower()}
              AFTER {event} ON {table} BEGIN
              INSERT INTO field_history({columns}) SELECT NEW.key,f.value,{old},{new},{actor},
                {event_sql} FROM json_each('{fields}') f
                WHERE {condition}; END;''')
    for event in ('INSERT', 'UPDATE'):
        old = "'null'" if event == 'INSERT' else 'json_quote(OLD.description)'
        c.executescript(f'''CREATE TRIGGER IF NOT EXISTS history_description_{event.lower()}
          AFTER {event} ON story_descriptions BEGIN
          INSERT INTO field_history({columns}) SELECT NEW.key,'Description',{old},json_quote(NEW.description),
            {actor},'{'initial' if event == 'INSERT' else 'change'}'
            WHERE {old} != json_quote(NEW.description); END;''')
        old_status = "'null'" if event == 'INSERT' else 'json_quote(OLD.status)'
        c.executescript(f'''CREATE TRIGGER IF NOT EXISTS history_basket_status_{event.lower()}
          AFTER {event} ON basket_plan_changes BEGIN
          INSERT INTO field_history({columns}) SELECT NEW.story,'Basket Plan Status',{old_status},json_quote(NEW.status),
            {actor},'{'initial' if event == 'INSERT' else 'change'}'
            WHERE {old_status} != json_quote(NEW.status); END;''')


def read(path, connection):
    params = parse_qs(urlsplit(path).query, keep_blank_values=True)
    key = params.get('key', [''])[0]
    field = params.get('field', [''])[0]
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+', key) or field not in FIELDS:
        raise ValueError('Choose a valid issue and field for history.')
    try:
        before = int(params.get('before', ['0'])[0])
        if before < 0: raise ValueError()
    except ValueError: raise ValueError('Invalid history cursor.') from None
    with connection() as c:
        rows = c.execute('''SELECT * FROM field_history WHERE issue_key=? AND field=?
          AND (?=0 OR id<?) ORDER BY id DESC LIMIT 51''', (key, field, before, before)).fetchall()
    entries = [{'id': r['id'], 'oldValue': json.loads(r['old_value']), 'newValue': json.loads(r['new_value']),
                'actor': {'username': r['actor_username'], 'displayName': r['actor_name']},
                'changedAt': r['changed_at'], 'source': r['source'], 'event': r['event']} for r in rows[:50]]
    return {'key': key, 'field': field, 'entries': entries,
            'nextBefore': entries[-1]['id'] if len(rows) > 50 else None}
