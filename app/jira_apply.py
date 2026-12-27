"""Reviewed, baseline-checked, single-write issue updates. Never retry a PUT."""
import hashlib
import json
import re
import secrets
import time

from jira_client import JiraError, one
from jira_fields import EDITABLE, comparable, current, encode, field_ids, observed
from jira_writeback import draft_stage_plan, plan_rules, validate_mapping, encode_stage, writable
from jira_governor import apply_slot
from private_drafts import account, journal_key

MAX_ISSUES = 50  # A product bound, not a measured safe Jira batch size.
# Current values are read for this issue and the next few of the reviewed batch in one search, and used
# only while fresh, so a Jira edit made since then is still caught as a conflict in practice.
READ_AHEAD = 5
READ_AHEAD_SECONDS = 15


def estimated_calls(count):
    """Successful path: one search per READ_AHEAD issues, one edit-screen read, then a write and a check each."""
    batches = -(-count // READ_AHEAD)
    return {'estimatedCalls': 2 * count + batches + (1 if count else 0),
            'maxCallsWithReadRetries': 9 * count + 2 * batches}


def fail(message, code='JIRA_CONFLICT', status=409):
    raise JiraError(message, code=code, status=status)


def draft(row, rules):
    # Only publication-relevant state; display-only refreshes do not invalidate review.
    # Include the account's stage baselines in the reviewed state.
    return {'stages': {k: row.get(k) for k in ('Local Dev Stage', 'Dev Stage', 'Jira Dev Stage',
            'Jira Stage Values', 'Stage Draft Version', 'Analysis Stage', 'UX Stage', 'Test Stage')}, 'baseline': row.get('Jira Values') or {},
            'wanted': {k: current(row, k) for k in (row.get('Jira Values') or {}) if k in EDITABLE},
            'rules': rules, 'source': row.get('Source'), 'owner': row.get('Draft Owner'), 'revision': row.get('Draft Revision')}


def fingerprint(row, rules):
    return hashlib.sha256(json.dumps(draft(row, rules), sort_keys=True).encode()).hexdigest()


def load(connection, key, owner):
    with connection() as c:
        from private_drafts import read
        row = read(c, owner, key)
        rules = plan_rules(c)
    if row.get('Source') != 'Jira': fail('Only imported Jira Stories can be applied.')
    return row, rules


def prepare(session, connection, key, mapping, snapshot=None):
    owner = account(session['info'].get('username'))
    from jira_visibility import require_visible
    require_visible(session, key)
    row, rules = load(connection, key, owner)
    if snapshot is not None:
        if str(row.get('Basket')) != snapshot:
            fail('The story has changed baskets.')
        if row.get('Local Dev Stage') or row.get('Jira Values'):
            fail('Resolve your pending edits before publishing a frozen plan.')
        from stage_plan_review import approved_values
        with connection() as c:
            approved = approved_values(c,snapshot,key,owner)
        wanted = {f:v for f,v in approved.items() if v}
        if any(row.get(f) and not same(f,row[f],v) for f,v in wanted.items()):
            fail('An entered stage conflicts with the approved snapshot. Refresh and reconcile.')
        ids = validate_mapping(mapping,session['info'],list(wanted)) if wanted else {}
        return row,rules,wanted,{f:row.get(f) for f in wanted},ids,set(wanted)
    if row.get('Draft Conflict'): fail(row['Draft Conflict'])
    baseline = dict(row.get('Jira Values') or {})
    if any(label not in EDITABLE for label in baseline): fail('Unknown pending field; review the draft.')
    wanted = {label: current(row, label) for label in baseline}
    ids = field_ids(session, connection, list(wanted))
    stages = writable(draft_stage_plan(row, rules), mapping) if row.get('Local Dev Stage') else {}
    stage_ids = validate_mapping(mapping, session['info'], list(stages)) if stages else {}
    if set(stages) & set(wanted): fail('Stage updates overlap a direct field edit. Reconcile the draft first.')
    wanted.update(stages)
    ids.update(stage_ids)
    if len(set(ids.values())) != len(ids): fail('Edited fields map to the same Jira field.')
    if stages:
        stage_baseline = row.get('Jira Stage Values') or {}
        for label in stages:
            if label == 'Dev Stage': baseline[label] = row.get('Jira Dev Stage', '')
            elif label in stage_baseline: baseline[label] = stage_baseline[label]
            # A draft saved before UX was managed has no UX baseline; the shared row holds Jira's value.
            elif label == 'UX Stage': baseline[label] = row.get('UX Stage', '')
            else: fail('Stage baseline is missing. Refresh Jira and review the draft.')
    return row, rules, wanted, baseline, ids, stages


def review(session, body, connection):
    keys = body.get('keys')
    if not isinstance(keys, list) or not keys or len(keys) > MAX_ISSUES:
        fail(f'Review between 1 and {MAX_ISSUES} unique issues at a time.', 'APPLY_LIMIT', 400)
    if any(not isinstance(k, str) or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+', k) for k in keys):
        fail('Invalid issue key.', 'APPLY_INVALID', 400)
    if len(set(keys)) != len(keys): fail('Duplicate issue keys.', 'APPLY_INVALID', 400)
    from jira_routes import saved_write_config
    mapping = {**session['info'].get('writeMapping', {}), **saved_write_config(connection)}
    items = []
    for key in keys:
        row, rules, wanted, baseline, ids, stages = prepare(session, connection, key, mapping, body.get('stageSnapshot'))
        if wanted:
            items.append({'key': key, 'fingerprint': fingerprint(row, rules), 'ids': ids,
                          'changes': [{'field': label, 'before': baseline[label], 'after': value}
                                      for label, value in wanted.items()]})
    token = secrets.token_urlsafe(24)
    session['apply_review'] = {'token': token, 'expires': time.monotonic() + 600,
                               'items': {i['key']: i for i in items}, 'mapping': mapping, 'stageSnapshot': body.get('stageSnapshot'),
                               'owner': account(session['info'].get('username'))}
    return {'token': token, 'items': items, 'uniqueIssues': len(items), 'writeOperations': len(items),
            **estimated_calls(len(items))}


def record(connection, key, state, owner, **payload):
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                  (journal_key(owner,key), json.dumps({'state': state, **payload})))
        c.execute('INSERT INTO issue_write_state VALUES (?,?,?) ON CONFLICT(issue_key) '
                  'DO UPDATE SET owner=excluded.owner,state=excluded.state', (key, account(owner), state))


def parse_values(key, result, ids, stages):
    fields = result.get('fields') or {}
    if result.get('key') != key or str((fields.get('issuetype') or {}).get('name', '')).casefold() != 'story':
        fail('Jira did not confirm the Story identity.')
    if any(fid not in fields for fid in ids.values()): fail('Jira omitted requested fields; update blocked.')
    return {label: one(fields[fid], label) if label in stages else observed(label, fields[fid])
            for label, fid in ids.items()}


def read_issue(client, key, ids):
    # Status comes along so this issue can share an edit screen read (edit_screen).
    return client.request('/issue/' + key + '?fields=issuetype,status,' + ','.join(sorted(set(ids.values()))))


def read_values(client, key, ids, stages):
    return parse_values(key, read_issue(client, key, ids), ids, stages)


def read_ahead(client, review_, key):
    """This issue as Jira has it now ({'key', 'fields'}), or None to read it on its own.

    One search answers for this issue and the next READ_AHEAD - 1 still to apply in the review."""
    cache = review_.setdefault('current', {})
    found = cache.pop(key, None)
    if found and time.monotonic() - found['at'] <= READ_AHEAD_SECONDS: return found['issue']
    items = review_.get('items', {})
    order = list(items)
    batch = order[order.index(key):][:READ_AHEAD] if key in items else [key]
    fields = {'issuetype', 'status'} | {fid for k in batch for fid in items.get(k, {}).get('ids', {}).values()}
    if review_.get('readAheadOff'): return None
    try:
        page = client.request('/search', {'jql': 'key in (' + ', '.join(json.dumps(k) for k in batch) + ')',
                                          'startAt': 0, 'maxResults': len(batch), 'fields': sorted(fields)})
    except JiraError as error:
        # Jira refuses the whole search when one key no longer exists: read one issue at a time from here on.
        if error.code not in ('JIRA_API_ERROR', 'JIRA_NOT_FOUND'): raise
        review_['readAheadOff'] = True
        return None
    now = time.monotonic()
    for issue in page.get('issues') or [] if isinstance(page, dict) else []:
        if isinstance(issue, dict) and issue.get('key') in batch and isinstance(issue.get('fields'), dict):
            cache[issue['key']] = {'at': now, 'issue': {'key': issue['key'], 'fields': issue['fields']}}
    found = cache.pop(key, None)
    return found['issue'] if found else None


def edit_screen(client, review_, key, issue):
    """Edit metadata, read once per project, issue type and status in this review. Jira still checks
    every write itself; a refused write forgets the shared copy."""
    fields = (issue or {}).get('fields') or {}
    status = (fields.get('status') or {}).get('name')
    group = (key.rsplit('-', 1)[0], str((fields.get('issuetype') or {}).get('name', '')), status) if status else None
    screens = review_.setdefault('editmeta', {})
    if group and group in screens: return group, screens[group]
    meta = client.request('/issue/' + key + '/editmeta').get('fields', {})
    if group: screens[group] = meta
    return group, meta


def same(label, a, b):
    return comparable(label, a) == comparable(label, b)


def confirm_values(client, key, ids, stages, wanted):
    """Bounded read-only confirmation accommodates a briefly stale Jira response."""
    for attempt in range(2):
        try:
            actual = read_values(client, key, ids, stages)
            if all(same(label, actual[label], value) for label, value in wanted.items()):
                return
        except JiraError as error:
            if not error.retryable or attempt: raise
        if not attempt: time.sleep(0.5)
    fail('Jira has not yet confirmed the requested values.', 'JIRA_UNCONFIRMED')


def apply(session, body, connection, validate):
    with apply_slot():
        owner = account(session['info'].get('username'))
        review_ = session.get('apply_review') or {}
        key = body.get('key')
        item = review_.get('items', {}).get(key)
        if review_.get('owner') != owner or body.get('apply') is not True or not item or body.get('token') != review_.get('token') or time.monotonic() > review_.get('expires', 0):
            fail('Review this batch again before applying.', 'APPLY_REVIEW_REQUIRED')
        from jira_routes import saved_write_config
        mapping = {**session['info'].get('writeMapping', {}), **saved_write_config(connection)}
        if mapping != review_['mapping']: fail('Stage mappings changed after review. Review again.')
        row, rules, wanted, baseline, ids, stages = prepare(session, connection, key, mapping, review_.get('stageSnapshot'))
        if fingerprint(row, rules) != item['fingerprint'] or ids != item['ids']:
            fail('The draft, rules or mapping changed after review. Review again.')
        with connection() as c:
            pending = c.execute('SELECT value FROM metadata WHERE key=?', (journal_key(owner,key),)).fetchone()
            gate = c.execute('SELECT owner,state FROM issue_write_state WHERE issue_key=?', (key,)).fetchone()
        if gate and gate['owner'] != owner and gate['state'] in ('sending','unconfirmed'):
            fail('An earlier save of this issue requires verification before another write. No changes sent.', 'JIRA_UNCONFIRMED')
        client = session['client']
        prior = json.loads(pending['value']) if pending else {}
        # An earlier save that was never confirmed is checked against Jira's own copy of the issue.
        issue = None if prior.get('state') in ('sending', 'unconfirmed') else read_ahead(client, review_, key)
        try: before = parse_values(key, issue, ids, stages) if issue else None
        except JiraError: issue = before = None
        if before is None:
            issue = read_issue(client, key, ids)
            before = parse_values(key, issue, ids, stages)
        if pending:
            if prior.get('state') in ('sending', 'unconfirmed'):
                if prior.get('ids') != ids or any(not same(l, before.get(l), v) for l, v in prior['wanted'].items()):
                    fail('A previous save is unconfirmed. Check Jira save status before applying again.', 'JIRA_UNCONFIRMED')
                record(connection, key, 'verified', owner, ids=ids, wanted=prior['wanted'])
        changes = {l: v for l, v in wanted.items() if not same(l, before[l], v)}
        conflicts = [l for l in changes if not same(l, before[l], baseline[l])]
        if conflicts: fail('Jira changed since this draft: ' + ', '.join(conflicts) + '. Refresh and reconcile before applying.')
        if changes:
            # Edit metadata is this user's, shared only by issues of one project, type and status in this review.
            group, meta = edit_screen(client, review_, key, issue)
            payload = {}
            for label, value in changes.items():
                if ids[label] not in meta: fail(label + ' is unavailable on the Jira edit screen.')
                payload[ids[label]] = (encode_stage if label in stages else lambda m, v, l: encode(m, l, v))(meta[ids[label]], value, label)
            latest, latest_rules = load(connection, key, owner)
            if fingerprint(latest, latest_rules) != item['fingerprint']:
                fail('The local draft changed during validation. Review again.')
            saved = {'ids': ids, 'wanted': wanted, 'stages': list(stages), 'before': before,
                     'draft': item['fingerprint']}
            record(connection, key, 'sending', owner, **saved)
            try:
                try:
                    client.request('/issue/' + key, {'fields': payload}, method='PUT')
                except JiraError as error:
                    # A lost response may still mean Jira committed the write. Never resend it.
                    if not error.retryable:
                        review_.get('editmeta', {}).pop(group, None)
                        raise
                confirm_values(client, key, ids, stages, wanted)
            except JiraError as error:
                record(connection, key, 'unconfirmed', owner, **saved)
                raise JiraError('Save is unconfirmed. Check Jira save status before retrying. ' + str(error),
                                code='JIRA_UNCONFIRMED', status=error.status, details=error.details) from None
        newer = reconcile(connection, key, wanted, stages, item['fingerprint'], validate, owner)
        record(connection, key, 'verified', owner, ids=ids, wanted=wanted)
        review_['items'].pop(key, None)
        message = 'Saved and verified in Jira.' if changes else 'Already matches Jira; no write sent.'
        return {'message': message + (' A newer local draft remains pending.' if newer else ''),
                'noOp': not changes, 'newerDraft': newer}


def reconcile(connection, key, wanted, stages, reviewed, validate, owner):
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        found = c.execute('SELECT data FROM stories WHERE key=?', (key,)).fetchone()
        if not found: fail('Jira verified; local Story was removed. Refresh Jira.', 'JIRA_UNCONFIRMED')
        base = json.loads(found['data'])
        from private_drafts import overlay, save
        from jira_fields import assign
        row = overlay(c, owner, base)
        matching = fingerprint(row, plan_rules(c)) == reviewed
        pending = dict(row.get('Jira Values') or {})
        for label, value in wanted.items():
            if label in stages: continue
            if label in pending:
                if same(label, current(row, label), value): pending.pop(label)
                else: pending[label] = value
        row['Jira Values'] = pending
        if stages and 'Dev Stage' in wanted:
            row['Jira Dev Stage'] = wanted['Dev Stage']
            if matching:
                row.update({l: wanted[l] for l in stages})
                row['Local Dev Stage'] = False
                row.pop('Jira Stage Values', None)
            else:
                # Stages this Apply left alone keep their earlier Jira values.
                row['Jira Stage Values'] = {**(row.get('Jira Stage Values') or {}),
                                            **{l: wanted[l] for l in stages if l != 'Dev Stage'}}
        for label, value in wanted.items():
            assign(base, label, value)
        # Only Jira-confirmed values enter shared storage/history. Other accounts' overlays remain untouched.
        validate(base)
        c.execute('UPDATE stories SET data=? WHERE key=?', (json.dumps(base), key))
        saved = save(c, owner, row)
    return bool(saved.get('Local Dev Stage') or saved.get('Jira Values'))


def check_pi_plan_save(session, connection, key, owner, saved):
    """A PI Plan Basket save (its journal entry `saved`): read its Basket and Dev Stage only; there are no drafts to
    reconcile. 'checked' (Jira differs) lifts the issue_write_state gate, so a later PI Plan Apply may write again.
    Callers hold apply_slot. Used by check_status and pi_plan.check_status (POST /api/jira/pi-plan/status)."""
    if saved.get('state') == 'verified': return {'message': 'Confirmed saved in Jira.'}
    from pi_plan import saved_matches
    matches = saved_matches(session['client'], key, saved)
    record(connection, key, 'verified' if matches else 'checked', owner, **{k: v for k, v in saved.items() if k != 'state'})
    return {'message': 'Confirmed saved in Jira.' if matches else 'Jira differs. Refresh PI Plan and apply again if needed.'}


def check_status(session, body, connection, validate):
    key = body.get('key', '')
    owner = account(session['info'].get('username'))
    from jira_visibility import require_visible
    require_visible(session, key)
    with apply_slot():
        with connection() as c:
            found = c.execute('SELECT value FROM metadata WHERE key=?', (journal_key(owner,key),)).fetchone()
        if not found: return {'message': 'No pending save status for your account.'}
        saved = json.loads(found['value'])
        if saved['state'] == 'verified': return {'message': 'Last combined save was verified.'}
        if saved.get('source') == 'pi-plan': return check_pi_plan_save(session, connection, key, owner, saved)
        actual = read_values(session['client'], key, saved['ids'], saved['stages'])
        matches = all(same(l, actual[l], v) for l, v in saved['wanted'].items())
        if matches: reconcile(connection, key, saved['wanted'], saved['stages'], saved['draft'], validate, owner)
        record(connection, key, 'verified' if matches else 'checked', owner, **{k: v for k, v in saved.items() if k != 'state'})
        return {'message': 'Confirmed saved in Jira.' if matches else 'Jira differs. Refresh and reconcile drafts before reviewing another Apply.'}
