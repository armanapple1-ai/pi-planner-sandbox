"""Confluence Server/Data Center services, scoped to the connecting person's account.

No credential is persisted. Jira reuse is explicit and tied to the original Jira session.
Publication previews are durable, single-use create journals; uncertain writes are never retried.
"""
import base64
import html
from html.parser import HTMLParser
import json
import os
import re
import secrets
import socket
import threading
import time
import urllib.error
import urllib.request
from http.cookies import SimpleCookie
from urllib.parse import parse_qs, quote, urlencode, urlsplit

from jira_client import JiraError, NoRedirect, BASE_URL as JIRA_URL

SESSIONS = {}
LOCK = threading.RLock()
SLOTS = threading.BoundedSemaphore(4)
LOGIN_SLOTS = threading.BoundedSemaphore(3)
LOGIN_FAILURES = {}
MAX_BYTES = 2 * 1024 * 1024
SUGGESTED_URL = JIRA_URL.replace('://jira.', '://confluence.', 1)
# Default Confluence base URL from org configuration; still overridable for deployments with a context path.
import org_config
COMPANY_URL = org_config.confluence_base_url()
PUBLIC_PATHS = ('/api/confluence/status', '/api/confluence/connect', '/api/confluence/disconnect',
                '/api/confluence/spaces', '/api/confluence/search', '/api/confluence/page',
                '/api/confluence/bookmarks', '/api/confluence/preview', '/api/confluence/publish')


class Error(JiraError):
    def __init__(self, message, status=400, code='CONFLUENCE_ERROR'):
        super().__init__(message, status=status, code=code)


def initialize(c):
    c.executescript('''
        CREATE TABLE IF NOT EXISTS confluence_publications (
            id TEXT PRIMARY KEY, username TEXT NOT NULL, base_url TEXT NOT NULL,
            title TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
            expires REAL NOT NULL, page_id TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
            created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS confluence_bookmarks (
            username TEXT NOT NULL, base_url TEXT NOT NULL, page_id TEXT NOT NULL,
            PRIMARY KEY(username,base_url,page_id));
    ''')


def valid_url(value):
    if not isinstance(value, str): raise Error('Enter the company Confluence HTTPS address.')
    value = value.strip().rstrip('/')
    parts = urlsplit(value)
    try: parts.port
    except ValueError: raise Error('Invalid Confluence port.') from None
    if (parts.scheme != 'https' or not parts.hostname or parts.username or parts.password or
            parts.query or parts.fragment or any(ch.isspace() or ord(ch) < 32 for ch in value) or
            '%' in parts.path or any(p in ('.', '..') for p in parts.path.split('/'))):
        raise Error('Use an HTTPS base address, optionally with /confluence or /wiki, without credentials, query or fragment.')
    if '/rest/' in parts.path: raise Error('Enter the base address, not a REST API address.')
    return value


def config(connection):
    env = os.environ.get('PI_PLANNER_CONFLUENCE_URL', '')
    with connection() as c:
        row = c.execute("SELECT value FROM metadata WHERE key='confluence_url'").fetchone()
    value = env or (row['value'] if row else COMPANY_URL)
    return {'baseUrl': valid_url(value) if value else '', 'suggestedUrl': SUGGESTED_URL,
            'configured': bool(value), 'environment': bool(env)}


def save_config(body, connection):
    if not isinstance(body, dict): raise Error('Expected a JSON object.')
    if os.environ.get('PI_PLANNER_CONFLUENCE_URL'): raise Error('The server environment controls the Confluence address.', 409)
    value = valid_url(body.get('baseUrl'))
    with connection() as c:
        c.execute("INSERT INTO metadata VALUES('confluence_url',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (value,))
    # An address change must never forward any connected person's credentials to a new host.
    with LOCK:
        for session in SESSIONS.values(): session['client'].clear()
        SESSIONS.clear()
    return config(connection)


class PlainText(HTMLParser):
    def __init__(self):
        super().__init__(); self.parts = []; self.hidden = 0
    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'): self.hidden += 1
        if tag in ('p', 'div', 'br', 'li', 'tr', 'h1', 'h2', 'h3'): self.parts.append('\n')
    def handle_endtag(self, tag):
        if tag in ('script', 'style'): self.hidden = max(0, self.hidden - 1)
    def handle_data(self, data):
        if not self.hidden: self.parts.append(data)


def plain(value):
    parser = PlainText(); parser.feed(str(value or ''))
    return '\n'.join(line.strip() for line in ''.join(parser.parts).splitlines() if line.strip())


class Client:
    def __init__(self, base_url, authorization='', jira=None):
        self.base_url = base_url; self.authorization = authorization; self.jira = jira; self.invalid = False
        self.opener = urllib.request.build_opener(NoRedirect())

    def clear(self):
        self.invalid = True; self.authorization = ''; self.jira = None

    def auth(self):
        if self.jira:
            import jira_routes
            with jira_routes.LOCK:
                alive = any(s is self.jira for s in jira_routes.SESSIONS.values())
            if not alive or getattr(self.jira['client'], 'invalid', False) or jira_routes.expired(self.jira, time.monotonic()):
                self.clear()
            else: return self.jira['client'].authorization
        if self.invalid or not self.authorization: raise Error('Connect to Confluence again.', 401, 'CONFLUENCE_AUTH_REQUIRED')
        return self.authorization

    def request(self, path, body=None):
        authorization = self.auth()
        if not SLOTS.acquire(blocking=False): raise Error('Confluence is busy. Try again shortly.', 503)
        try:
            request = urllib.request.Request(self.base_url + '/rest/api' + path,
                data=None if body is None else json.dumps(body).encode(),
                headers={'Authorization': authorization, 'Accept':'application/json', 'Content-Type':'application/json'})
            try:
                with self.opener.open(request, timeout=20) as response:
                    raw = response.read(MAX_BYTES + 1)
                    if len(raw) > MAX_BYTES: raise Error('Confluence response is too large. Narrow the search or open the page in Confluence.', 502)
                    if response.headers.get_content_type() != 'application/json':
                        raise Error('Confluence returned a sign-in page. Ask the administrator whether password REST authentication is enabled.', 502)
                    try: result = json.loads(raw)
                    except ValueError: raise Error('Confluence returned an invalid response.', 502) from None
                    if not isinstance(result, dict): raise Error('Unexpected Confluence response.', 502)
                    return result
            except urllib.error.HTTPError as e:
                e.close()
                if e.code == 401:
                    self.clear(); raise Error('Confluence rejected this sign-in. Check your credentials and whether password REST authentication is enabled.', 401, 'CONFLUENCE_AUTH_REQUIRED') from None
                messages = {403:'Your Confluence account cannot access this page, space or action.',
                            404:'Confluence page or API not found. Check the base address and page ID.',
                            409:'Confluence rejected the page because its title or version conflicts.',
                            429:'Confluence is limiting requests. Try again later.'}
                if 300 <= e.code < 400: raise Error('Confluence redirected the request. Credentials were not forwarded. Use the final HTTPS base address.', 502) from None
                # Never forward upstream text: it may contain credentials or internal HTML.
                raise Error(messages.get(e.code, 'Confluence rejected or could not complete the request.'), e.code if e.code in (400,403,404,409,429) else 502) from None
            except (urllib.error.URLError, socket.timeout, OSError):
                raise Error('Could not reach Confluence securely. Check the address, company network and trusted certificate.', 502) from None
        finally: SLOTS.release()

    def page(self, page_id):
        if not re.fullmatch(r'\d{1,30}', str(page_id)): raise Error('Enter a numeric Confluence page ID.')
        result = self.request('/content/' + str(page_id) + '?expand=body.view,space,version')
        if result.get('type') != 'page': raise Error('Select a Confluence page.')
        return {'id':str(result['id']), 'title':result.get('title', ''),
                'spaceKey':result.get('space', {}).get('key', ''),
                'version':result.get('version', {}).get('number'),
                'text':plain(result.get('body', {}).get('view', {}).get('value', '')),
                'url':self.page_url(result['id'])}

    def page_url(self, page_id):
        if not re.fullmatch(r'\d{1,30}', str(page_id)): raise Error('Confluence returned an invalid page ID.', 502)
        return self.base_url + '/pages/viewpage.action?pageId=' + str(page_id)


def token(handler):
    cookies = SimpleCookie()
    try: cookies.load(handler.headers.get('Cookie', ''))
    except Exception: return ''
    return cookies['pi_confluence'].value if 'pi_confluence' in cookies else ''


def current(handler, connection):
    now = time.monotonic(); active_url = config(connection)['baseUrl']
    with LOCK:
        for key, session in list(SESSIONS.items()):
            client = session['client']
            expired = now - session['seen'] > 1800 or now - session['created'] > 28800 or client.base_url != active_url
            try: client.auth()
            except Error: expired = True
            if expired:
                client.clear(); del SESSIONS[key]
        session = SESSIONS.get(token(handler))
        if session:
            from polls import identity
            if session.get('plannerUser') != identity(handler): return None
            session['seen'] = now
        return session


def connect(handler, body, connection):
    cfg = config(connection)
    if not cfg['configured']: raise Error('An administrator must confirm the company Confluence address first.', 409)
    if body.get('useJira') is True:
        import jira_routes
        jira = jira_routes.current_session(handler)
        if not jira: raise Error('Sign in to Jira first, or enter the same username and password here.', 401)
        jira_routes.revalidate(jira)
        client = Client(cfg['baseUrl'], jira=jira)
    else:
        username, password = body.get('username'), body.get('password')
        if not isinstance(username, str) or not username.strip() or ':' in username or len(username) > 200:
            raise Error('Enter your company username.')
        if not isinstance(password, str) or not password or len(password) > 4096: raise Error('Enter your company password.')
        auth = 'Basic ' + base64.b64encode((username.strip() + ':' + password).encode()).decode()
        client = Client(cfg['baseUrl'], auth)
    # Require an authenticated current user; anonymous fallback is not a successful connection.
    try:
        user = client.request('/user/current')
        username = user.get('username') or user.get('userKey')
        if not username or user.get('type') != 'known': raise Error('Confluence did not identify a signed-in company user.', 401)
        if config(connection)['baseUrl'] != cfg['baseUrl']: raise Error('Confluence address changed. Connect again.', 409)
        now = time.monotonic()
        from polls import identity
        session = {'client':client, 'plannerUser':identity(handler), 'username':str(username).casefold(), 'displayName':user.get('displayName') or username,
                   'created':now, 'seen':now, 'lock':threading.Lock()}
        with LOCK:
            old = SESSIONS.pop(token(handler), None)
            if old: old['client'].clear()
            if len(SESSIONS) >= 200: raise Error('Too many Confluence sessions. Try later.', 503)
            key = secrets.token_urlsafe(32); SESSIONS[key] = session
    except Exception:
        client.clear(); raise
    handler.confluence_cookie = f'pi_confluence={key}; Path=/; HttpOnly; SameSite=Strict'
    return {'connected':True, 'username':session['username'], 'displayName':session['displayName'], 'baseUrl':cfg['baseUrl']}


def guarded_connect(handler, body, connection):
    """Pause repeated failed sign-ins before they lock the shared company account."""
    name = body.get('username', '')
    if body.get('useJira') is True:
        import jira_routes
        jira = jira_routes.current_session(handler)
        name = (jira or {}).get('info', {}).get('username', '')
    key = str(name).strip().casefold()
    now = time.monotonic()
    with LOCK:
        for person, attempts in list(LOGIN_FAILURES.items()):
            recent = [stamp for stamp in attempts if now-stamp < 60]
            if recent: LOGIN_FAILURES[person] = recent
            else: del LOGIN_FAILURES[person]
        if len(LOGIN_FAILURES.get(key, [])) >= 3:
            raise Error('Too many failed Confluence sign-ins. Wait one minute before trying again.', 429)
    if not LOGIN_SLOTS.acquire(blocking=False): raise Error('Many people are signing in. Try again shortly.', 503)
    try:
        result = connect(handler,body,connection)
        with LOCK: LOGIN_FAILURES.pop(key, None)
        return result
    except Error as error:
        if error.status == 401:
            with LOCK: LOGIN_FAILURES.setdefault(key, []).append(time.monotonic())
        raise
    finally: LOGIN_SLOTS.release()


def paragraph(value):
    return '<p>' + html.escape(str(value)).replace('\n','<br/>') + '</p>'


def publication_body(handler, body, connection):
    from polls import identity, is_manager, payload, text
    kind = body.get('kind', 'note')
    if kind == 'note':
        content = text(body, 'text', 20000, True)
        return paragraph(content), 'A new Confluence page with the text below.'
    source_id = text(body, 'sourceId', 24, True)
    owner = identity(handler)
    if kind == 'poll':
        from access_control import poll_organizer_access
        poll_organizer_access(handler, connection)
    if kind == 'board':
        from access_control import suggestions_access
        suggestions_access(handler)
    with connection() as c:
        if kind == 'poll':
            row = c.execute('SELECT * FROM polls WHERE id=?', (source_id,)).fetchone()
            if not row or not is_manager(handler, row, owner): raise Error('Only the poll organizer can publish it.', 403)
            poll = payload(c, row, owner, True)
            content = paragraph(poll['title']) + paragraph(poll['description'])
            content += '<ul>' + ''.join('<li>' + html.escape(option) + '</li>' for option in poll['options']) + '</ul>'
            if poll['showResults']:
                content += paragraph('Results at publication: ' + '; '.join(f'{v}: {poll["counts"][i]}' for i,v in enumerate(poll['options'])))
            content += paragraph('Voting closed' if poll['closed'] else 'Voting open')
            page = '/polls.html?id=' + source_id
            summary = 'Poll question, options and voting link. Results included only if viewer results are enabled. Voter names and organizer secrets are excluded.'
        elif kind == 'board':
            from ideas import manager as board_manager, snapshot
            row = c.execute('SELECT * FROM suggestion_boards WHERE id=?', (source_id,)).fetchone()
            if not row or not board_manager(handler, row, owner): raise Error('Only the board organizer can publish it.', 403)
            board = snapshot(c, row, owner, True)
            content = paragraph(board['title']) + paragraph(board['description'])
            for idea in board['ideas']:
                content += '<h2>' + html.escape(idea['title']) + '</h2>' + paragraph(idea['description'])
                content += paragraph(f'Status: {idea["status"]}; votes: {idea["votes"]}')
            page = '/suggestions.html?id=' + source_id
            summary = 'Board title and ideas with statuses and vote counts. Names, comments and private organizer links are excluded.'
        else: raise Error('Choose a note, poll or suggestion board.')
    import hosting
    origin = hosting.address(handler.server.server_port)
    content += '<p><a href="' + html.escape(origin + page, quote=True) + '">Open in PI Planner</a></p>'
    return content, summary


def preview(handler, body, connection, session):
    from polls import text
    title = text(body, 'title', 200, True)
    space = text(body, 'spaceKey', 100, True)
    parent = text(body, 'parentId', 30)
    if not re.fullmatch(r'[A-Za-z0-9_~-]+', space): raise Error('Enter a valid Confluence space key.')
    client = session['client']
    client.request('/space/' + quote(space, safe=''))
    ancestors = []
    if parent:
        page = client.page(parent)
        if page['spaceKey'] != space: raise Error('The parent page belongs to a different space.')
        ancestors = [{'id':parent}]
    content, summary = publication_body(handler, body, connection)
    payload = {'type':'page', 'title':title, 'space':{'key':space},
               '_piPlannerSourceKind':body.get('kind', 'note'),
               'body':{'storage':{'value':content, 'representation':'storage'}}}
    if ancestors: payload['ancestors'] = ancestors
    preview_id = secrets.token_urlsafe(24)
    with connection() as c:
        c.execute('INSERT INTO confluence_publications(id,username,base_url,title,payload,status,expires) VALUES(?,?,?,?,?,?,?)',
                  (preview_id, session['username'], client.base_url, title, json.dumps(payload), 'prepared', time.time()+600))
    return {'previewId':preview_id, 'title':title, 'spaceKey':space, 'parentId':parent,
            'text':plain(content), 'summary':summary, 'baseUrl':client.base_url,
            'warning':'Creates a new page with the selected space and parent permissions. This is a snapshot; future changes in PI Planner do not update it.'}


def publish(body, connection, session, handler):
    preview_id = body.get('previewId')
    client = session['client']
    with connection() as c:
        prepared = c.execute('SELECT payload,status FROM confluence_publications WHERE id=? AND username=? AND base_url=?',
                             (preview_id,session['username'],client.base_url)).fetchone()
    if prepared and prepared['status'] == 'prepared':
        source_kind = json.loads(prepared['payload']).get('_piPlannerSourceKind')
        if source_kind is None: raise Error('Review a fresh publication preview after updating PI Planner.', 409)
        if source_kind == 'poll':
            from access_control import poll_organizer_access
            poll_organizer_access(handler, connection)
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        row = c.execute('SELECT * FROM confluence_publications WHERE id=? AND username=? AND base_url=?',
                        (preview_id,session['username'],client.base_url)).fetchone()
        if not row: raise Error('Publication preview not found.', 404)
        if row['status'] == 'published': return {'published':True,'pageId':row['page_id'],'url':row['url']}
        if row['status'] != 'prepared': raise Error('This publication was already attempted. Check Confluence before creating another preview; it will not be retried.', 409, 'CONFLUENCE_PUBLICATION_UNCERTAIN')
        if row['expires'] < time.time(): raise Error('Preview expired. Review a fresh preview.', 409)
        c.execute("UPDATE confluence_publications SET status='sending' WHERE id=?", (preview_id,))
    try:
        page_payload = json.loads(row['payload'])
        page_payload.pop('_piPlannerSourceKind', None)
        result = client.request('/content', page_payload)
        page_id = str(result.get('id', '')); url = client.page_url(page_id)
    except Exception:
        with connection() as c: c.execute("UPDATE confluence_publications SET status='uncertain' WHERE id=?", (preview_id,))
        raise Error('Publication was attempted but not confirmed. Check Confluence for the page before trying a new preview. This attempt cannot be retried.', 502, 'CONFLUENCE_PUBLICATION_UNCERTAIN') from None
    with connection() as c:
        c.execute("UPDATE confluence_publications SET status='published',page_id=?,url=? WHERE id=?", (page_id,url,preview_id))
    return {'published':True,'pageId':page_id,'url':url}


def handle(handler, method, connection, body=None):
    path = urlsplit(handler.path).path
    try:
        from polls import identity
        identity(handler)
        if method == 'POST' and not isinstance(body, dict): raise Error('Expected a JSON object.')
        session = current(handler, connection)
        if path == '/api/confluence/status' and method == 'GET':
            return 200, {**config(connection), 'connected':bool(session),
                         **({k:session[k] for k in ('username','displayName')} if session else {})}
        if path == '/api/confluence/connect' and method == 'POST': return 200, guarded_connect(handler, body, connection)
        if path == '/api/confluence/disconnect' and method == 'POST':
            with LOCK:
                old = SESSIONS.pop(token(handler), None) if session else None
                if old: old['client'].clear()
            handler.confluence_cookie = 'pi_confluence=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
            return 200, {'connected':False}
        if path not in PUBLIC_PATHS: raise Error('Confluence operation not found.', 404)
        if not session: raise Error('Connect to Confluence to use this service.', 401, 'CONFLUENCE_AUTH_REQUIRED')
        if not session['lock'].acquire(blocking=False): raise Error('This Confluence session is busy. Try again shortly.', 409)
        try:
            client = session['client']; params = parse_qs(urlsplit(handler.path).query)
            if method == 'GET' and path == '/api/confluence/spaces':
                start = int(params.get('start',['0'])[0])
                if not 0 <= start <= 100000: raise Error('Invalid page offset.')
                result = client.request('/space?' + urlencode({'limit':50,'start':start,'type':'global'}))
                return 200, {'spaces':[{'key':r['key'],'name':r.get('name',r['key'])} for r in result.get('results',[])],
                             'nextStart':start+50 if result.get('_links',{}).get('next') else None}
            if method == 'GET' and path == '/api/confluence/search':
                query = params.get('q',[''])[0].strip(); space = params.get('space',[''])[0]
                start = int(params.get('start',['0'])[0])
                if not 0 <= start <= 100000 or len(query)>200 or len(space)>100: raise Error('Invalid search or page offset.')
                cql = 'type=page'
                if query: cql += ' AND text ~ ' + json.dumps(query)
                if space: cql += ' AND space = ' + json.dumps(space)
                result = client.request('/content/search?' + urlencode({'cql':cql+' ORDER BY lastmodified DESC', 'expand':'space,version','limit':25,'start':start}))
                return 200, {'pages':[{'id':str(p['id']),'title':p.get('title',''),'spaceKey':p.get('space',{}).get('key',''),
                                      'url':client.page_url(p['id'])} for p in result.get('results',[])],
                             'nextStart':start+25 if result.get('_links',{}).get('next') else None}
            if method == 'GET' and path == '/api/confluence/page':
                return 200, client.page(params.get('id',[''])[0])
            if method == 'GET' and path == '/api/confluence/bookmarks':
                with connection() as c:
                    ids = [r['page_id'] for r in c.execute('SELECT page_id FROM confluence_bookmarks WHERE username=? AND base_url=?', (session['username'],client.base_url))]
                # Do not leak titles of pages to which this account has lost access.
                pages = []; unavailable = 0
                for page_id in ids:
                    try: pages.append(client.page(page_id))
                    except Error as e:
                        if e.status not in (403,404): raise
                        unavailable += 1
                return 200, {'pages':pages,'unavailable':unavailable}
            if method == 'POST' and path == '/api/confluence/bookmarks':
                page = client.page(body.get('pageId',''))
                with connection() as c:
                    keys = (session['username'],client.base_url)
                    if body.get('remove') is True:
                        c.execute('DELETE FROM confluence_bookmarks WHERE username=? AND base_url=? AND page_id=?', (*keys,page['id']))
                    else:
                        count = c.execute('SELECT COUNT(*) FROM confluence_bookmarks WHERE username=? AND base_url=?',keys).fetchone()[0]
                        if count >= 20: raise Error('Keep up to 20 saved pages. Remove one first.')
                        c.execute('INSERT OR IGNORE INTO confluence_bookmarks VALUES(?,?,?)', (*keys,page['id']))
                return 200, {'saved':body.get('remove') is not True}
            if method == 'POST' and path == '/api/confluence/preview': return 200, preview(handler,body,connection,session)
            if method == 'POST' and path == '/api/confluence/publish': return 200, publish(body,connection,session,handler)
            raise Error('Unsupported Confluence operation.', 404)
        finally: session['lock'].release()
    except JiraError as e: return e.status, e.payload()
    except (ValueError, TypeError, KeyError): return 400, {'error':'Invalid Confluence request or response.'}
