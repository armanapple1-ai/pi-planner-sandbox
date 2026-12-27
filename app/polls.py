"""Account-owned polls and ballots; existing browser-owned polls can be claimed explicitly."""
import hashlib
import hmac
import json
import re
import secrets
from http.cookies import SimpleCookie
from urllib.parse import urlsplit
from jira_client import JiraError


def initialize(c):
    c.executescript('''
        CREATE TABLE IF NOT EXISTS polls (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, manager TEXT NOT NULL,
            title TEXT NOT NULL, description TEXT NOT NULL, options TEXT NOT NULL,
            show_results INTEGER NOT NULL DEFAULT 0, show_voters INTEGER NOT NULL DEFAULT 0,
            closed INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS poll_votes (
            poll TEXT NOT NULL, voter TEXT NOT NULL, name TEXT NOT NULL, choice INTEGER NOT NULL,
            updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(poll,voter));
    ''')


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def legacy_identity(handler):
    cookies = SimpleCookie()
    try: cookies.load(handler.headers.get('Cookie', ''))
    except Exception: pass
    value = cookies.get('pi_poll_browser')
    token = value.value if value else ''
    return digest(token) if re.fullmatch(r'[A-Za-z0-9_-]{43}', token) else ''


def identity(handler):
    from tools_accounts import user
    return user(handler)['id']


def is_manager(handler, row, owner):
    token = handler.headers.get('X-Poll-Manage', '')
    legacy = not row['owner'].startswith('user:') and row['owner'] == legacy_identity(handler)
    return row['owner'] == owner or legacy or bool(token and hmac.compare_digest(row['manager'], digest(token)))


def text(body, key, maximum, required=False):
    value = body.get(key, '')
    if not isinstance(value, str) or len(value.strip()) > maximum:
        raise ValueError(f'{key.capitalize()} must be text of at most {maximum} characters.')
    value = value.strip()
    if required and not value: raise ValueError(f'{key.capitalize()} is required.')
    return value


def flags(body):
    result = []
    for key in ('showResults', 'showVoters', 'closed'):
        value = body.get(key, False)
        if type(value) is not bool: raise ValueError(f'{key} must be true or false.')
        result.append(int(value))
    return result


def payload(c, row, owner, manager):
    options = json.loads(row['options'])
    result = dict(id=row['id'], title=row['title'], description=row['description'],
                  options=options, showResults=bool(row['show_results']),
                  showVoters=bool(row['show_voters']), closed=bool(row['closed']),
                  created=row['created'], organizer=manager, accountOwned=row['owner'].startswith('user:'),
                  canClaim=manager and not row['owner'].startswith('user:'))
    mine = c.execute('SELECT name,choice FROM poll_votes WHERE poll=? AND voter=?', (row['id'], owner)).fetchone()
    result['myVote'] = dict(mine) if mine else None
    # Visibility is enforced here, not merely hidden in the voting page.
    if manager or row['show_results']:
        counts = [0] * len(options)
        for vote in c.execute('SELECT choice,COUNT(*) AS n FROM poll_votes WHERE poll=? GROUP BY choice', (row['id'],)):
            counts[vote['choice']] = vote['n']
        result.update(counts=counts, total=sum(counts))
    if manager or row['show_voters']:
        result['voters'] = [v['name'] for v in c.execute('SELECT name FROM poll_votes WHERE poll=? ORDER BY updated,name', (row['id'],))]
    return result


def handle(handler, method, connection, body=None):
    """All routes still pass the server's Host and Origin checks."""
    path = urlsplit(handler.path).path
    match = re.fullmatch(r'/api/polls(?:/([A-Za-z0-9_-]{24})(?:/(vote|settings|claim))?)?', path)
    if not match: return 404, {'error': 'Poll route not found.'}
    poll_id, action = match.groups()
    try:
        from tools_accounts import user
        person = user(handler)
        owner = person['id']
        from access_control import poll_organizer_access
        organizer_allowed = True
        try: poll_organizer_access(handler, connection)
        except JiraError:
            if not poll_id or action == 'settings': raise
            organizer_allowed = False
        if method == 'POST' and not isinstance(body, dict): raise ValueError('Expected a JSON object.')
        with connection() as c:
            if method == 'POST': c.execute('BEGIN IMMEDIATE')
            if not poll_id:
                if method == 'GET':
                    return 200, {'polls': [dict(r) for r in c.execute(
                        'SELECT id,title,closed,created FROM polls WHERE owner IN (?,?) ORDER BY created DESC,id', (owner, legacy_identity(handler)))]}
                poll_id, manager = secrets.token_urlsafe(18), secrets.token_urlsafe(32)
                title, description = text(body, 'title', 200, True), text(body, 'description', 2000)
                options = body.get('options')
                if not isinstance(options, list) or not 2 <= len(options) <= 30:
                    raise ValueError('Add between 2 and 30 options.')
                options = [text({'option': v}, 'option', 200, True) for v in options]
                if len({v.casefold() for v in options}) != len(options): raise ValueError('Options must be different.')
                c.execute('INSERT INTO polls(id,owner,manager,title,description,options,show_results,show_voters,closed) VALUES(?,?,?,?,?,?,?,?,?)',
                          (poll_id, owner, digest(manager), title, description, json.dumps(options), *flags(body)))
                return 201, {'id': poll_id, 'manageToken': manager}
            row = c.execute('SELECT * FROM polls WHERE id=?', (poll_id,)).fetchone()
            if not row: return 404, {'error': 'Poll not found.'}
            manager = organizer_allowed and is_manager(handler, row, owner)
            if method == 'GET' and not action: return 200, payload(c, row, owner, manager)
            if method == 'POST' and action == 'claim':
                if not manager or row['owner'].startswith('user:'):
                    return 403, {'error': 'Only an organizer of an older browser-owned poll can save it to their account.'}
                c.execute('UPDATE polls SET owner=? WHERE id=?', (owner,poll_id))
            elif method == 'POST' and action == 'settings':
                if not manager: return 403, {'error': 'Only the organizer can change this poll.'}
                c.execute('UPDATE polls SET show_results=?,show_voters=?,closed=? WHERE id=?', (*flags(body), poll_id))
            elif method == 'POST' and action == 'vote':
                if row['closed']: return 409, {'error': 'Voting is closed.'}
                name = person['name']
                choice = body.get('choice')
                if type(choice) is not int or not 0 <= choice < len(json.loads(row['options'])):
                    raise ValueError('Choose one of the poll options.')
                c.execute('DELETE FROM poll_votes WHERE poll=? AND voter=?', (poll_id,legacy_identity(handler)))
                c.execute('INSERT INTO poll_votes(poll,voter,name,choice) VALUES(?,?,?,?) ON CONFLICT(poll,voter) DO UPDATE SET name=excluded.name,choice=excluded.choice,updated=CURRENT_TIMESTAMP',
                          (poll_id, owner, name, choice))
            else: return 404, {'error': 'Poll route not found.'}
            row = c.execute('SELECT * FROM polls WHERE id=?', (poll_id,)).fetchone()
            return 200, payload(c, row, owner, manager)
    except JiraError as e:
        return e.status, e.payload()
    except ValueError as e:
        return 400, {'error': str(e)}
