"""Jira connection sessions and the preview/commit import workflow."""
import copy
from datetime import datetime, timezone
import json
import re
from contextlib import contextmanager
import secrets
import threading
import time
from http.cookies import SimpleCookie
from jira_client import Client, ReadWarnings, JiraError, JiraAuthError, JQL, MAPPING_NAMES, DISPLAY_FIELDS, normalize, PARENT_LINKS, default_link_rule, fetch_dependencies, RefreshClient

from team_scope import TEAMS, SCOPE_ID, canonical_team, team_filter, in_scope

SESSIONS={}
LOCK=threading.RLock()
# Sign-ins running now, and recent failed sign-ins per Jira username (to pause before Jira locks the account).
LOGINS={'running':0}
LOGIN_FAILURES={}
LOGIN_LIMITS={'concurrent':3,'failuresBeforePause':3,'pauseSeconds':60}
# Shared server: a session ends after idleMinutes without use or absoluteHours after sign-in, and Jira is
# asked again who it is every revalidateMinutes. On the desktop (one person, their own computer) a session
# lasts until the app closes, as before.
SESSION_LIMITS={'idleMinutes':30,'absoluteHours':8,'revalidateMinutes':15,'max':200,'perPerson':3,'desktopMax':10}
BASKET_CACHE_SECONDS=15*60
# Polling that must not keep an idle session alive.
BACKGROUND_PATHS=frozenset({'/api/jira/status','/api/perf','/api/perf/samples','/api/ops/status','/api/desktop/status'})

# One ThreadingHTTPServer process serves the shared SQLite database. Refreshes are locked per team and
# basket (refresh_scopes.py): different ones run side by side under the Jira governor's ceiling.
from refresh_scopes import Scopes, Busy, JoinFailed, TEAM_WIDE
# Jira actions allowed more time than the governor's default deadline: the basket balance refresh pauses between
# its requests on purpose (basket_balance.py).
from basket_balance import DEADLINE_SECONDS as BASKET_BALANCE_DEADLINE
LONG_JOBS={'/api/jira/basket-balance':BASKET_BALANCE_DEADLINE}
SCOPES=Scopes()
GUARDED=frozenset({'/api/jira/refresh','/api/jira/preview','/api/jira/import','/api/jira/resources'})
# The same request again from the same signed-in browser (a second tab, a double click) while the first is
# still running waits for that one and gets its answer: Jira is asked once. Another person refreshing the
# same team and basket waits too (SCOPES.refresh), but is only told it is done, never given this answer;
# their screen then reloads the saved data, filtered to the issues their own Jira account can see.
JOINABLE=frozenset({'/api/jira/refresh','/api/jira/resources','/api/jira/baskets','/api/jira/bugs','/api/jira/users'})
JOINS={}

class Shared:
    def __init__(self):
        self.done=threading.Event();self.result=None;self.error=None;self.followers=0

@contextmanager
def session_slot(session, path):
    publishing=path in ('/api/jira/apply-review','/api/jira/apply-issue')
    if not session['lock'].acquire(blocking=not publishing):
        raise JiraError('This session already has a Jira operation running.',code='JIRA_QUEUE_FULL',status=503)
    try: yield
    finally: session['lock'].release()

@contextmanager
def measured(label):
    from jira_governor import GOVERNOR
    started=time.monotonic()
    job=GOVERNOR.current_job();calls=job.requests if job else 0
    extra={}
    try: yield extra
    finally:
        duration=time.monotonic()-started
        if job: extra.setdefault('jiraCalls',job.requests-calls)
        print(f'Jira refresh {label}: {duration:.3f}s',flush=True)
        from perf import record
        name='jira.refresh.'+re.sub(r'[^a-z0-9]+','_',label.lower()).strip('_')
        record(name, duration*1000, **extra)

def handle(handler, body, connection, validate):
    from jira_governor import GOVERNOR
    # Wait for the operating system before taking a Jira request slot or starting its deadline.
    if handler.path == '/api/jira/connect' and isinstance(body, dict) and body.get('useRemembered') is True:
        from remembered_login import unlock
        credentials = unlock(handler, body)
        if body.get('rememberMe') is False:
            credentials.update(rememberMe=False, localAccountKey=body.get('localAccountKey'))
        body = credentials
    token=token_from(handler)
    key=(token,handler.path,json.dumps(body,sort_keys=True,default=str)) if token and handler.path in JOINABLE else None
    if key:
        with LOCK:
            shared=JOINS.get(key);leader=shared is None
            if leader: shared=JOINS[key]=Shared()
            else: shared.followers+=1
        if not leader:
            shared.done.wait()
            if shared.error is not None: raise shared.error
            return copy.deepcopy(shared.result)
    try:
        # One budget (deadline and request count) and one place under the server's ceiling for everything
        # this request asks of Jira.
        with GOVERNOR.job(handler.path,deadline_seconds=LONG_JOBS.get(handler.path)):
            result=_guarded(handler, body, connection, validate)
        if key: shared.result=result
        return result
    except BaseException as error:
        if key: shared.error=error
        raise
    finally:
        if key:
            with LOCK: JOINS.pop(key,None)
            shared.done.set()

def refreshed_times(c):
    """When each 'Team|Basket' was last refreshed from Jira successfully (UTC, ISO 8601)."""
    rows=c.execute("SELECT key,value FROM metadata WHERE substr(key,1,15)='jira_refreshed:'").fetchall()
    return {row['key'][15:]:row['value'] for row in rows}

def remember_refresh(connection, team, basket):
    # One row per team and basket, so refreshes of different baskets never overwrite each other's time.
    with connection() as c:
        c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                  (f'jira_refreshed:{canonical_team(team)}|{basket}',datetime.now(timezone.utc).isoformat(timespec='seconds')))

def refresh_scope(body):
    """(team, basket) a refresh or preview reads: the header's basket, else the whole team (the saved filter)."""
    return canonical_team(body.get('team')),(str(body.get('basket','')) if body.get('basketScoped') else TEAM_WIDE)

def guarded_scope(path, body, session):
    if path=='/api/jira/preview': return refresh_scope(body)
    if path=='/api/jira/import': return ((session or {}).get('preview') or {}).get('scope')
    return canonical_team(body.get('team')),str(body.get('basket',''))

def joined_reply(outcome):
    """For a person whose refresh was another person's: that it is done, never that person's reply."""
    seconds=max(1,round(outcome.age))
    when='at the same moment' if outcome.kind=='joined' else f'{seconds} second{"s" if seconds!=1 else ""} ago'
    message=f'Another person refreshed this team and basket {when}; you now see that refresh. Nothing extra was asked of Jira.'
    if outcome.partial: message+=' Part of that refresh did not complete; refresh again for the details.'
    return {'success':True,'joined':True,'partial':outcome.partial,'message':message}

def _refresh(handler, body, connection, validate, session):
    """Preview then import, as one refresh of the header's team and basket."""
    print('Jira refresh started',flush=True)
    with measured('total refresh'):
        client=RefreshClient(session['client']) if session else None
        preview=_handle(handler,body,connection,validate,path='/api/jira/preview',refresh_client=client)
        if preview['errorCount']:
            raise JiraError('Preview validation failed. '+ ' '.join(e['key']+': '+e['error'] for e in preview['errors']))
        result=_handle(handler,{'previewId':preview['previewId']},connection,validate,path='/api/jira/import',refresh_client=client)
        result['warnings']=list(dict.fromkeys(preview['dependencyWarnings']+result.get('warnings',[])))
        if not result.get('partial'):
            remember_refresh(connection,body.get('team'),str(body.get('basket','')))
        print('Jira refresh completed'+(' with resource warning' if not result['resources']['success'] else ''),flush=True)
        return result

def _guarded(handler, body, connection, validate):
    with LOCK: session=SESSIONS.get(token_from(handler))
    try:
        if handler.path not in GUARDED: return _handle(handler,body,connection,validate)
        if handler.path=='/api/jira/refresh':
            if not session: return _refresh(handler,body,connection,validate,session)
            outcome=SCOPES.refresh(*refresh_scope(body),session['info']['username'],
                                   lambda:_refresh(handler,body,connection,validate,session))
            return outcome.result if outcome.kind=='ran' else joined_reply(outcome)
        scope=guarded_scope(handler.path,body,session)
        if not scope: return _handle(handler,body,connection,validate)
        with SCOPES.exclusive(*scope):
            print('Jira refresh started',flush=True)
            with measured('total '+handler.path.rsplit('/',1)[-1]):
                return _handle(handler,body,connection,validate)
    except Busy as error:
        return {'success':False,'code':'REFRESH_ALREADY_RUNNING','message':str(error)}
    except JoinFailed as error:
        raise JiraError(str(error),code='REFRESH_JOIN_FAILED',status=503) from None
    except JiraError as error:
        if error.code=='JIRA_AUTH_REQUIRED': disconnect(handler)
        print('Jira operation failed: '+error.code,flush=True)
        raise
    finally:
        if session and handler.path!='/api/jira/connect' and getattr(session['client'],'invalid',False): disconnect(handler)


def end(session):
    """Forget a session's Jira password and stop its client, so a task still running sends nothing more."""
    session['client'].invalid=True
    session['client'].authorization=''
    session['preview']=None
    close=getattr(session['client'],'close',None)
    if callable(close): close()


def disconnect(handler):
    with LOCK:
        session=SESSIONS.pop(token_from(handler),None)
        if session: end(session)
    handler.session_cookie=f'{cookie_name(handler)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
    handler.legacy_session_cookie=f'{cookie_name(handler)}=; Path=/api/jira; HttpOnly; SameSite=Strict; Max-Age=0'
    handler.preview_session_cookie=f'{cookie_name(handler)}=; Path=/api/issues; HttpOnly; SameSite=Strict; Max-Age=0'


def person_of(session):
    return str(session['info'].get('username') or '').casefold()


def expired(session, now):
    """Shared server only: idle longer than idleMinutes, or signed in longer than absoluteHours."""
    import hosting
    if not hosting.ACTIVE: return False
    created=session.setdefault('created',now);seen=session.setdefault('seen',now)
    return now-seen>SESSION_LIMITS['idleMinutes']*60 or now-created>SESSION_LIMITS['absoluteHours']*3600


def cleanup():
    """Drop sessions that ended or expired; their Jira passwords are forgotten."""
    from access_control import login_allowed
    now=time.monotonic()
    with LOCK:
        for token,session in list(SESSIONS.items()):
            if not login_allowed(session['info'].get('username')) or getattr(session['client'],'invalid',False) or expired(session,now):
                del SESSIONS[token];end(session)


def current_session(handler, background=False):
    """The caller's live session, or None. Anything but background polling counts as activity."""
    cleanup()
    with LOCK:
        session=SESSIONS.get(token_from(handler))
        if session is None or getattr(session['client'],'invalid',False): return None
        if not background: session['seen']=time.monotonic()
    return session


def drop(session, reason, actor=''):
    with LOCK:
        for token,found in list(SESSIONS.items()):
            if found is session: del SESSIONS[token]
    end(session)
    import ops_events
    ops_events.record('session.ended',person=person_of(session),reason=reason,**({'by':actor} if actor else {}))


def end_person_sessions(username, actor):
    """Sign a person out of every browser (an admin's choice). Returns how many sessions ended."""
    key=str(username or '').casefold()
    with LOCK: found=[s for s in SESSIONS.values() if person_of(s)==key]
    for session in found: drop(session,'signed out by an admin',actor)
    return len(found)


def signed_in_counts():
    """Sessions signed in now, per person (casefolded Jira username)."""
    with LOCK: people=[person_of(s) for s in SESSIONS.values() if not getattr(s['client'],'invalid',False)]
    return {p:people.count(p) for p in set(people)}


def write_guard(session, connection):
    """Run before every Jira write of this session: a session that ended or expired, or a person whose
    Publish permission was taken away, stops before the next write of a task already running."""
    def check():
        with LOCK: alive=any(found is session for found in SESSIONS.values())
        if not alive or getattr(session['client'],'invalid',False) or expired(session,time.monotonic()):
            raise JiraAuthError('Your session ended. Nothing more was sent to Jira; sign in again.')
        from access_control import access_for
        if 'publish' not in access_for(session,connection)['permissions']:
            raise JiraError('Your access no longer includes Publish. Nothing more was sent to Jira.',code='ACCESS_DENIED',status=403)
    return check


def revalidate(session):
    """Shared server: every revalidateMinutes ask Jira again who this is, so a disabled or renamed account
    ends the session. When Jira can't be asked (outage, rate limit, traffic paused) the session continues
    and is asked again a minute later."""
    import hosting
    if not hosting.ACTIVE: return
    every=SESSION_LIMITS['revalidateMinutes']*60
    now=time.monotonic()
    with LOCK:
        checked=session.setdefault('checked',now)
        if now-checked<every or session.get('checking'): return
        session['checking']=True
    try:
        user=session['client'].request('/myself')
        if not (isinstance(user,dict) and str(user.get('name','')).casefold()==person_of(session) and user.get('active') is not False):
            raise JiraAuthError('Your Jira account is no longer active. Sign in again.')
        with LOCK: session['checked']=time.monotonic()
    except JiraAuthError:
        drop(session,'Jira no longer accepts this account')
        raise
    except JiraError:
        with LOCK: session['checked']=time.monotonic()-every+60
    finally:
        session.pop('checking',None)


def login_pause(person, now):
    """Seconds this username must wait after repeated failed sign-ins (0: may try now)."""
    with LOCK:
        recent=[t for t in LOGIN_FAILURES.get(person,[]) if now-t<600]
        if recent: LOGIN_FAILURES[person]=recent
        else: LOGIN_FAILURES.pop(person,None)
    if len(recent)<LOGIN_LIMITS['failuresBeforePause']: return 0
    left=LOGIN_LIMITS['pauseSeconds']-(now-recent[-1])
    return int(left+0.999) if left>0 else 0


def connect(handler, body, connection):
    """Sign in. Everything that can refuse without asking Jira is checked first: a full server, a paused
    username, too many sign-ins at once. Then Jira confirms the person; then their access is read."""
    import hosting, ops_events
    limit=SESSION_LIMITS['max'] if hosting.ACTIVE else SESSION_LIMITS['desktopMax']
    username=body.get('username');person=username.strip().casefold() if isinstance(username,str) else ''
    from access_control import require_allowed_login
    require_allowed_login(username)  # Temporary edition roster, checked before Jira is asked
    cleanup()
    with LOCK:
        mine=sum(1 for s in SESSIONS.values() if person_of(s)==person)
        full=len(SESSIONS)>=limit and not mine
    if full:
        ops_events.record('login.refused',reason='sessions full',sessions=len(SESSIONS))
        raise JiraError(f'PI Planner already has {limit} sessions signed in. Try again later, or ask an administrator.',code='SESSIONS_FULL',status=503)
    pause=login_pause(person,time.monotonic())
    if pause:
        raise JiraError(f'Too many failed sign-ins for {username.strip()}. Wait {pause} s, then try again. '
                        'This protects your Jira account from being locked.',code='LOGIN_PAUSED',status=429,retry_after=pause)
    with LOCK:
        busy=LOGINS['running']>=LOGIN_LIMITS['concurrent']
        if not busy: LOGINS['running']+=1
    if busy: raise JiraError('Many people are signing in right now. Try again in a few seconds.',code='LOGIN_BUSY',status=503,retry_after=5)
    try:
        client=Client(username,body.get('password'))
        try: info=client.discover()
        except JiraAuthError:
            with LOCK: LOGIN_FAILURES.setdefault(person,[]).append(time.monotonic())
            if login_pause(person,time.monotonic()): ops_events.record('login.paused',person=person,seconds=LOGIN_LIMITS['pauseSeconds'])
            raise
    finally:
        with LOCK: LOGINS['running']-=1
    with LOCK: LOGIN_FAILURES.pop(person,None)
    from access_control import access_for
    now=time.monotonic()
    new_session={'client':client,'info':info,'preview':None,'lock':threading.Lock(),'created':now,'seen':now,'checked':now}
    try: access=access_for(new_session,connection)
    except JiraError:
        end(new_session)
        raise
    client.before_write=write_guard(new_session,connection)
    from jira_cache import IssueStore
    # This person's saved copies of the issues they read: later reads ask Jira only for updated ones (jira_cache).
    client.issue_store=IssueStore(connection,info.get('username') or username)
    token=secrets.token_urlsafe(32)
    with LOCK:
        mine=sorted((s['created'],t) for t,s in SESSIONS.items() if person_of(s)==person_of(new_session))
        if len(SESSIONS)>=limit and not mine:
            end(new_session)
            raise JiraError('PI Planner just filled up with signed-in sessions. Try again later.',code='SESSIONS_FULL',status=503)
        # Signing in again (another browser) ends this person's oldest session past the per-person limit.
        while hosting.ACTIVE and mine and len(mine)>=SESSION_LIMITS['perPerson']: end(SESSIONS.pop(mine.pop(0)[1]))
        SESSIONS[token]=new_session
    handler.session_cookie=f'{cookie_name(handler)}={token}; Path=/; HttpOnly; SameSite=Strict'
    from access_store import record_sign_in
    with connection() as c:
        record_sign_in(c,info['username'],info.get('displayName',''))
        saved=c.execute('SELECT value FROM metadata WHERE key=?',('jira_config',)).fetchone()
    print('Jira login successful',flush=True)
    return dict(info,connected=True,access=access,writeConfig=saved_write_config(connection),config=upgrade_config(json.loads(saved['value']) if saved else {},info))


def require_session(handler, session):
    with LOCK:
        if session is None or SESSIONS.get(token_from(handler)) is not session or getattr(session['client'],'invalid',False):
            raise JiraAuthError()
    if expired(session,time.monotonic()):
        drop(session,'expired during a task')
        raise JiraAuthError('Your session expired. Sign in again.')


def resource_fields(connection, session):
    """Resource reads also use the Related Teams and Basket fields mapped for Stories."""
    from resource_capacity import jira_fields
    with connection() as c:
        saved=c.execute('SELECT value FROM metadata WHERE key=?',('jira_config',)).fetchone()
    mapping=(json.loads(saved['value']) if saved else {}).get('mapping') or {}
    return jira_fields({**session['info'].get('mapping',{}),**{k:v for k,v in mapping.items() if v}})

def cached_basket_labels(client, connection, session, force=False):
    """Keep successful catalogue reads within this account and field configuration only."""
    from resource_capacity import jira_basket_labels
    fields=resource_fields(connection,session)
    signature=json.dumps(fields,sort_keys=True)
    cache=session.get('basketCache')
    if not force and cache and cache['fields']==signature and time.monotonic()-cache['at']<BASKET_CACHE_SECONDS:
        return set(cache['labels'])
    labels=jira_basket_labels(client,fields)
    session['basketCache']={'fields':signature,'at':time.monotonic(),'labels':set(labels)}
    return labels

def basket_value(client, connection, session, basket, requested=''):
    """Jira's Basket value for a basket number, e.g. '2603 (ASSET-1001)': the one chosen from the
    basket list, else one known here, else one read from Jira's Team issues."""
    from resource_capacity import basket_label, local_basket_labels
    import re
    if not re.fullmatch(r'\d+',basket): raise JiraError('Choose a basket.')
    with connection() as c:
        label=basket_label([requested],basket) or basket_label(local_basket_labels(c),basket)
    label=label or basket_label(cached_basket_labels(client,connection,session),basket)
    if not label: raise JiraError(f'Basket {basket} was not found in Jira.')
    return label

def refresh_resources(client, connection, team, basket, check_session, fields=None, requested_label=''):
    """Find the team's Team issue in Jira (unless a key was typed in Settings) and fetch/validate
    its resources first; replace only the scoped snapshot in its own transaction."""
    from resource_capacity import load, fetch_team, find_team_issue, basket_label, local_basket_labels, jira_basket_labels
    import re
    previous=False
    print('Resource refresh started',flush=True)
    try:
        if team not in TEAMS or not re.fullmatch(r'\d+',str(basket)):
            raise JiraError('Select a valid Basket and Team for resource refresh.')
        with connection() as c:
            config=load(c,basket)
            manual=config['manualResourceKeys'].get(team,'')
            saved=c.execute('SELECT value FROM metadata WHERE key=?',(f'resource_snapshot:{basket}:{team}',)).fetchone()
            previous=bool(saved and json.loads(saved['value']).get('resourceKey')==config['resourceKeys'].get(team))
            # Jira's Basket value, e.g. '2603 (ASSET-1001)': the one chosen from the basket list, else one known here.
            label=basket_label([requested_label],basket) or basket_label(local_basket_labels(c),basket)
        issue_key=manual
        if not issue_key:
            with measured('team issue search'):
                label=label or basket_label(jira_basket_labels(client,fields),basket)
                if not label: raise JiraError(f'Basket {basket} was not found on any Jira Team issue.')
                issue_key=find_team_issue(client,team,label,fields)
        with measured('resource fetch'):
            snapshot=fetch_team(client,team,basket,issue_key,fields)
        check_session()
        with connection() as c:
            c.execute('BEGIN IMMEDIATE')
            config=load(c,basket)
            if config['manualResourceKeys'].get(team,'')!=manual: raise JiraError('Resource key changed. Refresh resources again.')
            if not manual:
                # Keep the basket's Jira value too, so the basket stays listed when Jira can't be read.
                config['jiraResourceKeys'][team]=config['resourceKeys'][team]=issue_key;config['basketLabel']=label
                c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('resource_config:'+basket,json.dumps(config)))
            c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                      (f'resource_snapshot:{basket}:{team}',json.dumps(snapshot)))
        # Resources don't change Story data, so a resource refresh must not invalidate a pending
        # Story preview (the team page refreshes resources between preview and import).
        print(f"Resource refresh completed: {len(snapshot['people'])} people",flush=True)
        return {'success':True,'using_previous_snapshot':False,'count':len(snapshot['people']),
                'warnings':snapshot['warnings'],'message':f"Imported {len(snapshot['people'])} resources for {team}. TSRCapacity: {snapshot['tsrCapacity']}h."}
    except (JiraError,ValueError) as error:
        code=getattr(error,'code','RESOURCE_VALIDATION_ERROR');message=str(error)
    except Exception:
        code='RESOURCE_INTERNAL_ERROR';message='Could not complete resource refresh. Please retry.'
    print('Resource refresh failed: '+code,flush=True)
    return {'success':False,'using_previous_snapshot':previous,'error':message,'code':code}

def cookie_name(handler):
    return 'planner_jira_' + str(handler.server.server_port)

def token_from(handler):
    cookie=SimpleCookie()
    try: cookie.load(handler.headers.get('Cookie',''))
    except Exception: return ''
    name=cookie_name(handler)
    return cookie[name].value if name in cookie else ''

def upgrade_config(config, info):
    # Older releases saved the standard parent field and neutral dependency defaults.
    # Upgrade those known defaults once; retain custom field and explicit direction choices.
    if config.get('schemaVersion',0)<2:
        config=dict(config)
        mapping=dict(config.get('mapping',{}))
        if info.get('mapping',{}).get('Parent')==PARENT_LINKS and mapping.get('Parent','parent')=='parent':
            mapping['Parent']=PARENT_LINKS
        rules=dict(config.get('linkRules',{}))
        for kind in info.get('linkTypes',[]):
            default=default_link_rule(kind)
            if rules.get(kind['id'],'RELATES')=='RELATES' and default!='RELATES': rules[kind['id']]=default
        config.update(mapping=mapping,linkRules=rules,schemaVersion=2)
    if config.get('teamScope') != SCOPE_ID:
        config=dict(config,jql=JQL,teamScope=SCOPE_ID)
    return config

def read_config(session, connection):
    """(field mapping, link rules) for reading issues the way Refresh Jira reads them: the saved
    configuration over the session's discovered defaults, plus the Analysis / Test Stage write fields.
    Fields Jira no longer has and unknown link rules are left out rather than failing the read."""
    info=session['info']
    with connection() as c:
        saved=c.execute('SELECT value FROM metadata WHERE key=?',('jira_config',)).fetchone()
    config=upgrade_config(json.loads(saved['value']) if saved else {},info)
    available={f['id'] for f in info.get('fields',[])}
    mapping={**info.get('mapping',{}),**{k:v for k,v in (config.get('mapping') or {}).items() if v}}
    mapping={k:v for k,v in mapping.items() if v in available}
    write_fields={**info.get('writeMapping',{}),**saved_write_config(connection)}
    mapping.update({label:write_fields[label] for label in ['Analysis Stage','UX Stage','Test Stage'] if write_fields.get(label) in available})
    known={x['id'] for x in info.get('linkTypes',[])}
    rules={k:v for k,v in (config.get('linkRules') or {}).items() if k in known and v in ['SUCCESSOR','PREDECESSOR','RELATES','IGNORE','SAME_STAGE']}
    return mapping,rules

def store_refreshed(c, rows, departures, dependencies):
    """Save imported Jira rows inside the caller's transaction: archive confirmed departures, keep local
    plans (locks, pending field edits, local Dev Stages). Returns (removed, preserved)."""
    from jira_reconcile import archive
    removed=0
    preserved=0
    existing_rows={r['key']:json.loads(r['data']) for r in c.execute('SELECT key,data FROM stories')}
    for departure in departures:
        old=existing_rows.get(departure['key'])
        if not old: continue
        if old.get('Source')!='Jira' or old.get('Basket','')!=departure['oldBasket']: continue
        remaining=[t for t in departure.get('teams') or [] if t in TEAMS]
        if remaining and departure['newBasket']==departure['oldBasket']:
            # Another planner team still shares the Story: it stays, without the team that left.
            kept={**old,'Team':old['Team'] if canonical_team(old.get('Team')) in remaining else remaining[0]}
            if len(remaining)>1: kept['Teams']=remaining
            else: kept.pop('Teams',None)
            c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps(kept),departure['key']))
            continue
        archive(c,old,departure.get('reason') or 'Jira Basket changed to '+(departure['newBasket'] or '(empty)'))
        c.execute('DELETE FROM stories WHERE key=?',(departure['key'],));removed+=1
    updates=[]
    for incoming in rows:
        row=dict(incoming)
        old=existing_rows.get(row['Issue Key'])
        if old:
            if canonical_team(old.get('Team')) in (row.get('Teams') or []):
                # Shared with other planner teams: it stays under the team it is saved under.
                row['Team']=canonical_team(old['Team'])
            if old.get('Basket','')!=row.get('Basket',''):
                archive(c,old,'Jira Basket changed; prior local draft retained in archive')
                old={}
            if 'Planning Locked' in old: row['Planning Locked']=old['Planning Locked']
            if old.get('Jira Values'):
                from jira_fields import keep_pending
                row=keep_pending(old,row)
            if old.get('Local Dev Stage'):
                if row['Basket'] and old.get('Dev Stage') and not old['Dev Stage'].startswith(row['Basket']+'-'):
                    raise JiraError(f"{row['Issue Key']}: Jira Basket changed while this story has a local sprint edit. Resolve the local plan before importing.")
                row['Jira Dev Stage']=row['Dev Stage'];row['Dev Stage']=old['Dev Stage'];row['Local Dev Stage']=True;row['Stage Draft Version']=old.get('Stage Draft Version',0)
                row['Jira Stage Values']={label:row.get(label,'') for label in ['Analysis Stage','Test Stage']}  # fresh Jira values, for undo
                from jira_writeback import read_rules,managed_stages
                # Keep local values only for stages the planner manages; others come fresh from Jira.
                managed=managed_stages(read_rules(c))
                for label in ['Analysis Stage','Test Stage']:
                    if label in old and label in managed: row[label]=old[label]
                preserved+=1
        updates.append((row['Issue Key'],json.dumps(row)))
    c.executemany('INSERT INTO stories VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data',updates)
    # Keep dependency context for other teams; update the refreshed graph below. A record Jira did not return
    # (not permitted to this person, deleted, or not read) never replaces a saved one with details: nothing is
    # deleted, and who may see it is decided per person (jira_visibility). One Jira returned as another issue
    # type (a Bug now, say) does replace it.
    c.executemany('INSERT INTO dependency_stories VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data '
                  "WHERE COALESCE(json_extract(excluded.data,'$.\"Dependency Unavailable\"'),0)=0 "
                  "OR COALESCE(json_extract(excluded.data,'$.\"Issue Type\"'),'')<>'' "
                  "OR COALESCE(json_extract(dependency_stories.data,'$.\"Dependency Unavailable\"'),0)<>0",
                  [(d['Issue Key'],json.dumps(d)) for d in dependencies])
    return removed,preserved

def full_view_enabled(c):
    row=c.execute('SELECT value FROM metadata WHERE key=?',('full_view',)).fetchone()
    return bool(row and row['value']=='1')

def saved_write_config(connection):
    with connection() as c:
        row=c.execute('SELECT value FROM metadata WHERE key=?',('jira_write_config',)).fetchone()
    return json.loads(row['value']) if row else {}

def _handle(handler, body, connection, validate, path=None, refresh_client=None):
    cleanup()
    path=path or handler.path
    token=token_from(handler)
    if path=='/api/jira/disconnect':
        disconnect(handler)
        print('Jira disconnected',flush=True)
        return {'connected':False,'message':'Disconnected. Jira credentials cleared from this session.'}
    if path=='/api/jira/connect':
        disconnect(handler)
        result=connect(handler,body,connection)
        if 'rememberMe' in body:
            from remembered_login import update
            warning=update(handler,body)
            if warning: result['rememberedLoginWarning']=warning
        return result
    session=current_session(handler,background=path in BACKGROUND_PATHS)
    if path=='/api/jira/status':
        if session:
            try: revalidate(session)
            except JiraAuthError: session=None
        if not session:
            handler.preview_session_cookie=f'{cookie_name(handler)}=; Path=/api/issues; HttpOnly; SameSite=Strict; Max-Age=0'
            return {'connected':False}
        handler.session_cookie=f'{cookie_name(handler)}={token}; Path=/; HttpOnly; SameSite=Strict'
        handler.legacy_session_cookie=f'{cookie_name(handler)}=; Path=/api/jira; HttpOnly; SameSite=Strict; Max-Age=0'
        handler.preview_session_cookie=f'{cookie_name(handler)}=; Path=/api/issues; HttpOnly; SameSite=Strict; Max-Age=0'
        from access_control import access_for
        from access_store import record_sign_in
        access=access_for(session,connection)
        with connection() as c:
            record_sign_in(c,session['info']['username'],session['info'].get('displayName',''))
            saved=c.execute('SELECT value FROM metadata WHERE key=?',('jira_config',)).fetchone()
        return dict(session['info'],connected=True,access=access,writeConfig=saved_write_config(connection),config=upgrade_config(json.loads(saved['value']) if saved else {},session['info']))
    if session is None: raise JiraAuthError()
    with session_slot(session,path):
        require_session(handler,session)
        client=refresh_client or RefreshClient(session['client'])
        if path=='/api/jira/refresh-all-teams':
            # Admins only (access_control.py), and only when an admin asks: never scheduled.
            from basket_refresh import refresh_all
            with measured('refresh all teams'):
                return refresh_all(client,connection,session,body,validate)
        if path=='/api/jira/basket-balance':
            # Admins only (access_control.py), only when an admin asks, and slowly on purpose: small pages with
            # pauses between them. Uses the plain client: every page is a fresh read.
            from basket_balance import refresh as refresh_balance
            with measured('basket balance'):
                return refresh_balance(session['client'],connection,session,body)
        if path=='/api/jira/resources':
            result=refresh_resources(client,connection,body.get('team'),str(body.get('basket','')),lambda:require_session(handler,session),
                                     resource_fields(connection,session),str(body.get('basketLabel') or ''))
            if not result['success']: raise JiraError(result['error'],code=result['code'],status=401 if result['code']=='JIRA_AUTH_REQUIRED' else 502)
            return result
        if path=='/api/jira/baskets':
            # Baskets to choose from, with Jira's value for each, so nobody has to know the CMDB key.
            from resource_capacity import basket_options, local_basket_labels
            with connection() as c: labels=local_basket_labels(c)
            try: labels|=cached_basket_labels(client,connection,session,force=body.get('forceRefresh') is True);warning=''
            except JiraError as error:
                if error.code=='JIRA_AUTH_REQUIRED': raise
                warning='Baskets could not be read from Jira ('+str(error)+') Showing baskets already loaded here.'
            return {'baskets':basket_options(labels),'warning':warning}
        if path in ('/api/jira/calculator/load', '/api/jira/calculator/review', '/api/jira/calculator/apply'):
            from capacity_calculator import handle as handle_calculator
            return handle_calculator(path,session,body,connection)
        if path=='/api/jira/write-config':
            from jira_writeback import validate_mapping,read_rules,mapping_labels
            raw=body.get('mapping') if isinstance(body.get('mapping'),dict) else {}
            with connection() as c: rules=read_rules(c)
            # Stages the rules skip, and UX, may stay unmapped; any field that is mapped is still validated.
            mapping=validate_mapping(raw,session['info'],mapping_labels(rules,raw))
            with connection() as c:
                c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('jira_write_config',json.dumps(mapping)))
            return {'message':'Stage field mappings saved. Ready to apply pending changes.', 'mapping':mapping}
        if path=='/api/jira/apply-review':
            from jira_apply import review
            return review(session,body,connection)
        if path=='/api/jira/apply-issue':
            from jira_apply import apply
            return apply(session,body,connection,validate)
        if path in ('/api/jira/apply-fields','/api/jira/apply-stage'):
            raise JiraError('Reload Planner and review the batch before applying.',code='APPLY_REVIEW_REQUIRED',status=409)
        if path=='/api/jira/bugs':
            from bug_mode import handle_bugs
            return handle_bugs(session,body,connection)
        if path=='/api/jira/story-bugs':
            from story_bug_lookup import handle as lookup_story_bugs
            return lookup_story_bugs(session['client'],session['info'],body,session=session)
        if path=='/api/jira/cto-approval/issues':
            from cto_approval import handle as handle_cto_approval
            return handle_cto_approval(session,body,connection,validate)
        if path in ('/api/jira/cto-approval/drafts', '/api/jira/cto-approval/fields', '/api/jira/cto-approval/apply'):
            from cto_drafts import handle as handle_cto_draft
            access = getattr(handler, 'application_access', None) or {}
            return handle_cto_draft(path, session, body, connection, set(access.get('permissions') or []))
        if path=='/api/jira/report':
            from assignee_report import handle_report
            with measured('assignee report'):
                return handle_report(session,body,connection,lambda basket,requested:basket_value(client,connection,session,basket,requested))
        if path=='/api/jira/basket-history':
            from basket_history import handle as handle_basket_history
            return handle_basket_history(session,body,connection)
        if path=='/api/jira/basket-planner':
            from basket_planner import handle as handle_basket_planner
            with measured('basket planner'):
                return handle_basket_planner(session,body,connection)
        if path=='/api/jira/sprint-bugs':
            from sprint_bugs import handle as handle_sprint_bugs
            with measured('sprint bugs'):
                return handle_sprint_bugs(session,body,connection)
        if path=='/api/jira/team-sprints':
            from team_sprints import handle as handle_team_sprints
            with measured('team sprints'):
                return handle_team_sprints(session,body,connection)
        if path=='/api/jira/sprint-plan':
            from sprint_planning import handle as handle_sprint_plan
            with measured('sprint planning'):
                return handle_sprint_plan(session,body,connection)
        if path=='/api/jira/pi-plan':
            # Read-only: candidate Stories and the target basket's Stories; nothing is written (pi_plan.py).
            from pi_plan import load as load_pi_plan
            with measured('pi plan'):
                return load_pi_plan(session,body,connection,validate)
        if path=='/api/jira/pi-plan/change':
            # Read-only: one manually-added Change (including non-candidate Stories) for PI Plan (pi_plan.py).
            from pi_plan import load_change as load_pi_plan_change
            with measured('pi plan change'):
                return load_pi_plan_change(session,body,connection,validate)
        if path=='/api/jira/pi-plan/apply':
            # The PI Plan write: each Story's Basket set to the target basket, confirmed, never resent (pi_plan.py).
            from pi_plan import apply as apply_pi_plan
            with measured('pi plan apply'):
                return apply_pi_plan(session,body,connection)
        if path=='/api/jira/pi-plan/status':
            # Check save status of a PI Plan save. Not a story route: PI Plan Stories aren't stored here (pi_plan.py).
            from pi_plan import check_status as check_pi_plan
            return check_pi_plan(session,body,connection)
        if path=='/api/jira/sprint':
            from sprint_view import handle_sprint
            with measured('sprint view'):
                return handle_sprint(session,body,connection)
        if path.startswith('/api/jira/batch/'):
            from batch_create import handle as handle_batch
            return handle_batch(path,session,body,connection)
        if path.startswith('/api/jira/mover/'):
            from mover import handle as handle_mover
            return handle_mover(path,session,body,connection)
        if path=='/api/jira/users':
            from jira_fields import search_users
            return search_users(session,body)
        if path=='/api/jira/stage-status':
            from jira_apply import check_status as check_combined
            result=check_combined(session,body,connection,validate)
            return result
        if path=='/api/jira/preview':
            session['preview']=None
            # Saves of an overlapping team and basket from now on make this preview stale.
            scope=refresh_scope(body);generation=SCOPES.generation(*scope)
            access=getattr(handler,'application_access',None)
            can_configure=access is None or 'settings' in access['permissions']
            if not can_configure:
                # Refresh permission must not allow changes to global field/link settings.
                with connection() as c:
                    saved=c.execute('SELECT value FROM metadata WHERE key=?',('jira_config',)).fetchone()
                config=upgrade_config(json.loads(saved['value']) if saved else {},session['info'])
                body={**body,'mapping':{**session['info'].get('mapping',{}),**config.get('mapping',{})},
                      'linkRules':config.get('linkRules',{})}
            selected_team=canonical_team(body.get('team'))
            if selected_team not in TEAMS: raise JiraError('Select a configured team before refreshing Jira.')
            mapping=body.get('mapping',{})
            available={f['id'] for f in session['info']['fields']}
            mapped_names=MAPPING_NAMES+DISPLAY_FIELDS
            if any(mapping.get(name) and mapping[name] not in available for name in mapped_names):
                raise JiraError('Choose an available Jira field or leave the mapping blank.')
            if any(name!='Parent' and mapping.get(name)==PARENT_LINKS for name in mapped_names):
                raise JiraError('Parent-Child links can only be used for the Parent mapping.')
            if len({v for v in mapping.values() if v})!=len([v for v in mapping.values() if v]):
                raise JiraError('Each selected mapping must use a different Jira field.')
            rules=body.get('linkRules',{})
            if not isinstance(rules,dict) or any(v not in ['SUCCESSOR','PREDECESSOR','RELATES','IGNORE','SAME_STAGE'] for v in rules.values()):
                raise JiraError('Invalid dependency link mapping.')
            known={x['id'] for x in session['info']['linkTypes']}
            if set(rules)-known: raise JiraError('Unknown Jira link type selected.')
            jql=body.get('jql',JQL);label=''
            if body.get('basketScoped'):
                # Refresh from the header: the chosen team and basket, whatever the saved Story filter says.
                label=basket_value(client,connection,session,str(body.get('basket','')),str(body.get('basketLabel') or ''))
                jql='Basket = '+json.dumps(label,ensure_ascii=False)
            write_fields={**session['info'].get('writeMapping',{}),**saved_write_config(connection)}
            read_mapping={**mapping,**{label:write_fields[label] for label in ['Analysis Stage','UX Stage','Test Stage'] if write_fields.get(label) in available}}
            fields=list((set(read_mapping.values())-{PARENT_LINKS,'',None})|{'summary','issuetype','status','priority','issuelinks','labels','assignee'})
            if not mapping.get('Related Teams'): raise JiraError('Map Related Teams to verify the selected team’s ownership.')
            scoped_jql='('+jql+') AND '+team_filter(selected_team)
            import jira_delta
            # After this person's full refresh of this team and basket, only the Stories updated since (jira_delta).
            delta=jira_delta.plan(connection,selected_team,scope[1],bool(body.get('basketScoped')),scoped_jql,fields,read_mapping,rules,
                                  person=session['info'].get('username'))
            with measured('story fetch') as span:
                issues=delta.stories(client,connection,scoped_jql,fields,read_mapping,rules,validate)
                span['stories']=len(issues)
            print(f'Jira story fetch: {len(issues)} issues'+(f' updated in the last {delta.minutes} minutes' if delta.changes_only else ''),flush=True)
            rows=[]; errors=[]
            for issue in issues:
                try:
                    row=normalize(issue,read_mapping,rules,validate,selected_team=selected_team)
                    if row['Team']!=selected_team: raise JiraError('Issue does not belong to the selected team.')
                    rows.append(row)
                except ValueError as error: errors.append({'key':str(issue.get('key','Unknown')), 'error':str(error)})
            with measured('dependency fetch') as span:
                dependencies,warnings=delta.dependencies(client,rows,read_mapping,rules,validate) if not errors else ([],[])
                span['dependencies']=len(dependencies)
            dependency_warnings=ReadWarnings(warnings)
            with connection() as c:
                full_view=full_view_enabled(c)
            if full_view and not errors:
                # Full view: also bring every other team's Story under the same Changes, read-only.
                from jira_client import fetch_change_children
                # This team's own Stories were read just above, so they are left out of this search.
                others_jql='('+jql+') AND ("Related Teams" is EMPTY OR NOT ('+team_filter(selected_team)+'))'
                with measured('change children fetch'):
                    children,child_warnings=delta.children(client,connection,others_jql,rows,read_mapping,rules,validate,fields)
                known={d['Issue Key'] for d in dependencies}
                dependencies=dependencies+[d for d in children if d['Issue Key'] not in known]
                warnings.extend(child_warnings)
                dependency_warnings.extend(child_warnings)
                # Their own predecessors/successors, so their dependency rows can be opened too.
                if children:
                    # Records already read above, the team's own Stories, and (changes only) the saved records the
                    # updates-only search found unchanged are not read again; those saved without details are.
                    known={d['Issue Key'] for d in dependencies}|{r['Issue Key'] for r in rows}|delta.baseline|delta.team_saved \
                        |(delta.graph-delta.unread)
                    behind=jira_delta.unavailable(delta.records,jira_delta.reachable(delta.records,children))-known \
                        if delta.changes_only else set()
                    with measured('full view dependency fetch'):
                        child_links,link_warnings=fetch_dependencies(client,children,read_mapping,rules,validate,known=known,extra=behind)
                    dependencies=dependencies+[d for d in child_links if d['Issue Key'] not in known]
                    warnings.extend(link_warnings)
                    dependency_warnings.extend(link_warnings)
                print(f'Jira full view: {len(children)} stories from other teams',flush=True)
            change_warnings=[]
            if not errors:
                from jira_client import fetch_change_fields
                with measured('change batch fetch'):
                    change_warnings=fetch_change_fields(client,rows+delta.rank_rows(connection,rows),session['info']['fields'])
                    warnings.extend(change_warnings)
                print(f"Jira changes: {len({r['Change'] for r in rows if r.get('Change')})} unique keys",flush=True)
            from jira_reconcile import find_departures
            with measured('reconciliation'):
                matched=delta.matched(rows)
                departures,reconcile_warnings=find_departures(client,connection,matched,read_mapping,selected_team) if not errors else ([],[])
            warnings.extend(reconcile_warnings)
            import test_allocation
            with measured('test subtask fetch'):
                # Test teams: who is assigned the subtasks under each Story (test people's allocation).
                test_subtasks,test_warnings=test_allocation.read(client,connection,selected_team,{r['Issue Key'] for r in rows}|delta.baseline,delta.minutes,extra=delta.team_saved) if not errors else (None,[])
            warnings.extend(test_warnings)
            stage_results={'dependencies':{'success':dependency_warnings.complete,'count':len(dependencies),'warnings':dependency_warnings},
                           'changes':{'success':getattr(change_warnings,'complete',not change_warnings),'warnings':change_warnings},
                           'reconciliation':{'success':getattr(reconcile_warnings,'complete',not reconcile_warnings),'warnings':reconcile_warnings}}
            preview_id=secrets.token_urlsafe(24)
            session['preview']={'warnings':list(warnings),'stageResults':stage_results,'scope':scope,'generation':generation,'resourceScope':{'basket':str(body.get('basket','')),'team':selected_team,'label':label},'team':selected_team,'id':preview_id,'departures':departures,'rows':rows,'errors':errors,'dependencies':dependencies,'created':time.monotonic(),
                              'delta':delta.state(rows,departures),'rankPatch':delta.rank_patch(),'changesOnly':delta.changes_only,'testSubtasks':test_subtasks}
            config={'teamScope':SCOPE_ID,'schemaVersion':2,'mapping':mapping,'linkRules':rules,'jql':jql}
            if can_configure:
                with connection() as c:
                    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('jira_config',json.dumps(config)))
            return {'departureCount':len(departures),'departures':departures,'dependencyCount':len(dependencies),'dependencyWarnings':warnings,'previewId':preview_id,'count':len(rows),'matched':len(issues),'errorCount':len(errors),
                'errors':errors[:100],'sample':rows[:15], 'baskets':sorted({r['Basket'] for r in rows}),
                'missingEstimates':sum(r['Dev Time'] is None for r in rows),'changes':len({r['Change'] for r in rows if r['Change']}),'changesOnly':delta.changes_only,'message':'Preview ready. No stories have been saved.'}
        if path=='/api/jira/import':
            preview=session.get('preview')
            if not preview or body.get('previewId')!=preview['id'] or time.monotonic()-preview['created']>600:
                raise JiraError('Preview expired. Preview the Jira stories again before importing.')
            if preview.get('generation')!=SCOPES.generation(*preview['scope']): raise JiraError('Another refresh of this team and basket has completed. Preview again before importing.')
            if preview['errors']: raise JiraError('Resolve every preview validation error before importing. No stories were changed.')
            require_session(handler,session)
            rows=preview['rows']
            with measured('SQLite update'), connection() as c:
                c.execute('BEGIN IMMEDIATE')
                removed,preserved=store_refreshed(c,rows,preview.get('departures',[]),preview.get('dependencies',[]))
                import jira_delta
                jira_delta.patch_ranks(c,preview.get('rankPatch'))
                # An interrupted context read must be retried, not skipped by a new delta baseline.
                if all(stage['success'] for stage in preview.get('stageResults',{}).values()):
                    jira_delta.remember(c,preview.get('delta'))
                import test_allocation
                test_allocation.save(c,preview['team'],preview.get('testSubtasks'))
                c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('jira_last_import',time.strftime('%Y-%m-%d %H:%M:%S')))
            SCOPES.bump(*preview['scope'])
            from jira_visibility import remember_visible
            remember_visible(session,[r['Issue Key'] for r in rows]+[d['Issue Key'] for d in preview.get('dependencies',[]) if not d.get('Dependency Unavailable')])
            scope=preview.get('resourceScope',{})
            resources=refresh_resources(client,connection,scope.get('team',preview['team']),scope.get('basket',''),lambda:require_session(handler,session),resource_fields(connection,session),scope.get('label',''))
            partial=not resources['success'] or any(not stage['success'] for stage in preview.get('stageResults',{}).values())
            if scope.get('basket') and not partial:
                # Complete imports also mark empty teams as loaded. Partial reads never look fresh.

                remember_refresh(connection,scope.get('team',preview['team']),scope['basket'])
            # PI Planner Desktop's "Refresh ready to review" (desktop_status.py): counts only, a fresh id.
            dependency_warnings=((preview.get('stageResults') or {}).get('dependencies') or {}).get('warnings') or []
            session['lastRefresh']={'id':secrets.token_hex(8),'team':str(scope.get('team',preview.get('team')) or ''),
                                    'basket':str(scope.get('basket') or ''),'label':str(scope.get('label') or ''),
                                    'departures':len(preview.get('departures') or []),'dependencyWarnings':len(dependency_warnings),
                                    'partial':bool(partial)}
            session['preview']=None
            return {'success':True,'partial':partial,
                    'connected':not getattr(session['client'],'invalid',False),
                    'jira':{'success':True},'stories':{'success':True,'count':len(rows)},
                    **preview.get('stageResults',{}),
                    'resources':resources,
                    'warnings':list(dict.fromkeys(preview.get('warnings',[])+([] if resources['success'] else ['Resource refresh failed; previous resource data was not changed. '+resources['error']]))),
                    'message':f"Imported {len(rows)} Jira Stories{' changed since the last refresh' if preview.get('changesOnly') else ''} and {len(preview.get('dependencies',[]))} dependency records. Preserved {preserved} local sprint edits. Removed {removed} stories with confirmed basket changes from active planning; local descriptions and archived drafts were kept.", 'baskets':sorted({r['Basket'] for r in rows})}
    raise JiraError('Unknown Jira operation.')
