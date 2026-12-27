"""Start an issue-story agent run from PI Planner (AI Agents, Beta).

PI Planner asks the Hermes API server on this PC to run the `ic-issue-story` skill for one Jira issue
(Hermes Runs API: POST /v1/runs, GET /v1/runs/<run_id>). The agents then work exactly as when started in a Hermes
chat: they read the sources only through the issue-story case server (issue_case.py serve), which holds the
tokens the user typed in. PI Planner never sees those tokens and never starts the case server itself.

Settings, in app/issue-story.local.json (not committed; read with a Notepad BOM allowed):
  "hermes_url":      "http://127.0.0.1:8642"   default; must be this PC (127.0.0.1, localhost or ::1)
  "hermes_api_key":  "<API_SERVER_KEY from the Hermes profile's .env>"   or set HERMES_API_SERVER_KEY
  "report_language": "fa"                      or "en"
  "case_session_file": optional; defaults to %LOCALAPPDATA%\\issue-story\\session.json, as the case server writes it

POST /api/ai-agents/start {"key": "DEV-101"}  -> start (or return the run already going for that issue)
GET  /api/ai-agents/start?key=DEV-101          -> state of a start: none | starting | running | failed
"""
import json
import os
import socket
import threading
import time
import uuid
from weakref import WeakValueDictionary
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPHandler, ProxyHandler

import ai_agents

LOOPBACK = {'127.0.0.1', 'localhost', '::1'}
PENDING_SECONDS = 10 * 60  # a start not yet visible as a case counts as pending this long
TIMEOUT = 10
_lock = threading.Lock()
_issue_locks = WeakValueDictionary()
_pending = {}


def _issue_lock(key):
    with _lock:
        return _issue_locks.setdefault(key, threading.Lock())


class NotReady(Exception):
    """Something the user must start or set up first; `code` lets the page say exactly what."""
    def __init__(self, code, message):
        super().__init__(message); self.code = code


def settings(path=None):
    try:
        data = json.loads(Path(path or ai_agents.SETTINGS).read_text(encoding='utf-8-sig'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def hermes_base(config):
    url = str(config.get('hermes_url') or 'http://127.0.0.1:8642').rstrip('/')
    parts = urlsplit(url)
    if parts.scheme not in ('http', 'https') or (parts.hostname or '') not in LOOPBACK or parts.username or parts.password:
        raise NotReady('hermes_url', 'hermes_url must point at Hermes on this PC (127.0.0.1, localhost or ::1).')
    return url


def api_key(config):
    key = config.get('hermes_api_key') or os.environ.get('HERMES_API_SERVER_KEY') or ''
    if not isinstance(key, str) or not key.strip():
        raise NotReady('hermes_key', 'Add the Hermes API_SERVER_KEY to app/issue-story.local.json as "hermes_api_key".')
    return key.strip()


def session_file(config):
    custom = config.get('case_session_file')
    if isinstance(custom, str) and custom.strip():
        return Path(custom.strip())
    return Path(os.environ.get('LOCALAPPDATA') or Path.home()) / 'issue-story' / 'session.json'


def case_server_running(config):
    """True when the case server's session file names a port that accepts connections on this PC."""
    try:
        port = int(json.loads(session_file(config).read_text(encoding='utf-8')).get('port'))
    except (OSError, ValueError, TypeError, AttributeError):
        return False
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=1):
            return True
    except OSError:
        return False


_opener = build_opener(ProxyHandler({}), HTTPHandler())  # loopback only: never through a proxy


def _call(base, key, method, path, body=None, headers=None):
    data = None if body is None else json.dumps(body).encode('utf-8')
    request = Request(base + path, data=data, method=method, headers={
        'Authorization': 'Bearer ' + key, 'Accept': 'application/json', **({'Content-Type': 'application/json'} if data else {}),
        **(headers or {})})
    try:
        with _opener.open(request, timeout=TIMEOUT) as response:
            return json.loads(response.read() or b'{}')
    except HTTPError as error:
        error.close()
        if error.code in (401, 403):
            raise NotReady('hermes_key', 'Hermes refused the API key. Check "hermes_api_key" against API_SERVER_KEY.') from None
        raise NotReady('hermes', f'Hermes answered {error.code}.') from None
    except (URLError, OSError, ValueError):
        raise NotReady('hermes', 'Hermes is not running. Start it with: hermes gateway') from None


def instruction(key, language='fa'):
    lang = 'Persian (fa)' if language == 'fa' else 'English (en)'
    return (f'Run the issue-story investigation for Jira issue {key}. Load the skill named ic-issue-story with skill_view '
            f'and follow it exactly. Produce a fact-only Official Sheet report (F1-F6 candidates with concise --title '
            f'and verified factual detail; no H headlines and no R decision recommendations) and write the report and '
            f'your reply in {lang} (compose --facts ... --language {language}). Keep all dates in raw ISO-8601 '
            '(YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD) in candidate titles and wording; never convert dates to Jalali '
            'because PI Planner converts dates in code. The agents always speak to each other in English, never in '
            'Persian: every message, lead, question, answer, lookup reason, finding and verdict reason is written in '
            'English. The report language applies only to text that goes into the report word for word (the F candidate '
            'title and wording and a reviewer\'s narrowed title/wording) and to your reply; when you delegate, tell each '
            'agent this. This run was requested from PI Planner.')


def start(key, root=None, config=None, now=None):
    """Ask Hermes to investigate `key`. Returns {"state": "running"|"starting", ...}; raises NotReady or ValueError."""
    if not isinstance(key, str) or not ai_agents.CASE_NAME.fullmatch(key + '-20000101T000000Z-00000000'):
        raise ValueError('Unknown issue key.')
    config = settings() if config is None else config
    root = ai_agents.cases_dir() if root is None else root
    if root is None:
        raise NotReady('not_configured', 'Set "cases_dir" in app/issue-story.local.json first.')
    now = time.time() if now is None else now
    with _issue_lock(key):
        return _start(key, root, config, now)


def _start(key, root, config, now):
    cases = ai_agents.runs(True, root=root, key=key)['runs']
    running = next((r for r in cases if r['state'] == 'running'), None)
    if running:
        return {'state': 'running', 'case': running['case']}
    pending = _pending.get(key)
    if (pending and not pending.get('outcome') and now - pending['started'] < PENDING_SECONDS
            and not any(r['case'] not in pending['previous'] for r in cases)):
        return {'state': 'starting', 'run_id': pending['run_id'], 'already': True}
    base, secret = hermes_base(config), api_key(config)
    if not case_server_running(config):
        raise NotReady('case_server', 'Start the case server first: py -3 issue_case.py serve --config config.issue.local.json --ask-tokens')
    language = config.get('report_language') if config.get('report_language') in ('fa', 'en') else 'fa'
    previous = {folder.name for folder in ai_agents.case_folders(root, key)}
    session_id = f'pi-planner-{key}-{uuid.uuid4().hex}'
    reply = _call(base, secret, 'POST', '/v1/runs', {'input': instruction(key, language), 'session_id': session_id},
                  {'Idempotency-Key': session_id})
    run_id = reply.get('run_id') if isinstance(reply, dict) else None
    if not isinstance(run_id, str) or not run_id:
        raise NotReady('hermes', 'Hermes did not return a run id.')
    _pending[key] = {'run_id': run_id, 'started': now, 'previous': previous}
    return {'state': 'starting', 'run_id': run_id}


def status(key, root=None, config=None, now=None, run_id=None):
    """Follow a submitted run until its new case appears or the gateway reports a terminal state."""
    root = ai_agents.cases_dir() if root is None else root
    now = time.time() if now is None else now
    with _issue_lock(key):
        return _status(key, root, config, now, run_id)


def _status(key, root, config, now, run_id):
    pending = _pending.get(key)
    if run_id and (not pending or pending['run_id'] != run_id):
        return {'state': 'none'}
    cases = ai_agents.runs(True, root=root, key=key)['runs'] if root else []
    if not pending:
        running = next((r for r in cases if r['state'] == 'running'), None)
        return {'state': 'running', 'case': running['case']} if running else {'state': 'none'}
    if pending.get('outcome', {}).get('case'):
        return pending['outcome']
    case = next((r for r in cases if r['case'] not in pending['previous']), None)
    if case:
        pending['outcome'] = {'state': case['state'], 'case': case['case']}
    if not pending.get('outcome') and now - pending['started'] >= PENDING_SECONDS:
        pending['outcome'] = {'state': 'failed', 'message': 'Timed out waiting for the investigation case.'}
    if pending.get('outcome'):
        return pending['outcome']
    config = settings() if config is None else config
    try:
        reply = _call(hermes_base(config), api_key(config), 'GET', '/v1/runs/' + pending['run_id'])
    except NotReady as error:
        return {'state': 'starting', 'run_id': pending['run_id'], 'note': str(error)}
    hermes_state = str((reply or {}).get('status') or '')
    if hermes_state in ('failed', 'cancelled', 'canceled', 'error', 'completed', 'complete', 'done', 'succeeded'):
        pending['outcome'] = {'state': 'failed', 'message': f'Hermes reports the run {hermes_state} without a saved case.'}
        return pending['outcome']
    return {'state': 'starting', 'run_id': pending['run_id'], 'hermes': hermes_state}


def reset():
    with _lock: _pending.clear()
