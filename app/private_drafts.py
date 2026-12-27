"""Account-owned planning overlays. Shared issue records contain only shared/Jira values.

Owners always come from verified server authentication, never request JSON. Empty
draft rows retain a generation so cancelling/recreating cannot defeat stale checks.
"""
import copy
import json
from datetime import datetime, timezone

from jira_client import JiraError
from story_revisions import StoryChanged

STAGES = ('Analysis Stage', 'UX Stage', 'Dev Stage', 'Test Stage')
MARKERS = ('Local Dev Stage', 'Jira Dev Stage', 'Jira Stage Values', 'Jira Values',
           'Stage Draft Version', 'Draft Revision', 'Draft Owner', 'Draft Conflict')


def account(owner):
    if not isinstance(owner, str) or not owner.strip():
        raise JiraError('Sign in before accessing personal drafts.', code='JIRA_AUTH_REQUIRED', status=401)
    return owner.strip().casefold()


def clean(row):
    """Recover legacy shared values without keeping any draft flags."""
    row = copy.deepcopy(row)
    if row.get('Local Dev Stage'):
        original = row.get('Jira Stage Values') or {}
        row['Dev Stage'] = row.get('Jira Dev Stage', '')
        for label in ('Analysis Stage', 'Test Stage'):
            row[label] = original.get(label, '')
        if 'UX Stage' in original:
            row['UX Stage'] = original['UX Stage']
    from jira_fields import assign
    for label, value in (row.get('Jira Values') or {}).items():
        assign(row, label, value)
    for name in MARKERS:
        row.pop(name, None)
    row.pop('Planning Locked', None)
    return row


def migrate(c):
    c.executescript('''
      CREATE TABLE private_story_drafts (
        owner TEXT NOT NULL, issue_key TEXT NOT NULL, data TEXT NOT NULL,
        revision INTEGER NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(owner,issue_key));
      CREATE TABLE legacy_draft_quarantine (
        kind TEXT NOT NULL, record_key TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(kind,record_key));
      CREATE TABLE issue_write_state (
        issue_key TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL);
    ''')
    # Legacy history can contain before/after values of unpublished shared edits.
    # Preserve it off the public history path; never guess which user owned a draft.
    c.execute('DROP TRIGGER IF EXISTS field_history_no_delete')
    from jira_fields import EDITABLE
    protected = tuple(set(EDITABLE) | set(STAGES) | {'Planning Locked'})
    marks = ','.join('?' for _ in protected)
    for row in c.execute(f'SELECT * FROM field_history WHERE field IN ({marks})', protected).fetchall():
        c.execute('INSERT INTO legacy_draft_quarantine VALUES (?,?,?)', ('field_history', str(row['id']), json.dumps(dict(row))))
    c.execute(f'DELETE FROM field_history WHERE field IN ({marks})', protected)
    for table in ('stories', 'dependency_stories'):
        for event in ('insert', 'update'):
            c.execute(f'DROP TRIGGER IF EXISTS history_{table}_{event}')
    for table in ('stories', 'dependency_stories', 'archived_stories'):
        for row in c.execute(f'SELECT key,data FROM {table}').fetchall():
            original = json.loads(row['data'])
            if any(name in original for name in MARKERS) or 'Planning Locked' in original:
                c.execute('INSERT INTO legacy_draft_quarantine VALUES (?,?,?)', (table, row['key'], row['data']))
                c.execute(f'UPDATE {table} SET data=? WHERE key=?', (json.dumps(clean(original)), row['key']))
    for row in c.execute("SELECT key,value FROM metadata WHERE key LIKE 'jira_apply:%' OR key LIKE 'jira_write:%'").fetchall():
        c.execute('INSERT INTO legacy_draft_quarantine VALUES (?,?,?)', ('journal', row['key'], row['value']))
        saved = json.loads(row['value'])
        if saved.get('state') in ('sending', 'unconfirmed'):
            key = row['key'].split(':', 1)[1]
            c.execute("INSERT OR REPLACE INTO issue_write_state VALUES (?,'','unconfirmed')", (key,))
        c.execute('DELETE FROM metadata WHERE key=?', (row['key'],))
    from field_history import initialize
    initialize(c)
    # Fail closed if an old route/import tries to reintroduce shared pending values.
    guard = ' OR '.join(f'''json_type(NEW.data,'$."{name}"') IS NOT NULL'''
                        for name in (*MARKERS, 'Planning Locked'))
    for table in ('stories', 'dependency_stories', 'archived_stories'):
        for event in ('INSERT', 'UPDATE'):
            c.executescript(f'''CREATE TRIGGER private_draft_guard_{table}_{event.lower()}
              BEFORE {event} ON {table}
              WHEN {guard}
              BEGIN SELECT RAISE(ABORT,'Pending changes must be saved as an account-owned draft.'); END;''')


def owned(c, owner, keys=None):
    owner = account(owner)
    if keys is not None:
        keys = list(dict.fromkeys(keys)); result = {}
        for start in range(0, len(keys), 900):
            chunk = keys[start:start+900]
            marks = ','.join('?' for _ in chunk)
            for r in c.execute(f'SELECT issue_key,data,revision FROM private_story_drafts WHERE owner=? AND issue_key IN ({marks})', [owner,*chunk]):
                result[r['issue_key']] = (json.loads(r['data']), r['revision'])
        return result
    return {r['issue_key']: (json.loads(r['data']), r['revision']) for r in
            c.execute('SELECT d.issue_key,d.data,d.revision FROM private_story_drafts d JOIN stories s ON s.key=d.issue_key WHERE d.owner=?', (owner,))}


def generation(c, owner, key):
    row = c.execute('SELECT revision FROM private_story_drafts WHERE owner=? AND issue_key=?', (account(owner), key)).fetchone()
    return row[0] if row else 0


def revision(c, owner, key, private_revision=None):
    row = c.execute('SELECT revision FROM story_revisions WHERE key=?', (key,)).fetchone()
    shared = row[0] if row else 0
    private = generation(c, owner, key) if private_revision is None else private_revision
    return pair_revision(shared, private)


def pair_revision(shared, private):
    # Injective pairing of shared and personal revisions, representable exactly in JS.
    value = (shared + private) * (shared + private + 1) // 2 + private
    if value > 9007199254740991:
        raise ValueError('Revision limit reached; administrator maintenance is required.')
    return value


def overlay_rows(c, owner, rows, with_revision=True, only_keys=False):
    drafts = owned(c, owner, keys=[r['Issue Key'] for r in rows] if only_keys else None)
    result = []
    for row in rows:
        # A linked issue can have changed type since a Story draft was saved for its key.
        if str(row.get('Issue Type') or 'Story').casefold() != 'story':
            result.append(row)
            continue
        shown = overlay(c, owner, row, drafts, with_revision=False, in_place=True)
        if with_revision:
            shown['Revision'] = pair_revision(row.get('Revision', 0), drafts.get(row['Issue Key'], ({}, 0))[1])
        result.append(shown)
    return result


def overlay(c, owner, row, drafts=None, with_revision=True, in_place=False):
    owner = account(owner)
    if drafts is None:
        found = c.execute('SELECT data,revision FROM private_story_drafts WHERE owner=? AND issue_key=?', (owner, row['Issue Key'])).fetchone()
        saved, number = (json.loads(found[0]), found[1]) if found else ({}, 0)
    else:
        saved, number = drafts.get(row['Issue Key'], ({}, 0))
    result = row if in_place else copy.deepcopy(row)
    result.update(copy.deepcopy(saved.get('values') or {}))
    if saved.get('stage'):
        result.update({'Local Dev Stage': True, 'Jira Dev Stage': saved['stageBaseline'].get('Dev Stage', ''),
                       'Jira Stage Values': {k: v for k, v in saved['stageBaseline'].items() if k != 'Dev Stage'}})
    if saved.get('fields'):
        result['Jira Values'] = saved['fields']
    if (saved.get('stage') or saved.get('fields')) and saved.get('basket', row.get('Basket','')) != row.get('Basket',''):
        result['Draft Conflict'] = 'The issue moved to another basket. Cancel your old draft before editing or applying.'
    if number:
        result['Stage Draft Version'] = number
        result['Draft Revision'] = number
        result['Draft Owner'] = owner
    if with_revision:
        result['Revision'] = revision(c, owner, row['Issue Key'], number)
    return result


def read(c, owner, key):
    found = c.execute('SELECT data FROM stories WHERE key=?', (key,)).fetchone()
    if not found:
        raise ValueError('Story not found. Refresh Jira before editing.')
    return overlay(c, owner, json.loads(found[0]))


def check(c, owner, key, expected):
    if expected is None:
        return
    if isinstance(expected, bool) or not isinstance(expected, int) or expected < 0:
        raise ValueError('baseRevision must be a whole number.')
    if revision(c, owner, key) != expected:
        raise StoryChanged('This issue or your draft changed after you opened it. Reload before saving.')


def save(c, owner, row):
    owner = account(owner)
    key = row['Issue Key']
    found = c.execute('SELECT data FROM stories WHERE key=?', (key,)).fetchone()
    if not found:
        raise ValueError('Story no longer exists.')
    base = json.loads(found[0])
    from jira_fields import EDITABLE
    fields = {k: v for k, v in (row.get('Jira Values') or {}).items() if k in EDITABLE}
    values = {}
    for label in fields:
        values[label] = row.get(label)
        if label == 'Assignee':
            values['Assignee ID'] = row.get('Assignee ID', '')
    stage = bool(row.get('Local Dev Stage'))
    if stage and all(row.get(k, '') == base.get(k, '') for k in STAGES):
        stage = False
    if stage:
        values.update({k: row.get(k, '') for k in STAGES})
    if row.get('Planning Locked', False) != base.get('Planning Locked', False):
        values['Planning Locked'] = row.get('Planning Locked', False)
    existing = c.execute('SELECT data FROM private_story_drafts WHERE owner=? AND issue_key=?', (owner,key)).fetchone()
    previous = json.loads(existing[0]) if existing else {}
    old_pending = previous.get('stage') or previous.get('fields')
    saved = {'values': values, 'fields': fields, 'stage': stage,
             'basket': previous.get('basket',base.get('Basket','')) if old_pending and (stage or fields) else base.get('Basket','')}
    if stage:
        saved['stageBaseline'] = {'Dev Stage': row.get('Jira Dev Stage', base.get('Dev Stage', '')),
                                 **(row.get('Jira Stage Values') or {})}
    number = generation(c, owner, key) + 1
    c.execute('INSERT INTO private_story_drafts VALUES (?,?,?,?,?) ON CONFLICT(owner,issue_key) '
              'DO UPDATE SET data=excluded.data,revision=excluded.revision,updated_at=excluded.updated_at',
              (owner, key, json.dumps(saved), number, datetime.now(timezone.utc).isoformat()))
    return overlay(c, owner, base)


def stage(c, owner, body, validate):
    row = read(c, owner, body.get('key'))
    if row.get('Draft Conflict'):
        raise ValueError(row['Draft Conflict'])
    if not isinstance(body.get('stage'), str):
        raise ValueError('Choose a valid Dev Stage.')
    validate({**row, 'Dev Stage': body['stage']})
    pending = bool(row.get('Local Dev Stage'))
    original = row.get('Jira Dev Stage', '') if pending else row.get('Dev Stage', '')
    if not pending:
        row['Jira Stage Values'] = {k: row.get(k, '') for k in ('Analysis Stage', 'UX Stage', 'Test Stage')}
    else:
        # A draft saved before UX was managed has no UX baseline; the shared row holds Jira's value.
        row.setdefault('Jira Stage Values', {}).setdefault('UX Stage', row.get('UX Stage', ''))
    row['Jira Dev Stage'] = original
    row['Dev Stage'] = body.get('stage')
    if row.get('Source') == 'Jira' and row['Dev Stage'] == original:
        row['Local Dev Stage'] = False
        row.update(row.pop('Jira Stage Values', None) or {})
    else:
        row['Local Dev Stage'] = True
        if body.get('activities'): raise ValueError('Edit each stage separately.')
    validate(row)
    return save(c, owner, row)


def discard(c, owner, keys, only=None):
    from pending_changes import discard_story, KINDS
    if not isinstance(keys, list) or not keys or len(keys) > 2000 or not all(isinstance(k, str) for k in keys):
        raise ValueError('Choose the stories whose pending changes to cancel.')
    if only is not None and only not in KINDS:
        raise ValueError('Choose stage drafts, field edits, or both.')
    done, stages, fields = [], 0, 0
    for key in dict.fromkeys(keys):
        if not c.execute('SELECT 1 FROM stories WHERE key=?', (key,)).fetchone():
            continue
        row = read(c, owner, key)
        from jira_fields import current, assign
        retained_fields = {label: current(row, label) for label in (row.get('Jira Values') or {})} if only == 'stage' else {}
        kinds = discard_story(row, only)
        for label, value in retained_fields.items():
            assign(row, label, value)
        if kinds:
            save(c, owner, row)
            done.append(key); stages += 'stage' in kinds; fields += 'fields' in kinds
    return {'count': len(done), 'keys': done, 'stages': stages, 'fields': fields,
            'message': f'Cancelled your pending changes for {len(done)} stories. Jira has not changed.'}


def journal_key(owner, key):
    # JSON framing avoids collisions even if a Jira username contains punctuation.
    return 'private_apply:' + json.dumps([account(owner), key], separators=(',', ':'))
