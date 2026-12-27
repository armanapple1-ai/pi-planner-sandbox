"""Outlook search for the story page: emails about one Jira issue, from the user's own desktop Outlook.

Runs only when the user presses Search. Nothing found here is stored: no database rows, nothing left on
disk (inline images and attachments pass through a private temporary folder that is deleted at once), and
the log keeps only result codes, counts and timings. Outlook is reached through COM on this computer, by
pywin32 when it is installed, otherwise by a short PowerShell process (outlook_bridge.ps1). Both receive
the same request and answer in the same shape; the filters, ranking and messages are built here.

POST /api/outlook/status   {}                                   → which bridge would be used (Outlook untouched)
POST /api/outlook/search   {issueKey, keywords, relatedKeys, useKey, useKeywords, useRelated}
POST /api/outlook/message  {id}                                  → one email to read: headers, body, HTML, attachments
POST /api/outlook/attachment {id, index}                         → one attachment's bytes (not saved anywhere)
POST /api/outlook/open     {id}                                  → shows the email in Outlook
"""
import base64
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ISSUE_KEY = re.compile(r'[A-Z][A-Z0-9_]*-\d+')
ENTRY_ID = re.compile(r'[0-9A-Fa-f]{20,512}')
TERM = re.compile(r'[\w.\-]{2,40}')
MAX_KEYWORDS, MAX_RELATED, MAX_RESULTS = 8, 15, 200
SEARCH_BUDGET, SEARCH_TIMEOUT, ITEM_TIMEOUT = 35, 45, 20
LIMITS = {'maxFolders': 400, 'maxDepth': 8, 'maxRowsPerQuery': 300, 'maxMessages': 1500}
BODY_LIMIT = 200_000
HTML_LIMIT, INLINE_LIMIT, INLINE_TOTAL, ATTACHMENT_LIMIT, ATTACHMENT_TIMEOUT = 3_000_000, 2_000_000, 8_000_000, 30_000_000, 60
INLINE_TYPES = {'image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp'}
# Opened in a browser tab from a blob: URL of this origin, so only types that can't run script.
VIEWABLE_TYPES = INLINE_TYPES | {'application/pdf', 'text/plain'}

# Words that say little about which emails belong to a story: Persian function words, verbs common to
# most summaries here ("ارائه سرویس …"), and English filler. Extend as summaries show more.
STOPWORDS = set('''
و در به از که این آن با را برای تا یا هم های ها هاي شده شود شوند میشود می نمی است هست نیست بود باشد باشند
کرد کردن کند کنند کنیم شد صورت روی بر اما اگر بین پس همه هر چه نیز دیگر خود ما شما آنها ایشان یک دو سه
مورد موارد جهت طریق توسط ارائه انجام ایجاد امکان بررسی اضافه افزودن تغییر تغییرات اصلاح جدید مربوط مربوطه
سرویس سرویسهای دریافت ارسال نمایش ثبت درخواست پیاده سازی قابلیت عدم بدون طبق اساس داخل بخش حالت نحوه
the a an and or of to in on for with from by at as is are be was were this that these those it its into via per
not no new add adding added update updating change changes fix support feature implement implementation create
remove get set use using service services request requests api
'''.split())
_PERSIAN = str.maketrans({'ي': 'ی', 'ى': 'ی', 'ك': 'ک', 'ة': 'ه', 'ـ': None,
                          **{chr(0x06F0 + i): str(i) for i in range(10)}, **{chr(0x0660 + i): str(i) for i in range(10)}})
_MARKS = re.compile('[\u064B-\u065F\u0670]')
_WORD_START = r'(?<![\w])'


class OutlookError(Exception):
    MESSAGES = {
        'OUTLOOK_UNSUPPORTED': (503, 'Outlook search needs Windows with desktop Outlook on this computer.'),
        'OUTLOOK_DISABLED': (503, 'Outlook search is turned off on this computer (PI_PLANNER_OUTLOOK=off).'),
        'OUTLOOK_NOT_RUNNING': (503, 'Outlook is not running. Open Outlook on this computer, then search again.'),
        'OUTLOOK_PROFILE': (503, 'Outlook has no mail profile open. Finish signing in to Outlook, then search again.'),
        'OUTLOOK_MAILBOX': (503, 'Your mailbox could not be opened in Outlook. Check that Outlook is connected, then retry.'),
        'OUTLOOK_BLOCKED': (503, "This computer's policy stops PI Planner from reaching Outlook (PowerShell scripts or COM access are restricted). Ask IT, or install pywin32."),
        'OUTLOOK_COM': (502, 'Outlook reported an error. Retry, or restart Outlook if it keeps happening.'),
        'OUTLOOK_TIMEOUT': (504, 'Outlook took too long. Try fewer keywords, or check whether Outlook is showing a dialog.'),
        'OUTLOOK_NOT_FOUND': (404, 'This email is no longer in your mailbox (moved or deleted). Search again.'),
        'OUTLOOK_CANCELLED': (409, 'A newer Outlook search replaced this one.'),
    }

    def __init__(self, code, detail=''):
        self.code = code if code in self.MESSAGES else 'OUTLOOK_COM'
        self.status, message = self.MESSAGES[self.code]
        super().__init__(message)
        self.detail = detail

    def payload(self):
        return {'success': False, 'code': self.code, 'error': str(self), 'outlookUnavailable': self.status in (502, 503, 504)}


# ---------------------------------------------------------------- keywords, validation, filters, ranking

def normalize(value):
    """Persian letters in one form (ي→ی, ك→ک), no diacritics or tatweel, Persian digits as ASCII."""
    return _MARKS.sub('', str(value or '').translate(_PERSIAN))


def summary_keywords(summary):
    """Meaningful words from a Jira summary, in order, at most MAX_KEYWORDS. Issue keys are left out:
    the issue key and related keys have their own search options."""
    found = []
    for token in re.split(r'[^\w.\-]+', normalize(summary)):
        token = token.strip('.-_')
        folded = token.casefold()
        if (len(token) < 3 or folded in STOPWORDS or ISSUE_KEY.fullmatch(token.upper())
                or (token.isdigit() and len(token) < 4) or not TERM.fullmatch(token)
                or folded in (x.casefold() for x in found)):
            continue
        found.append(token)
        if len(found) == MAX_KEYWORDS: break
    return found


def search_request(body):
    if not isinstance(body, dict): raise ValueError('Send the search options as a JSON object.')
    issue_key = str(body.get('issueKey') or '').strip().upper()
    if not ISSUE_KEY.fullmatch(issue_key): raise ValueError('A valid Jira issue key is required.')
    keywords, related = body.get('keywords') or [], body.get('relatedKeys') or []
    if not isinstance(keywords, list) or not isinstance(related, list): raise ValueError('Keywords and related keys must be lists.')
    clean = []
    for word in keywords:
        word = normalize(word).strip().strip('.-_')
        if not isinstance(word, str) or not TERM.fullmatch(word) or not re.search(r'[^\W_]', word):
            raise ValueError('Keywords must be 2–40 letters or digits (no spaces or quotes).')
        if word.casefold() not in (x.casefold() for x in clean): clean.append(word)
    if len(clean) > MAX_KEYWORDS: raise ValueError(f'Use at most {MAX_KEYWORDS} keywords.')
    keys = []
    for value in related:
        value = str(value or '').strip().upper()
        if not ISSUE_KEY.fullmatch(value): raise ValueError('Related issue keys must be Jira issue keys.')
        if value != issue_key and value not in keys: keys.append(value)
    if len(keys) > MAX_RELATED: raise ValueError(f'Use at most {MAX_RELATED} related issue keys.')
    request = {'issueKey': issue_key, 'useKey': body.get('useKey', True) is not False,
               'keywords': clean if body.get('useKeywords', True) is not False else [],
               'relatedKeys': keys if body.get('useRelated', False) is True else []}
    if not (request['useKey'] or request['keywords'] or request['relatedKeys']):
        raise ValueError('Choose at least one thing to search for.')
    return request


def entry_id(body):
    value = body.get('id') if isinstance(body, dict) else None
    if not isinstance(value, str) or not ENTRY_ID.fullmatch(value): raise ValueError('Choose an email from the results.')
    return value


def _quote(term):
    return "'" + term.replace("'", "''") + "'"


def dasl(terms, indexed):
    """One DASL filter matching any term in the subject or body. Instant Search stores take a phrase
    match through the index; stores without it fall back to a slower substring scan."""
    parts = []
    for term in terms:
        for prop in ('"urn:schemas:httpmail:subject"', '"urn:schemas:httpmail:textdescription"'):
            parts.append(f'{prop} ci_phrasematch {_quote(term)}' if indexed else f'{prop} like {_quote("%" + term + "%")}')
    return '@SQL=' + ' OR '.join(parts)


def queries(request):
    plan = [('key', [request['issueKey']] if request['useKey'] else []),
            ('related', request['relatedKeys']), ('keywords', request['keywords'])]
    return [{'id': name, 'indexed': dasl(terms, True), 'scan': dasl(terms, False)} for name, terms in plan if terms]


def _has_key(issue_key, text):
    return re.search(r'(?<![A-Za-z0-9_])' + re.escape(issue_key) + r'(?![A-Za-z0-9_])', text, re.I) is not None


def _has_word(term, text):
    return re.search(_WORD_START + re.escape(term.casefold()), text) is not None


def rank(messages, request):
    """Relevance 0–100 and a match type per message; weak single-keyword body matches are dropped.
    Issue-key evidence always outranks keyword evidence. Newest first within equal relevance."""
    issue_key, keywords, related = request['issueKey'], request['keywords'], request['relatedKeys']
    results = []
    for message in messages:
        subject = normalize(message.get('subject')).casefold()
        preview = normalize(message.get('preview')).casefold()
        matched = set(message.get('queries') or [])
        in_subject = [t for t in keywords if _has_word(t, subject)]
        in_preview = [t for t in keywords if t not in in_subject and _has_word(t, preview)]
        # The keyword query matched, but not in the 255-character preview: one keyword, somewhere in the body.
        keyword_count = len(in_subject) + len(in_preview) or (1 if 'keywords' in matched else 0)
        related_subject = [k for k in related if _has_key(k, subject)]
        related_body = [k for k in related if k not in related_subject and _has_key(k, preview)]
        evidence = []
        if _has_key(issue_key, subject): evidence.append((100, 'issueKey'))
        elif 'key' in matched or _has_key(issue_key, preview): evidence.append((90, 'issueKeyBody'))
        if related_subject: evidence.append((75, 'relatedKey'))
        elif related_body or 'related' in matched: evidence.append((65, 'relatedKey'))
        if len(in_subject) >= 2: evidence.append((min(64, 50 + 5 * (len(in_subject) - 2)), 'keywords'))
        elif keyword_count >= 2: evidence.append((min(49, 40 + 3 * (keyword_count - 2)), 'keywordsBody'))
        elif len(in_subject) == 1: evidence.append((25, 'keyword'))
        if not evidence: continue
        relevance, match_type = max(evidence)
        results.append({'id': message['id'], 'subject': str(message.get('subject') or ''),
                        'senderName': str(message.get('senderName') or ''), 'date': message.get('date'),
                        'preview': str(message.get('preview') or '').strip(), 'matchType': match_type, 'relevance': relevance,
                        'matched': {'subject': in_subject + related_subject + ([issue_key] if _has_key(issue_key, subject) else []),
                                    'body': in_preview + related_body}})
    results.sort(key=lambda r: (r['relevance'], r['date'] or ''), reverse=True)
    return results


def jira_keys(*texts):
    found = []
    for text in texts:
        for match in re.findall(r'(?<![A-Za-z0-9_])[A-Z][A-Z0-9_]+-\d+(?![A-Za-z0-9_])', str(text or '')):
            if match not in found: found.append(match)
    return found[:30]


# ---------------------------------------------------------------- bridges to Outlook

POWERSHELL = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32' / 'WindowsPowerShell' / 'v1.0' / 'powershell.exe'
BRIDGE_SCRIPT = ROOT / 'outlook_bridge.ps1'
_RUNNING = {}
_RUNNING_LOCK = threading.Lock()
_GENERATION = [0]


class PowerShellBridge:
    """outlook_bridge.ps1 in its own process: one JSON request on stdin, one JSON answer on stdout.
    A process that runs too long, or is replaced by a newer search, is killed."""
    name = 'powershell'

    def __init__(self, executable=POWERSHELL, script=BRIDGE_SCRIPT, popen=subprocess.Popen):
        self.executable, self.script, self.popen = executable, script, popen

    def run(self, request, timeout, cancelled=lambda: False):
        args = [str(self.executable), '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', str(self.script)]
        try:
            process = self.popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        except OSError:
            raise OutlookError('OUTLOOK_UNSUPPORTED', 'PowerShell could not be started.')
        slot = request['op'] == 'search'
        if slot:
            with _RUNNING_LOCK:
                previous = _RUNNING.get('search'); _RUNNING['search'] = process
            if previous is not None and previous.poll() is None:
                previous.replaced = True; previous.kill()
        try:
            out, err = process.communicate(json.dumps(request).encode('utf-8'), timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill(); process.communicate()
            raise OutlookError('OUTLOOK_TIMEOUT')
        finally:
            if slot:
                with _RUNNING_LOCK:
                    if _RUNNING.get('search') is process: del _RUNNING['search']
        if getattr(process, 'replaced', False): raise OutlookError('OUTLOOK_CANCELLED')
        text = out.decode('utf-8-sig', 'replace').strip()
        try:
            answer = json.loads(text[text.index('{'):]) if '{' in text else None
        except ValueError:
            answer = None
        if not isinstance(answer, dict):
            problem = err.decode('utf-8', 'replace')
            blocked = re.search(r'running scripts is disabled|cannot be loaded|ConstrainedLanguage|not digitally signed|AuthorizationManager', problem, re.I)
            raise OutlookError('OUTLOOK_BLOCKED' if blocked else 'OUTLOOK_COM', 'PowerShell gave no answer.')
        return answer


def bridge():
    """The Outlook bridge for this computer, or an OutlookError saying why there is none.
    PI_PLANNER_OUTLOOK (or the older STORY_PLANNER_OUTLOOK): auto (default: pywin32 if installed, else PowerShell),
    pywin32, powershell, off."""
    mode = (os.environ.get('PI_PLANNER_OUTLOOK') or os.environ.get('STORY_PLANNER_OUTLOOK') or 'auto').strip().casefold()
    if mode == 'off': raise OutlookError('OUTLOOK_DISABLED')
    if sys.platform != 'win32': raise OutlookError('OUTLOOK_UNSUPPORTED')
    if mode in ('auto', 'pywin32'):
        try:
            import outlook_com
            return outlook_com.ComBridge()
        except ImportError:
            if mode == 'pywin32': raise OutlookError('OUTLOOK_UNSUPPORTED', 'pywin32 is not installed.')
    if mode in ('auto', 'powershell') and POWERSHELL.exists() and BRIDGE_SCRIPT.exists():
        return PowerShellBridge()
    raise OutlookError('OUTLOOK_UNSUPPORTED')


def call(op, payload, timeout, cancelled=lambda: False, chosen=None):
    """Send one operation to the bridge and return its answer, raising OutlookError on failure."""
    answer = (chosen or bridge()).run({'op': op, **payload}, timeout, cancelled)
    if not answer.get('ok'): raise OutlookError(str(answer.get('code') or 'OUTLOOK_COM'), str(answer.get('detail') or ''))
    return answer


# ---------------------------------------------------------------- endpoint

def search(body, chosen=None):
    request = search_request(body)
    with _RUNNING_LOCK:
        _GENERATION[0] += 1; generation = _GENERATION[0]
    used = chosen or bridge()
    started = time.monotonic()
    answer = call('search', {'queries': queries(request), 'budget': SEARCH_BUDGET, **LIMITS}, SEARCH_TIMEOUT,
                  lambda: _GENERATION[0] != generation, used)
    results = rank(answer.get('messages') or [], request)
    return {'results': results[:MAX_RESULTS], 'total': len(results), 'partial': bool(answer.get('partial')),
            'folders': int(answer.get('folders') or 0), 'indexed': answer.get('indexed'), 'backend': used.name,
            'elapsedMs': round((time.monotonic() - started) * 1000)}


def _mail_folder():
    """A private temporary folder for the files Outlook saves (inline images, one attachment). The caller
    deletes it as soon as the bytes are read: nothing from the mailbox stays on disk."""
    return Path(tempfile.mkdtemp(prefix='pi-planner-mail-'))


def message(body, chosen=None):
    """One email for the reader: headers, text body, HTML body with its inline images embedded as data:
    URIs, and the attachments the user can open (inline images are left out of that list)."""
    folder = _mail_folder()
    try:
        found = call('message', {'id': entry_id(body), 'saveDir': str(folder), 'htmlLimit': HTML_LIMIT,
                                 'inlineLimit': INLINE_LIMIT, 'inlineTotal': INLINE_TOTAL}, ITEM_TIMEOUT, chosen=chosen)
        item = found.get('message') or {}
        html = str(item.get('html') or '')[:HTML_LIMIT]
        attachments, images = [], {}
        for a in item.get('attachments') or []:
            if not isinstance(a, dict) or not isinstance(a.get('index'), int): continue
            name = str(a.get('name') or '')
            kind = mimetypes.guess_type(name)[0] or ''
            saved = folder / Path(str(a.get('file') or 'missing')).name  # files are named by the bridge, inside this folder only
            if a.get('inline') and a.get('contentId') and kind in INLINE_TYPES and saved.is_file() and saved.stat().st_size <= INLINE_LIMIT:
                images[str(a['contentId']).casefold()] = f'data:{kind};base64,' + base64.b64encode(saved.read_bytes()).decode('ascii')
            if not a.get('inline'):
                attachments.append({'index': a['index'], 'name': name, 'size': a.get('size') if isinstance(a.get('size'), int) else None,
                                    'type': kind or 'application/octet-stream', 'viewable': kind in VIEWABLE_TYPES})
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    if html and images:
        html = re.sub(r'cid:([^"\'\s>)]+)', lambda m: images.get(m[1].casefold(), m[0]), html, flags=re.I)
    body_text = str(item.get('body') or '')
    return {'id': body['id'], 'subject': str(item.get('subject') or ''), 'from': str(item.get('from') or ''),
            'fromEmail': str(item.get('fromEmail') or ''), 'to': str(item.get('to') or ''), 'cc': str(item.get('cc') or ''),
            'date': item.get('date'), 'body': body_text[:BODY_LIMIT], 'truncated': len(body_text) > BODY_LIMIT,
            'html': html, 'attachments': attachments[:100], 'jiraKeys': jira_keys(item.get('subject'), body_text)}


def attachment(body, chosen=None):
    """(file name, bytes) of one attachment, read through a temporary file that is deleted right away."""
    index = body.get('index') if isinstance(body, dict) else None
    if type(index) is not int or not 1 <= index <= 500: raise ValueError('Choose an attachment of this email.')
    folder = _mail_folder()
    try:
        saved = folder / 'attachment.bin'
        found = call('attachment', {'id': entry_id(body), 'index': index, 'path': str(saved)}, ATTACHMENT_TIMEOUT, chosen=chosen)
        if not saved.is_file(): raise OutlookError('OUTLOOK_COM', 'attachment not saved')
        if saved.stat().st_size > ATTACHMENT_LIMIT: raise ValueError(f'This attachment is larger than {ATTACHMENT_LIMIT // 1_000_000} MB. Open it in Outlook.')
        return str(found.get('name') or 'attachment'), saved.read_bytes()
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def attachment_reply(body, chosen=None):
    """(status, headers, bytes) for POST /api/outlook/attachment. Always sent as a download
    (application/octet-stream); the page decides whether a type is safe to show in a tab."""
    started = time.monotonic()
    try:
        name, data = attachment(body, chosen)
        print(f'Outlook attachment: ok, {len(data)} bytes in {time.monotonic() - started:.1f}s', flush=True)
        quoted = urllib.parse.quote(name, safe='')
        return 200, {'Content-Type': 'application/octet-stream', 'Content-Disposition': f"attachment; filename*=UTF-8''{quoted}",
                     'X-Attachment-Name': quoted, 'X-Attachment-Type': mimetypes.guess_type(name)[0] or 'application/octet-stream'}, data
    except ValueError as error:
        status, payload = 400, {'success': False, 'error': str(error)}
    except OutlookError as error:
        print(f'Outlook attachment: {error.code} in {time.monotonic() - started:.1f}s', flush=True)
        status, payload = error.status, error.payload()
    except Exception:
        print('Outlook attachment: unexpected failure', flush=True)
        error = OutlookError('OUTLOOK_COM'); status, payload = error.status, error.payload()
    return status, {'Content-Type': 'application/json'}, json.dumps(payload).encode()


def handle(path, body):
    """(HTTP status, JSON payload) for POST /api/outlook/*. Outlook problems never raise past here."""
    op = path.rsplit('/', 1)[-1]
    started = time.monotonic()
    try:
        if op == 'status':
            try: return 200, {'available': True, 'backend': bridge().name}
            except OutlookError as error: return 200, {'available': False, 'code': error.code, 'reason': str(error)}
        if op == 'search': result = search(body)
        elif op == 'message': result = message(body)
        elif op == 'open':
            call('open', {'id': entry_id(body)}, ITEM_TIMEOUT); result = {'ok': True}
        else: return 404, {'error': 'Not found'}
        elapsed_ms = (time.monotonic() - started) * 1000
        print(f'Outlook {op}: ok' + (f", {result['total']} results" if op == 'search' else '') + f' in {time.monotonic() - started:.1f}s', flush=True)
        from perf import record
        record('outlook.' + op, elapsed_ms, results=result.get('total') if op == 'search' else None, status=200)
        return 200, result
    except ValueError as error:
        return 400, {'success': False, 'error': str(error)}
    except OutlookError as error:
        print(f'Outlook {op}: {error.code} in {time.monotonic() - started:.1f}s', flush=True)
        from perf import record
        record('outlook.' + op, (time.monotonic() - started) * 1000, status=error.status, code=error.code)
        return error.status, error.payload()
    except Exception:
        print(f'Outlook {op}: unexpected failure', flush=True)
        error = OutlookError('OUTLOOK_COM')
        return error.status, error.payload()
