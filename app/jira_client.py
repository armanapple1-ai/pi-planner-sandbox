"""Jira REST v2 client with optional, narrowly scoped three-stage updates."""
import base64
import http.client
import io
import json
import random
import re
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import org_config
BASE_URL = org_config.jira_base_url()
from team_scope import DEFAULT_JQL as JQL

MAPPING_NAMES = ['Parent', 'Related Teams', 'Basket', 'Business Service', 'Dev Time', 'Dev Stage']
# Optional Jira fields shown as story columns, read-only. Found in Jira by name whatever the case and
# punctuation ("UI/UX Requirement"), or chosen in Settings like the fields above.
DISPLAY_FIELDS = ['UI UX Requirement', 'UI UX Time', 'Analysis Level', 'Root Cause Description', 'Test Time', 'Analysis Time', 'UX Stage']
PARENT_LINKS = '__parent_links__'
# Issue types a Story's parent may be: its Change, or an Epic (Stories can be moved under either in the Mover tab).
PARENT_TYPES = ('change', 'epic')
# JiraError code for a Story linked under more than one parent. Refresh all teams skips such Stories with a warning.
MULTIPLE_PARENTS = 'MULTIPLE_PARENTS'
from team_scope import TEAMS, TEAM_NAMES
TEAM_MAP = {alias.casefold():team for team in TEAMS for alias in (team,TEAM_NAMES[team])}

class ReadWarnings(list):
    """Warnings can describe readable context without implying an interrupted Jira read."""
    def __init__(self, values=()):
        super().__init__(values)
        self.complete = getattr(values, 'complete', True)

    def extend(self, values):
        self.complete = self.complete and getattr(values, 'complete', True)
        super().extend(values)

    def incomplete(self, message):
        self.complete = False
        self.append(message)


class JiraError(ValueError):
    def __init__(self, message, code='JIRA_API_ERROR', status=400, retryable=False, details=None, retry_after=None, upstream=None):
        super().__init__(message)
        self.code=code;self.status=status;self.retryable=retryable
        # Jira's own reasons for a rejected create/link: {'errors':{field:text}, 'errorMessages':[text]}.
        self.details=details or {}
        # Seconds to wait before trying again, and Jira's own HTTP status (0: Jira was not reached).
        self.retry_after=retry_after if retry_after is not None else self.details.get('retryAfter');self.upstream=upstream

    def payload(self):
        return {'success':False,'error':str(self),'code':self.code,
                **({'retryAfter':self.retry_after} if self.retry_after else {}),
                **({'connected':False} if self.code=='JIRA_AUTH_REQUIRED' else {})}

class JiraAuthError(JiraError):
    def __init__(self, message='Jira connection is missing or authentication is no longer valid. Please reconnect to Jira.'):
        super().__init__(message,code='JIRA_AUTH_REQUIRED',status=401)


# Batch issue creator: the only issues the planner may create, as (project key, issue type).
CREATABLE = org_config.creatable_types()
ISSUE_KEY_RE = r'[A-Za-z][A-Za-z0-9_]*-\d+'

def allowed_create(payload):
    """POST /issue: one Change or Story listed in CREATABLE, with only the fields the batch creator fills."""
    if not isinstance(payload,dict) or set(payload)!={'fields'} or not isinstance(payload['fields'],dict): return False
    fields=payload['fields']
    project=fields.get('project'); kind=fields.get('issuetype')
    if not (isinstance(project,dict) and set(project)=={'key'} and isinstance(kind,dict) and set(kind)=={'name'}): return False
    if (project['key'],kind['name']) not in CREATABLE: return False
    return len(fields)<=12 and all(f in ('project','issuetype','summary','description','assignee','reporter') or re.fullmatch(r'customfield_\d+',f) for f in fields)

def allowed_link(payload):
    """POST /issueLink: one link of a named type between two issue keys, nothing else."""
    if not isinstance(payload,dict) or set(payload)!={'type','inwardIssue','outwardIssue'}: return False
    kind=payload['type']
    if not (isinstance(kind,dict) and set(kind)=={'name'} and isinstance(kind['name'],str) and 0<len(kind['name'])<=255): return False
    return all(isinstance(payload[side],dict) and set(payload[side])=={'key'} and isinstance(payload[side]['key'],str)
               and re.fullmatch(ISSUE_KEY_RE,payload[side]['key']) for side in ('inwardIssue','outwardIssue'))

def rejection_details(error):
    """Jira's JSON reasons from a 400 response body, bounded; {} when absent or unreadable."""
    try:
        body=json.loads(error.read(64*1024) or b'{}')
    except (ValueError, UnicodeError, OSError, AttributeError):
        return {}
    if not isinstance(body,dict): return {}
    errors=body.get('errors') if isinstance(body.get('errors'),dict) else {}
    messages=body.get('errorMessages') if isinstance(body.get('errorMessages'),list) else []
    return {'errors':{str(k)[:100]:str(v)[:500] for k,v in list(errors.items())[:20]},
            'errorMessages':[str(m)[:500] for m in messages[:10]]}

def call_kind(path, method):
    """Performance tab label for one Jira call: the kind of operation, never keys, users or JQL."""
    if path=='/search': return 'search'
    if path.startswith('/issue/createmeta'): return 'createmeta'
    if path.startswith('/user/search'): return 'user search'
    if path=='/issue': return 'issue create'
    if path=='/issueLink': return 'issue link'
    if path.startswith('/issueLink/'): return 'issue unlink'
    if path.startswith('/issue/'): return 'issue write' if method=='PUT' else 'issue editmeta' if path.endswith('/editmeta') else 'issue read'
    return path.strip('/').split('?')[0] if path in ('/myself','/field','/issueLinkType','/status') else 'other'

def record_call(path, method, started, attempt, error=None):
    """One Jira call for the Performance tab, with Jira's own status (429 stays 429; 0: Jira not reached)."""
    from perf import record
    upstream=getattr(error,'upstream',None)
    record('jira.call',(time.monotonic()-started)*1000,op=call_kind(path,method),ok=error is None,retry=attempt,
           status=(upstream if upstream is not None else getattr(error,'status',500)) if error else 200,
           code=getattr(error,'code',None))

def retry_after_seconds(header):
    """Jira's Retry-After (seconds or an HTTP date) within the governor's bounds; its default when absent or unreadable."""
    from jira_governor import GOVERNOR
    from email.utils import parsedate_to_datetime
    from datetime import datetime, timezone
    limits=GOVERNOR.settings
    seconds=None
    text=str(header or '').strip()
    if re.fullmatch(r'\d{1,7}',text): seconds=int(text)
    elif text:
        try: seconds=int((parsedate_to_datetime(text)-datetime.now(timezone.utc)).total_seconds()+0.999)
        except (TypeError, ValueError, OverflowError): seconds=None
    if seconds is None or seconds<=0: seconds=limits['defaultRetryAfterSeconds']
    return int(max(1,min(seconds,limits['maxRetryAfterSeconds'])))

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Credentials are never forwarded to another location, including SSO.
        return None


# Jira connection reuse. urllib opens a new TCP+TLS connection for every call; a refresh makes dozens of
# calls in a row. A connection idle longer than KEEP_ALIVE_IDLE_SECONDS is closed rather than reused, well
# inside the usual Jira/proxy keep-alive timeouts, so a reused connection has rarely gone stale.
KEEP_ALIVE_IDLE_SECONDS = 15
KEEP_ALIVE_IDLE_MAX = 4
STALE_ERRORS = (http.client.RemoteDisconnected, ConnectionResetError, ConnectionAbortedError, BrokenPipeError, ssl.SSLEOFError)


class KeptResponse:
    """An answer read from a kept-alive connection; the connection is reused only when fully read."""
    def __init__(self, opener, connection, response, generation):
        self.opener, self.connection, self.response, self.generation = opener, connection, response, generation
        self.status, self.reason, self.headers = response.status, response.reason, response.msg
        self.done = False

    def read(self, limit=None):
        return self.response.read(limit) if limit is not None else self.response.read()

    def close(self):
        if self.done: return
        self.done = True
        if self.response.isclosed(): self.opener.give_back(self.connection, self.generation)
        else:
            self.response.close(); self.connection.close()

    def __enter__(self): return self
    def __exit__(self, *exc): self.close(); return False


class KeepAliveOpener:
    """Opens Jira requests like the urllib opener it replaces (same `open`, HTTPError for every non-2xx
    answer, redirects never followed), over a small per-client pool of kept-alive connections.
    Writes always use a new connection and are never sent twice; a read that finds its reused connection
    closed by Jira is sent once more on a new connection."""
    def __init__(self, host, context, connect=None, max_idle=KEEP_ALIVE_IDLE_MAX):
        self.connect = connect or (lambda timeout: http.client.HTTPSConnection(host, timeout=timeout, context=context))
        self.max_idle = max_idle
        self.lock = threading.Lock(); self.idle = []; self.generation = 0

    def take(self, timeout, reuse):
        now = time.monotonic(); found = None; stale = []
        with self.lock:
            generation = self.generation
            while reuse and self.idle and found is None:
                connection, used = self.idle.pop()
                if now - used <= KEEP_ALIVE_IDLE_SECONDS: found = connection
                else: stale.append(connection)
        for connection in stale: connection.close()
        if found is None: return False, self.connect(timeout), generation
        found.timeout = timeout
        if found.sock is not None: found.sock.settimeout(timeout)
        return True, found, generation

    def give_back(self, connection, generation):
        with self.lock:
            if generation == self.generation:
                self.idle.append((connection, time.monotonic()))
                extra = self.idle[:-self.max_idle] if len(self.idle) > self.max_idle else []
                del self.idle[:len(extra)]
            else: extra = [(connection, 0)]
        for old, _ in extra: old.close()

    def close(self):
        with self.lock:
            idle, self.idle = self.idle, []; self.generation += 1
        for connection, _ in idle: connection.close()

    def open(self, request, timeout=None):
        method = request.get_method()
        safe = method == 'GET' or (method == 'POST' and request.selector.split('?', 1)[0].endswith('/search'))
        headers = dict(request.header_items())
        headers.setdefault('User-agent', 'Python-urllib/%d.%d' % sys.version_info[:2])
        reused, connection, generation = self.take(timeout, reuse=safe)
        try:
            try:
                connection.request(method, request.selector, body=request.data, headers=headers)
                response = connection.getresponse()
            except STALE_ERRORS:
                connection.close()
                if not reused: raise
                connection = self.connect(timeout)
                connection.request(method, request.selector, body=request.data, headers=headers)
                response = connection.getresponse()
        except OSError:
            connection.close(); raise
        except http.client.HTTPException as error:
            connection.close(); raise urllib.error.URLError(error) from None
        answer = KeptResponse(self, connection, response, generation)
        if 200 <= response.status < 300: return answer
        try: body = answer.read(64 * 1024 + 1)
        except (OSError, http.client.HTTPException): body = b''
        answer.close()
        raise urllib.error.HTTPError(request.full_url, response.status, response.reason, response.msg, io.BytesIO(body))


def jira_opener():
    """Kept-alive connections, unless a proxy applies to Jira: then the proxy-aware urllib opener as before."""
    plain = lambda: urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    host = urllib.parse.urlsplit(BASE_URL).hostname
    try:
        if urllib.request.getproxies().get('https') and not urllib.request.proxy_bypass(host): return plain()
    except Exception:
        return plain()
    return KeepAliveOpener(host, ssl.create_default_context())

class Client:
    def __init__(self, username, password):
        if not isinstance(username, str) or not username.strip() or ':' in username:
            raise JiraError('Enter your Jira username (not your display name).')
        if not isinstance(password, str) or not password:
            raise JiraError('Enter your Jira password.')
        self.invalid=False
        # The Jira person a 429 cooldown applies to (jira_governor).
        self.person=username.strip().casefold()
        # Set by the session: checked before every Jira write, so a person whose Publish permission or
        # session was taken away mid-task stops before the next write.
        self.before_write=None
        self.authorization = 'Basic ' + base64.b64encode((username.strip()+':'+password).encode('utf-8')).decode('ascii')
        self.opener = jira_opener()

    def close(self):
        """Close kept-alive Jira connections (the session ended)."""
        close = getattr(getattr(self, 'opener', None), 'close', None)
        if callable(close): close()

    def request(self, path, payload=None, method=None):
        if getattr(self,'invalid',False): raise JiraAuthError()
        verb=method or ('GET' if payload is None else 'POST')
        safe_read=verb=='GET' or (verb=='POST' and path=='/search')
        from jira_governor import GOVERNOR
        for attempt in range(2):
            if not safe_read and getattr(self,'before_write',None): self.before_write()
            # Every attempt, the retry too, passes the governor (or is refused at once with the reason).
            ticket=GOVERNOR.admit(getattr(self,'person',''),write=not safe_read)
            started=time.monotonic();error=None
            try:
                result=self._request_once(path,payload,method)
            except JiraError as failure:
                error=failure
            finally:
                GOVERNOR.release(ticket,error)
            record_call(path,verb,started,attempt,error)
            if error is None: return result
            if error.code=='JIRA_AUTH_REQUIRED':
                self.invalid=True;self.authorization=''
                print('Jira authentication invalid',flush=True)
            if not (safe_read and error.retryable and attempt==0): raise error
            # Spread retries out so many clients failing together don't come back together.
            delay=random.uniform(0.5,1.5)
            print(f'Transient Jira read retry (1 of 1) in {delay:.1f}s',flush=True)
            time.sleep(delay)
            if getattr(self,'invalid',False): raise JiraAuthError()

    def _request_once(self, path, payload=None, method=None):
        method=method or ('GET' if payload is None else 'POST')
        # /status: every workflow status, for the Assignee Performance Report.
        standard=path in ['/myself','/field','/issueLinkType','/status'] and method=='GET'
        search=path=='/search' and method=='POST'
        # Reads: one issue's fields or edit screen, or a page of its worklogs (Assignee Performance Report).
        issue_read=bool(re.fullmatch(r'/issue/[A-Za-z][A-Za-z0-9_]*-\d+(?:/editmeta|\?fields=[a-zA-Z0-9_,]+|/worklog\?startAt=\d{1,6}&maxResults=\d{1,4})',path)) and method=='GET'
        user_search=bool(re.fullmatch(r'/user/search\?username=[^&#]{1,200}&maxResults=\d{1,2}',path)) and method=='GET'
        # Trending JQL box: Jira's own field list and value suggestions while typing JQL.
        jql_hints=method=='GET' and (path=='/jql/autocompletedata' or bool(re.fullmatch(r'/jql/autocompletedata/suggestions\?fieldName=[^&#]{1,1800}&fieldValue=[^&#]{0,1800}',path)))
        # Writes: one Story's editable fields only (stages, planning fields, summary, description, assignee, priority, labels).
        field_write=bool(re.fullmatch(r'/issue/[A-Za-z][A-Za-z0-9_]*-\d+',path)) and method=='PUT'
        if field_write:
            fields=(payload or {}).get('fields',{})
            field_write=(set(payload or {})=={'fields'} and isinstance(fields,dict) and 1<=len(fields)<=12
                         and all(f in ('summary','description','assignee','priority','labels') or re.fullmatch(r'customfield_\d+',f) for f in fields))
        # Batch issue creator: read create screens, create a Change / Story in CREATABLE, link two issues.
        projects='|'.join(sorted({p for p,_ in CREATABLE}))
        create_meta=method=='GET' and bool(
            re.fullmatch(rf'/issue/createmeta/(?:{projects})/issuetypes(?:/\d+)?\?startAt=\d{{1,4}}&maxResults=\d{{1,3}}',path)
            or re.fullmatch(rf'/issue/createmeta\?projectKeys=(?:{projects})&issuetypeNames=(?:Change|Story)&expand=projects\.issuetypes\.fields',path))
        create=path=='/issue' and method=='POST' and allowed_create(payload)
        link=path=='/issueLink' and method=='POST' and allowed_link(payload)
        # Mover: delete one issue link by id (the old Parent-Child link of a Story moved to another Change).
        unlink=bool(re.fullmatch(r'/issueLink/\d{1,18}',path)) and method=='DELETE' and payload is None
        # Capacity calculator: discover workflow actions and submit one action id only.
        transition_path=bool(re.fullmatch(r'/issue/[A-Za-z][A-Za-z0-9_]*-\d+/transitions',path))
        transition_read=transition_path and method=='GET' and payload is None
        transition_write=(transition_path and method=='POST' and isinstance(payload,dict) and set(payload)=={'transition'}
                          and isinstance(payload['transition'],dict) and set(payload['transition'])=={'id'}
                          and bool(re.fullmatch(r'\d{1,18}',str(payload['transition']['id']))))
        # Team sprints (team_sprints.py): one Jira Software board, or a page of its sprints. Read-only.
        agile_read=method=='GET' and payload is None and bool(re.fullmatch(r'/agile/board/\d{1,18}(?:/sprint\?startAt=\d{1,6}&maxResults=\d{1,3})?',path))
        if not (standard or search or issue_read or user_search or jql_hints or field_write or create_meta or create or link or unlink or transition_read or transition_write or agile_read):
            raise JiraError('Unsupported Jira operation.')
        req = urllib.request.Request(BASE_URL+('/rest/agile/1.0'+path[len('/agile'):] if agile_read else '/rest/api/2'+path),
            data=None if payload is None else json.dumps(payload).encode(),
            headers={'Authorization':self.authorization,'Accept':'application/json','Content-Type':'application/json'},
            method=method)
        from jira_governor import GOVERNOR
        try:
            with self.opener.open(req, timeout=45) as response:
                GOVERNOR.note_rate_limit(getattr(response,'headers',None))
                if response.status==204: return {}
                raw = response.read(12*1024*1024+1)
                if len(raw)>12*1024*1024:
                    raise JiraError('Jira response is too large. Narrow your JQL filter.',code='JIRA_TOO_LARGE')
                if link and not raw.strip(): return {}  # POST /issueLink answers 201 with no body
                try: return json.loads(raw)
                except (ValueError, UnicodeError):
                    raise JiraError('Jira returned a login page or non-JSON response. Username/password API authentication may be disabled.')
        except urllib.error.HTTPError as e:
            details=rejection_details(e) if (e.code==400 and (create or link or field_write)) or e.code==500 else {}
            retry_after=e.headers.get('Retry-After') if e.headers else None
            GOVERNOR.note_rate_limit(e.headers)
            e.close()
            if e.code==429:
                # Jira's rate limit: keep its status and Retry-After; the governor pauses this person (or everyone).
                seconds=retry_after_seconds(retry_after)
                raise JiraError(f'Jira asked the planner to slow down (rate limit). Nothing more was sent; try again in {seconds} s.',
                                code='JIRA_RATE_LIMITED',status=429,retry_after=seconds,upstream=429) from None
            if e.code==400 and details:
                if create or link:
                    raise JiraError('Jira rejected the request.',details=details,upstream=400) from None
                parts=[f'{k}: {v}' for k,v in (details.get('errors') or {}).items()]+list(details.get('errorMessages') or [])
                if parts:
                    raise JiraError('Jira rejected the field update: '+'; '.join(parts),details=details,upstream=400) from None
            if e.headers and e.headers.get('X-Seraph-LoginReason') == 'AUTHENTICATION_DENIED':
                error=JiraAuthError('Jira denied authentication. Sign in through the Jira website to resolve account restrictions, then reconnect to Jira.')
                error.upstream=e.code;raise error from None
            if e.code==401:
                error=JiraAuthError();error.upstream=401;raise error from None
            if e.code==500:
                parts=[f'{k}: {v}' for k,v in (details.get('errors') or {}).items()]+list(details.get('errorMessages') or [])
                msg=('Jira returned an internal server error (HTTP 500): '+'; '.join(parts)) if parts else 'Jira returned an internal server error (HTTP 500) while processing this request.'
                raise JiraError(msg,code='JIRA_UNAVAILABLE',status=503,retryable=True,details=details,upstream=500) from None
            if e.code in (502,503,504):
                raise JiraError('Jira is temporarily unavailable. Check the network/VPN or Jira server and try again.',code='JIRA_UNAVAILABLE',status=503,retryable=True,upstream=e.code) from None
            errors={400:'Jira rejected the query or field values. Check the mapping, allowed stage options, and edit permissions.',
                401:'Jira rejected the username/password, or Basic authentication is disabled. Check your username and ask your Jira administrator if Basic authentication is allowed.',
                403:'Jira denied access. Check your account permissions or authentication policy.',
                404:'The requested Jira REST endpoint was not found.',
                409:'Jira reported a conflicting update. Reload the Story before changing its stages.'}
            if 300<=e.code<400:
                raise JiraError('Jira redirected the API request, possibly to SSO. Redirects are not followed with your password. Ask your Jira administrator about Basic authentication.',upstream=e.code) from None
            raise JiraError(errors.get(e.code, f'Jira returned HTTP {e.code}. No local stories were changed.'),code='JIRA_NOT_FOUND' if e.code==404 else 'JIRA_API_ERROR',status=e.code,upstream=e.code) from None
        except (urllib.error.URLError, ssl.SSLError, socket.timeout, TimeoutError, OSError) as e:
            reason = getattr(e,'reason',e)
            if isinstance(reason, ssl.SSLCertVerificationError) or 'CERTIFICATE_VERIFY_FAILED' in str(reason):
                raise JiraError('Jira certificate verification failed. Ask IT to install the company CA certificate for Python. Certificate verification stays enabled.',code='JIRA_TLS_ERROR',status=502,upstream=0) from None
            raise JiraError('Unable to reach Jira. Check the network/VPN/Jira server connection.',code='JIRA_UNAVAILABLE',status=503,retryable=True,upstream=0) from None

    def discover(self):
        user = self.request('/myself')
        if not isinstance(user,dict) or not user.get('name') or user.get('active') is False:
            raise JiraAuthError('Jira did not confirm an active authenticated account. Please reconnect to Jira.')
        fields = self.request('/field')
        if not isinstance(fields,list): raise JiraError('Jira returned an invalid field list.')
        fields = [{'id':str(f['id']), 'name':str(f['name']),
                   **({'schema':dict(f['schema'])} if isinstance(f.get('schema'),dict) else {})}
                  for f in fields if 'id' in f and 'name' in f]
        if not any(f['id']=='parent' for f in fields): fields.append({'id':'parent','name':'Parent'})
        # Exact ids from the hardcoded field list when Jira still has them; otherwise found here by name.
        from jira_catalog import resolve
        mapping={}
        for name in MAPPING_NAMES:
            mapping[name]=resolve(fields,name,lambda found,name=name: found.casefold()==name.casefold())
        plain=lambda name: re.sub(r'[^a-z0-9]+','',name.casefold())
        for name in DISPLAY_FIELDS:
            mapping[name]=resolve(fields,name,lambda found,name=name: plain(found)==plain(name))
        links=self.request('/issueLinkType').get('issueLinkTypes',[])
        fields.append({'id':PARENT_LINKS,'name':'Parent-Child link → parent Change'})
        if any(str(t.get('id'))=='10600' or str(t.get('name','')).casefold()=='parent-child' for t in links):
            mapping['Parent']=PARENT_LINKS
        stage_aliases={'Analysis Stage':['analysis stage','analyses stage'],'UX Stage':['ux stage'],'Dev Stage':['dev stage'],'Test Stage':['test stage']}
        write_mapping={}
        for label,aliases in stage_aliases.items():
            write_mapping[label]=resolve(fields,label,lambda found,aliases=aliases: found.strip().casefold() in aliases)
        return {'username':user['name'], 'displayName':user.get('displayName',user['name']), 'fields':fields,'mapping':mapping,'writeMapping':write_mapping,
            'linkTypes':[{'id':str(t['id']), 'name':t.get('name',''), 'inward':t.get('inward',''), 'outward':t.get('outward','')} for t in links]}

    def search(self, jql, fields, validate=True):
        if not isinstance(jql,str) or not jql.strip(): raise JiraError('Enter a JQL filter.')
        return self.search_all('('+jql+') AND issuetype = Story', fields, validate=validate)

    def search_all(self, jql, fields, page_size=1000, expand=(), validate=True):
        """validate=False: Jira leaves out issue keys it doesn't know or this account can't see (deleted,
        moved, hidden) instead of refusing the whole query. Only for `key in (...)` reads."""
        if not isinstance(jql,str) or not jql.strip() or len(jql)>8000:
            raise JiraError('Enter a JQL filter up to 8,000 characters.')
        if re.search(r'\border\s+by\b',jql,re.I):
            raise JiraError('Remove ORDER BY from the filter. Import applies its own stable issue-key ordering.')
        query='('+jql+') ORDER BY key ASC'
        start=0; result=[]; seen=set(); deadline=time.monotonic()+240; expected=None
        while True:
            if time.monotonic()>deadline: raise JiraError('Jira search took too long. Narrow the filter and retry.')
            page=self.request('/search', {'jql':query,'startAt':start,'maxResults':page_size,'fields':sorted(set(fields)),
                                          **({'expand':list(expand)} if expand else {}),**({} if validate else {'validateQuery':False})})
            issues=page.get('issues'); total=page.get('total')
            if not isinstance(issues,list) or type(total) is not int or total<0 or page.get('startAt',start)!=start:
                raise JiraError('Invalid Jira search response.')
            if total>10000: raise JiraError('More than 10,000 issues match. Narrow your JQL filter.')
            if expected is not None and expected!=total: raise JiraError('Jira results changed during pagination. Retry the preview.')
            expected=total
            if not issues and start<total: raise JiraError('Jira returned an incomplete result. Retry the preview.')
            for issue in issues:
                key=issue.get('key')
                if not isinstance(key,str) or not key or not isinstance(issue.get('fields'),dict): raise JiraError('Invalid Jira issue response.')
                if key in seen: raise JiraError('Jira results changed during pagination. Retry the preview.')
                seen.add(key);result.append(issue)
            start+=len(issues)
            if start>total: raise JiraError('Jira returned inconsistent pagination totals.')
            if start==total: return result


KEY_BATCH_SIZE = 100
KEY_QUERY_LIMIT = 6000
# Keys per by-key read (bulk_issues, dependencies, bugs, reopen counts): one 1000-issue page always holds the answer.
READ_BATCH_SIZE = 600

def key_batches(keys, size=KEY_BATCH_SIZE, query_limit=KEY_QUERY_LIMIT):
    """Bound both issue count and JQL length; queries use POST, never a long URL."""
    batch=[]; length=10
    for key in sorted(set(keys)):
        if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',key): raise JiraError('Invalid Jira issue key.')
        if len(key)+14>query_limit: raise JiraError('Jira issue key exceeds query limit.')
        if batch and (len(batch)>=size or length+len(key)+4>query_limit):
            yield batch;batch=[];length=10
        batch.append(key);length+=len(key)+4
    if batch: yield batch


class RefreshClient:
    """Operation-local field-aware cache, including confirmed search omissions."""
    def __init__(self, client):
        self.client=client;self.issues={};self.coverage={};self.missing=set()
        # Fields served from the person's saved copies (found unchanged), not read from Jira in this operation.
        self.unconfirmed={}

    def remember(self, issues):
        for issue in issues:
            key=issue['key']; fields=issue['fields']
            self.issues.setdefault(key, {'key':key,'fields':{}})['fields'].update(fields)
            self.coverage.setdefault(key,set()).update(fields)
            self.missing.discard(key)
        return issues

    def search(self, jql, fields, **options):
        return self.remember(self.client.search(jql,fields,**options))

    def search_all(self, jql, fields, **options):
        return self.remember(self.client.search_all(jql,fields,**options))

    def by_keys(self, keys, fields, fresh=False):
        """fresh: read from Jira even what this operation served from saved copies (values Jira may change
        without updating the issue, such as ranks)."""
        keys=set(keys); required=set(fields)
        needs={k:(required-self.coverage.get(k,set()))|(required&self.unconfirmed.get(k,set()) if fresh else set())
               for k in keys if k not in self.missing}
        needs={k:v for k,v in needs.items() if v}
        if needs:
            from jira_cache import read_keys
            # One search per few hundred keys; saved copies are re-read only where Jira updated them (jira_cache).
            returned,served,missing=read_keys(self.client,needs,required,fresh,time.monotonic()+240)
            for issue in served:
                # A saved copy adds only the fields this operation has not read yet, and they stay unconfirmed.
                have=self.coverage.get(issue['key'],set())
                added={f:v for f,v in issue['fields'].items() if f not in have}
                self.remember([{'key':issue['key'],'fields':added}])
                self.unconfirmed.setdefault(issue['key'],set()).update(added)
            self.remember(returned)
            for issue in returned:
                if issue['key'] in self.unconfirmed: self.unconfirmed[issue['key']]-=set(issue['fields'])
            self.missing|=missing
        return {k:self.issues[k] for k in keys if k in self.issues and k not in self.missing}


def bulk_issues(client, keys, fields, fresh=False):
    """fresh: read every key from Jira, never from the person's saved copies (values Jira changes without
    updating the issue, such as ranks)."""
    return (client if isinstance(client,RefreshClient) else RefreshClient(client)).by_keys(keys,fields,fresh=fresh)


REOPEN_STATUS = 'Reopen'
REOPEN_NAME = re.compile(r're[\s_-]*open(ed)?', re.I)

STATUS_LIST_SECONDS = 3600

def status_list(client):
    """Jira's statuses (GET /status). A good answer is kept on the session's Jira client for an hour, so the
    Report and Bug mode don't read it again on every load; a failed read is never kept."""
    source=client if callable(getattr(client,'request',None)) else getattr(client,'client',None)
    if not callable(getattr(source,'request',None)): raise JiraError('Jira’s status list cannot be read here.')
    kept=getattr(source,'_status_list',None)
    if kept and time.monotonic()-kept[0]<STATUS_LIST_SECONDS: return kept[1]
    found=source.request('/status')
    if isinstance(found,list):
        try: source._status_list=(time.monotonic(),found)
        except AttributeError: pass
    return found

def reopen_statuses(client):
    """Jira's status names that mean reopened ("Reopen", "Reopened", "Re-open"...), from GET /status, once per client.
    Workflows differ (Stories often use Reopen, Bugs Reopened), so every such status counts.
    Falls back to "Reopen" when the list cannot be read or names none; the fallback is not kept, so the
    next count asks again."""
    cached=getattr(client,'_reopen_statuses',None)
    if cached is not None: return cached
    names=[REOPEN_STATUS]
    try:
        found=status_list(client)
    except JiraError as error:
        if error.code=='JIRA_AUTH_REQUIRED': raise
        return names
    if isinstance(found,list):
        names=sorted({str(s.get('name') or '').strip() for s in found
                      if isinstance(s,dict) and REOPEN_NAME.fullmatch(str(s.get('name') or '').strip())},key=str.casefold) or names
        try: client._reopen_statuses=names
        except AttributeError: pass
    return names

def reopen_count(issue, names=(REOPEN_STATUS,)):
    """How many times the issue's status changed to a reopen status (`names`), from its expanded changelog."""
    wanted={str(n).strip().casefold() for n in names}
    histories=(issue.get('changelog') or {}).get('histories') or []
    return sum(item.get('field')=='status' and str(item.get('toString') or '').strip().casefold() in wanted
               for history in histories for item in history.get('items') or [])

def fetch_reopen_counts(client, jql, validate=True):
    """({issue key: reopen count}, warnings) for the issues in this filter that were ever reopened.

    Changelogs are large, so only reopened issues are read, 50 per page. validate=False for `key in (...)`
    filters: a deleted or hidden key is left out instead of failing every count."""
    names=reopen_statuses(client)
    # With only the fallback name (Jira's status list could not be read), Jira is left to refuse a status it
    # doesn't have, so the failure is reported instead of counting zero.
    validate=validate or getattr(client,'_reopen_statuses',None) is None
    changed=' OR '.join('status CHANGED TO '+json.dumps(n) for n in names)
    issues=client.search_all('('+jql+') AND '+(changed if len(names)==1 else '('+changed+')'),
                             ['status'],page_size=50,expand=['changelog'],**({} if validate else {'validate':False}))
    counts={};warnings=[]
    for issue in issues:
        counts[issue['key']]=reopen_count(issue,names)
        log=issue.get('changelog') or {}
        if type(log.get('total')) is int and log['total']>len(log.get('histories') or []):
            warnings.append(f"{issue['key']}: Jira returned only part of its history; the reopen count may be too low.")
    return counts,warnings

def fetch_reopen_counts_by_key(client, keys):
    """fetch_reopen_counts for known issue keys, asked in bounded key batches."""
    counts={};warnings=[]
    for batch in key_batches(keys,size=READ_BATCH_SIZE):
        found,notes=fetch_reopen_counts(client,'key in ('+', '.join(json.dumps(k) for k in batch)+')',validate=False)
        counts.update(found);warnings.extend(notes)
    return counts,warnings


def values(value):
    """Handle Jira option fields and common Assets object representations."""
    if value is None: return []
    if isinstance(value,list): return [s for v in value for s in values(v)]
    if isinstance(value,dict):
        if not value: return []
        for k in ['value','name','label','displayValue','objectKey','key']:
            if k in value: return values(value[k])
        raise JiraError('A mapped Jira field has an unsupported object format. Check the mapping with your Jira administrator.')
    return [str(value).strip()]

def display_text(value):
    """A display-only field as text. A value in a format values() cannot read is left blank:
    an optional column must not stop the Story from importing."""
    try: found=[x for x in values(value) if x]
    except JiraError: return ''
    return '; '.join(re.sub(r'^(-?\d+)\.0$',r'\1',x) for x in found)  # Jira sends whole numbers as 8.0

def one(value, label, required=False):
    found=[x for x in values(value) if x]
    if len(found)>1: raise JiraError(f'{label} has multiple values; a single value is required.')
    if required and not found: raise JiraError(f'{label} is missing.')
    return found[0] if found else ''


def is_parent_child(link):
    kind=link.get('type') or {}
    return str(kind.get('id',''))=='10600' or str(kind.get('name','')).casefold()=='parent-child'

def default_link_rule(kind):
    outward=str(kind.get('outward','')).strip().casefold()
    if str(kind.get('id',''))=='10600' or str(kind.get('name','')).casefold()=='parent-child': return 'IGNORE'
    if 'finished by' in outward or 'finished by' in str(kind.get('inward','')).casefold(): return 'SAME_STAGE'
    if outward in ['predecessor','depends on']: return 'PREDECESSOR'
    if outward in ['successor','blocks']: return 'SUCCESSOR'
    return 'RELATES'

def resolve_parent(fields, mapped_field):
    if not mapped_field: return '', '', ''
    candidates={}
    for link in fields.get('issuelinks') or []:
        if not is_parent_child(link): continue
        kind=link.get('type') or {}
        for direction in ['outward','inward']:
            linked=link.get(direction+'Issue')
            if not linked or str(kind.get(direction,'')).strip().casefold()!='parent': continue
            details=linked.get('fields') or {}
            issue_type=details.get('issuetype') or {}
            if str(issue_type.get('name','')).casefold() not in PARENT_TYPES:
                raise JiraError('Parent-Child parent link does not identify an issue of type Change or Epic.')
            key=linked.get('key','')
            if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',key):
                raise JiraError('Parent-Child link contains an invalid parent issue key.')
            candidates[key]=details.get('summary','')
    if len(candidates)>1:
        raise JiraError('Multiple parent Changes found: '+', '.join(sorted(candidates))+'. Resolve the ambiguous hierarchy in Jira.',
                        code=MULTIPLE_PARENTS)
    if mapped_field==PARENT_LINKS:
        if not candidates: return '', '', ''
        key=next(iter(candidates));return key,candidates[key],'Parent-Child issue link'
    raw=fields.get(mapped_field)
    summary=''
    if isinstance(raw,dict) and raw.get('key'):
        details=raw.get('fields') or {}; issue_type=details.get('issuetype') or {}
        if issue_type.get('name') and str(issue_type['name']).casefold() not in PARENT_TYPES:
            raise JiraError('The mapped parent issue is not type Change or Epic.')
        summary=details.get('summary','');raw=raw['key']
    direct=one(raw,'Parent')
    if direct:
        if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',direct): raise JiraError('Parent must contain a Jira issue key.')
        if candidates and direct not in candidates: raise JiraError('Mapped Parent and Parent-Child link disagree. Review the parent mapping.')
        return direct,summary or candidates.get(direct,''),'Mapped parent field'
    if candidates:
        key=next(iter(candidates));return key,candidates[key],'Parent-Child issue link'
    return '', '', ''

def normalize(issue, mapping, link_rules, validate, selected_team=None):
    f=issue.get('fields',{}); issue_key=issue.get('key','')
    if (f.get('issuetype') or {}).get('name','').casefold() not in ['', 'story']:
        raise JiraError('Issue type is not Story.')
    parent,parent_summary,parent_source=resolve_parent(f,mapping.get('Parent',''))
    raw_related=list(dict.fromkeys(x for x in values(f.get(mapping.get('Related Teams',''))) if x))
    teams=set(TEAM_MAP[x.casefold()] for x in raw_related if x.casefold() in TEAM_MAP)
    all_teams=sorted(teams)  # every planner team that shares the Story (shown in each team's list)
    if selected_team is not None:
        if selected_team not in teams:
            raise JiraError('Related Teams does not include the selected team.')
        # A Story may list analysis/test teams alongside its development team.
        # Plan it under the explicitly selected exact team, without changing Jira.
        teams={selected_team}
    elif len(teams)>1: raise JiraError('Related Teams identifies multiple allowed owners; select a team when importing.')
    if not teams and raw_related: raise JiraError('Related Teams has an unrecognized nonempty team value.')
    basket_text=one(f.get(mapping.get('Basket','')),'Basket')
    basket_match=re.fullmatch(r'(\d+)(?:\s*\([^)]*\))?',basket_text)
    if basket_text and not basket_match: raise JiraError('Basket must contain a number or number (CMDB-key). Check the Basket mapping.')
    basket=basket_match[1] if basket_match else ''
    stage=one(f.get(mapping.get('Dev Stage','')),'Dev Stage')
    if basket and stage and not stage.startswith(basket+'-'): raise JiraError(f'Dev Stage {stage} belongs to a different Basket. This story is in basket {basket}.')
    effort=one(f.get(mapping.get('Dev Time','')),'Dev Time')
    row={'Issue Key':issue_key,'Issue Type':(f.get('issuetype') or {}).get('name') or 'Story','Summary':f.get('summary',''), 'Change':parent,'Change Summary':parent_summary,'Parent Source':parent_source,'Team':next(iter(teams),''),
        'Basket':basket,'Basket Label':basket_text,'Business Service':'; '.join(values(f.get(mapping.get('Business Service','')))),
        'Dev Time':effort,'Dev Stage':stage,'Status':(f.get('status') or {}).get('name',''),
        'Assignee':(f.get('assignee') or {}).get('displayName',''),'Assignee ID':(f.get('assignee') or {}).get('key') or (f.get('assignee') or {}).get('accountId') or (f.get('assignee') or {}).get('name',''),'Labels':f.get('labels') or [],'Priority':(f.get('priority') or {}).get('name',''),
        'Analysis Stage':one(f.get(mapping.get('Analysis Stage','')),'Analysis Stage'),
        'Test Stage':one(f.get(mapping.get('Test Stage','')),'Test Stage'),'Predecessor':'','Successor':'','Relates':'','Source':'Jira',
        **{name:display_text(f.get(mapping.get(name,''))) for name in DISPLAY_FIELDS}}
    row.update(link_relations(f,link_rules))
    if len(all_teams)>1: row['Teams']=all_teams
    if raw_related: row['Related Teams']=raw_related
    return validate(row)

def link_relations(fields, link_rules):
    """Predecessor / Successor / Relates / Finish Together keys from an issue's links, by the configured link rules."""
    relationships={'Predecessor':set(),'Successor':set(),'Relates':set(),'Finish Together':set()}
    named={}  # Relates key -> Jira's own link wording, e.g. 'relates to', 'is blocked by' (display only)
    for link in fields.get('issuelinks') or []:
        if is_parent_child(link): continue
        kind=str((link.get('type') or {}).get('id',''))
        direction='outward' if link.get('outwardIssue') else 'inward'
        linked=(link.get(direction+'Issue') or {}).get('key')
        if not linked: continue
        rule=link_rules.get(kind,default_link_rule(link.get('type') or {}))
        if rule=='IGNORE': continue
        relation='Finish Together' if rule=='SAME_STAGE' else 'Relates'
        if rule in ['SUCCESSOR','PREDECESSOR']:
            relation=('Successor' if rule=='SUCCESSOR' else 'Predecessor') if direction=='outward' else ('Predecessor' if rule=='SUCCESSOR' else 'Successor')
        relationships[relation].add(linked)
        if relation=='Relates':
            words=str((link.get('type') or {}).get(direction) or (link.get('type') or {}).get('name') or 'relates to').strip()
            named.setdefault(linked,set()).add(words.replace(';',',').replace('=','-'))
    found={field:'; '.join(sorted(items)) for field,items in relationships.items()}
    found['Relates Links']='; '.join(f"{key}={', '.join(sorted(words))}" for key,words in sorted(named.items()))
    return found

def dependency_snapshot(issue, mapping, rules, validate):
    """Keep a readable linked Story even if a planning field is malformed."""
    try:
        row=normalize(issue,mapping,rules,validate)
        row['Dependency Warning']=''
        return row
    except ValueError as error:
        # Each auxiliary field is read independently; no guessed estimates/ownership.
        row=normalize(issue,{},rules,validate)
        targets={'Parent':['Change','Change Summary','Parent Source'], 'Related Teams':['Team','Teams','Related Teams'],
                 'Basket':['Basket','Basket Label'], 'Business Service':['Business Service'],
                 'Dev Time':['Dev Time'], 'Dev Stage':['Dev Stage']}
        for name,fields in targets.items():
            try:
                part=normalize(issue,{name:mapping.get(name,'')},rules,validate)
                for field in fields:
                    if field in part: row[field]=part.get(field,'')
            except ValueError: pass
        if mapping.get('Related Teams') and not row.get('Related Teams'):
            try:
                raw_rt=list(dict.fromkeys(x for x in values((issue.get('fields') or {}).get(mapping['Related Teams'])) if x))
            except JiraError:
                raw_rt=[]
            if raw_rt:
                row['Related Teams']=raw_rt
                known=sorted({TEAM_MAP[x.casefold()] for x in raw_rt if x.casefold() in TEAM_MAP})
                if len(known)>1 and not row.get('Teams'): row['Teams']=known
        row['Dependency Warning']=str(error)
        return row

def issue_detail_snapshot(issue, mapping):
    """Display fields for a readable Jira issue outside Story planning."""
    fields = issue.get('fields') or {}
    status = fields.get('status') or {}
    row = {
        'Issue Key': issue['key'],
        'Issue Type': (fields.get('issuetype') or {}).get('name') or '',
        'Summary': fields.get('summary') or '',
        'Status': status.get('name') or '',
        'Status Category': (status.get('statusCategory') or {}).get('key') or '',
        'Assignee': (fields.get('assignee') or {}).get('displayName') or '',
        'Priority': (fields.get('priority') or {}).get('name') or '',
        'Labels': fields.get('labels') or [],
        'Source': 'Jira',
        'Dependency Warning': '',
    }
    for label in ('Business Service', 'Dev Stage', 'Analysis Stage', 'Test Stage'):
        row[label] = display_text(fields.get(mapping.get(label)))
    if mapping.get('Related Teams'):
        try:
            raw_rt = list(dict.fromkeys(x for x in values(fields.get(mapping['Related Teams'])) if x))
        except JiraError:
            raw_rt = []
        if raw_rt:
            row['Related Teams'] = raw_rt
    try:
        hours = float(one(fields.get(mapping.get('Dev Time')), 'Dev Time'))
    except ValueError:
        hours = None
    row['Dev Time'] = hours if hours is not None and 0 <= hours <= 1000000 else None
    return row


def linked_issue_snapshot(issue, validate):
    """A linked Bug, Task, … that Jira returned: its key, type, summary, status, assignee and priority, for display.
    It stays 'Dependency Unavailable' (no planning fields), so planning order, predecessor checks and stage
    suggestions still leave it out, and its own links are not followed."""
    f=issue.get('fields') or {}; assignee=f.get('assignee') or {}
    row=validate({'Issue Key':issue.get('key',''),'Basket':''})
    row.update({'Issue Type':str((f.get('issuetype') or {}).get('name','')),'Summary':str(f.get('summary') or ''),
                'Status':str((f.get('status') or {}).get('name','')),'Assignee':str(assignee.get('displayName') or ''),
                'Priority':str((f.get('priority') or {}).get('name','')),'Source':'Jira',
                'Dependency Warning':'','Dependency Unavailable':True})
    return row

def fetch_change_children(client, jql, primary_rows, mapping, rules, validate, fields, limit=5000):
    """Full view: every Story in the same basket filter that shares a Change with the team's Stories,
    whatever team owns it. Read-only context, stored with dependency records."""
    changes={row['Change'] for row in primary_rows if row.get('Change')}
    own={row['Issue Key'] for row in primary_rows}
    if not changes: return [],[]
    issues=client.search(jql,fields)
    result=[];warnings=ReadWarnings()
    for issue in issues:
        if issue.get('key') in own: continue
        row=dependency_snapshot(issue,mapping,rules,validate)
        if row.get('Change') not in changes: continue
        row['Context']='change-child'
        result.append(row)
        if len(result)>=limit:
            warnings.incomplete(f'Full view shows the first {limit} stories from other teams.');break
    return result,warnings

def fetch_dependencies(client, primary_rows, mapping, rules, validate, limit=10000, known=(), extra=()):
    """Fetch the reachable dependency graph, deduplicated and cycle-safe.

    These records are context only. The caller stores them apart from planned Stories.
    known: keys not to read or follow (already read, or saved and unchanged since the last refresh).
    extra: more keys to read and follow, reached through known records (saved without details).
    """
    def linked(rows):
        return {key for row in rows for name in ['Predecessor','Successor','Finish Together']
                for key in re.split(r'[;,\s]+',row.get(name,'') or '') if key}
    visited={row['Issue Key'] for row in primary_rows}|set(known)
    pending=(linked(primary_rows)|set(extra))-visited
    result={}; warnings=ReadWarnings(); deadline=time.monotonic()+240
    fields=list((set(mapping.values())-{PARENT_LINKS,'',None})|{'summary','issuetype','status','priority','issuelinks','labels','assignee'})
    def unavailable(key, reason):
        row=validate({'Issue Key':key,'Basket':''})
        row['Dependency Warning']=reason;row['Dependency Unavailable']=True
        return row
    while pending:
        valid={k for k in pending if re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',k)}
        invalid=pending-valid
        for key in invalid: warnings.append(f'{key}: invalid linked issue key; not fetched.')
        pending=valid
        if not pending: break
        if len(result)>=limit or time.monotonic()>deadline:
            warnings.incomplete(f'Dependency fetch limit reached; {len(pending)} linked keys remain without fetched details. Their links remain visible.')
            break
        batch=sorted(pending)[:min(READ_BATCH_SIZE,limit-len(result))]
        pending.difference_update(batch);visited.update(batch)
        try:
            issues=bulk_issues(client,batch,fields).values()
        except JiraError as error:
            if error.code=='JIRA_AUTH_REQUIRED': raise
            for key in batch: result[key]=unavailable(key,str(error))
            warnings.incomplete(f'Could not load {len(batch)} dependencies: {error}')
            # Do not repeatedly request if Jira is unreachable or denies access.
            warnings.append(f'{len(pending)} remaining dependency keys were not fetched.') if pending else None
            break
        returned={};other_types={}
        for issue in issues:
            if issue.get('key') not in batch: continue
            kind=str((issue.get('fields',{}).get('issuetype') or {}).get('name',''))
            if kind.casefold()=='bug':
                other_types[issue['key']]=issue_detail_snapshot(issue,mapping);continue
            if kind.casefold()!='story':
                # A linked Task, …: shown with its summary, status and type, but not planned or followed.
                other_types[issue['key']]=linked_issue_snapshot(issue,validate);continue
            returned[issue['key']]=dependency_snapshot(issue,mapping,rules,validate)
        for key in batch:
            row=returned.get(key) or other_types.get(key) or unavailable(key,'Issue details were not returned by Jira.')
            result[key]=row
            if row.get('Dependency Warning'): warnings.append(f"{key}: {row['Dependency Warning']}")
        pending|=linked(returned.values())-visited
    return list(result.values()),warnings

def fetch_change_fields(client, rows, fields):
    """Read each parent Change once: BacklogRank, Customer and Target for planning context.
    Optional metadata never blocks import: a missing field is a warning and an empty value."""
    def field_id(name):
        found=[f['id'] for f in fields if re.sub(r'[^a-z0-9]','',str(f.get('name','')).casefold())==name]
        return found[0] if len(found)==1 else None
    rank_field,customer_field,target_field=field_id('backlogrank'),field_id('customer'),field_id('target')
    warnings=ReadWarnings()
    if not rank_field: warnings.append('BacklogRank field is missing or ambiguous; change ranks are unavailable.')
    if not customer_field: warnings.append(f'Customer field is missing or ambiguous; {org_config.default_customer()} priority is unavailable.')
    if not target_field: warnings.append('Target field is missing or ambiguous; Target priority is unavailable.')
    parents={}
    keys=sorted({r.get('Change') for r in rows if r.get('Change')})
    try:
        wanted=['summary']+[f for f in (rank_field,customer_field,target_field) if f]
        fetched=bulk_issues(client,keys,wanted,fresh=True) if keys else {}  # ranking may leave `updated` as it was
    except ValueError as error:
        if isinstance(error,JiraError) and error.code=='JIRA_AUTH_REQUIRED': raise
        fetched={};warnings.incomplete('Change batch could not be loaded. '+str(error))
    for key in keys:
        try:
            if key not in fetched: raise JiraError('Not returned by Jira; unavailable or not permitted.')
            data=fetched[key].get('fields',{})
            value=data.get(rank_field) if rank_field else None
            if isinstance(value,(dict,list)):value=one(value,'BacklogRank')
            parents[key]=(data.get('summary',''),value,
                          display_text(data.get(customer_field)) if customer_field else '',
                          display_text(data.get(target_field)) if target_field else '')
        except ValueError as error:
            warnings.append(key+': Change fields could not be loaded. '+str(error))
    for row in rows:
        summary,rank,customer,target=parents.get(row.get('Change'),('',None,'',''))
        row['Change BacklogRank']=rank
        row['Change Customer']=customer
        row['Change Target']=target
        if summary:row['Change Summary']=summary
    return warnings
