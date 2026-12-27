"""Selected-email handoff: bounded in-memory inbox, then authorized SQLite linking.

The native launcher cannot use the browser's Jira cookie. /import only stages an
email for ten minutes; /claim runs under the browser's existing mail permission.
"""
import hashlib
import json
import re
import secrets
import threading
import time
from datetime import datetime

KEY = re.compile(r'[A-Z][A-Z0-9_]*-\d+')
KEYS = re.compile(r'\b[A-Z][A-Z0-9_]*-\d+\b', re.I)
LOCK = threading.Lock()
PENDING = {}
TTL = 600
MAX_PENDING = 20


def initialize(c):
    c.executescript('''
        CREATE TABLE IF NOT EXISTS related_emails (
            id TEXT PRIMARY KEY, data TEXT NOT NULL, imported_by TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS issue_emails (
            issue_key TEXT NOT NULL, email_id TEXT NOT NULL,
            PRIMARY KEY(issue_key,email_id));
    ''')


def text(body, field, limit):
    value = body.get(field, '')
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError(f'{field} must be text of at most {limit:,} characters.')
    return value


def normalize(body):
    if not isinstance(body, dict):
        raise ValueError('An email object is required.')
    email = {name: text(body, name, limit) for name, limit in
             [('subject', 2000), ('sender', 2000), ('senderName', 2000),
              ('body', 200000), ('receivedDate', 100), ('entryId', 2048), ('storeId', 2048)]}
    if not email['subject'].strip() and not email['body'].strip():
        raise ValueError('The email has no subject or body.')
    if email['receivedDate']:
        try: datetime.fromisoformat(email['receivedDate'].replace('Z', '+00:00'))
        except ValueError: raise ValueError('receivedDate must be an ISO date/time.') from None
    # Derive keys from the actual email, never trust caller-supplied jiraKeys.
    email['jiraKeys'] = list(dict.fromkeys(m.group().upper() for m in
                                        KEYS.finditer(email['subject'] + '\n' + email['body'])))
    if len(email['jiraKeys']) > 30:
        raise ValueError('This email mentions more than 30 issue keys.')
    identity = ([email['storeId'], email['entryId']] if email['entryId'] else
                [email[k] for k in ('subject', 'sender', 'body', 'receivedDate')])
    email['id'] = hashlib.sha256(json.dumps(identity, ensure_ascii=False).encode()).hexdigest()
    return email


def stage(body):
    email = normalize(body)
    with LOCK:
        now = time.monotonic()
        for token, (expires, _) in list(PENDING.items()):
            if expires <= now: del PENDING[token]
        if len(PENDING) >= MAX_PENDING:
            raise ValueError('Too many pending emails. Finish an import or wait ten minutes.')
        token = secrets.token_urlsafe(32)
        PENDING[token] = (now + TTL, email)
    return {'pendingId': token, 'openPath': '/outlook-import.html#' + token,
            'jiraKeys': email['jiraKeys']}


def pending(token):
    if not isinstance(token, str): raise ValueError('Invalid handoff ID.')
    item = PENDING.get(token)
    if not item or item[0] <= time.monotonic():
        PENDING.pop(token, None)
        raise ValueError('This email handoff expired. Send it again from Outlook.')
    return item[1]


def handle(path, body, connection, username):
    if not isinstance(body, dict): raise ValueError('A JSON object is required.')
    if path == '/api/outlook/related':
        key = text(body, 'issueKey', 100).upper()
        if not KEY.fullmatch(key): raise ValueError('Enter a valid Jira issue key.')
        with connection() as c:
            rows = c.execute('SELECT e.data FROM related_emails e JOIN issue_emails l '
                             'ON e.id=l.email_id WHERE l.issue_key=?', (key,)).fetchall()
        emails = [json.loads(row['data']) for row in rows]
        return {'emails': sorted(emails, key=lambda e: e['receivedDate'], reverse=True)}
    with LOCK:
        email = pending(body.get('pendingId'))
        if path == '/api/outlook/pending': return {'email': email}
        if path != '/api/outlook/claim': raise ValueError('Unknown email import operation.')
        keys = email['jiraKeys']
        if not keys:
            key = text(body, 'issueKey', 100).strip().upper()
            if not KEY.fullmatch(key): raise ValueError('Choose an issue or enter its Jira key.')
            keys = [key]
        with connection() as c:
            c.execute('INSERT OR IGNORE INTO related_emails VALUES (?,?,?)',
                      (email['id'], json.dumps(email, ensure_ascii=False), username))
            for key in keys:
                c.execute('INSERT OR IGNORE INTO issue_emails VALUES (?,?)', (key, email['id']))
        del PENDING[body['pendingId']]
    return {'jiraKeys': keys, 'emailId': email['id'], 'openPath': '/story/' + keys[0]}
