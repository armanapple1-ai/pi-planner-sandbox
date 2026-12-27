"""Test teams' allocation: the subtasks under their Stories, read from Jira when a test team is refreshed.

A test team member's allocated time is the Test Time of every Story that has a subtask assigned to them
(people.js). The subtasks are saved per team in metadata `test_subtasks:<team>` as
{'parents': [Story keys whose subtasks were read], 'subtasks': {subtask key: record}} and attached to the
Stories as `Test Subtasks` when the workspace loads.

Updates only, as jira_delta: Stories read before ask Jira only for subtasks updated since the last refresh;
Stories new to the team get all of theirs. A full refresh reads every Story's subtasks again and replaces those
Stories' saved subtasks; other Stories' (other baskets') stay. Nothing else is deleted: a subtask deleted in
Jira updates nothing, so it keeps its saved record. Jira does not check the parent keys (validateQuery false), so
a Story deleted or hidden from this person is left out instead of failing its whole read; Stories whose read
failed get all of their subtasks next time.
"""
import json

from jira_client import JiraError
from jira_delta import key_chunks, updated_since
from team_scope import canonical_team, is_test_team

PREFIX = 'test_subtasks:'
FIELDS = ['parent', 'assignee', 'issuetype', 'status', 'summary']


def state_key(team):
    return PREFIX + canonical_team(team)


def load(c, team):
    row = c.execute('SELECT value FROM metadata WHERE key=?', (state_key(team),)).fetchone()
    try: state = json.loads(row['value']) if row else {}
    except (TypeError, ValueError): state = {}
    return {'parents': list(state.get('parents') or []), 'subtasks': dict(state.get('subtasks') or {})}


def record(issue):
    f = issue.get('fields') or {}; person = f.get('assignee') or {}
    return {'key': issue['key'], 'parent': (f.get('parent') or {}).get('key', ''), 'summary': str(f.get('summary') or ''),
            'type': str((f.get('issuetype') or {}).get('name') or ''), 'status': str((f.get('status') or {}).get('name') or ''),
            'assignee': person.get('displayName') or person.get('name') or '',
            'assigneeId': person.get('key') or person.get('accountId') or person.get('name') or ''}


def read(client, connection, team, story_keys, minutes=None, extra=()):
    """(state, warnings): the team's saved subtasks brought up to date, or (None, []) for other teams.
    minutes: the changed-only refresh window (jira_delta), None for a full refresh.
    extra: the team and basket's Stories someone else's refresh saved (shared server). Only their subtasks updated
    since are asked, once theirs were read: Jira returns nothing for a Story hidden from this person, so these are
    never read in full here and their saved subtasks are never replaced."""
    if not is_test_team(team): return None, []
    with connection() as c: state = load(c, team)
    keys = set(story_keys)
    # A full refresh (minutes None, per person in jira_delta) reads these Stories' subtasks in full.
    known = set(state['parents']) if minutes is not None else set()
    also = (set(extra) - keys) & known
    found, warnings, read_keys = [], [], set()
    for chunk in [*key_chunks(keys - known), *key_chunks((keys & known) | also)]:
        jql = 'parent in (' + ', '.join(json.dumps(k) for k in chunk) + ')'
        if chunk[0] in known: jql += ' AND ' + updated_since(minutes)
        try: found += client.search_all(jql, FIELDS, validate=False)
        except JiraError as error:
            warnings.append('Test subtasks could not be read from Jira, so some test allocations may be out of date: ' + str(error))
            continue
        read_keys.update(k for k in chunk if k in keys)
    if minutes is None:
        state['subtasks'] = {k: v for k, v in state['subtasks'].items() if v.get('parent') not in read_keys}
    for issue in found:
        item = record(issue)
        if item['parent'] in keys | also: state['subtasks'][item['key']] = item
    state['parents'] = sorted((set(state['parents']) - keys) | read_keys)
    return state, warnings


def save(c, team, state):
    if state is None: return
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              (state_key(team), json.dumps(state, sort_keys=True)))


def attach(c, stories):
    """Add `Test Subtasks` (each test team's saved subtasks of the Story) to the Stories that have any."""
    by_parent = {}
    for row in c.execute('SELECT value FROM metadata WHERE key LIKE ?', (PREFIX + '%',)):
        try: subtasks = (json.loads(row['value']).get('subtasks') or {}).values()
        except (TypeError, ValueError, AttributeError): continue
        for item in subtasks: by_parent.setdefault(item.get('parent'), {})[item.get('key')] = item
    for story in stories:
        found = by_parent.get(story.get('Issue Key'))
        if found: story['Test Subtasks'] = [found[k] for k in sorted(found)]
    return stories
