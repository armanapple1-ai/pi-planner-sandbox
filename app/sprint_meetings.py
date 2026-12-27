"""Sprint meetings (Sprint tab): a meeting is started, walked step by step through each step's items (delayed Stories
and people with missing work logs get a root cause), and ended. Kept per team, basket and sprint in the metadata table, newest first. Nothing here touches Jira."""
import json
import re
import secrets
import time
from urllib.parse import parse_qs, urlsplit
from team_scope import TEAMS, canonical_team

KEEP = 20
STEP = re.compile(r'[a-z]{1,20}')
ITEM = re.compile(r'[^\x00-\x1f\x7f]{1,120}')
MAX_ITEMS = 500
MAX_CAUSE = 1000
MAX_LABEL = 300


def scope(team, basket, stage):
    team, basket, stage = canonical_team(team), str(basket or ''), str(stage or '')
    if team not in TEAMS or not re.fullmatch(r'\d+', basket) or not re.fullmatch(re.escape(basket) + r'-\d{2}', stage):
        raise ValueError('Select a team, basket and sprint first.')
    return team, basket, stage


def key_of(team, basket, stage):
    return f'sprint_meetings:{team}:{basket}:{stage}'


def read(c, team, basket, stage):
    found = c.execute('SELECT value FROM metadata WHERE key=?', (key_of(team, basket, stage),)).fetchone()
    try:
        meetings = json.loads(found[0]) if found else []
    except ValueError:
        meetings = []
    return [m for m in meetings if isinstance(m, dict) and m.get('id')] if isinstance(meetings, list) else []


def write(c, team, basket, stage, meetings):
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              (key_of(team, basket, stage), json.dumps(meetings[:KEEP], ensure_ascii=False)))


def clean_steps(steps):
    """{step: {'items': {item id: {'done', 'cause', 'label'}}}}: each item the meeting went through (a delayed Story,
    a person with missing work logs…), whether it was reviewed, its root cause and a label to list it by."""
    if not isinstance(steps, dict) or len(steps) > 12:
        raise ValueError('The meeting review is not valid.')
    out = {}
    for step, value in steps.items():
        items = value.get('items') if isinstance(value, dict) else None
        if not isinstance(step, str) or not STEP.fullmatch(step) or not isinstance(items, dict) or len(items) > MAX_ITEMS:
            raise ValueError('The meeting review is not valid.')
        clean = {}
        for ident, item in items.items():
            if not isinstance(ident, str) or not ITEM.fullmatch(ident) or not isinstance(item, dict):
                raise ValueError('The meeting review is not valid.')
            done, cause, label = item.get('done', False), item.get('cause') or '', item.get('label') or ''
            if not isinstance(done, bool) or not isinstance(cause, str) or not isinstance(label, str) or len(label) > MAX_LABEL:
                raise ValueError('The meeting review is not valid.')
            if len(cause) > MAX_CAUSE:
                raise ValueError(f'A root cause can be up to {MAX_CAUSE:,} characters.')
            clean[ident] = {'done': done, 'cause': cause, 'label': label}
        out[step] = {'items': clean}
    return out


def now():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def get_response(path, connection):
    """GET /api/sprint-meetings?team=&basket=&stage= → (status, {'meetings': [...]}), newest first."""
    params = parse_qs(urlsplit(path).query)
    try:
        team, basket, stage = scope(*(params.get(k, [''])[0] for k in ('team', 'basket', 'stage')))
    except ValueError as error:
        return 400, {'error': str(error)}
    with connection() as c:
        return 200, {'meetings': read(c, team, basket, stage)}


def save(c, body, user):
    """POST /api/sprint-meetings {action: start | save | end | cancel, team, basket, stage, id?, step?, steps?}.
    Only one meeting per sprint is open at a time; starting while one is open returns that one."""
    team, basket, stage = scope(body.get('team'), body.get('basket'), body.get('stage'))
    action = body.get('action')
    meetings = read(c, team, basket, stage)
    open_one = next((m for m in meetings if not m.get('endedAt')), None)
    if action == 'start':
        if open_one:
            return {'meeting': open_one, 'meetings': meetings, 'message': 'A meeting for this sprint is already in progress.'}
        meeting = {'id': secrets.token_hex(6), 'startedAt': now(), 'startedBy': user or '', 'endedAt': '', 'endedBy': '', 'step': '', 'steps': {}}
        meetings.insert(0, meeting)
        write(c, team, basket, stage, meetings)
        return {'meeting': meeting, 'meetings': meetings[:KEEP], 'message': f'Sprint meeting for {stage} started.'}
    if action not in ('save', 'end', 'cancel'):
        raise ValueError('Unknown meeting action.')
    if not open_one or open_one['id'] != body.get('id'):
        raise ValueError('This meeting was already ended or discarded. Reload the Sprint tab.')
    if action == 'cancel':
        meetings = [m for m in meetings if m is not open_one]
        write(c, team, basket, stage, meetings)
        return {'meeting': None, 'meetings': meetings, 'message': 'Meeting discarded.'}
    step = body.get('step') or ''
    if not isinstance(step, str) or (step and not STEP.fullmatch(step)):
        raise ValueError('The meeting step is not valid.')
    open_one.update(steps=clean_steps(body.get('steps') or {}), step=step)
    if action == 'end':
        open_one.update(endedAt=now(), endedBy=user or '')
    write(c, team, basket, stage, meetings)
    return {'meeting': open_one, 'meetings': meetings,
            'message': f'Sprint meeting for {stage} ended and saved.' if action == 'end' else 'Saved.'}
