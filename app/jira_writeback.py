"""Explicit manual Dev Stage updates. Other stage fields are edited separately."""
import json
import sqlite3
import re
import time
from jira_client import JiraError, one

STAGES=['Analysis Stage','UX Stage','Dev Stage','Test Stage']
ALIASES={'Analysis Stage':['analysis stage','analyses stage'],'UX Stage':['ux stage'],'Dev Stage':['dev stage'],'Test Stage':['test stage']}

def read_rules(c):
    return dict.fromkeys(('Analysis Stage','UX Stage','Test Stage'), 'none')

def plan_rules(c):
    return read_rules(c)

def managed_stages(rules):
    return ['Dev Stage']

def basket_stages(dev_stage):
    """The basket's eight stages for a Dev Stage; JiraError when it is not basket-01 through basket-08."""
    match=re.fullmatch(r'(\d+)-(0[1-8])',str(dev_stage or ''))
    if not match: raise JiraError('Dev Stage must use basket-01 through basket-08, or be blank.')
    return [f'{match[1]}-{n:02}' for n in range(1,9)]

def ordered(plan):
    return {label:plan[label] for label in STAGES if label in plan}

def stage_plan(dev_stage, rules=None, row=None, activities=None):
    """Validate a manual Dev Stage; never change another stage implicitly."""
    if activities:
        raise JiraError('Edit each stage separately.')
    if dev_stage != '': basket_stages(dev_stage)
    return {'Dev Stage':dev_stage}

def draft_stage_plan(row, rules=None):
    plan=stage_plan(row.get('Dev Stage',''))
    baseline=row.get('Jira Stage Values') or {}
    for label in ('Analysis Stage','UX Stage','Test Stage'):
        value=row.get(label,'')
        if label in baseline and value != baseline[label]:
            if value != '': basket_stages(value)
            plan[label]=value
    return ordered(plan)

def writable(plan, mapping):
    """The plan without UX when no Jira field is chosen for UX Stage: Jira's UX Stage is then left alone."""
    mapped=isinstance(mapping,dict) and mapping.get('UX Stage')
    return {label:value for label,value in plan.items() if label!='UX Stage' or mapped}

def mapping_labels(rules, raw):
    """Stages a saved write mapping must name: the managed ones except UX, which may stay unmapped, and any it maps."""
    managed=managed_stages(rules)
    return [label for label in STAGES if (label in managed and label!='UX Stage') or raw.get(label)]

def describe_plan(plan):
    return ', '.join(f"{label.split()[0]} {plan[label] or '(blank)'}" for label in STAGES if label in plan)

def validate_mapping(mapping, info, labels=None):
    labels=list(labels or STAGES)
    if not isinstance(mapping,dict): raise JiraError('Map the stage fields before applying changes to Jira.')
    missing=[label for label in labels if not mapping.get(label)]
    if missing: raise JiraError('Map '+', '.join(missing)+' before applying changes to Jira.')
    chosen={label:mapping[label] for label in labels}
    if len(set(chosen.values()))!=len(chosen): raise JiraError('Each stage must use a different Jira field.')
    known={f['id']:f['name'].strip().casefold() for f in info['fields']}
    for label,fid in chosen.items():
        if not re.fullmatch(r'customfield_\d+',str(fid)) or known.get(fid) not in ALIASES[label]:
            raise JiraError(f'Select the Jira {label} field. Analysis Stage also accepts the name Analyses Stage.')
    return chosen

def encode_stage(metadata, stage, label):
    if 'set' not in metadata.get('operations',[]): raise JiraError(f'{label} is not editable for this Story.')
    schema=metadata.get('schema') or {}; typ=schema.get('type'); allowed=metadata.get('allowedValues')
    if stage=='':
        if metadata.get('required'): raise JiraError(f'Jira requires {label}; it cannot be cleared. No stages were changed.')
        return [] if typ=='array' else None
    selected=None
    if allowed is not None:
        matches=[item for item in allowed if not (isinstance(item,dict) and item.get('disabled')) and one(item,label)==stage]
        if len(matches)!=1: raise JiraError(f'{stage} is not a unique allowed option for {label}. No stages were changed.')
        selected=matches[0]
    if typ=='string': return stage
    if typ=='option' or (typ=='array' and schema.get('items')=='option'):
        if not isinstance(selected,dict) or not selected.get('id'):
            raise JiraError(f'{label} needs a known Jira option ID for {stage}. Ask your Jira administrator to make that option available.')
        result={'id':str(selected['id'])}
        return [result] if typ=='array' else result
    if typ=='array' and schema.get('items')=='string': return [stage]
    raise JiraError(f'{label} uses an unsupported Jira field type. No stages were changed.')

def inspect_issue(client,key,mapping):
    result=client.request('/issue/'+key+'?fields=issuetype,'+','.join(mapping.values()))
    if result.get('key')!=key: raise JiraError('Jira returned a different issue identity.')
    fields=result.get('fields') or {}
    if str((fields.get('issuetype') or {}).get('name','')).casefold()!='story':
        raise JiraError('Only Story issue stages can be updated.')
    return {label:one(fields.get(fid),label) for label,fid in mapping.items()}

def journal(connection,key,state,payload):
    with connection() as c:
        c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                  ('jira_write:'+key,json.dumps({'state':state,'time':time.strftime('%Y-%m-%d %H:%M:%S'),**payload})))

def handle_stage(session,body,connection,validate):
    key=body.get('key','')
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',key): raise JiraError('Invalid Story issue key.')
    if body.get('apply') is not True: raise JiraError('Use Apply changes to Jira to send staged edits.')
    with connection() as c:
        rules=plan_rules(c)
        found=c.execute('SELECT data FROM stories WHERE key=?',(key,)).fetchone()
        pending=c.execute('SELECT value FROM metadata WHERE key=?',('jira_write:'+key,)).fetchone()
    plan=writable(stage_plan(body.get('stage'),rules,json.loads(found['data']) if found else None,body.get('activities')),body.get('mapping'))
    # Only the managed stages are mapped, compared, and written.
    mapping=validate_mapping(body.get('mapping'),session['info'],list(plan))
    if not found: raise JiraError('Select an imported planning Story. Dependency-only Stories are read-only.')
    row=json.loads(found['data'])
    if row.get('Source')!='Jira': raise JiraError('Import this Story from Jira first. Sample and manually added Stories cannot write to Jira.')
    if not row.get('Local Dev Stage'): raise JiraError('This Story has no pending Dev Stage edit.')
    if row.get('Stage Draft Version',0)!=body.get('expectedRevision',0): raise JiraError('This Story draft changed. Refresh the pending list before applying it.')
    if row.get('Dev Stage','')!=body.get('expectedStage'):
        raise JiraError('The local Dev Stage changed. Refresh before saving again.')
    if plan['Dev Stage']!=row.get('Dev Stage',''): raise JiraError('Apply must use the saved local Dev Stage draft.')
    updated=dict(row, **plan)
    updated['Jira Dev Stage']=plan['Dev Stage'];updated['Local Dev Stage']=False
    updated=validate(updated)
    client=session['client']
    before=inspect_issue(client,key,mapping)
    # A failed request may have reached Jira. A successful read reconciles it without retrying PUT.
    if pending:
        previous=json.loads(pending['value'])
        if previous.get('state') in ['sending','unconfirmed']:
            if before==previous.get('plan') and previous.get('mapping')==mapping:
                journal(connection,key,'verified',{'plan':before,'mapping':mapping})
            else:
                raise JiraError('A previous Jira save is unconfirmed. Use Check Jira save status before making another change.')
    if before!=plan:
        edit=client.request('/issue/'+key+'/editmeta').get('fields',{})
        payload={}
        for label,fid in mapping.items():
            if fid not in edit: raise JiraError(f'{label} is unavailable on this Story edit screen. No stages were changed.')
            payload[fid]=encode_stage(edit[fid],plan[label],label)
        journal(connection,key,'sending',{'plan':plan,'mapping':mapping,'before':before,'draftVersion':row.get('Stage Draft Version',0)})
        try:
            client.request('/issue/'+key,{'fields':payload},method='PUT')
        except JiraError as error:
            journal(connection,key,'unconfirmed',{'plan':plan,'mapping':mapping,'before':before,'draftVersion':row.get('Stage Draft Version',0)})
            raise JiraError('Jira did not confirm the stage update: '+str(error)+' The local plan was not changed. Use Check Jira save status; the request will not be retried automatically.',code=error.code,status=error.status) from None
        try: after=inspect_issue(client,key,mapping)
        except JiraError as error:
            journal(connection,key,'unconfirmed',{'plan':plan,'mapping':mapping,'before':before,'draftVersion':row.get('Stage Draft Version',0)})
            raise JiraError('Jira accepted the update, but the saved values could not be verified. Use Check Jira save status. The local plan is unchanged.',code=error.code,status=error.status) from None
        if after!=plan:
            journal(connection,key,'unconfirmed',{'plan':plan,'mapping':mapping,'before':before,'draftVersion':row.get('Stage Draft Version',0),'observed':after})
            raise JiraError('The stages returned by Jira differ from the requested schedule. Use Check Jira save status. The local plan is unchanged.')
    # Commit local state only after all three Jira values have been verified.
    try:
        with connection() as c:
            latest=c.execute('SELECT data FROM stories WHERE key=?',(key,)).fetchone()
            if not latest: raise JiraError('Jira stages were saved, but the local Story was removed. Re-import it.')
            current=json.loads(latest['data'])
            # Keep a newer local draft if another tab edited while the Jira request was running.
            same_draft=(current.get('Stage Draft Version',0)==row.get('Stage Draft Version',0) and current.get('Dev Stage','')==row.get('Dev Stage',''))
            if same_draft: current.update({k:updated[k] for k in list(plan)+['Jira Dev Stage','Local Dev Stage']}); current.pop('Jira Stage Values',None)
            else: current['Jira Dev Stage']=plan['Dev Stage']
            c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps(current),key))
            c.execute('DELETE FROM dependency_stories WHERE key=?',(key,))
            c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('jira_write:'+key,json.dumps({'state':'verified','plan':plan,'mapping':mapping,'draftVersion':row.get('Stage Draft Version',0)})))
    except sqlite3.Error:
        raise JiraError('The three stages were saved and verified in Jira, but the local database could not be updated. Use Check Jira save status after restoring database access.') from None
    return {'message':('Cleared in Jira: '+', '.join(label.split()[0] for label in plan)+'.' if plan['Dev Stage']=='' else 'Saved and verified in Jira: '+describe_plan(plan)+'.')+(' A newer local draft remains pending.' if not same_draft else ''), 'stages':plan,'newerDraft':not same_draft}

def check_status(session,body,connection):
    key=body.get('key','')
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',key): raise JiraError('Invalid Story key.')
    with connection() as c:
        record=c.execute('SELECT value FROM metadata WHERE key=?',('jira_write:'+key,)).fetchone()
    if not record: return {'message':'No pending Jira save for this Story.'}
    saved=json.loads(record['value']);mapping=validate_mapping(saved['mapping'],session['info'],list(saved['mapping']))
    actual=inspect_issue(session['client'],key,mapping)
    with connection() as c:
        row=c.execute('SELECT data FROM stories WHERE key=?',(key,)).fetchone()
        if actual==saved['plan'] and row:
            data=json.loads(row['data'])
            same_draft=(data.get('Stage Draft Version',0)==saved.get('draftVersion',0) and data.get('Dev Stage','')==saved['plan']['Dev Stage'])
            if same_draft:
                data.update(actual);data['Local Dev Stage']=False;data.pop('Jira Stage Values',None)
            data['Jira Dev Stage']=actual['Dev Stage']
            c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps(data),key))
        c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('jira_write:'+key,json.dumps({'state':'verified' if actual==saved['plan'] else 'checked','plan':saved['plan'],'mapping':mapping,'observed':actual})))
    return {'message':('Confirmed saved in Jira. Matching local draft reconciled; any newer draft is kept. ' if actual==saved['plan'] else 'Jira does not currently match the requested schedule; your local plan is unchanged. ')+', '.join(f'{k}: {v or "(blank)"}' for k,v in actual.items()),'stages':actual}
