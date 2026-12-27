"""PI Planner: local SQLite application. Run: python server.py"""
import argparse, csv, errno, io, json, math, os, re, sqlite3, sys, time
from pathlib import Path
from contextlib import contextmanager
from jira_client import JiraError
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, NamedTuple, Optional
from urllib.parse import parse_qs, urlsplit

from frozen_paths import app_root

import org_config
ROOT = app_root()
RELEASE = json.loads((ROOT / 'release.json').read_text(encoding='utf-8'))
PORT = RELEASE['defaultPort']
DEFAULT_EDITION = 'sandbox' if org_config.is_sandbox_only() else 'full'
LOCAL_BRIDGE_TOKEN = ''
# STORY_PLANNER_*: the variable names from before the PI Planner rename, still honoured.
DB = Path(os.environ.get('PI_PLANNER_DB') or os.environ.get('STORY_PLANNER_DB') or str(ROOT / 'planner.sqlite3'))
from team_scope import TEAMS, TEAM_GROUPS, TEAM_LINES, LINE_ORDER, canonical_team, in_scope, require_story, SHARED_STAGE_TEAMS
from story_revisions import StoryChanged
# Edits to one story that check the browser's baseRevision before saving.
STORY_EDITS = ('/api/stage','/api/field-edit','/api/description')
FIELDS = ['Issue Key', 'Summary', 'Business Service', 'Dev Time', 'Dev Stage', 'Status', 'Team', 'Change', 'Predecessor', 'Successor']
@contextmanager
def connection(measured=True):
    """Commit or roll back each unit of work, then always release its connection."""
    started = time.monotonic()
    code = None
    c = sqlite3.connect(DB)
    from field_history import register
    register(c)
    try:
        c.row_factory = sqlite3.Row
        with c:
            yield c
    except sqlite3.OperationalError as error:
        code = 'SQLITE_BUSY' if 'locked' in str(error) else 'SQLITE_ERROR'
        raise
    finally:
        c.close()
        if measured:
            from perf import record
            record('sqlite.unit', (time.monotonic() - started) * 1000, ok=code is None, code=code)
def access_connection():
    """The access check on every request reads the database without counting as planner database work."""
    return connection(measured=False)
def _initialize_schema(c):
    """Version 1 baseline. Future schema/data changes belong in numbered migrations."""
    from database_upgrades import UpgradeError
    tables = {row[0] for row in c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name!='schema_migrations'")}
    if tables and 'stories' not in tables:
        raise UpgradeError('This is not a recognized PI Planner database (stories table missing). Check PI_PLANNER_DB; do not adopt another application database.')
    from polls import initialize as initialize_polls
    initialize_polls(c)
    from ideas import initialize as initialize_ideas
    initialize_ideas(c)
    from community_store import initialize as initialize_community
    initialize_community(c)
    from combiner_store import initialize as initialize_combiner
    initialize_combiner(c)
    from trending import initialize as initialize_trending
    initialize_trending(c)
    from excel_workspace import initialize as initialize_excel
    initialize_excel(c)
    from confluence import initialize as initialize_confluence
    initialize_confluence(c)
    c.executescript('CREATE TABLE IF NOT EXISTS stories (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS archived_stories (key TEXT PRIMARY KEY, data TEXT NOT NULL, reason TEXT NOT NULL, archived_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS capacities (team TEXT, basket TEXT, sprint TEXT, hours REAL NOT NULL CHECK(hours >= 0), PRIMARY KEY(team,basket,sprint)); CREATE TABLE IF NOT EXISTS technology_capacities (team TEXT, basket TEXT, sprint TEXT, technology TEXT, hours REAL NOT NULL CHECK(hours >= 0), PRIMARY KEY(team,basket,sprint,technology)); CREATE TABLE IF NOT EXISTS story_descriptions (key TEXT PRIMARY KEY, description TEXT NOT NULL); CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE IF NOT EXISTS dependency_stories (key TEXT PRIMARY KEY, data TEXT NOT NULL);')
    from basket_changes import initialize as initialize_basket_changes
    initialize_basket_changes(c)
    from bug_mode import initialize as initialize_bug_mode
    initialize_bug_mode(c)
    from batch_create import initialize as initialize_batches
    initialize_batches(c)
    from field_history import initialize as initialize_history
    initialize_history(c)
    from story_revisions import initialize as initialize_revisions
    initialize_revisions(c)
    from outlook_import import initialize as initialize_outlook_import
    initialize_outlook_import(c)
    from access_control import read_policy_file
    from access_store import ensure as initialize_access
    initialize_access(c,read_policy_file())
    from ops_events import initialize as initialize_ops
    initialize_ops(c)
    # Add independent basket ownership to legacy records without replacing their contents.
    for record in c.execute('SELECT key,data FROM stories').fetchall():
        item=json.loads(record['data'])
        if 'Basket' not in item:
            item['Basket']=item.get('Dev Stage','').split('-')[0] or org_config.default_basket()
            c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps(item),record['key']))
    if not c.execute('SELECT 1 FROM metadata WHERE key=?', ('initialized',)).fetchone():
        c.execute('INSERT INTO metadata VALUES (?,?)',('initialized','1'))

def _startup_access(c):
    # A desktop database may enter shared mode without its schema version changing. Changes to saved
    # rules themselves are numbered migrations (database_upgrades.py).
    from access_control import read_policy_file
    from access_store import startup
    startup(c, read_policy_file())
    # Integrity alone does not detect a dropped application table or an incompatible column change.
    for table, columns in [('stories','key,data'),('metadata','key,value'),
                           ('capacities','team,basket,sprint,hours'),('field_history','id,issue_key,field'),
                           ('story_revisions','key,revision'),('community_posts','id,title')]:
        c.execute(f'SELECT {columns} FROM {table} LIMIT 0')
    from database_upgrades import SCHEMA_VERSION
    if SCHEMA_VERSION>=3:
        for table,columns in [('private_story_drafts','owner,issue_key,data,revision'),
                              ('issue_write_state','issue_key,owner,state'),('legacy_draft_quarantine','kind,record_key,data')]:
            c.execute(f'SELECT {columns} FROM {table} LIMIT 0')

def initialize(backup_dir=None, retry=False):
    from database_upgrades import upgrade
    from access_control import policy_path
    result = upgrade(DB, _initialize_schema, backup_dir=backup_dir,
                     release=RELEASE['version'], policy=policy_path(),
                     retry=retry, startup=_startup_access)
    with connection(measured=False) as c:
        traffic=c.execute('SELECT value FROM metadata WHERE key=?', ('jira_traffic',)).fetchone()
    # The operator's Jira traffic switch survives a restart.
    from jira_governor import GOVERNOR
    import ops_events
    saved=json.loads(traffic['value']) if traffic else {}
    GOVERNOR.set_mode(saved.get('mode','on'),saved.get('by',''),saved.get('at',''))
    ops_events.configure(lambda: connection(measured=False))
    return result

def set_jira_traffic(mode, actor):
    """Operator switch: on, reads (writes stopped) or off. The next Jira call of every running task obeys it."""
    from jira_governor import GOVERNOR, MODES, MODE_LABELS
    import ops_events
    if mode not in MODES: raise ValueError('Choose on, reads or off.')
    stamp=ops_events.now()
    with connection() as c:
        c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                  ('jira_traffic',json.dumps({'mode':mode,'by':actor,'at':stamp})))
    if GOVERNOR.set_mode(mode,actor,stamp): ops_events.record('jira.traffic',mode=mode,by=actor)
    return {'message':MODE_LABELS[mode]+'.','jira':GOVERNOR.snapshot()}
def ops_status():
    """The Access screen's Server tab: Jira protection, recent protection events, this server, backups and readiness."""
    from jira_governor import GOVERNOR
    from jira_routes import SESSIONS
    import backups, hosting, ops_events, readiness
    config=readiness.CONFIG
    server={'version':RELEASE['version'],'name':RELEASE['name'],'shared':hosting.ACTIVE,'publicUrl':hosting.PUBLIC_ORIGIN,
            'listening':f"{config.get('host','127.0.0.1')}:{config['port']}" if config.get('port') is not None else '',
            'startedAt':config.get('startedAt',''),'workers':config.get('workers'),'sessions':len(SESSIONS)}
    return {'jira':GOVERNOR.snapshot(),'events':ops_events.recent(50),'server':server,'backups':backups.status(),
            'readiness':readiness.run(running=True)}
def number(value, label):
    try: v=float(value)
    except (TypeError, ValueError): raise ValueError(f'{label} must be a number.')
    if not math.isfinite(v) or v<0 or v>1000000: raise ValueError(f'{label} must be between 0 and 1,000,000.')
    return v
def validate(row):
    d={f: str(row.get(f,'') if row.get(f) is not None else '').strip() for f in FIELDS}
    for f in ['Issue Key']:
        if not d[f]: raise ValueError(f'{f} is required.')
    d['Team']=canonical_team(d['Team'])
    if d['Team'] and d['Team'] not in TEAMS: raise ValueError('Select a configured team.')
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',d['Issue Key']): raise ValueError('Issue Key must be a Jira issue ID.')
    if d['Dev Stage'] and not re.fullmatch(r'\d+-(?:0[1-8])',d['Dev Stage']): raise ValueError('Dev Stage must use basket-01 through basket-08, or be blank.')
    d['Dev Time']=None if not d['Dev Time'] else number(row.get('Dev Time'), 'Dev Time')
    for field in ['Assignee','Assignee ID','Jira Values','Jira Stage Values','Planning Locked','Stage Draft Version','Analysis Stage','Test Stage','Change Summary','Change BacklogRank','Parent Source','Basket','Basket Label','Priority','Relates','Relates Links','Source','Jira Dev Stage','Local Dev Stage','Issue Type','Reopen Count','UI UX Requirement','UI UX Time','Analysis Level','Root Cause Description','Test Time','Analysis Time','UX Stage','Change Customer','Change Target','Finish Together']:
        if field in row: d[field]=row[field]
    if isinstance(row.get('Teams'),list):
        # A Story several planner teams share: saved once, under Team, and listed for each of these.
        d['Teams']=sorted({canonical_team(t) for t in row['Teams']}&set(TEAMS))
    if isinstance(row.get('Related Teams'),list):
        related=list(dict.fromkeys(str(x).strip() for x in row['Related Teams'] if str(x).strip()))
        if related: d['Related Teams']=related
    labels=row.get('Labels',[])
    d['Labels']=[str(x).strip() for x in labels if str(x).strip()] if isinstance(labels,list) else [x for x in re.split(r'[;,\s]+',str(labels or '')) if x]
    d['Basket']=str(d.get('Basket') or '') if 'Basket' in row else d['Dev Stage'].split('-')[0]
    if d['Basket'] and not re.fullmatch(r'\d+',d['Basket']): raise ValueError('Basket must be a number.')
    if d['Basket'] and d['Dev Stage'] and not d['Dev Stage'].startswith(d['Basket']+'-'):
        raise ValueError('Dev Stage must belong to the story Basket.')
    return d
# App files and large GET answers are sent gzip-compressed to browsers that accept it (several times smaller
# over the network). Compressed app files are kept in memory, keyed by path, size and modification time.
GZIP_EXTENSIONS={'.js','.mjs','.css','.html','.json','.svg','.txt','.map'}
GZIP_MIN_BYTES=1024
GZIP_JSON_MIN_BYTES=8192
GZIP_CACHE_BYTES=64*1024*1024
GZIP_CACHE={}
import threading as _threading
GZIP_LOCK=_threading.Lock()
# How long a kept-alive connection may wait, idle, for its next request.
KEEP_ALIVE_IDLE_SECONDS=15
# A request answered without reading its body (refused from its headers) has the rest of a small body read and
# discarded before the connection closes, so the answer is not lost to a reset. Bigger or slower bodies are not.
REJECTED_BODY_DRAIN_BYTES=1024*1024
REJECTED_BODY_DRAIN_SECONDS=2
def gzip_file(path,info):
    key=(path,info.st_mtime_ns,info.st_size)
    with GZIP_LOCK: body=GZIP_CACHE.get(key)
    if body is not None: return body
    import gzip
    with open(path,'rb') as f: body=gzip.compress(f.read(),compresslevel=6,mtime=0)
    with GZIP_LOCK:
        for old in [k for k in GZIP_CACHE if k[0]==path]: del GZIP_CACHE[old]
        GZIP_CACHE[key]=body
        while len(GZIP_CACHE)>1 and sum(len(v) for v in GZIP_CACHE.values())>GZIP_CACHE_BYTES: GZIP_CACHE.pop(next(iter(GZIP_CACHE)))
    return body
# ---- Routing ---------------------------------------------------------------------------------------------
# Handler dispatches every request on urlsplit(path).path, the same path access_control.authorize checks.
# Story edits that also change Jira or read its stage status: like STORY_EDITS, the story must be planned
# here and visible to the caller.
STORY_JIRA_ACTIONS = ('/api/jira/apply-stage','/api/jira/apply-fields','/api/jira/stage-status')
# Routes that start work outside the planner (Jira, Outlook, AI, exports) accept JSON bodies only.
JSON_ONLY = ('/api/export.xlsx','/api/outlook/','/api/sandbox/ai/','/api/ai/','/api/ai-agents/','/api/jira/')
XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
DEEP_LINKS = ((re.compile(r'/combiner(?:/[A-Za-z0-9_-]{1,40})?/?(?:[?#].*)?'),'combiner.html'),
              (re.compile(r'/community(?:/EXP-\d+)?/?(?:[?#].*)?',re.IGNORECASE),'community.html'),
              (re.compile(r'/story/[^/?#]*/?(?:[?#].*)?'),'story.html'))
class BodyRefused(Exception):
    """A request body the server will not read: answered with this status, before any work starts."""
    def __init__(self,status,message,code=None):
        super().__init__(message); self.status,self.message,self.code=status,message,code
    def payload(self): return {'error':self.message,**({'code':self.code} if self.code else {})}
def size_label(limit):
    return f'{limit//(1024*1024)} MB' if limit>=1024*1024 else f'{limit//1024} KB'
def find_route(exact,prefixes,path):
    route=exact.get(path)
    return route if route is not None else next((r for prefix,r in prefixes if path.startswith(prefix)),None)
def tools_signin(handler):
    from tools_accounts import user
    user(handler)  # TOOLS_AUTH_REQUIRED (401) without a live Jira session; the Tools pages ask to sign in
def suggestions_signin(handler):
    from access_control import suggestions_access
    suggestions_access(handler)  # signed in as the admin (SUGGESTION_USERS), else 401/403
def trending_signin(handler):
    from jira_routes import current_session
    from jira_client import JiraAuthError
    if current_session(handler) is None: raise JiraAuthError('Sign in with your Jira account to use Trending.')
class Feature(NamedTuple):
    """A feature service that owns every route under one path and checks its own screen and ownership rules.

    The server answers its requests before planner authorization (access_control.authorize has no rule for
    most of these paths), so its sign-in requirement is enforced here, for every route, by `signin`."""
    pattern: re.Pattern
    module: str                 # module.handle(handler, method, connection, body[, raw=])
    signin: Optional[Callable]  # None: the service keeps its own session (Confluence)
    methods: tuple
    limit: Optional[int]        # JSON body limit; None: the module's MAX_JSON
    json_required: bool         # POST must carry a JSON body (else only a body that is present must be JSON)
    raw_result: bool            # handle returns community_files.Raw or (status, JSON), not only (status, JSON)
    upload: Optional[str] = None  # the path whose POST is a raw file upload (module.MAX_UPLOAD)
WRITES = ('GET','POST','PUT','PATCH','DELETE')
FEATURES = (
    Feature(re.compile(r'/api/polls(?:/.*)?'),'polls',tools_signin,('GET','POST'),16*1024,True,False),
    Feature(re.compile(r'/api/suggestions(?:/.*)?'),'ideas',suggestions_signin,('GET','POST'),64*1024,True,False),
    Feature(re.compile(r'/api/community/.*'),'community',tools_signin,WRITES,None,False,True,'/api/community/files'),
    Feature(re.compile(r'/api/combiner(?:/.*)?'),'combiner',tools_signin,WRITES,None,False,True),
    Feature(re.compile(r'/api/trending(?:/.*)?'),'trending',trending_signin,('GET','POST'),None,True,True),
    # /api/confluence/config is a planner setting (admins only) and goes through authorize.
    Feature(re.compile(r'/api/confluence/(?!config$).*'),'confluence',None,('GET','POST'),64*1024,True,False),
)
class CountingReader:
    """A request body reader that never reads past Content-Length and knows whether the body was read in full."""
    def __init__(self,raw,expected): self.raw,self.left=raw,expected
    def _size(self,size): return self.left if size is None or size<0 else min(size,self.left)
    def read(self,size=-1):
        if self.left<=0: return b''
        data=self.raw.read(self._size(size)); self.left-=len(data); return data
    def readline(self,size=-1):
        if self.left<=0: return b''
        data=self.raw.readline(self._size(size)); self.left-=len(data); return data
    def readinto(self,buffer):
        if self.left<=0: return 0
        n=self.raw.readinto(memoryview(buffer)[:self.left]) or 0; self.left-=n; return n
    def unread(self): return self.left>0
    def __getattr__(self,name): return getattr(self.raw,name)
class Handler(SimpleHTTPRequestHandler):
    # Python takes file types from the Windows registry, where .js is sometimes "text/plain". With nosniff the
    # browser then refuses every script: a black login page and no train. Pin the types the pages use.
    extensions_map={**SimpleHTTPRequestHandler.extensions_map,
        '.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8',
        '.css':'text/css; charset=utf-8','.json':'application/json','.svg':'image/svg+xml','.png':'image/png',
        '.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.ico':'image/x-icon','.mp4':'video/mp4',
        '.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.txt':'text/plain; charset=utf-8'}
    def __init__(self,*a,**kw): super().__init__(*a,directory=str(ROOT/'web'),**kw)
    # Keep-alive: one connection carries many requests, so a page's ~100 files don't each pay for a new TCP
    # and TLS handshake. That is safe only while every answer states its length and every request body is
    # read in full; when either is not true, the connection is closed after that answer.
    protocol_version='HTTP/1.1'
    # Headers and body go out as separate writes; without this, TCP holds the body back until the browser
    # acknowledges the headers, which on a kept connection can stall every answer by tens of milliseconds.
    disable_nagle_algorithm=True
    def handle_one_request(self):
        served=getattr(self,'served_requests',0)
        if served:  # waiting, idle, for the next request on a kept connection
            self.connection.settimeout(KEEP_ALIVE_IDLE_SECONDS if self.timeout is None else min(self.timeout,KEEP_ALIVE_IDLE_SECONDS))
        self.request_slot=False;self.raw_rfile=None;self.response_length=False;self.vary_encoding=False;self.connection_header=False
        import ssl
        try: super().handle_one_request()
        except (ConnectionError,ssl.SSLEOFError,ssl.SSLZeroReturnError):
            self.close_connection=True  # the browser closed the connection (often an idle kept one): nothing to answer
        finally:
            self.served_requests=served+1
            if self.raw_rfile is not None:
                if self.rfile.unread():
                    self.close_connection=True
                    self.drain_unread_body()
                self.rfile=self.raw_rfile;self.raw_rfile=None
            if self.request_slot: self.server.slots.release();self.request_slot=False
    def drain_unread_body(self):
        """After answering a request whose body was never read (a 401, 403 or 413 decided from the headers), read
        and discard what is left of a small body before the connection closes. Closing a socket with data still
        arriving makes Windows send a reset, which can destroy the answer before the browser reads it. Bounded:
        at most REJECTED_BODY_DRAIN_BYTES and REJECTED_BODY_DRAIN_SECONDS; a larger or stalled body is not
        waited for (the connection then closes as before). The discarded bytes are never parsed."""
        left=getattr(self.rfile,'left',0)
        if left<=0 or left>REJECTED_BODY_DRAIN_BYTES: return
        import time
        deadline=time.monotonic()+REJECTED_BODY_DRAIN_SECONDS
        try:
            self.wfile.flush()
            while self.rfile.unread():
                remaining=deadline-time.monotonic()
                if remaining<=0: break
                self.connection.settimeout(remaining)
                if not self.rfile.read(min(65536,self.rfile.left)): break
        except (OSError,ValueError): pass  # timed out, reset or closed by the browser: nothing more to do
    def parse_request(self):
        if not super().parse_request(): return False
        if getattr(self,'served_requests',0): self.connection.settimeout(self.timeout)
        # A body this server can't measure (chunked) or that a route leaves unread must never be taken for
        # the next request on the connection.
        if self.headers.get('Transfer-Encoding'): self.close_connection=True
        try: expected=max(0,int(self.headers.get('Content-Length') or 0))
        except ValueError: expected=0;self.close_connection=True
        if expected: self.raw_rfile=self.rfile;self.rfile=CountingReader(self.rfile,expected)
        # The server's worker limit counts requests, not connections: an idle kept-alive connection holds none.
        slots=getattr(self.server,'slots',None)
        if slots is not None: slots.acquire();self.request_slot=True
        return True
    def accepts_gzip(self):
        for part in self.headers.get('Accept-Encoding','').split(','):
            name,_,params=part.strip().partition(';')
            if name.strip().lower() in ('gzip','*'):
                params=params.strip().replace(' ','')
                if params.startswith('q='):
                    try: return float(params[2:])>0
                    except ValueError: return False
                return True
        return False
    def local_request(self):
        import hosting
        return hosting.allowed_host(self.headers.get('Host',''),self.server.server_port)
    # Log lines: control characters escaped, as Python's own request log does.
    LOG_ESCAPES=str.maketrans({c:f'\\x{c:02x}' for c in [*range(0x20),*range(0x7f,0xa0)]})
    def address_string(self):
        import hosting
        return hosting.client_address(self)
    def log_message(self,format,*args):
        """Who asked for what: the browser's address, the signed-in Jira username, the request and its status."""
        import hosting
        session=getattr(self,'jira_session',None)
        user=str((session or {}).get('info',{}).get('username') or '-')
        hosting.write_log(f'{self.address_string()} - {user} [{self.log_date_time_string()}] {format%args}'.translate(self.LOG_ESCAPES))
    def send_head(self):
        """App files carry an ETag from their size and time: browsers keep them and only ask whether they changed."""
        self.etag=None
        path=self.translate_path(self.path)
        try: info=os.stat(path) if os.path.isfile(path) else None
        except OSError: info=None
        if info is not None:
            compressible=os.path.splitext(path)[1].lower() in GZIP_EXTENSIONS and info.st_size>=GZIP_MIN_BYTES
            zipped=compressible and self.accepts_gzip()
            self.vary_encoding=compressible
            self.etag=f'"{info.st_mtime_ns:x}-{info.st_size:x}{"-gz" if zipped else ""}"'
            if self.etag in [tag.strip() for tag in self.headers.get('If-None-Match','').split(',')]:
                self.send_response(304); self.end_headers(); return None
            if zipped:
                body=gzip_file(path,info)
                self.send_response(200);self.send_header('Content-Type',self.guess_type(path));self.send_header('Content-Encoding','gzip')
                self.send_header('Content-Length',str(len(body)));self.send_header('Last-Modified',self.date_time_string(info.st_mtime));self.end_headers()
                return io.BytesIO(body)
        return super().send_head()
    def end_headers(self):
        # Planning data is never kept by the browser; app files are, but checked with the server on every use.
        etag=getattr(self,'etag',None) if not self.path.startswith('/api/') else None
        self.send_header('Cache-Control','no-cache' if etag else 'no-store')
        if etag: self.send_header('ETag',etag)
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('X-Frame-Options','SAMEORIGIN')
        import hosting
        if hosting.SECURE: self.send_header('Strict-Transport-Security',hosting.HSTS)
        from hosting import cookie
        if getattr(self,'poll_cookie',None): self.send_header('Set-Cookie',cookie(self.poll_cookie))
        if getattr(self,'confluence_cookie',None): self.send_header('Set-Cookie',cookie(self.confluence_cookie))
        if getattr(self,'session_cookie',None): self.send_header('Set-Cookie',cookie(self.session_cookie))
        if getattr(self,'preview_session_cookie',None): self.send_header('Set-Cookie',cookie(self.preview_session_cookie))
        if getattr(self,'legacy_session_cookie',None): self.send_header('Set-Cookie',cookie(self.legacy_session_cookie))
        if getattr(self,'vary_encoding',False): self.send_header('Vary','Accept-Encoding')
        # Say so when this answer ends the connection: it has no length (only closing ends it), or the
        # request body was not read in full, or the server decided to close already.
        status=getattr(self,'perf_status',None) or 0
        unread=getattr(self,'raw_rfile',None) is not None and self.rfile.unread()
        no_length=not getattr(self,'response_length',False) and not (100<=status<200 or status in (204,304))
        if (unread or no_length or self.close_connection) and not getattr(self,'connection_header',False):
            self.send_header('Connection','close')
        super().end_headers()
    def reply(self,status,data):
        body=json.dumps(data).encode()
        # Only reads are compressed: write answers can carry review tokens next to text the person sent.
        zipped=self.command=='GET' and len(body)>=GZIP_JSON_MIN_BYTES and self.accepts_gzip()
        if zipped:
            import gzip
            body=gzip.compress(body,compresslevel=5,mtime=0);self.vary_encoding=True
        self.send_response(status); self.send_header('Content-Type','application/json')
        if zipped: self.send_header('Content-Encoding','gzip')
        self.send_header('Content-Length',str(len(body))); self.end_headers(); self.wfile.write(body)
    def send_export(self,team,basket,access,view=None,teams=None):
        """The Excel export; with view (the table as the page shows it) the Stories sheet is that table."""
        from excel_export import clean_view, export_stories
        started=time.monotonic()
        if not isinstance(team,str) or not isinstance(basket,str) or team not in TEAMS or (basket and not re.fullmatch(r'\d+',basket)): return self.reply(400,{'error':'Invalid team or basket.'})
        if teams is not None:
            if not isinstance(teams,list) or not 1<=len(teams)<=len(TEAMS) or any(not isinstance(t,str) or t not in TEAMS for t in teams) or team not in teams:
                return self.reply(400,{'error':'Invalid teams.'})
            teams=tuple(dict.fromkeys(teams))
        if view is not None:
            try: view=clean_view(view)
            except ValueError as e: return self.reply(400,{'error':str(e)})
        with connection() as c:
            c.execute('BEGIN')
            from workspace_store import export_rows
            stories,descriptions=export_rows(c,team,basket,owner=access['username'],teams=teams)
            from resource_capacity import all_state
            resources=all_state(c)
        from jira_visibility import filter_rows,filter_resources
        try:
            stories=filter_rows(getattr(self,'jira_session',None),stories)
            resources=filter_resources(getattr(self,'jira_session',None),resources)
        except JiraError as e: return self.reply(e.status,e.payload())
        descriptions={s['Issue Key']:descriptions[s['Issue Key']] for s in stories if s['Issue Key'] in descriptions}
        content=export_stories(stories,descriptions,basket,resources.get(basket),team,view,teams=teams)
        from perf import record
        record('export.xlsx',(time.monotonic()-started)*1000,stories=len(stories),bytes=len(content))
        self.send_download(content,XLSX,'pi-planner-export.xlsx')
    def send_page(self,name):
        body=(ROOT/'web'/name).read_bytes()
        import edition
        if self.edition_limited() or edition.MODE=='combined':
            body=body.replace(b'<head>', b'<head><script src="/edition.js"></script>', 1)
        if self.edition_limited():
            body=body.replace(b'</head>', b'<style>[data-needs="mail"]{display:none!important}</style></head>', 1)
        # Pages may differ per account (combined edition): end_headers sends no-store when there is no ETag,
        # and one left over from an earlier request on this kept-alive connection must not apply here.
        self.etag=None
        self.send_response(200);self.send_header('Content-Type','text/html; charset=utf-8');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
    def suggestions_page(self):
        """The Suggestions idea boards page is for the admin only; anyone else is refused with a short page."""
        from access_control import suggestions_access
        try: suggestions_access(self); return True
        except JiraError as error:
            body=('<!doctype html><meta charset="utf-8"><title>Suggestions · PI Planner</title><p>'+
                  ('Sign in to PI Planner as the admin to use Suggestions.' if error.status==401 else __import__('html').escape(str(error)))+
                  ' <a href="/planner.html">Back to PI Planner</a></p>').encode()
            self.etag=None
            self.send_response(error.status);self.send_header('Content-Type','text/html; charset=utf-8');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
            return False
    def edition_limited(self):
        """Whether this request gets the temporary version (edition.restricted), worked out once per request.
        timed and do_HEAD reset it, because one handler serves every request on a kept-alive connection."""
        if getattr(self,'limited',None) is None:
            import edition
            self.limited=edition.restricted(self)
        return self.limited
    def send_result(self,result):
        """A handler's (status, JSON) pair, or community_files.Raw bytes with their own headers."""
        from community_files import Raw
        if not isinstance(result,Raw): return self.reply(*result)
        self.send_response(result.status)
        for name,value in result.headers: self.send_header(name,value)
        self.send_header('Content-Length',str(len(result.body))); self.end_headers(); self.wfile.write(result.body)
    def send_response(self,code,message=None):
        self.perf_status=code; super().send_response(code,message)
    def send_header(self,keyword,value):
        if keyword.lower()=='connection': self.connection_header=True
        if keyword.lower()=='content-length':
            self.response_length=True
            if str(value).isdigit(): self.perf_bytes=int(value)
        super().send_header(keyword,value)
    def timed(self,method,work):
        """Record every local API request for the Performance tab, except the tab's own polling."""
        started=time.monotonic(); self.perf_status=None; self.perf_bytes=None
        try:
            import edition
            self.limited=None
            if edition.path_of(self.path).startswith('/api/local-bridge/'):
                return work()
            if not edition.allowed(method, self.path, self.edition_limited()):
                self.close_connection = True
                return self.reply(403, {'error': 'This feature is unavailable in the temporary version.', 'code': 'FEATURE_UNAVAILABLE'})
            if edition.path_of(self.path) == '/api/excel/workbook':
                return self.excel_request(method)
            return work()
        finally:
            from urllib.parse import urlsplit
            path=urlsplit(self.path).path
            if path.startswith('/api/') and not path.startswith('/api/perf'):
                from perf import record
                record('http',(time.monotonic()-started)*1000,method=method,path=path,status=self.perf_status or 500,bytes=self.perf_bytes)
    def do_GET(self): self.timed('GET',self.get_request)
    def do_HEAD(self):
        self.limited=None
        import edition
        if edition.path_of(self.path).startswith('/api/local-bridge/'):
            return self.local_bridge_request('HEAD')
        if self.edition_limited():
            self.send_response(405);self.send_header('Content-Length','0');self.end_headers();return
        return super().do_HEAD()
    # ---- Request bodies --------------------------------------------------------------------------------
    def content_length(self):
        try: n=int(self.headers.get('Content-Length') or 0)
        except ValueError: raise BodyRefused(400,'Invalid request length.') from None
        if n<0: raise BodyRefused(400,'Invalid request length.')
        return n
    def sends_json(self):
        return self.headers.get('Content-Type','').split(';')[0].strip().lower()=='application/json'
    def json_body(self,limit,required=True):
        """The request's JSON body, read in full, or None when it has none and none is required.

        Refusals (BodyRefused) leave an unread body behind, so end_headers closes that connection."""
        n=self.content_length()
        if not n and not required: return None
        if not self.sends_json(): raise BodyRefused(415,'JSON content type is required.')
        if n>limit: raise BodyRefused(413,f'This request is too large (at most {size_label(limit)}).')
        try: return json.loads(self.rfile.read(n))
        except (ValueError,RecursionError): raise BodyRefused(400,'The request is not valid JSON.') from None
    def upload_body(self,limit):
        """A file upload's raw bytes. A moderately oversized one is read and dropped first, so the browser
        receives the refusal instead of a reset connection."""
        n=self.content_length()
        if n>limit:
            while 0<n<=8*limit:
                chunk=self.rfile.read(min(n,65536))
                if not chunk: break
                n-=len(chunk)
            raise BodyRefused(413,'This file is larger than 10 MB.',code='COMMUNITY_FILE_TOO_LARGE')
        return self.rfile.read(n)
    def write_allowed(self):
        """Writes come from this app's own pages: the expected Host, and no other site's Origin."""
        if not self.local_request():
            self.reply(403,{'error':'Invalid local host.'}); return False
        origin=self.headers.get('Origin')
        import hosting
        if origin and origin != hosting.expected_origin(self.headers.get('Host','')):
            self.reply(403,{'error':'Cross-origin writes are not allowed.'}); return False
        return True
    def send_download(self,content,kind,filename):
        self.send_response(200);self.send_header('Content-Type',kind)
        self.send_header('Content-Disposition',f'attachment; filename="{filename}"')
        self.send_header('Content-Length',str(len(content)));self.end_headers();self.wfile.write(content)

    # ---- Feature services (FEATURES) ---------------------------------------------------------------------
    def feature_request(self,method,path):
        """Answer a route that belongs to a feature service in FEATURES; False when none owns the path."""
        feature=next((f for f in FEATURES if f.pattern.fullmatch(path)),None)
        if feature is None: return False
        if method not in feature.methods:
            self.reply(405,{'error':'This request method is not supported here.'}); return True
        import importlib
        module=importlib.import_module(feature.module)
        body=raw=None
        try:
            # The server requires sign-in for every route of the service; the service then checks its own
            # screen, ownership and moderation rules.
            if feature.signin: feature.signin(self)
            if method!='GET':
                if path==feature.upload: raw=self.upload_body(module.MAX_UPLOAD)
                else: body=self.json_body(feature.limit or module.MAX_JSON,required=feature.json_required)
        except BodyRefused as refused: self.reply(refused.status,refused.payload()); return True
        except JiraError as error: self.reply(error.status,error.payload()); return True
        result=module.handle(self,method,connection,body,raw=raw) if raw is not None else module.handle(self,method,connection,body)
        if feature.raw_result: self.send_result(result)
        else: self.reply(*result)
        return True

    def local_bridge_request(self, method):
        import hosting, local_bridge
        if hosting.ACTIVE:
            self.close_connection = True
            return self.reply(403, {'error': 'Local bridge is disabled on shared servers.', 'code': 'LOCAL_BRIDGE_DISABLED'})
        if not self.local_request():
            self.close_connection = True
            return self.reply(403, {'error': 'Invalid local host.', 'code': 'LOCAL_BRIDGE_FORBIDDEN'})
        if method != 'GET':
            self.close_connection = True
            return self.reply(405, {'error': 'Local bridge supports GET requests only.', 'code': 'LOCAL_BRIDGE_METHOD_NOT_ALLOWED'})
        denied = local_bridge.authorize(self, LOCAL_BRIDGE_TOKEN)
        if denied is not None:
            self.close_connection = True
            return self.reply(*denied)
        from desktop_status import database_id
        status, payload = local_bridge.dispatch(self, connection, version=RELEASE['version'], database_id=database_id(DB))
        return self.reply(status, payload)

    def sandbox_response(self, method, path):
        """Handle fail-closed sandbox-only Jira/Confluence status, disconnect, and blocking."""
        import edition
        if not edition.sandbox_only():
            return False
        norm = edition.path_of(path).casefold()
        if (method, norm) == ('POST', '/api/jira/status'):
            self.reply(200, {
                'connected': False,
                'sandboxOnly': True,
                'jiraBaseUrl': org_config.jira_base_url(),
                'edition': edition.MODE,
            })
            return True
        if (method, norm) == ('GET', '/api/confluence/status'):
            self.reply(200, {
                'connected': False,
                'sandboxOnly': True,
                'url': org_config.confluence_base_url(),
            })
            return True
        if (method, norm) in (('POST', '/api/jira/disconnect'), ('POST', '/api/confluence/disconnect')):
            self.reply(200, {'connected': False, 'sandboxOnly': True})
            return True
        if edition.sandbox_blocked(method, path):
            self.close_connection = True
            self.reply(403, dict(edition.SANDBOX_ONLY_PAYLOAD))
            return True
        return False

    # ---- GET ---------------------------------------------------------------------------------------------
    def get_request(self):
        import edition
        limited=self.edition_limited()
        if limited:
            normalized=edition.path_of(self.path).rstrip(' .').casefold()
            if normalized.endswith('.html') and urlsplit(self.path).path != normalized:
                query=urlsplit(self.path).query
                self.send_response(302);self.send_header('Location',normalized+('?' + query if query else ''));self.send_header('Content-Length','0');self.end_headers();return
        path=urlsplit(self.path).path
        if path == '/api/config':
            return self.reply(200, public_org_config())
        if path == '/org-config.js':
            body=('window.PIPlannerConfig = '+json.dumps(public_org_config())+';').encode('utf-8')
            self.etag=None
            self.send_response(200);self.send_header('Content-Type','application/javascript; charset=utf-8');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body);return
        if self.path == '/edition.js':
            body=('window.PIPlannerTemporary='+str(limited).lower()+';').encode()
            self.send_response(200);self.send_header('Content-Type','text/javascript');self.send_header('Cache-Control','no-store');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body);return
        if edition.ACTIVE and edition.path_of(self.path) in ('/', '/index.html'):
            self.send_response(302);self.send_header('Location','/planner.html');self.send_header('Content-Length','0');self.end_headers();return
        # One path for dispatch, the same one access_control.authorize checks.
        if path in ('/excel', '/excel.html'): return self.send_page('excel.html')
        if edition.path_of(path).rstrip(' .').casefold()=='/suggestions.html' and not self.suggestions_page(): return
        # Monitoring on the server itself may use any address; the check reveals no planning data.
        if path=='/api/health': return self.reply(*health())
        if edition.path_of(self.path).startswith('/api/local-bridge/'):
            return self.local_bridge_request('GET')
        if not self.local_request():
            from hosting import address
            return self.reply(403,{'error':f'Open this app using {address(self.server.server_port)}.'})
        if self.sandbox_response('GET',path): return
        if self.feature_request('GET',path): return
        # Deep links (/combiner/<id>, /community/EXP-0042, /story/DEV-101): the page reads its address.
        page=next((name for pattern,name in DEEP_LINKS if pattern.fullmatch(self.path)),None)
        if page: return self.send_page(page)
        from access_control import authorize
        try: access=authorize(self,'GET',access_connection)
        except JiraError as e: return self.reply(e.status,e.payload())
        route=find_route(GET_ROUTES,GET_PREFIXES,path)
        if route: return route(self,access)
        if path.startswith('/api/'): return self.reply(404,{'error':'Not found'})
        if limited or edition.MODE=='combined':
            page=Path(self.translate_path(self.path))
            if page.is_dir():
                page=page/'index.html'
            if page.suffix == '.html' and page.is_file() and page.resolve().is_relative_to((ROOT/'web').resolve()):
                return self.send_page(str(page.relative_to(ROOT/'web')))
        return super().do_GET()
    def query(self,name):
        return parse_qs(urlsplit(self.path).query,keep_blank_values=True).get(name,[''])[0]
    def get_access(self,access): return self.reply(200,access)
    def get_confluence_config(self,access):
        from confluence import config
        try: return self.reply(200,config(connection))
        except JiraError as e: return self.reply(e.status,e.payload())
    def get_access_admin(self,access):
        from access_admin import export_payload, handle_get
        from access_control import load_owners
        try:
            if urlsplit(self.path).path!='/api/access/admin/export': return self.reply(*handle_get(self.path,connection,access))
            with connection() as c: content=json.dumps(export_payload(c,load_owners()),ensure_ascii=False,indent=2).encode('utf-8')
        except JiraError as e: return self.reply(e.status,e.payload())
        return self.send_download(content,'application/json; charset=utf-8','pi-planner-access.json')
    def get_sprint_meetings(self,access):
        from sprint_meetings import get_response
        return self.reply(*get_response(self.path,connection))
    def get_meeting_notes(self,access):
        from meeting_notes import get_response
        return self.reply(*get_response(self.path,connection,access['username']))
    def get_sandbox_ai_status(self,access):
        from ai_assistant import handle_sandbox
        try: return self.reply(*handle_sandbox('GET',urlsplit(self.path).path,None,connection,DB))
        except JiraError as e: return self.reply(e.status,e.payload())
    def get_ai(self,access):
        from ai_assistant import handle_get
        try: return self.reply(*handle_get(urlsplit(self.path).path,connection,DB,actor=(access or {}).get('username','')))
        except JiraError as e: return self.reply(e.status,e.payload())
    def get_perf(self,access): return self.reply(200,performance_snapshot())
    def get_ops_status(self,access): return self.reply(200,ops_status())
    def get_field_history(self,access):
        from field_history import read
        from jira_visibility import require_visible
        try:
            require_visible(getattr(self,'jira_session',None),self.query('key'))
            return self.reply(200,read(self.path,connection))
        except JiraError as e: return self.reply(e.status,e.payload())
        except ValueError as e: return self.reply(400,{'error':str(e)})
    def get_ai_agents(self,access):
        # AI Agents (Beta): reads the issue-story agents' case folders on this PC (ai_agents.py). Desktop only.
        import ai_agents,hosting
        from functools import partial
        from jira_visibility import account_visible_keys
        if hosting.ACTIVE: return self.reply(404,{'error':'AI Agents is available in the desktop install.','code':'AI_AGENTS_DESKTOP_ONLY'})
        can_mail='mail' in (access or {}).get('permissions',[])
        visible=partial(account_visible_keys,getattr(self,'jira_session',None))
        path=urlsplit(self.path).path
        try:
            if path=='/api/ai-agents/runs': return self.reply(200,ai_agents.runs(can_mail,visible=visible))
            if path=='/api/ai-agents/start':
                import ai_agents_start
                key=self.query('key')
                if not ai_agents.key_of(key+'-20000101T000000Z-00000000'): return self.reply(400,{'error':'Unknown issue key.'})
                ai_agents.require_keys({key},visible)
                result=ai_agents_start.status(key,run_id=self.query('run_id'))
                return self.reply(200,ai_agents.visible_start_result(result,visible))
            case=self.query('case');key=ai_agents.key_of(case)
            if not key: return self.reply(400,{'error':'Unknown case.'})
            ai_agents.require_keys({key},visible)
            if path=='/api/ai-agents/run': return self.reply(200,ai_agents.run(case,can_mail,visible=visible))
            return self.reply(200,ai_agents.evidence(case,self.query('id'),can_mail,visible=visible))
        except JiraError as e: return self.reply(e.status,e.payload())
        except PermissionError as e: return self.reply(403,{'error':str(e)})
        except FileNotFoundError as e: return self.reply(404,{'error':str(e)})
        except ValueError as e: return self.reply(400,{'error':str(e)})
    def post_ai_agents_start(self,body):
        # AI Agents (Beta): ask Hermes on this PC to investigate one issue (ai_agents_start.py). Desktop only.
        import ai_agents,ai_agents_start,hosting
        from functools import partial
        from jira_visibility import account_visible_keys
        if hosting.ACTIVE: return self.reply(404,{'error':'AI Agents is available in the desktop install.','code':'AI_AGENTS_DESKTOP_ONLY'})
        key=body.get('key') if isinstance(body,dict) else None
        try:
            if not isinstance(key,str): raise ValueError('Unknown issue key.')
            if not ai_agents.key_of(key+'-20000101T000000Z-00000000'): raise ValueError('Unknown issue key.')
            visible=partial(account_visible_keys,getattr(self,'jira_session',None))
            ai_agents.require_keys({key},visible)
            return self.reply(200,ai_agents.visible_start_result(ai_agents_start.start(key),visible))
        except ai_agents_start.NotReady as e: return self.reply(409,{'error':str(e),'code':'AI_AGENTS_'+e.code.upper()})
        except FileNotFoundError as e: return self.reply(404,{'error':str(e)})
        except JiraError as e: return self.reply(e.status,e.payload())
        except ValueError as e: return self.reply(400,{'error':str(e)})
    def get_issue(self,access):
        from issue_preview import get
        return get(self,connection,validate)
    def get_version(self,access): return self.reply(200,{**RELEASE,'port':self.server.server_port})
    def get_desktop_status(self,access):
        # PI Planner Desktop's title bar: account, own unapplied-edit count, refresh times. SQLite only.
        from desktop_status import status
        import edition
        with connection() as c:
            return self.reply(200,status(c,access,getattr(self,'jira_session',None),temporary=edition.restricted(self)))
    def get_desktop_search(self,access):
        # PI Planner Desktop's quick find: saved stories by key or summary, shared values only. SQLite only.
        from desktop_status import search
        import edition
        with connection() as c:
            results=search(c,getattr(self,'jira_session',None),self.query('q') or '')
        temporary=edition.restricted(self)
        return self.reply(200,{'results':results,'storyPage':not temporary,'temporary':temporary})
    def get_basket_balance(self,access):
        # Admins only (access_control.py): the saved basket balance treemap data; no Jira call.
        from basket_balance import get_response
        return self.reply(*get_response(self.path,connection))
    def get_basket_plan_change(self,access):
        from basket_changes import get
        return get(self,connection)
    def get_export(self,access):
        return self.send_export(self.query('team'),self.query('basket'),access)
    def get_teams(self,access):
        # The choose-team page: the team list and which team|basket pairs are saved here, read from
        # SQLite only, so the choices appear without waiting for the full workspace or for Jira.
        from jira_routes import refreshed_times
        with connection() as c:
            saved=set(refreshed_times(c))
            for owner,basket,shared in c.execute("SELECT DISTINCT json_extract(data,'$.Team'),json_extract(data,'$.Basket'),json_extract(data,'$.Teams') FROM stories"):
                if basket is None: continue
                saved|={f'{canonical_team(t)}|{basket}' for t in [owner,*(json.loads(shared) if shared else [])] if t}
            refreshed=refreshed_times(c)
        # refreshed: open planner pages compare it with what they loaded and reload after anyone's refresh.
        return self.reply(200,{'teams':TEAMS,'groups':TEAM_GROUPS,'lines':TEAM_LINES,'lineOrder':list(LINE_ORDER),'saved':sorted(saved),'refreshed':refreshed,'teamPrefix':org_config.team_prefix(),'defaultBasket':org_config.default_basket(),'defaultBasketLabel':org_config.default_basket_label(),'jiraBaseUrl':org_config.jira_base_url()})
    def get_data(self,access):
        # ?projection=shared: sprint meetings review shared story values. Planning shows personal drafts.
        owner=None if self.query('projection')=='shared' else access['username']
        started=time.monotonic()
        with connection() as c:
            c.execute('BEGIN')
            from workspace_store import load_records
            from resource_capacity import all_state,effective
            from jira_routes import full_view_enabled,refreshed_times
            resources=all_state(c)
            saved=load_records(c,'stories',owner=owner)
            from test_allocation import attach as attach_test_subtasks
            attach_test_subtasks(c,saved)  # test teams' subtasks, for test people's allocation (people.js)
            from stage_plan_settings import read as read_plan_settings,read_ranges as read_plan_ranges
            # Stage suggestion settings and frozen ranges go to the admin only (access_control.SUGGESTION_USERS).
            payload={'account':access['username'],'stagePlanSettings':read_plan_settings(c) if access.get('suggestions') else None,'stagePlanRanges':read_plan_ranges(c) if access.get('suggestions') else None,'teams':TEAMS,'teamGroups':TEAM_GROUPS,'teamLines':TEAM_LINES,'lineOrder':list(LINE_ORDER),'teamPrefix':org_config.team_prefix(),'defaultBasket':org_config.default_basket(),'defaultBasketLabel':org_config.default_basket_label(),'jiraBaseUrl':org_config.jira_base_url(),'stories':saved, 'resources':resources, 'dependencies':load_records(c,'dependency_stories',owner=owner),'fullView':full_view_enabled(c),'sharedStageTeams':sorted(SHARED_STAGE_TEAMS),'jiraRefreshed':refreshed_times(c)}
        from perf import record
        record('workspace.read',(time.monotonic()-started)*1000,stories=len(saved),dependencies=len(payload['dependencies']))
        visibility_started=time.monotonic()
        # Shared server: only the stories and dependencies this person's Jira account can see.
        from jira_visibility import filter_workspace
        session=getattr(self,'jira_session',None)
        try:
            stories,dependencies,resources=filter_workspace(session,payload['stories'],payload['dependencies'],resources)
            capacities=effective([],resources)
            payload.update(stories=stories,dependencies=dependencies,resources=resources,
                           capacities=[x for x in capacities if canonical_team(x.get('team')) in TEAMS])
        except JiraError as e: return self.reply(e.status,e.payload())
        record('workspace.visibility',(time.monotonic()-visibility_started)*1000,stories=len(payload['stories']))
        self.reply(200,payload)
        record('workspace.load',(time.monotonic()-started)*1000,stories=len(payload['stories']),dependencies=len(payload['dependencies']),bytes=self.perf_bytes or 0)
    def get_bugs(self,access):
        from bug_mode import snapshot_response
        from jira_visibility import filter_bugs
        status,payload=snapshot_response(self.path,connection)
        try: return self.reply(status,filter_bugs(getattr(self,'jira_session',None),payload) if status==200 else payload)
        except JiraError as e: return self.reply(e.status,e.payload())
    def get_issue_batches(self,access):
        from batch_create import get_response
        return self.reply(*get_response(self.path,connection))
    def get_batch_template(self,access):
        from batch_create import template_response
        return self.send_download(template_response(self),XLSX,'batch-issue-template.xlsx')

    def excel_request(self, method):
        if not self.local_request(): return self.reply(403, {'error':'Invalid local host.'})
        from access_control import authorize
        from excel_workspace import read, save
        try:
            access=authorize(self, method, access_connection)
            if method == 'GET':
                with connection() as c: result=read(c, access['username'])
            elif method == 'POST':
                body=self.json_body(5*1024*1024)
                if not isinstance(body,dict): raise ValueError('A workbook request must be an object.')
                with connection() as c: result=save(c, access['username'], body)
            else: return self.reply(405, {'error':'Unsupported workbook method.'})
            return self.reply(200,result)
        except BodyRefused as refused: return self.reply(refused.status,refused.payload())
        except JiraError as error: return self.reply(error.status,error.payload())
        except (ValueError,TypeError,RecursionError) as error: return self.reply(400, {'error':str(error)})

    # ---- PUT, PATCH, DELETE: feature services only -------------------------------------------------------
    def do_POST(self):
        from field_history import request_context
        with request_context(self):
            self.timed('POST',self.post_request)
    def do_PUT(self): self.timed('PUT',lambda:self.other_request('PUT'))
    def do_PATCH(self): self.timed('PATCH',lambda:self.other_request('PATCH'))
    def do_DELETE(self): self.timed('DELETE',lambda:self.other_request('DELETE'))
    def other_request(self,method):
        import edition
        if edition.path_of(self.path).startswith('/api/local-bridge/'):
            return self.local_bridge_request(method)
        if not self.write_allowed(): return
        path=urlsplit(self.path).path
        if self.sandbox_response(method,path): return
        if not self.feature_request(method,path):
            self.reply(405,{'error':'This request method is not supported here.'})

    # ---- POST --------------------------------------------------------------------------------------------
    def post_request(self):
        try:
            import edition
            if edition.path_of(self.path).startswith('/api/local-bridge/'):
                return self.local_bridge_request('POST')
            if not self.write_allowed(): return
            path=urlsplit(self.path).path
            if self.sandbox_response('POST',path): return
            if path=='/api/jira/remembered-login':
                from remembered_login import settings
                return self.reply(200,settings(self,self.json_body(4096)))
            if self.feature_request('POST',path): return
            import hosting
            if hosting.ACTIVE and path.startswith('/api/outlook/'):
                return self.reply(503,{'error':hosting.OUTLOOK_OFF,'code':'OUTLOOK_OFF_ON_SERVER'})
            from access_control import authorize
            self.application_access=authorize(self,'POST',access_connection)
            n=self.content_length()
            if n>15*1024*1024: raise ValueError('File is too large. Maximum 15 MB.')
            raw=self.rfile.read(n)
            # Routes that start work outside the planner (Jira, Outlook, AI, exports) take JSON only, so a plain
            # cross-site form can never start one.
            if path.startswith(JSON_ONLY) and not self.sends_json():
                return self.reply(415,{'error':'JSON content type is required.'})
            route=find_route(POST_RAW_ROUTES,POST_RAW_PREFIXES,path)
            if route: return route(self,raw)
            body=json.loads(raw)
            route=find_route(POST_ROUTES,POST_PREFIXES,path)
            if route: return route(self,body)
            self.check_story_access(path,body)
            route=find_route(POST_STORY_ROUTES,POST_STORY_PREFIXES,path)
            if route: return route(self,body)
            return self.write(path,body)
        except BodyRefused as refused: self.reply(refused.status,refused.payload())
        except JiraError as e: self.reply(e.status,e.payload())
        except StoryChanged as e: self.reply(409,{'error':str(e),'code':e.code})
        except sqlite3.IntegrityError as error:
            self.reply(400,{'error':'Pending edits and planning locks must be stored in your account draft.' if 'account-owned draft' in str(error) else 'That issue key already exists.'})
        except (ValueError,KeyError,StopIteration) as e: self.reply(400,{'error':str(e) or 'The file is empty or invalid.'})
        except Exception as error:
            # Where it failed goes to the server log, and the browser gets a reference to quote. Only the exception's
            # type and stack are logged, never its message, which can carry a password, token or issue text.
            import secrets, sys, traceback
            reference=secrets.token_hex(4)
            print(f'Unexpected backend request failure {reference}: POST {self.path.split("?",1)[0]} raised {type(error).__name__}\n'
                  +''.join(traceback.format_tb(error.__traceback__)).rstrip(),file=sys.stderr,flush=True)
            self.reply(500,{'success':False,'code':'BACKEND_ERROR','reference':reference,
                            'error':f'Could not complete the request. Please retry or check the local server (reference {reference}).'})
    @property
    def account(self):
        return (self.application_access or {}).get('username')
    # Routes that read the request body themselves (files, or JSON that may be empty).
    def post_export(self,raw):
        body=json.loads(raw or b'{}')
        if not isinstance(body,dict): raise ValueError('Invalid export request.')
        return self.send_export(body.get('team',''),body.get('basket',''),self.application_access,body.get('view'),body.get('teams'))
    def post_confluence_config(self,raw):
        from confluence import save_config
        return self.reply(200,save_config(json.loads(raw),connection))
    def post_sign_out(self,raw):
        # Not a rule change (no revision): end every session of one person now.
        from jira_routes import end_person_sessions
        username=json.loads(raw or b'{}').get('username')
        if not isinstance(username,str) or not username.strip(): raise ValueError('Choose a person to sign out.')
        ended=end_person_sessions(username.strip(),self.account)
        return self.reply(200,{'message':f'{username.strip()} was signed out of {ended} session'+('' if ended==1 else 's')+'.','ended':ended})
    def post_access_admin(self,raw):
        from access_admin import handle_post
        return self.reply(*handle_post(self.path,json.loads(raw or b'{}'),connection,self.application_access))
    def post_import(self,raw):
        started=time.monotonic()
        ext=self.headers.get('X-File-Type','').lower()
        if ext=='xlsx':
            from excel_reader import read_xlsx
            headers, incoming = read_xlsx(raw)
        elif ext=='csv':
            reader=csv.DictReader(io.StringIO(raw.decode('utf-8-sig'))); headers=reader.fieldnames or []; incoming=list(reader)
        else: raise ValueError('Choose an .xlsx or .csv export.')
        missing=[f for f in ['Issue Key'] if f not in headers]
        if missing: raise ValueError('Missing columns: '+', '.join(missing))
        if not incoming: raise ValueError('The file has no story rows.')
        if len(incoming)>10000: raise ValueError('Import supports up to 10,000 stories.')
        data=[]; seen=set()
        for i,row in enumerate(incoming,2):
            try:
                d=validate(row)
                if not in_scope(d): raise ValueError('Only configured team stories can be imported.')
            except ValueError as e: raise ValueError(f'Row {i}: {e}')
            if d['Issue Key'] in seen: raise ValueError(f"Row {i}: duplicate Issue Key {d['Issue Key']}.")
            seen.add(d['Issue Key']); data.append(d)
        from story_import import merge
        from jira_visibility import visible_keys
        session=getattr(self,'jira_session',None)
        if session is not None:
            allowed=visible_keys(session,{row['Issue Key'] for row in data})
            if any(row['Issue Key'] not in allowed for row in data):
                raise JiraError('The file contains an issue your Jira account cannot access.',code='NOT_VISIBLE',status=404)
        with connection() as c:
            c.execute('BEGIN IMMEDIATE')
            result=merge(c,data,headers,FIELDS,validate,self.account)
        from perf import record
        record('import.file',(time.monotonic()-started)*1000,stories=len(data),bytes=len(raw))
        return self.reply(200,result)
    def post_batch_parse(self,raw):
        from batch_create import parse_upload
        return self.reply(200,parse_upload(raw,self.headers.get('X-File-Type','').lower()))
    def post_outlook(self,raw):
        path=urlsplit(self.path).path
        body=json.loads(raw or b'{}')
        if path=='/api/outlook/import':
            # Native handoff only: no persistence until an authenticated browser claims it.
            if len(raw)>1024*1024: raise ValueError('Email import exceeds 1 MB.')
            from outlook_import import stage
            return self.reply(200,stage(body))
        if path in ('/api/outlook/pending','/api/outlook/claim','/api/outlook/related'):
            from outlook_import import handle
            return self.reply(200,handle(path,body,connection,self.account))
        if path=='/api/outlook/attachment':
            from outlook_search import attachment_reply
            status,headers,content=attachment_reply(body)
            self.send_response(status)
            for name,value in headers.items(): self.send_header(name,value)
            self.send_header('Content-Length',str(len(content)));self.end_headers();self.wfile.write(content);return
        from outlook_search import handle as handle_outlook
        return self.reply(*handle_outlook(path,body))
    # JSON routes that need no story checks.
    def post_sandbox_ai(self,body):
        from ai_assistant import handle_sandbox
        return self.reply(*handle_sandbox('POST',urlsplit(self.path).path,body,connection,DB))
    def post_ai(self,body):
        from ai_assistant import handle_post
        return self.reply(*handle_post(urlsplit(self.path).path,body,connection,DB,self.account))
    def post_sprint_meeting(self,body):
        from sprint_meetings import save
        with connection() as c:
            c.execute('BEGIN IMMEDIATE')
            result=save(c,body,self.account)
        return self.reply(200,result)
    def post_meeting_note(self,body):
        from meeting_notes import save
        with connection() as c:
            c.execute('BEGIN IMMEDIATE')
            result=save(c,body,self.account)
        return self.reply(200,result)
    def post_perf_samples(self,body):
        from perf import ingest
        return self.reply(200,ingest(body))
    def post_jira_traffic(self,body):
        return self.reply(200,set_jira_traffic(body.get('mode'),self.account))
    def post_perf_reset(self,body):
        from perf import reset
        reset()
        return self.reply(200,{'message':'Performance counters cleared.'})
    def post_batch_close(self,body):
        from batch_create import close
        return self.reply(200,close(connection,body))
    # Story routes: check_story_access ran first.
    def check_story_access(self,path,body):
        """The story must be planned here, editable by the acting team and visible to this Jira account."""
        from jira_visibility import require_visible
        session=getattr(self,'jira_session',None)
        if path in ('/api/stage','/api/field-edit') and body.get('actingTeam'):
            # Shared-stage teams may plan and edit each other's dependency / full-view Stories.
            from team_scope import adopt_shared_story, shares_stages
            adopt_shared_story(connection,body.get('key'),body['actingTeam'],validate)
            with connection() as c:
                owner=c.execute('SELECT data FROM stories WHERE key=?',(body.get('key'),)).fetchone()
            owner=json.loads(owner['data']) if owner else None
            if owner and not shares_stages(body['actingTeam'],owner.get('Team')) and canonical_team(body['actingTeam']) not in (owner.get('Teams') or []):
                raise ValueError(f"{org_config.format_team_name(body['actingTeam'])} can't edit this team's stories.")
        if path in STORY_EDITS+STORY_JIRA_ACTIONS:
            require_story(connection,body.get('key'))
            require_visible(session,body.get('key'))
        elif path=='/api/basket-plan-change':
            require_story(connection,body.get('story'))
            require_visible(session,body.get('story'))
        elif path=='/api/pending/discard':
            keys=body.get('keys')
            if not isinstance(keys,list) or not keys or len(keys)>2000 or not all(isinstance(k,str) for k in keys):
                raise ValueError('Choose the stories whose pending changes to cancel.')
            for key in dict.fromkeys(keys): require_visible(session,key)
    def post_basket_plan_change(self,body):
        from basket_changes import save
        with connection() as c:
            c.execute('BEGIN IMMEDIATE')
            result=save(c,body)
        return self.reply(200,result)
    def post_clear_stages(self,body):
        target_team=body.get('team');target_basket=body.get('basket')
        if target_team not in TEAMS or not isinstance(target_basket,str) or not re.fullmatch(r'\d+',target_basket):
            raise ValueError('Select a valid team and basket.')
        from workspace_store import load_records
        from jira_visibility import filter_rows
        from private_drafts import stage,read
        from jira_writeback import stage_plan,read_rules
        owner=self.account
        with connection() as c:
            candidates=[s for s in load_records(c,'stories',owner=owner) if s.get('Team')==target_team and s.get('Basket')==target_basket]
        candidates=filter_rows(getattr(self,'jira_session',None),candidates)
        count=0
        with connection() as c:
            c.execute('BEGIN IMMEDIATE')
            cleared=stage_plan('',read_rules(c))
            for candidate in candidates:
                d=read(c,owner,candidate['Issue Key'])
                if d.get('Team')!=target_team or d.get('Basket')!=target_basket:continue
                if not any(d.get(label) for label in cleared):continue
                stage(c,owner,{'key':d['Issue Key'],'stage':''},validate)
                count+=1
        return self.reply(200,{'message':f'Queued clear stages for {count} stories in your private drafts. Jira has not changed.','count':count})
    def post_jira(self,body):
        from jira_routes import handle
        return self.reply(200,handle(self,body,connection,validate))
    def write(self,path,body):
        """Planner settings and story edits (WRITE_ROUTES): one transaction each, answered after it commits."""
        save=WRITE_ROUTES.get(path)
        if save is None: return self.reply(404,{'error':'Not found'})
        owner=self.account
        with connection() as c:
            if path in STORY_EDITS:
                # Hold the write lock from the revision check to the save, so two edits cannot interleave.
                from private_drafts import check
                c.execute('BEGIN IMMEDIATE')
                check(c,owner,body.get('key'),body.get('baseRevision'))
            answer=save(c,body,owner)
            if path in ('/api/stage-plan-snapshot','/api/stage-plan-review'):
                from jira_visibility import account_visible_keys
                snapshot = answer if path.endswith('snapshot') else answer.get('snapshot')
                keys = set((snapshot or {}).get('stages',{}))
                if keys and keys - set(account_visible_keys(self.jira_session,keys)):
                    raise ValueError('This snapshot includes stories outside your Jira access.')
            if answer is None and path in STORY_EDITS:
                from private_drafts import revision
                answer={'message':'Saved','key':body.get('key'),'revision':revision(c,owner,body.get('key'))}
        return self.reply(200,{'message':'Saved'} if answer is None else answer)
# Planner routes, after access_control.authorize (its ROUTES table decides who may call each one).
# Exact paths first, then prefixes in order.
GET_ROUTES = {
    '/api/access':Handler.get_access, '/api/confluence/config':Handler.get_confluence_config,
    '/api/sprint-meetings':Handler.get_sprint_meetings, '/api/meeting-notes':Handler.get_meeting_notes,
    '/api/sandbox/ai/status':Handler.get_sandbox_ai_status,
    '/api/ai/status':Handler.get_ai, '/api/ai/config':Handler.get_ai,
    '/api/perf':Handler.get_perf, '/api/ops/status':Handler.get_ops_status,
    '/api/field-history':Handler.get_field_history, '/api/version':Handler.get_version,
    '/api/ai-agents/runs':Handler.get_ai_agents, '/api/ai-agents/run':Handler.get_ai_agents, '/api/ai-agents/evidence':Handler.get_ai_agents, '/api/ai-agents/start':Handler.get_ai_agents,
    '/api/basket-balance':Handler.get_basket_balance, '/api/export.xlsx':Handler.get_export,
    '/api/teams':Handler.get_teams, '/api/data':Handler.get_data, '/api/desktop/status':Handler.get_desktop_status, '/api/desktop/search':Handler.get_desktop_search, '/api/bugs':Handler.get_bugs,
    '/api/jira/batch/template.xlsx':Handler.get_batch_template,
}
GET_PREFIXES = (('/api/access/admin',Handler.get_access_admin), ('/api/issues/',Handler.get_issue),
                ('/api/basket-plan-change',Handler.get_basket_plan_change), ('/api/issue-batches',Handler.get_issue_batches),
                ('/api/ai/chat/jobs/',Handler.get_ai), ('/api/sandbox/ai/chat/jobs/',Handler.get_sandbox_ai_status))
# POST routes that take the raw body: files, or JSON that may be empty.
POST_RAW_ROUTES = {
    '/api/export.xlsx':Handler.post_export, '/api/confluence/config':Handler.post_confluence_config,
    '/api/access/admin/sign-out':Handler.post_sign_out, '/api/import':Handler.post_import,
    '/api/issue-batches/parse':Handler.post_batch_parse,
}
POST_RAW_PREFIXES = (('/api/access/admin/',Handler.post_access_admin), ('/api/outlook/',Handler.post_outlook))
# POST routes with a JSON body that need no story checks.
POST_ROUTES = {
    '/api/sandbox/ai/chat':Handler.post_sandbox_ai, '/api/ai-agents/start':Handler.post_ai_agents_start,
    '/api/sprint-meetings':Handler.post_sprint_meeting, '/api/meeting-notes':Handler.post_meeting_note,
    '/api/perf/samples':Handler.post_perf_samples, '/api/ops/jira-traffic':Handler.post_jira_traffic,
    '/api/perf/reset':Handler.post_perf_reset, '/api/issue-batches/close':Handler.post_batch_close,
}
POST_PREFIXES = (('/api/ai/',Handler.post_ai), ('/api/sandbox/ai/',Handler.post_sandbox_ai))
# POST routes answered after Handler.check_story_access.
POST_STORY_ROUTES = {'/api/basket-plan-change':Handler.post_basket_plan_change, '/api/stages/clear':Handler.post_clear_stages}
POST_STORY_PREFIXES = (('/api/jira/',Handler.post_jira),)

# Planner settings and story edits, each called as save(c, body, account) inside one transaction
# (Handler.write). They return the answer, or None for {'message': 'Saved'} (with the draft revision for
# STORY_EDITS).
def write_resource_config(c,body,owner):
    from resource_capacity import save_config
    save_config(c,body)
def write_field_edit(c,body,owner):
    from jira_fields import save_edit
    row=save_edit(c,body,validate,owner)
    return {'message':'Your draft is saved. Jira has not been changed.' if row.get('Jira Values') else 'Saved.','story':row,'key':body.get('key'),'revision':row['Revision']}
def write_view_settings(c,body,owner):
    # Server-wide: whether Jira refreshes load other teams' stories too (settings permission).
    if not isinstance(body.get('fullView'),bool): raise ValueError('Choose whether full view is on or off.')
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('full_view','1' if body['fullView'] else '0'))
    return {'message':'Full view turned on. Refresh Jira to load other teams’ stories.' if body['fullView'] else 'Full view turned off.','fullView':body['fullView']}
def write_discard_pending(c,body,owner):
    from private_drafts import discard
    c.execute('BEGIN IMMEDIATE')
    return discard(c,owner,body.get('keys'),body.get('only'))
def write_stage_plan_settings(c,body,owner):
    from stage_plan_settings import save
    return {'message':'Stage suggestion settings saved.','stagePlanSettings':save(c,body.get('settings'),owner)}
def write_stage_plan_ranges(c,body,owner):
    # Freeze or clear one basket's ranges; the other baskets are read and written back, so hold the write lock.
    from stage_plan_settings import save_ranges
    c.execute('BEGIN IMMEDIATE')
    ranges=save_ranges(c,body,owner)  # refuses a body that is not an object with a basket, so body is one here
    done='cleared' if body['ranges'] is None else 'frozen'
    return {'message':f"Ranges {done} for basket {body['basket'].strip()}.",'stagePlanRanges':ranges}
def write_description(c,body,owner):
    # Planner descriptions are shared, not drafts (docs/private-drafts.md).
    issue_key=body.get('key')
    if not c.execute('SELECT 1 FROM stories WHERE key=?',(issue_key,)).fetchone(): raise ValueError('Story not found. Dependency-only stories are read only.')
    description=body.get('description')
    if not isinstance(description,str) or len(description)>20000: raise ValueError('Description must be text up to 20,000 characters.')
    if c.execute('SELECT 1 FROM story_descriptions WHERE key=? AND description=?',(issue_key,description)).fetchone() is None:
        c.execute('INSERT INTO story_descriptions VALUES (?,?) ON CONFLICT(key) DO UPDATE SET description=excluded.description',(issue_key,description))
        from story_revisions import bump
        bump(c,issue_key)
def write_stage(c,body,owner):
    from private_drafts import stage
    stage(c,owner,body,validate)
def write_story(c,body,owner):
    d=validate(body)
    if not in_scope(d): raise ValueError('Select a configured team before adding a story.')
    # Dependencies are supplied only by Jira import.
    d['Predecessor']=''; d['Successor']=''
    c.execute('INSERT INTO stories VALUES (?,?)',(d['Issue Key'],json.dumps(d)))
from stage_plan_review import review as review_stage_plan, snapshot as snapshot_stage_plan

WRITE_ROUTES = {
    '/api/stage-plan-review':review_stage_plan, '/api/stage-plan-snapshot':snapshot_stage_plan,
    '/api/resource-config':write_resource_config, '/api/field-edit':write_field_edit,
    '/api/view-settings':write_view_settings, '/api/pending/discard':write_discard_pending,
    '/api/stage-plan-settings':write_stage_plan_settings, '/api/stage-plan-ranges':write_stage_plan_ranges,
    '/api/description':write_description,
    '/api/stage':write_stage, '/api/story':write_story,
}
def performance_snapshot():
    """KPIs from perf.py plus gauges read now: process, database size and contents, Jira sessions."""
    import threading
    from perf import snapshot, process_memory_mb
    from jira_routes import SESSIONS, SCOPES
    files={'databaseMb':DB,'journalMb':Path(str(DB)+'-wal')}
    database={name:round(path.stat().st_size/1048576,2) for name,path in files.items() if path.exists()}
    # Small local tables, counted only while the Performance tab is open, and not counted as database work.
    with connection(measured=False) as c:
        for table in ('stories','dependency_stories','archived_stories'):
            database[table]=c.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]
    from jira_governor import GOVERNOR
    import ops_events
    jira=GOVERNOR.snapshot()
    return {**snapshot({'memory':process_memory_mb(),'threads':threading.active_count(),'database':database,
                        'sessions':len(SESSIONS),'refreshRunning':bool(SCOPES.status()),'jira':jira}),
            'protection':{'jira':jira,'events':ops_events.recent(30)}}
def public_org_config():
    import edition
    cfg=org_config.public_config()
    cfg['sandboxOnly']=edition.sandbox_only()
    cfg['edition']=edition.MODE
    return cfg
def health():
    """For monitoring and the service check: no sign-in, no planning data."""
    import edition
    from backups import status
    try:
        with connection(measured=False) as c: c.execute('SELECT 1').fetchone()
    except sqlite3.Error:
        return 503,{'ok':False,'version':RELEASE['version'],'database':'unavailable','backups':status()['state'],'sandboxOnly':edition.sandbox_only(),'edition':edition.MODE}
    # backups: off (desktop), waiting (none finished yet), ok, or failing (the last one failed): worth an alert.
    # databaseId: which database file this server uses (a hash, not the path), so PI Planner Desktop and
    # launcher choice 1 reuse only a server on their own database (desktop/desktop_state.py).
    from desktop_status import database_id
    return 200,{'ok':True,'version':RELEASE['version'],'database':'ok','backups':status()['state'],'databaseId':database_id(DB),'sandboxOnly':edition.sandbox_only(),'edition':edition.MODE}
def open_local_server(port,host='127.0.0.1',fallback=True,**options):
    from hosting import PlannerServer
    try:
        return PlannerServer((host,port),Handler,**options)
    except OSError as error:
        unavailable=(error.errno in [errno.EACCES,errno.EADDRINUSE] or
                     getattr(error,'winerror',None) in [10013,10048])
        if port==0 or not unavailable or not fallback: raise
        print(f'Port {port} is unavailable. Asking Windows/the operating system for an available local port...',flush=True)
        return PlannerServer((host,0),Handler,**options)

def stop_when_input_ends(stream,http_server):
    """--exit-with-parent: the desktop app holds this server's standard input; when the app closes
    it (or ends or crashes) the input ends and the server shuts down cleanly."""
    def watch():
        try:
            while stream.read(4096): pass
        except (OSError,ValueError): pass
        http_server.shutdown()
    thread=_threading.Thread(target=watch,name='exit-with-parent',daemon=True)
    thread.start()
    return thread

def main(argv=None):
    parser=argparse.ArgumentParser(description='Run PI Planner on this computer, or as a shared server with --public-url.')
    parser.add_argument('--port',type=int,default=PORT,help=f'Port (default {PORT}); 0 selects an available port on a desktop.')
    parser.add_argument('--edition',choices=['sandbox','full','combined','temporary'],default=DEFAULT_EDITION,help='Sandbox (default when org config sets sandboxOnly): offline mode with live Jira and Confluence disabled. Full: every feature for every verified account. Combined: full version for access_control.FULL_ACCESS_USERS, temporary version for other LOGIN_USERS. Temporary: limited screens for LOGIN_USERS.')
    parser.add_argument('--exit-with-parent',action='store_true',help='Stop when standard input closes; used by the desktop app so a closed or crashed app never leaves a server running.')
    parser.add_argument('--bridge-token-file',help='Path for the read-only local companion bridge token file (desktop mode only).')
    server_options=parser.add_argument_group('shared server')
    server_options.add_argument('--public-url',help='The address people open, such as https://planner.example.local. Turns on shared-server mode.')
    server_options.add_argument('--host',default='127.0.0.1',help='Address to listen on (default 127.0.0.1, right behind a reverse proxy). Use 0.0.0.0 to accept connections directly.')
    server_options.add_argument('--tls-cert',help='HTTPS certificate file (PEM), when PI Planner serves HTTPS itself.')
    server_options.add_argument('--tls-key',help='Private key file (PEM) for --tls-cert.')
    server_options.add_argument('--workers',type=int,default=32,help='Requests handled at the same time (default 32).')
    server_options.add_argument('--backup-dir',help='Backup folder (shared server default: backups next to the database).')
    server_options.add_argument('--backup-every',type=int,default=60,help='Minutes between backups (default 60).')
    server_options.add_argument('--backup-keep',type=int,default=48,help='Backups to keep (default 48).')
    server_options.add_argument('--backup-now',action='store_true',help='Make one backup and exit, for example before an upgrade.')
    server_options.add_argument('--log-dir',help='Write the request log to one file a day in this folder, kept 30 days (default: standard error).')
    server_options.add_argument('--check',action='store_true',help='Check whether this server is ready (address, certificate, database, backups, owners, access, Jira, the public address) and exit; exit code 1 when something must be fixed. Give the same options as for starting.')
    server_options.add_argument('--check-offline',action='store_true',help='Check local deployment readiness without contacting Jira or the public address (before first start or during maintenance).')
    jira_options=parser.add_argument_group('Jira protection')
    jira_options.add_argument('--jira-max-jobs',type=int,default=6,help='Planner actions talking to Jira at once, whole server (default 6). A new one past this is refused at once, not queued.')
    jira_options.add_argument('--jira-traffic',choices=['on','reads','off'],help='Start with Jira traffic on, reads only, or off (for example while checking a restored backup). Kept after a restart.')
    server_options.add_argument('--upgrade-only',action='store_true',help='Back up, migrate and verify offline; do not open a listener or contact Jira.')
    server_options.add_argument('--allow-new-database',action='store_true',help='Explicit first installation only: allow creating a missing shared-server database.')
    server_options.add_argument('--retry-upgrade',action='store_true',help='Explicit retry after investigating an earlier failed database upgrade/startup.')
    server_options.add_argument('--database-status',action='store_true',help='Print database schema compatibility without changing the database or contacting Jira.')
    server_options.add_argument('--verify-recovery',metavar='FOLDER',help='Verify an upgrade recovery manifest, file hashes and database integrity, then exit.')
    args=parser.parse_args(argv)
    if sum(bool(mode) for mode in (args.check,args.check_offline,args.upgrade_only,args.backup_now,args.database_status,args.verify_recovery)) > 1:
        parser.error('Choose one operation: start, --check, --upgrade-only, --backup-now, --database-status, or --verify-recovery.')
    if args.allow_new_database and not args.upgrade_only:
        parser.error('--allow-new-database is only for explicit first setup with --upgrade-only.')
    import database_upgrades
    if args.database_status:
        state=database_upgrades.status(DB)
        print(json.dumps(state,indent=2),flush=True)
        return 0 if state['compatible'] and not state['blocked'] else database_upgrades.EXIT_UNSAFE
    if args.verify_recovery:
        try: database_upgrades.verify_recovery(args.verify_recovery)
        except (OSError,ValueError,sqlite3.Error,database_upgrades.UpgradeError) as error:
            print(f'Recovery verification failed: {error}',flush=True)
            return database_upgrades.EXIT_UNSAFE
        print('Recovery point verified. This does not restore it or change live data.',flush=True)
        return 0
    import edition
    edition.MODE=args.edition
    edition.ACTIVE=args.edition == 'temporary'
    if not 0<=args.port<=65535: parser.error('--port must be between 0 and 65535.')
    if bool(args.tls_cert)!=bool(args.tls_key): parser.error('--tls-cert and --tls-key go together.')
    if args.workers<1 or args.backup_every<1 or args.backup_keep<1: parser.error('--workers, --backup-every and --backup-keep must be at least 1.')
    if args.jira_max_jobs<1: parser.error('--jira-max-jobs must be at least 1.')
    import hosting
    if args.public_url:
        try: hosting.configure(args.public_url)
        except ValueError as error: parser.error(str(error))
        if args.tls_cert and not hosting.SECURE: parser.error('With --tls-cert, --public-url must start with https://.')
        if args.port==0: parser.error('A shared server needs a fixed --port.')
    elif args.host not in ('127.0.0.1','localhost','::1') or args.tls_cert:
        parser.error('Listening beyond this computer or serving HTTPS needs --public-url, the address people will open.')
    backup_dir=Path(args.backup_dir) if args.backup_dir else DB.parent/'backups'
    if args.backup_now:
        from backups import backup_once
        print(f'Backup saved: {backup_once(DB,backup_dir,args.backup_keep)}',flush=True)
        return 0
    if hosting.ACTIVE and (not DB.exists() or DB.stat().st_size == 0) and not args.allow_new_database:
        print(f'Shared database is missing: {DB}. Restore/check the data path. For an intentional first installation only, use --upgrade-only --allow-new-database.',flush=True)
        return database_upgrades.EXIT_UNSAFE
    import readiness
    readiness.configure(db=str(DB),backupDir=str(backup_dir) if hosting.ACTIVE else None,host=args.host,port=args.port,
                        tls=(args.tls_cert,args.tls_key) if args.tls_cert else None,logDir=args.log_dir,workers=args.workers)
    if args.check or args.check_offline:
        # Nothing is started or created: the database as it is now, then Jira and the public address over the network.
        checks=readiness.run(full=True,network=args.check)
        if args.check_offline:
            port_check=readiness.port()
            if port_check: checks.append(port_check)
        print(f"PI Planner v{RELEASE['version']} readiness check",flush=True)
        print(readiness.report(checks),flush=True)
        return 1 if any(c['status']=='fail' for c in checks) else 0
    if (DB.parent/'maintenance').exists() and not args.upgrade_only:
        print('PI Planner is in maintenance. Complete offline verification, then use the service start helper.',flush=True)
        return database_upgrades.EXIT_UNSAFE
    try:
        with database_upgrades.database_lease(DB):
            return _run(args,backup_dir)
    except (database_upgrades.UpgradeError,sqlite3.Error,OSError) as error:
        print(f'PI Planner stopped safely: {error}',flush=True)
        return database_upgrades.EXIT_UNSAFE


def _maybe_warmup_hermes(conn_factory=None, db_path=None):
    """Warm up one isolated Hermes worker when live or sandbox AI is configured; never block startup."""
    import hermes_chat
    from ai_assistant import active_provider, load_config, ready as ai_ready
    conn_factory = conn_factory or (lambda: connection(measured=False))
    db_path = db_path or DB
    try:
        with conn_factory() as c:
            config = load_config(c, db_path)
        if ai_ready(config) or active_provider(db_path, 'sandbox')[1]:
            hermes_chat.warmup_async()
            return True
    except (ValueError, sqlite3.Error) as error:
        print(f'Skipping Hermes warmup: invalid Company AI configuration ({type(error).__name__}).', flush=True)
    return False


def _run(args,backup_dir):
    import hosting, local_bridge, readiness, secrets, hermes_chat
    global LOCAL_BRIDGE_TOKEN
    if hosting.ACTIVE and DB.exists() and not args.allow_new_database:
        from contextlib import closing
        from database_upgrades import read_only, UpgradeError
        with closing(read_only(DB)) as c:
            if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stories'").fetchone():
                raise UpgradeError('The configured shared database is empty or unrecognized. Check the live data path; intentional empty setup requires --upgrade-only --allow-new-database.')
    if args.log_dir:
        try: hosting.configure_logs(args.log_dir)
        except OSError as error: raise OSError(f'--log-dir: {error}') from error
    if hosting.ACTIVE and not args.upgrade_only:
        checks=readiness.run(full=True,network=False)
        if any(c['status']=='fail' for c in checks):
            from database_upgrades import UpgradeError
            raise UpgradeError('Local shared-server readiness failed before startup:\n'+readiness.report(checks))
    result=initialize(backup_dir=backup_dir,retry=args.retry_upgrade)
    if args.upgrade_only:
        print(f"Database ready at schema {result['schema']}. No listener started; no Jira calls made.",flush=True)
        return 0
    from jira_governor import GOVERNOR
    GOVERNOR.reset({'maxJobs':args.jira_max_jobs})
    if args.jira_traffic: set_jira_traffic(args.jira_traffic,'server start')
    # After seeding from it: an old role file becomes the owners-only form (the old one kept as .bak).
    from access_control import policy_path
    from access_store import upgrade_policy_file
    upgrade_policy_file(policy_path())
    if hosting.ACTIVE:
        # Readers no longer wait for a writer; the setting stays with the database file.
        with connection(measured=False) as c: c.execute('PRAGMA journal_mode=WAL')
        # Drop connections that send nothing for a minute, so idle clients cannot pile up.
        Handler.timeout=60
    try:
        http_server=open_local_server(args.port,args.host,fallback=not hosting.ACTIVE,workers=args.workers,
                                      tls=(args.tls_cert,args.tls_key) if args.tls_cert else None)
    except OSError as error:
        code=getattr(error,'winerror',None) or error.errno
        print(f'Could not start a local server (socket error {code}). The operating system refused the bind. Ask your IT team whether local Python servers are permitted.',flush=True)
        return 1
    print(f"PI Planner v{RELEASE['version']} — {RELEASE['name']}",flush=True)
    if GOVERNOR.mode!='on':
        from jira_governor import MODE_LABELS
        print(f"{MODE_LABELS[GOVERNOR.mode]} (set by {GOVERNOR.mode_by or 'an operator'}). Start with --jira-traffic on to resume.",flush=True)
    import ops_events
    readiness.CONFIG['startedAt']=ops_events.now()
    LOCAL_BRIDGE_TOKEN=''
    bridge_token_path=None
    try:
        if not hosting.ACTIVE:
            from desktop_status import database_id
            LOCAL_BRIDGE_TOKEN=secrets.token_urlsafe(32)
            bridge_token_path=Path(args.bridge_token_file) if args.bridge_token_file else local_bridge.default_token_file(DB)
            local_bridge.write_token_file(
                bridge_token_path, port=http_server.server_port,
                database_id=database_id(DB), token=LOCAL_BRIDGE_TOKEN, pid=os.getpid(),
            )
        if hosting.ACTIVE:
            print('Readiness (py server.py --check with the same options also tries Jira and the public address):',flush=True)
            print(readiness.report(readiness.run(full=True)),flush=True)
            from backups import start
            start(DB,backup_dir,args.backup_every,args.backup_keep,log=lambda text:print(text,flush=True))
            print(f'PI Planner shared server: {hosting.PUBLIC_ORIGIN} (listening on {args.host}:{http_server.server_port}).',flush=True)
            print(f'Backups every {args.backup_every} minutes to {backup_dir}, keeping {args.backup_keep}. Outlook search is off.',flush=True)
            if args.log_dir: print(f'Request log: {Path(args.log_dir).resolve()}, one file a day, kept {hosting.LOG_KEEP_DAYS} days.',flush=True)
        else:
            print(f'PI Planner: http://127.0.0.1:{http_server.server_port}',flush=True)
            print('Open the address above in your browser. Keep this window open; press Ctrl+C to stop.',flush=True)
        from community_files import start_cleanup
        start_cleanup(DB,connection,log=lambda text:print(text,flush=True))
        _maybe_warmup_hermes()
        watching=args.exit_with_parent and not hosting.ACTIVE
        if watching: stop_when_input_ends(sys.stdin.buffer,http_server)
        try:
            http_server.serve_forever()
            if watching: print('PI Planner stopped: the desktop app closed.',flush=True)
        except KeyboardInterrupt:
            print('\nPI Planner stopped.',flush=True)
    finally:
        hermes_chat.shutdown()
        if bridge_token_path is not None:
            local_bridge.remove_token_file(bridge_token_path)
        LOCAL_BRIDGE_TOKEN=''
        http_server.server_close()
    return 0

if __name__=='__main__':
    raise SystemExit(main())
