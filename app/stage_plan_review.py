"""Basket announcement, three-day review and approval of the frozen final stages."""
import json
import re
from datetime import datetime, timedelta, timezone

from access_control import evaluate_account, load_owners
from access_store import load_state

FIELDS = ('Analysis Stage', 'UX Stage', 'Dev Stage', 'Test Stage')
PERMISSION = 'approve_stage_plan'


def migrate(c):
    c.execute("""CREATE TABLE stage_plan_snapshots (
        basket TEXT NOT NULL, number INTEGER NOT NULL, created TEXT NOT NULL,
        actor TEXT NOT NULL, stages TEXT NOT NULL, reviewers TEXT NOT NULL,
        PRIMARY KEY(basket,number))""")
    c.execute("""CREATE TABLE stage_plan_edits (
        basket TEXT NOT NULL, issue TEXT NOT NULL, field TEXT NOT NULL, stage TEXT NOT NULL,
        actor TEXT NOT NULL, PRIMARY KEY(basket,issue,field))""")
    c.execute("""CREATE TABLE stage_plan_approvals (
        basket TEXT NOT NULL, reviewer TEXT NOT NULL, approved TEXT NOT NULL,
        PRIMARY KEY(basket,reviewer))""")


def roster(state):
    users = set()
    for key, person in state['people'].items():
        roles = [state['roles'][r] for r in person['roles'] if r in state['roles']]
        if PERMISSION not in person['block'] and (
                PERMISSION in person['allow'] or any(PERMISSION in r['permissions'] for r in roles)):
            users.add(key.casefold())
    return users


def latest(c, basket):
    row = c.execute('SELECT number,created,stages,reviewers FROM stage_plan_snapshots WHERE basket=? ORDER BY number DESC LIMIT 1', (basket,)).fetchone()
    if not row:
        return None
    votes = {r[0] for r in c.execute('SELECT reviewer FROM stage_plan_approvals WHERE basket=?', (basket,))}
    required = set(json.loads(row[3]))
    edits = {}
    for key,field,stage in c.execute('SELECT issue,field,stage FROM stage_plan_edits WHERE basket=?',(basket,)):
        edits.setdefault(key,{})[field]=stage
    return dict(edits=edits,number=row[0], created=row[1], stages=json.loads(row[2]), required=sorted(required),
                pending=sorted(required-votes), approved=bool(required) and required <= votes)


def snapshot(c, body, actor):
    c.execute('BEGIN IMMEDIATE')
    basket = str(body.get('basket', ''))
    number = body.get('number')
    stages = body.get('stages')
    if not basket.isdigit() or number not in (1, 2) or not isinstance(stages, dict) or not stages:
        raise ValueError('Select a basket with suggested stages.')
    current = latest(c,basket)
    if current and current['number']==number and current['stages']==stages:
        return current
    for key, values in stages.items():
        row = c.execute('SELECT data FROM stories WHERE key=?', (key,)).fetchone()
        story = json.loads(row[0]) if row else {}
        if str(story.get('Basket')) != basket:
            raise ValueError('The snapshot contains a story outside this basket.')
        if not isinstance(values, dict) or set(values) != set(FIELDS):
            raise ValueError('Invalid snapshot stage.')
        for field, value in values.items():
            if value is not None and not isinstance(value, str):
                raise ValueError('Invalid snapshot stage.')
            entered = str(story.get(field) or '').strip()
            if entered:
                if (value or '').strip() != entered:
                    raise ValueError('A stage entered in Jira is fixed. Refresh Jira and recalculate the snapshot.')
            elif value is not None and not re.fullmatch(basket+r'-0[1-8]', value):
                raise ValueError('Invalid snapshot stage.')
    if number != (current['number']+1 if current else 1):
        raise ValueError('The snapshot order has changed. Reload the review.')
    now = datetime.now(timezone.utc)
    reviewers = []
    if number==2:
        if now < datetime.fromisoformat(current['created']) + timedelta(days=3):
            raise ValueError('The three-day review period is still open.')
        if current['edits'] != body.get('edits',{}):
            raise ValueError('Review edits changed during calculation. Recalculate the final snapshot.')
        for key, fields in current['edits'].items():
            if any(stages.get(key,{}).get(f) != v for f,v in fields.items()):
                raise ValueError('A reviewed stage could not be scheduled. Reconcile the conflict first.')
        reviewers = sorted(roster(load_state(c)))
        if not reviewers:
            raise ValueError('Assign the Approve stage plans permission in Settings ACL.')
    c.execute('INSERT INTO stage_plan_snapshots VALUES (?,?,?,?,?,?)',
              (basket,number,now.isoformat(),actor,json.dumps(stages),json.dumps(reviewers)))
    return latest(c,basket)


def review(c, body, actor):
    c.execute('BEGIN IMMEDIATE')
    basket=str(body.get('basket',''))
    result=latest(c,basket)
    actor=actor.casefold()
    state=load_state(c)
    if actor not in roster(state) and 'manage_access' not in evaluate_account(actor,state,load_owners())['permissions']:
        raise ValueError('Stage plan review access is required.')
    if 'edit' in body:
        edit=body['edit']
        if not isinstance(edit,dict):
            raise ValueError('Invalid review edit.')
        key,field,stage=edit.get('key'),edit.get('field'),edit.get('stage')
        if not result or result['number']!=1 or actor not in roster(state) or key not in result['stages'] or field not in FIELDS:
            raise ValueError('This review edit is unavailable.')
        if datetime.now(timezone.utc)>=datetime.fromisoformat(result['created'])+timedelta(days=3):
            raise ValueError('The review window has ended.')
        row=c.execute('SELECT data FROM stories WHERE key=?',(key,)).fetchone()
        if not row or json.loads(row[0]).get(field):
            raise ValueError('A stage entered in Jira is fixed.')
        if not isinstance(stage,str) or not re.fullmatch(basket+r'-0[1-8]',stage):
            raise ValueError('Choose a stage of this basket.')
        c.execute('INSERT OR REPLACE INTO stage_plan_edits VALUES (?,?,?,?,?)',(basket,key,field,stage,actor))
        result=latest(c,basket)
    if body.get('approve') is True:
        if not result or result['number'] != 2 or actor not in result['required'] or actor not in roster(state):
            raise ValueError('This account cannot approve the final snapshot.')
        c.execute('INSERT OR IGNORE INTO stage_plan_approvals VALUES (?,?,?)',
                  (basket,actor,datetime.now(timezone.utc).isoformat()))
        result=latest(c,basket)
    if result:
        result['canPublish'] = result['approved'] and {'manage_access','publish'}.issubset(evaluate_account(actor,state,load_owners())['permissions'])
        result['canEdit'] = result['number']==1 and actor in roster(state) and datetime.now(timezone.utc)<datetime.fromisoformat(result['created'])+timedelta(days=3)
        result['canApprove'] = actor in result['pending'] and actor in roster(state)
    return {'snapshot': result}


def approved_values(c, basket, key, actor):
    result = latest(c,basket)
    if not result or not result['approved'] or key not in result['stages']:
        raise ValueError('The selected story needs a final snapshot approved by every assigned Scrum Master.')
    permissions=evaluate_account(actor,load_state(c),load_owners())['permissions']
    if not {'manage_access','publish'}.issubset(permissions):
        raise ValueError('Publishing a stage plan requires an administrator with Publish permission.')
    return result['stages'][key]
