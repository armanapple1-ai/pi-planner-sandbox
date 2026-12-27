"""Cancel pending changes: Dev Stage drafts and queued field edits go back to the values Jira holds,
so there is nothing left to apply. Local only: nothing is sent to Jira."""
import json
from jira_fields import assign

KINDS = ('stage', 'fields')


def discard_story(row, only=None):
    """Discard the Story's pending changes (all, or only 'stage' / 'fields'); returns the kinds discarded."""
    if row.get('Source') != 'Jira':
        return []
    kinds = []
    if only in (None, 'stage') and row.get('Local Dev Stage'):
        row['Dev Stage'] = row.get('Jira Dev Stage', row.get('Dev Stage', ''))
        row.update(row.pop('Jira Stage Values', None) or {})
        row['Local Dev Stage'] = False
        # A new draft version makes an apply that is still using the discarded draft fail safely.
        row['Stage Draft Version'] = row.get('Stage Draft Version', 0) + 1
        kinds.append('stage')
    pending = dict(row.get('Jira Values') or {})
    if only in (None, 'fields') and pending:
        for label, value in pending.items():
            assign(row, label, value)
        row['Jira Values'] = {}
        kinds.append('fields')
    return kinds


def discard(c, keys, validate, only=None):
    if not isinstance(keys, list) or not keys or len(keys) > 2000 or not all(isinstance(k, str) for k in keys):
        raise ValueError('Choose the stories whose pending changes to cancel.')
    if only is not None and only not in KINDS:
        raise ValueError('Choose stage drafts, field edits, or both.')
    done, stages, fields = [], 0, 0
    for key in dict.fromkeys(keys):
        found = c.execute('SELECT data FROM stories WHERE key=?', (key,)).fetchone()
        if not found:
            continue
        row = json.loads(found[0])
        kinds = discard_story(row, only)
        if not kinds:
            continue
        c.execute('UPDATE stories SET data=? WHERE key=?', (json.dumps(validate(row)), key))
        done.append(key)
        stages += 'stage' in kinds
        fields += 'fields' in kinds
    count = len(done)
    return {'count': count, 'keys': done, 'stages': stages, 'fields': fields,
            'message': f'Cancelled pending changes for {count} {"story" if count == 1 else "stories"}. Jira has not been changed.'}
