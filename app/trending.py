"""Daily line priorities and caller-scoped, read-only Jira searches.

Line supervision is an explicit server-side assignment. A person's chosen team or
an item owner supplied by the browser never grants supervision.
"""
from datetime import date, datetime, timedelta, timezone
import html
import json
import re
import secrets
import time
from urllib.parse import parse_qs, quote, urlsplit

from jira_client import BASE_URL, JiraAuthError, JiraError
from team_scope import TEAMS, canonical_team, team_filter

MAX_JSON = 64 * 1024
TIMEZONE = 'Asia/Tehran'
DEFAULT_JQL = 'statusCategory != Done AND (updated >= startOfDay() OR due <= endOfDay()) ORDER BY priority DESC, updated DESC'
GRADES = ('A', 'B', 'C')
STATUSES = ('todo', 'doing', 'blocked', 'done')
KEY = re.compile(r'[A-Za-z][A-Za-z0-9_]*-\d+')
POSTS_SHOWN = 60  # What's new keeps every post; the board shows the newest ones.


def initialize(c):
    c.executescript('''
        CREATE TABLE IF NOT EXISTS trending_lines (
            id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS trending_items (
            id TEXT PRIMARY KEY, day TEXT NOT NULL, line_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS trending_items_day ON trending_items(day,line_id);
        CREATE TABLE IF NOT EXISTS trending_posts (
            id TEXT PRIMARY KEY, line_id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS trending_posts_created ON trending_posts(created_at);
        CREATE TABLE IF NOT EXISTS trending_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
            action TEXT NOT NULL, target TEXT NOT NULL, data TEXT NOT NULL);
    ''')


def today():
    # Current Tehran civil time is UTC+03:30. ZoneInfo is used when available;
    # Windows installations without the optional IANA database have this fallback.
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo(TIMEZONE)
    except (ImportError, KeyError):
        tz = timezone(timedelta(hours=3, minutes=30))
    return datetime.now(tz).date().isoformat()


def now():
    return datetime.now(timezone.utc).isoformat(timespec='microseconds')


def text(value, label, maximum, required=False):
    if value is None: value = ''
    if not isinstance(value, str): raise ValueError(f'{label} must be text.')
    value = value.strip()
    if required and not value: raise ValueError(f'{label} is required.')
    if len(value) > maximum: raise ValueError(f'{label} must be at most {maximum} characters.')
    return value


def valid_day(value):
    value = text(value, 'Day', 10, True)
    try: parsed = date.fromisoformat(value)
    except ValueError: raise ValueError('Choose a day in YYYY-MM-DD format.') from None
    if parsed.isoformat() != value: raise ValueError('Choose a day in YYYY-MM-DD format.')
    return value


def valid_deadline(value):
    """Store a calendar date without turning it into a timezone-dependent instant."""
    value = text(value, 'Deadline', 10)
    if not value: return ''
    try: parsed = date.fromisoformat(value)
    except ValueError: raise ValueError('Choose a valid deadline in YYYY-MM-DD format.') from None
    if parsed.isoformat() != value: raise ValueError('Choose a valid deadline in YYYY-MM-DD format.')
    return value


def denied(message):
    raise JiraError(message, code='ACCESS_DENIED', status=403)


def load(c, table, id_):
    row = c.execute(f'SELECT data FROM {table} WHERE id=?', (text(id_, 'Identifier', 40, True),)).fetchone()
    if row is None: raise JiraError('This line or priority is not available.', code='TRENDING_NOT_FOUND', status=404)
    return json.loads(row['data'])


def lines(c):
    return [json.loads(r['data']) for r in c.execute('SELECT data FROM trending_lines ORDER BY id')]


def manages(who, line):
    return who['admin'] or who['username'] in line['supervisors']


def writes(who, line):
    """What's new authors: admins, the line's supervisors and the authors an admin named for it."""
    return manages(who, line) or who['username'] in line.get('authors', [])


def version(body, previous):
    if type(body.get('version')) is not int or body['version'] != previous['version']:
        raise JiraError('This was changed by someone else. Reload before saving.', code='TRENDING_CONFLICT', status=409)


def audit(c, who, action, item):
    c.execute('INSERT INTO trending_events(at,actor,action,target,data) VALUES (?,?,?,?,?)',
              (now(), who['username'], action, item['id'], json.dumps(item)))


def line_payload(line, who):
    return {**line, 'authors': line.get('authors', []), 'canManage': manages(who, line), 'canSubmit': True,
            'canWrite': writes(who, line)}


def post_payload(post, who, catalog):
    line = catalog.get(post['lineId'])
    mine = post['createdBy'] == who['username']
    return {**post, 'canEdit': bool(line) and (manages(who, line) or mine and writes(who, line))}


def item_payload(item, who, catalog):
    manager = manages(who, catalog[item['lineId']])
    current = item['day'] == today()
    own = who['username'] == item['createdBy']
    assigned = who['username'] == item['owner'].casefold()
    target = catalog.get(item.get('targetLineId'))
    return {**item, 'date': item['day'], 'deadline': item.get('deadline', ''), 'incoming': bool(target),
            'canEdit': current and (manager or own),
            'canGrade': current and manager,
            'canTrack': current and (manager or own or assigned),
            'canRenew': not current and (manager or own or assigned),
            'canAdopt': current and bool(target) and manages(who, target) and not item.get('adopted', False)}


def board(c, who, day=None):
    day = valid_day(day or today())
    catalog = {line['id']: line for line in lines(c)}
    items = [item_payload(json.loads(row['data']), who, catalog) for row in c.execute(
        'SELECT data FROM trending_items WHERE day=? ORDER BY id', (day,))]
    items.sort(key=lambda item: (item['status'] == 'done', GRADES.index(item['grade']), item['createdAt']))
    posts = [post_payload(json.loads(row['data']), who, catalog) for row in c.execute(
        'SELECT data FROM trending_posts ORDER BY created_at DESC, id LIMIT ?', (POSTS_SHOWN,))]
    return {'day': day, 'date': day, 'today': today(), 'timezone': TIMEZONE,
            'viewer': {key: who[key] for key in ('username', 'displayName', 'admin')},
            'teams': list(TEAMS), 'lines': [line_payload(line, who) for line in catalog.values()],
            'items': items, 'posts': posts, 'canManageLines': who['admin']}


def save_line(c, who, body):
    old = load(c, 'trending_lines', body['id']) if body.get('id') else None
    if old:
        if not manages(who, old): denied('Only this line\'s supervisors can change its rules.')
        version(body, old)
    elif not who['admin']:
        denied('An access administrator creates lines and assigns their supervisors.')
    name = text(body.get('name', old['name'] if old else None), 'Line name', 80, True)
    if any(line['name'].casefold() == name.casefold() and (not old or line['id'] != old['id']) for line in lines(c)):
        raise ValueError('A line with this name already exists.')
    raw_teams = body.get('teams', old['teams'] if old else [])
    raw_supervisors = body.get('supervisors', old['supervisors'] if old else [])
    raw_authors = body.get('authors', old.get('authors', []) if old else [])
    if not isinstance(raw_teams, list) or not all(isinstance(t, str) for t in raw_teams):
        raise ValueError('Teams must be a list of configured team names.')
    teams = sorted({canonical_team(t) for t in raw_teams})
    if not teams or any(t not in TEAMS for t in teams): raise ValueError('Choose at least one configured team.')
    if not isinstance(raw_supervisors, list) or len(raw_supervisors) > 50:
        raise ValueError('Supervisors must be a list of at most 50 Jira usernames.')
    supervisors = sorted({text(u, 'Supervisor username', 100, True).casefold() for u in raw_supervisors})
    if not isinstance(raw_authors, list) or len(raw_authors) > 50:
        raise ValueError('Authors must be a list of at most 50 Jira usernames.')
    authors = sorted({text(u, 'Author username', 100, True).casefold() for u in raw_authors})
    if not who['admin'] and (teams != old['teams'] or supervisors != old['supervisors']
                             or authors != old.get('authors', [])):
        denied('Only an access administrator can assign teams, supervisors and authors.')
    for line in lines(c):
        if old and line['id'] == old['id']: continue
        if set(line['teams']) & set(teams): raise ValueError('Each team belongs to one line. Remove it from the other line first.')
    stamp = now()
    line = {'id': old['id'] if old else secrets.token_hex(8), 'name': name, 'teams': teams,
            'supervisors': supervisors, 'authors': authors, 'rules': text(body.get('rules', old['rules'] if old else ''), 'Line rules', 4000),
            'jql': text(body.get('jql', old['jql'] if old else DEFAULT_JQL), 'JQL', 8000),
            'createdAt': old['createdAt'] if old else stamp, 'updatedAt': stamp,
            'version': old['version'] + 1 if old else 1}
    c.execute('INSERT OR REPLACE INTO trending_lines(id,data) VALUES (?,?)', (line['id'], json.dumps(line)))
    audit(c, who, 'line.updated' if old else 'line.created', line)
    return line['id']


def put_item(c, who, item, action):
    c.execute('INSERT OR REPLACE INTO trending_items(id,day,line_id,data) VALUES (?,?,?,?)',
              (item['id'], item['day'], item['lineId'], json.dumps(item)))
    audit(c, who, action, item)
    return item['id']


def save_item(c, who, body):
    old = load(c, 'trending_items', body['id']) if body.get('id') else None
    action = body.get('action', 'save')
    if action not in ('save', 'status', 'renew', 'adopt'): raise ValueError('Unknown priority action.')
    if old: version(body, old)
    elif action != 'save': raise ValueError('Choose a priority first.')
    catalog = {line['id']: line for line in lines(c)}
    line_id = old['lineId'] if old else text(body.get('lineId'), 'Line', 40, True)
    if line_id not in catalog: raise ValueError('Choose an existing line.')
    line, stamp = catalog[line_id], now()
    manager = manages(who, line)
    own = bool(old) and old['createdBy'] == who['username']
    assigned = bool(old) and old['owner'].casefold() == who['username']
    if old and action == 'renew':
        if old['day'] == today(): raise ValueError('This priority is already for today.')
        if not (manager or own or assigned): denied('Only its author, owner or line supervisor can renew this priority.')
        if not (manager or own) and 'deadline' in body and body['deadline'] != old.get('deadline', ''):
            denied('Only its author or line supervisor can change this priority\'s deadline.')
        deadline = valid_deadline(body.get('deadline', old.get('deadline', '')))
        if any(json.loads(row['data']).get('renewedFrom') == old['id'] for row in c.execute(
                'SELECT data FROM trending_items WHERE day=?', (today(),))):
            raise JiraError('This priority was already renewed for today.', code='TRENDING_CONFLICT', status=409)
        renewed = {**old, 'id': secrets.token_hex(8), 'day': today(), 'grade': old['grade'] if manager else 'C',
                   'status': 'todo', 'createdBy': who['username'], 'createdAt': stamp, 'updatedAt': stamp,
                   'adopted': False, 'version': 1, 'renewedFrom': old['id'],
                   'team': old['team'] if old['team'] in line['teams'] else '',
                   'deadline': deadline,
                   'whyToday': text(body.get('whyToday', old['whyToday']), 'Why this matters today', 2000, True)}
        return put_item(c, who, renewed, 'item.renewed')
    if old and old['day'] != today(): raise ValueError('Past priorities are history. Renew it explicitly for today.')
    if old and action == 'adopt':
        target = catalog.get(old.get('targetLineId'))
        if not target or not manages(who, target): denied('Only the receiving line\'s supervisor can adopt this request.')
        if old.get('adopted'): raise JiraError('This request was already adopted.', code='TRENDING_CONFLICT', status=409)
        grade = body.get('grade', 'C')
        if grade not in GRADES: raise ValueError('Choose grade A, B or C.')
        adopted = {**old, 'id': secrets.token_hex(8), 'lineId': target['id'], 'targetLineId': '',
                   'team': old['team'] if old['team'] in target['teams'] else '', 'grade': grade, 'status': 'todo',
                   'createdBy': who['username'], 'createdAt': stamp, 'updatedAt': stamp,
                   'adopted': False, 'sourceItemId': old['id'], 'version': 1}
        old = {**old, 'adopted': True, 'updatedAt': stamp, 'version': old['version'] + 1}
        put_item(c, who, old, 'request.adopted')
        return put_item(c, who, adopted, 'item.adopted')
    if old:
        if body.get('lineId', old['lineId']) != old['lineId']: raise ValueError('A priority cannot be moved to another line.')
        if action == 'status' and not manager:
            changed = {key for key in body if key not in ('id', 'version', 'action', 'status')
                       and body[key] != old.get(key)}
            if changed: denied('Progress updates can change status only.')
        if not (manager or own):
            if not assigned: denied('Only the author, owner or line supervisor can track this priority.')
            # The assigned specialist may change progress, not the supervisor's wording or grade.
            changed = {key for key in body if key not in ('id', 'version', 'action', 'status')
                       and body[key] != old.get(key)}
            if changed: denied('Assigned specialists can change progress only.')
        if not manager and 'grade' in body and body['grade'] != old['grade']:
            denied('Only this line\'s supervisor can change its grade.')
    day = valid_day(body.get('day', body.get('date', old['day'] if old else today())))
    if day != today(): raise ValueError('New priorities are for today. Choose history to review another day.')
    grade = body.get('grade', old['grade'] if old else 'C')
    if grade not in GRADES: raise ValueError('Choose grade A, B or C.')
    if not old and not manager and grade != 'C': denied('Specialists submit grade C; a line supervisor sets A or B.')
    status = body.get('status', old['status'] if old else 'todo')
    if status not in STATUSES: raise ValueError('Choose a valid progress status.')
    team = canonical_team(body.get('team', old['team'] if old else ''))
    if team and team not in line['teams'] and (not old or team != old['team']):
        raise ValueError('Choose a team in this line.')
    target = text(body.get('targetLineId', old.get('targetLineId', '') if old else ''), 'Receiving line', 40)
    if target and (target not in catalog or target == line_id): raise ValueError('Choose another existing receiving line.')
    if old and old.get('adopted') and target != old.get('targetLineId'): raise ValueError('An adopted request keeps its receiving line.')
    issue_key = text(body.get('issueKey', old['issueKey'] if old else ''), 'Jira issue key', 50).upper()
    if issue_key and not KEY.fullmatch(issue_key): raise ValueError('Enter a Jira issue key such as DEV-101.')
    item = {**(old or {}), 'id': old['id'] if old else secrets.token_hex(8), 'day': day,
            'lineId': line_id, 'targetLineId': target, 'team': team,
            'title': text(body.get('title', old['title'] if old else None), 'Priority title', 180, True),
            'whyToday': text(body.get('whyToday', old['whyToday'] if old else None), 'Why this matters today', 2000, True),
            'grade': grade, 'status': status,
            'deadline': valid_deadline(body.get('deadline', old.get('deadline', '') if old else '')),
            'owner': text(body.get('owner', old['owner'] if old else ''), 'Owner Jira username', 100).casefold(),
            'issueKey': issue_key, 'createdBy': old['createdBy'] if old else who['username'],
            'createdAt': old['createdAt'] if old else stamp, 'updatedAt': stamp,
            'adopted': old.get('adopted', False) if old else False, 'version': old['version'] + 1 if old else 1}
    return put_item(c, who, item, 'item.updated' if old else 'item.created')


def save_post(c, who, body):
    """What's new: a post for a whole line, or for some of its teams. Posts do not expire at midnight."""
    old = load(c, 'trending_posts', body['id']) if body.get('id') else None
    action = body.get('action', 'save')
    if action not in ('save', 'delete'): raise ValueError('Unknown post action.')
    if old: version(body, old)
    elif action != 'save': raise ValueError('Choose a post first.')
    catalog = {line['id']: line for line in lines(c)}
    line_id = old['lineId'] if old else text(body.get('lineId'), 'Line', 40, True)
    if line_id not in catalog: raise ValueError('Choose an existing line.')
    line = catalog[line_id]
    if old:
        if body.get('lineId', line_id) != line_id: raise ValueError('A post cannot be moved to another line.')
        if not post_payload(old, who, catalog)['canEdit']:
            denied('Only its author or this line\'s supervisor can change this post.')
        if action == 'delete':
            c.execute('DELETE FROM trending_posts WHERE id=?', (old['id'],))
            audit(c, who, 'post.deleted', old)
            return old['id']
    elif not writes(who, line):
        denied('Only this line\'s authors and supervisors can write What\'s new.')
    raw_teams = body.get('teams', old['teams'] if old else [])
    if not isinstance(raw_teams, list) or not all(isinstance(t, str) for t in raw_teams):
        raise ValueError('Teams must be a list of team names.')
    teams = sorted({canonical_team(t) for t in raw_teams})
    if any(t not in line['teams'] and not (old and t in old['teams']) for t in teams):
        raise ValueError('Choose teams in this line, or none for the whole line.')
    stamp = now()
    post = {'id': old['id'] if old else secrets.token_hex(8), 'lineId': line_id, 'teams': teams,
            'title': text(body.get('title', old['title'] if old else None), 'Title', 180, True),
            'body': text(body.get('body', old['body'] if old else ''), 'Text', 4000),
            'createdBy': old['createdBy'] if old else who['username'],
            'authorName': old['authorName'] if old else who['displayName'] or who['username'],
            'createdAt': old['createdAt'] if old else stamp, 'updatedAt': stamp,
            'version': old['version'] + 1 if old else 1}
    c.execute('INSERT OR REPLACE INTO trending_posts(id,line_id,created_at,data) VALUES (?,?,?,?)',
              (post['id'], line_id, post['createdAt'], json.dumps(post)))
    audit(c, who, 'post.updated' if old else 'post.created', post)
    return post['id']


def split_order(jql):
    """Find ORDER BY outside quoted literals so the line scope precedes sorting."""
    quote, escaped = None, False
    for i, char in enumerate(jql):
        if escaped: escaped = False; continue
        if char == '\\': escaped = True; continue
        if quote:
            if char == quote: quote = None
        elif char in ('"', "'"): quote = char
        elif re.match(r'\border\s+by\b', jql[i:], re.I) and (i == 0 or not (jql[i - 1].isalnum() or jql[i - 1] == '_')):
            return jql[:i].strip(), jql[i:].strip()
    return jql, 'ORDER BY priority DESC, updated DESC'


def search(handler, who, connection, body):
    # scope 'all': the Planning page's JQL search, over everything the caller's own Jira account can see.
    everywhere = body.get('scope') == 'all'
    line = None
    if not everywhere:
        with connection() as c:
            line = load(c, 'trending_lines', body.get('lineId'))
    jql = text(body.get('jql', line['jql'] if line else ''), 'JQL', 8000, True)
    condition, order = split_order(jql)
    if not condition: raise ValueError('Enter a JQL condition before ORDER BY.')
    scoped = '(' + condition + ') ' + order if everywhere else \
        '(' + condition + ') AND (' + ' OR '.join(team_filter(t) for t in line['teams']) + ') ' + order
    start = body.get('startAt', 0)
    if type(start) is not int or not 0 <= start <= 10000: raise ValueError('Choose a valid results page.')
    from jira_governor import GOVERNOR
    from jira_routes import require_session, session_slot
    with GOVERNOR.job('/api/trending/jql'), session_slot(who['session'], '/api/trending/jql'):
        require_session(handler, who['session'])
        access(handler, connection)  # A queued request must respect access revoked while it waited.
        page = who['session']['client'].request('/search', {'jql': scoped, 'startAt': start, 'maxResults': 50,
            'fields': ['summary', 'status', 'priority', 'assignee', 'updated', 'issuetype', 'duedate']})
        require_session(handler, who['session'])
    if not isinstance(page, dict): raise JiraError('Jira returned invalid search results.')
    issues, total = page.get('issues'), page.get('total')
    if (not isinstance(issues, list) or len(issues) > 50 or type(total) is not int or total < 0
            or page.get('startAt', start) != start):
        raise JiraError('Jira returned invalid search results.')
    rows = []
    for issue in issues:
        if not isinstance(issue, dict) or not KEY.fullmatch(str(issue.get('key', ''))) or not isinstance(issue.get('fields'), dict):
            raise JiraError('Jira returned invalid search results.')
        key, fields = issue['key'], issue['fields']
        try: deadline = valid_deadline(fields.get('duedate'))
        except ValueError: deadline = ''
        nested = {}
        for name in ('status', 'priority', 'assignee'):
            nested[name] = fields.get(name) if fields.get(name) is not None else {}
            if not isinstance(nested[name], dict): raise JiraError('Jira returned invalid search results.')
        rows.append({'key': key, 'summary': str(fields.get('summary') or ''),
                     'status': str(nested['status'].get('name') or ''),
                     'priority': str(nested['priority'].get('name') or ''),
                     'assignee': str(nested['assignee'].get('displayName') or ''),
                     'assigneeUsername': str(nested['assignee'].get('name') or ''),
                     'deadline': deadline,
                     'updated': fields.get('updated') or '', 'url': BASE_URL + '/browse/' + key})
    return {'issues': rows, 'total': total, 'startAt': start, 'maxResults': 50, 'jql': jql,
            'effectiveJql': scoped, 'fetchedAt': now(), 'hasMore': start + len(rows) < total}


JQL_DATA_SECONDS = 3600
JQL_DATA = {}  # username -> (expires, fields and functions): Jira's JQL autocomplete data, read once an hour.


def jira_read(handler, who, connection, path, job):
    from jira_governor import GOVERNOR
    from jira_routes import require_session, session_slot
    with GOVERNOR.job(job), session_slot(who['session'], job):
        require_session(handler, who['session'])
        access(handler, connection)
        result = who['session']['client'].request(path)
        require_session(handler, who['session'])
    return result


def plain(value):
    """Jira marks the typed part of a suggestion with <b>; the browser shows plain text."""
    return html.unescape(re.sub(r'<[^>]*>', '', str(value or '')))


def jql_autocomplete(handler, who, connection):
    """Jira's own JQL fields (with their operators), functions and reserved words, for typing suggestions."""
    cached = JQL_DATA.get(who['username'])
    if cached and cached[0] > time.monotonic(): return cached[1]
    raw = jira_read(handler, who, connection, '/jql/autocompletedata', '/api/trending/jql/autocomplete')
    if not isinstance(raw, dict): raise JiraError('Jira returned invalid JQL autocomplete data.')
    truthy = lambda value: str(value).lower() == 'true'
    strings = lambda value: [str(x) for x in value if isinstance(x, str)][:40] if isinstance(value, list) else []
    fields, functions = [], []
    for row in raw.get('visibleFieldNames') or []:
        if not isinstance(row, dict) or not isinstance(row.get('value'), str) or not row['value'].strip(): continue
        fields.append({'value': row['value'][:200], 'label': plain(row.get('displayName') or row['value'])[:200],
                       'operators': strings(row.get('operators')), 'types': strings(row.get('types')),
                       'orderable': truthy(row.get('orderable')), 'searchable': row.get('searchable') is None or truthy(row.get('searchable')),
                       **({'cfid': str(row['cfid'])[:40]} if row.get('cfid') else {})})
    for row in raw.get('visibleFunctionNames') or []:
        if not isinstance(row, dict) or not isinstance(row.get('value'), str) or not row['value'].strip(): continue
        functions.append({'value': row['value'][:200], 'label': plain(row.get('displayName') or row['value'])[:200],
                          'types': strings(row.get('types')), 'isList': truthy(row.get('isList'))})
    data = {'fields': fields[:3000], 'functions': functions[:500], 'reserved': strings(raw.get('jqlReservedWords'))}
    JQL_DATA[who['username']] = (time.monotonic() + JQL_DATA_SECONDS, data)
    return data


def jql_values(handler, who, connection, query):
    """Values Jira suggests for one field, narrowed by what was typed so far (read-only)."""
    field = text((query.get('field') or [''])[0], 'Field', 200, True)
    typed = text((query.get('value') or [''])[0], 'Value', 200)
    path = '/jql/autocompletedata/suggestions?fieldName=' + quote(field, safe='') + '&fieldValue=' + quote(typed, safe='')
    raw = jira_read(handler, who, connection, path, '/api/trending/jql/suggestions')
    rows = raw.get('results') if isinstance(raw, dict) else None
    if not isinstance(rows, list): raise JiraError('Jira returned invalid JQL suggestions.')
    results = [{'value': str(row['value'])[:300], 'label': plain(row.get('displayName') or row['value'])[:300]}
               for row in rows[:50] if isinstance(row, dict) and row.get('value') not in (None, '')]
    return {'field': field, 'value': typed, 'results': results}


def access(handler, connection):
    from access_control import access_for
    from jira_routes import current_session, revalidate
    session = current_session(handler)
    if session is None: raise JiraAuthError('Sign in with your Jira account to use Trending.')
    revalidate(session)
    permissions = access_for(session, connection)
    if 'view' not in permissions['permissions'] or 'screen:trending' not in permissions['permissions']:
        denied('Your access does not include Trending. Ask an admin.')
    return {'username': permissions['username'].casefold(), 'displayName': permissions['displayName'],
            'admin': permissions['owner'] or 'manage_access' in permissions['permissions'], 'session': session}


def handle(handler, method, connection, body=None):
    parsed = urlsplit(handler.path)
    path = parsed.path.rstrip('/')
    try:
        who = access(handler, connection)
        if body is None: body = {}
        if not isinstance(body, dict): raise ValueError('Expected a JSON object.')
        if method == 'GET' and path == '/api/trending':
            query = parse_qs(parsed.query)
            day = (query.get('day') or query.get('date') or [None])[0]
            with connection() as c: return 200, board(c, who, day)
        if method == 'GET' and path == '/api/trending/jql/autocomplete': return 200, jql_autocomplete(handler, who, connection)
        if method == 'GET' and path == '/api/trending/jql/suggestions': return 200, jql_values(handler, who, connection, parse_qs(parsed.query))
        if method == 'POST' and path == '/api/trending/jql': return 200, search(handler, who, connection, body)
        if method == 'POST' and path in ('/api/trending/lines', '/api/trending/items', '/api/trending/posts'):
            save = {'lines': save_line, 'items': save_item, 'posts': save_post}[path.rsplit('/', 1)[1]]
            with connection() as c:
                c.execute('BEGIN IMMEDIATE')
                saved_id = save(c, who, body)
                return 200, {**board(c, who), 'savedId': saved_id}
        return 404, {'error': 'Trending route not found.', 'code': 'TRENDING_ROUTE'}
    except JiraError as error: return error.status, error.payload()
    except (TypeError, ValueError) as error: return 400, {'error': str(error), 'code': 'TRENDING_INVALID'}
