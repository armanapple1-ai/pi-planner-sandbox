"""Read-only issue previews through the existing authenticated Jira client."""
import json
import math
import re
from urllib.parse import urlsplit
from jira_client import JiraError, JiraAuthError, values

KEY = re.compile(r'[A-Za-z][A-Za-z0-9_]*-\d+')


def description_text(value):
    if value is None: return ''
    if isinstance(value, str): return value
    if isinstance(value, list): return ''.join(description_text(v) for v in value)
    if isinstance(value, dict):
        kind = value.get('type')
        if kind == 'text': return str(value.get('text', ''))
        if kind == 'hardBreak': return '\n'
        if kind == 'mention': return str(value.get('attrs', {}).get('text', ''))
        text = description_text(value.get('content', []))
        return text + ('\n' if kind in ('paragraph', 'heading', 'listItem', 'codeBlock') else '')
    return str(value)


def display(value):
    return ', '.join(values(value)) or None


def person(value):
    if not isinstance(value, dict): return None
    return value.get('displayName') or value.get('name') or value.get('accountId')


def read_issue(session, connection, key):
    info = session['info']
    with connection() as c:
        row = c.execute('SELECT value FROM metadata WHERE key=?', ('jira_config',)).fetchone()
    config = json.loads(row['value']) if row else {}
    mapping = {**info.get('mapping', {}), **config.get('mapping', {})}
    available = {f['id'] for f in info.get('fields', [])}
    selected = {}
    for label in ('Dev Stage', 'Business Service', 'Dev Time'):
        field = mapping.get(label, '')
        if field in available and re.fullmatch(r'[A-Za-z0-9_]+', field): selected[label] = field
    # Prefer the planner's Dev Stage; use Jira Sprint only when no stage is mapped.
    if 'Dev Stage' not in selected:
        sprint_fields = [f['id'] for f in info.get('fields', []) if f['name'].strip().casefold() == 'sprint']
        if len(sprint_fields) == 1 and re.fullmatch(r'[A-Za-z0-9_]+', sprint_fields[0]): selected['Dev Stage'] = sprint_fields[0]
    fields = sorted(set(['summary', 'description', 'status', 'assignee', 'reporter', 'labels', 'created', 'updated'] + list(selected.values())))
    issue = session['client'].request('/issue/' + key + '?fields=' + ','.join(fields))
    if not isinstance(issue, dict) or not isinstance(issue.get('fields'), dict) or not KEY.fullmatch(str(issue.get('key', ''))):
        raise JiraError('Jira returned an invalid issue response.')
    f = issue['fields']
    raw_time = f.get(selected.get('Dev Time'))
    try:
        dev_time = float(raw_time) if raw_time is not None and not isinstance(raw_time, bool) else None
        if dev_time is not None and not math.isfinite(dev_time): dev_time = None
    except (ValueError, TypeError): dev_time = None
    return {
        'key': issue['key'], 'summary': str(f.get('summary') or ''),
        'description': description_text(f.get('description')).strip(),
        'status': display(f.get('status')), 'assignee': person(f.get('assignee')),
        'reporter': person(f.get('reporter')), 'sprint': display(f.get(selected.get('Dev Stage'))),
        'businessService': display(f.get(selected.get('Business Service'))), 'devTime': dev_time,
        'labels': values(f.get('labels')), 'created': f.get('created'), 'updated': f.get('updated'),
    }


def session_reply(handler, work, failure):
    """Run work(session) under the caller's Jira session and reply with its result.
    Shared by the read-only /api/issues/ endpoints (issue preview, story page)."""
    from jira_routes import current_session, disconnect, require_session
    session = current_session(handler)
    if session is None:
        return handler.reply(401, JiraAuthError().payload())
    from jira_governor import GOVERNOR
    try:
        # One action under the server's Jira ceiling for the whole page, whatever it reads.
        with session['lock'], GOVERNOR.job(urlsplit(getattr(handler, 'path', '')).path or 'issue page'):
            require_session(handler,session)
            result = work(session)
        return handler.reply(200, result)
    except JiraError as error:
        if error.code=='JIRA_AUTH_REQUIRED': disconnect(handler)
        return handler.reply(404 if error.code=='JIRA_NOT_FOUND' else error.status,error.payload())
    except Exception:
        print('Unexpected Jira issue read failure',flush=True)
        return handler.reply(500, {'error': failure})


def get(handler, connection, validate=None):
    path = urlsplit(handler.path).path
    match = re.fullmatch(r'/api/issues/([A-Za-z][A-Za-z0-9_]*-\d+)/(preview|view|dependencies)', path)
    if not match: return handler.reply(400, {'error': 'Invalid Jira issue key or preview path.'})
    if match.group(2) != 'preview':
        from story_view import get as story_get
        return story_get(handler, connection, validate, match.group(1).upper(), match.group(2))
    return session_reply(handler, lambda session: read_issue(session, connection, match.group(1)),
                         'Could not load the Jira issue preview. Please retry.')
