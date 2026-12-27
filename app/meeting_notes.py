"""Personal meeting notes, scoped by verified account and team. Never writes to Jira."""
import hashlib
import json
import re
import secrets
import time
from urllib.parse import parse_qs, urlsplit
from team_scope import TEAMS, canonical_team

KEEP = 300
DAY = re.compile(r'\d{4}-\d{2}-\d{2}')
IDENT = re.compile(r'[0-9a-f]{12}')
LIMITS = {'title': 200, 'attendees': 2000, 'notes': 50000, 'decisions': 20000, 'questions': 20000}
MAX_ACTIONS = 200
MAX_ACTION = 1000
MAX_OWNER = 200


def team_of(value):
    team = canonical_team(value)
    if team not in TEAMS:
        raise ValueError('Select a team first.')
    return team


def key_of(team, user):
    person = str(user or '').strip().casefold()
    if not person:
        raise ValueError('Sign in to read your meeting notes.')
    return f'meeting_notes:person:{hashlib.sha256(person.encode()).hexdigest()}:{team}'


def read(c, team, user):
    key = key_of(team, user)
    found = c.execute('SELECT value FROM metadata WHERE key=?', (key,)).fetchone()
    if found is None:
        # One-time, non-destructive migration. Never assign another creator's notes,
        # or ownerless legacy notes, to the first person who opens this team.
        legacy = c.execute('SELECT value FROM metadata WHERE key=?', (f'meeting_notes:{team}',)).fetchone()
        try:
            old = json.loads(legacy[0]) if legacy else []
        except ValueError:
            old = []
        notes = [n for n in old if isinstance(n, dict) and n.get('id') and
                 str(n.get('createdBy') or '').strip().casefold() == str(user).strip().casefold()] if isinstance(old, list) else []
        # Never overwrite a concurrent save. An empty row also prevents deleted
        # notes being migrated again on the next visit.
        c.execute('INSERT OR IGNORE INTO metadata VALUES (?,?)',
                  (key, json.dumps(ordered(notes)[:KEEP], ensure_ascii=False)))
        found = c.execute('SELECT value FROM metadata WHERE key=?', (key,)).fetchone()
    try:
        notes = json.loads(found[0]) if found else []
    except ValueError:
        notes = []
    return [n for n in notes if isinstance(n, dict) and n.get('id')] if isinstance(notes, list) else []


def ordered(notes):
    """Newest meeting first; notes of the same day by last change."""
    return sorted(notes, key=lambda n: (n.get('date') or '', n.get('updatedAt') or ''), reverse=True)


def write(c, team, notes, user):
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              (key_of(team, user), json.dumps(ordered(notes)[:KEEP], ensure_ascii=False)))


def text(value, name):
    if value is None:
        value = ''
    if not isinstance(value, str):
        raise ValueError('The meeting note is not valid.')
    if len(value) > LIMITS[name]:
        raise ValueError(f'The {name} can be up to {LIMITS[name]:,} characters.')
    return value


def clean_actions(actions):
    """[{text, owner, due, done}]; rows with nothing written are dropped."""
    if actions is None:
        return []
    if not isinstance(actions, list) or len(actions) > MAX_ACTIONS:
        raise ValueError('The action items are not valid.')
    out = []
    for row in actions:
        if not isinstance(row, dict):
            raise ValueError('The action items are not valid.')
        task, owner, due, done = row.get('text') or '', row.get('owner') or '', row.get('due') or '', row.get('done', False)
        if not all(isinstance(v, str) for v in (task, owner, due)) or not isinstance(done, bool) or (due and not DAY.fullmatch(due)):
            raise ValueError('The action items are not valid.')
        if len(task) > MAX_ACTION or len(owner) > MAX_OWNER:
            raise ValueError(f'An action item can be up to {MAX_ACTION:,} characters.')
        if task.strip() or owner.strip() or due:
            out.append({'text': task, 'owner': owner, 'due': due, 'done': done})
    return out


def now():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def get_response(path, connection, user):
    """GET /api/meeting-notes?team= → (status, {'notes': [...]}), newest meeting first."""
    try:
        team = team_of(parse_qs(urlsplit(path).query).get('team', [''])[0])
    except ValueError as error:
        return 400, {'error': str(error)}
    with connection() as c:
        return 200, {'notes': ordered(read(c, team, user))}


def save(c, body, user):
    """POST /api/meeting-notes {action: save | delete, team, note: {id?, title, date, attendees, notes, decisions,
    actions, questions} | id}. Saving without an id adds a new note."""
    team = team_of(body.get('team'))
    action = body.get('action')
    notes = read(c, team, user)
    if action == 'delete':
        ident = body.get('id')
        if not any(n['id'] == ident for n in notes):
            raise ValueError('This note was already deleted. Reload the Meeting notes tab.')
        notes = [n for n in notes if n['id'] != ident]
        write(c, team, notes, user)
        return {'note': None, 'notes': ordered(notes), 'message': 'Note deleted.'}
    if action != 'save':
        raise ValueError('Unknown meeting note action.')
    raw = body.get('note')
    if not isinstance(raw, dict):
        raise ValueError('The meeting note is not valid.')
    date = raw.get('date') or ''
    if not isinstance(date, str) or not DAY.fullmatch(date):
        raise ValueError('Pick the meeting date.')
    fields = {name: text(raw.get(name), name) for name in LIMITS}
    fields.update(date=date, actions=clean_actions(raw.get('actions')))
    ident = raw.get('id')
    note = next((n for n in notes if n['id'] == ident), None) if ident else None
    if ident and not note:
        if not isinstance(ident, str) or not IDENT.fullmatch(ident):
            raise ValueError('The meeting note is not valid.')
        raise ValueError('This note is unavailable. Copy your text, then reload and create a new note.')
    elif not note:
        note = {'id': secrets.token_hex(6), 'createdAt': now(), 'createdBy': user or ''}
        notes.append(note)
    note.update(fields, updatedAt=now(), updatedBy=user or '')
    write(c, team, notes, user)
    return {'note': note, 'notes': ordered(notes), 'message': 'Saved.'}
