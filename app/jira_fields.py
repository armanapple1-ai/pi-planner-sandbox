"""Queued edits of Story fields other than Dev Stage, and their verified Jira write-back.

An edit changes the local value at once (so planning and capacity reflect it) and records the
Jira value it replaced in row['Jira Values']. Nothing reaches Jira until Apply changes to Jira.
"""
import json
import re
from jira_client import JiraError, values
from jira_writeback import encode_stage, read_rules

# label -> how the value is edited and where it lives in Jira.
EDITABLE={
    'Summary':{'kind':'text','jira':'summary'},
    'Assignee':{'kind':'user','jira':'assignee'},
    'Priority':{'kind':'choice','jira':'priority'},
    'Labels':{'kind':'labels','jira':'labels'},
    'Dev Time':{'kind':'number','mapped':'Dev Time'},
    'Business Service':{'kind':'choice','mapped':'Business Service'},
    'Root Cause Description':{'kind':'multiline','mapped':'Root Cause Description'},
    'Analysis Stage':{'kind':'stage','stage':True},
    'UX Stage':{'kind':'stage','stage':True},
    'Test Stage':{'kind':'stage','stage':True},
}
STAGE_PATTERN=r'\d+-0[1-8]'

def multiline_text(value):
    return value.replace('\r\n','\n').replace('\r','\n').strip()

def current(row, label):
    if label=='Assignee': return {'name':row.get('Assignee ID') or '','displayName':row.get('Assignee') or ''}
    if label=='Labels': return list(row.get('Labels') or [])
    return row.get(label)

def comparable(label, value):
    """Normal form used to decide whether two values are the same edit."""
    if label=='Assignee': return (value or {}).get('name','') if isinstance(value,dict) else str(value or '')
    if label=='Labels': return sorted(str(x) for x in (value or []))
    if label=='Dev Time': return None if value in (None,'') else float(value)
    if EDITABLE.get(label,{}).get('kind')=='multiline' and isinstance(value,str): return multiline_text(value)
    return str(value or '').strip()

def normalize(row, label, value):
    spec=EDITABLE.get(label)
    if not spec: raise ValueError(f'{label} cannot be edited here.')
    kind=spec['kind']
    if kind=='text':
        value=str(value or '').strip()
        if not value: raise ValueError('Summary cannot be empty.')
        if len(value)>255: raise ValueError('Summary must be 255 characters or fewer.')
        return value
    if kind=='multiline':
        if not isinstance(value,str): raise ValueError(f'{label} must be text.')
        return multiline_text(value)
    if kind=='number':
        if value in (None,''): return None
        try: number=float(value)
        except (TypeError,ValueError): raise ValueError('Dev Time must be a number of hours.') from None
        if not 0<=number<=1000000: raise ValueError('Dev Time must be between 0 and 1,000,000 hours.')
        return number
    if kind=='labels':
        items=value if isinstance(value,list) else re.split(r'[,\s]+',str(value or ''))
        items=[str(x).strip() for x in items if str(x).strip()]
        if any(len(x)>255 for x in items): raise ValueError('Each label must be 255 characters or fewer.')
        return sorted(dict.fromkeys(items))
    if kind=='user':
        if not value: return {'name':'','displayName':''}
        if not isinstance(value,dict) or not str(value.get('name','')).strip():
            raise ValueError('Choose an assignee from the list.')
        return {'name':str(value['name']).strip(),'displayName':str(value.get('displayName') or value['name']).strip()}
    if kind=='stage':
        value=str(value or '').strip()
        if value and not re.fullmatch(STAGE_PATTERN,value): raise ValueError(f'{label} must use basket-01 through basket-08, or be blank.')
        basket=str(row.get('Basket') or '')
        if value and basket and not value.startswith(basket+'-'): raise ValueError(f'{label} must belong to basket {basket}.')
        return value
    value=str(value or '').strip()
    if len(value)>255: raise ValueError(f'{label} must be 255 characters or fewer.')
    return value

def assign(row, label, value):
    if label=='Assignee':
        row['Assignee']=value.get('displayName',''); row['Assignee ID']=value.get('name','')
    else:
        row[label]=value

def save_edit(c, body, validate, owner):
    """Queue (or revert, when value is null) a local edit for one field of one Story."""
    key=body.get('key'); label=body.get('field')
    from private_drafts import read, save
    row=read(c,owner,key)
    if row.get('Draft Conflict'): raise ValueError(row['Draft Conflict'])
    if label not in EDITABLE: raise ValueError(f'{label} cannot be edited here.')
    if EDITABLE[label].get('stage') and read_rules(c).get(label)!='none':
        raise ValueError(f'{label} is set from the Dev Stage by your Stage rules. Set {label} to Don’t update in Settings to edit it directly.')
    jira_values=dict(row.get('Jira Values') or {})
    if body.get('value') is None:
        if label not in jira_values: return row
        assign(row,label,jira_values.pop(label))
    else:
        value=normalize(row,label,body['value'])
        original=jira_values[label] if label in jira_values else current(row,label)
        assign(row,label,value)
        if row.get('Source')=='Jira':
            if comparable(label,value)==comparable(label,original): jira_values.pop(label,None)
            else: jira_values[label]=original
    row['Jira Values']=jira_values
    validate(row)
    return save(c,owner,row)

def keep_pending(old, incoming):
    """On Jira import, keep local edits that Jira does not already match; refresh their originals."""
    pending=dict(old.get('Jira Values') or {})
    kept={}
    for label in pending:
        if label not in EDITABLE: continue
        fresh=current(incoming,label); local=current(old,label)
        if comparable(label,fresh)==comparable(label,local): continue
        kept[label]=fresh
        assign(incoming,label,local)
    incoming['Jira Values']=kept
    return incoming

# ---- Jira write-back -------------------------------------------------------------------------

def field_ids(session, connection, labels):
    from jira_routes import saved_write_config
    with connection() as c:
        saved=c.execute('SELECT value FROM metadata WHERE key=?',('jira_config',)).fetchone()
    read_mapping={**(session['info'].get('mapping') or {}),**((json.loads(saved['value']).get('mapping') or {}) if saved else {})}
    write_mapping={**(session['info'].get('writeMapping') or {}),**saved_write_config(connection)}
    ids={}
    for label in labels:
        spec=EDITABLE[label]
        fid=spec.get('jira') or (read_mapping.get(spec['mapped']) if 'mapped' in spec else write_mapping.get(label))
        if not fid or not (fid in ('summary','assignee','priority','labels') or re.fullmatch(r'customfield_\d+',str(fid))):
            raise JiraError(f'Map the Jira field for {label} before applying this edit.')
        ids[label]=fid
    if len(set(ids.values()))!=len(ids): raise JiraError('Two edited fields map to the same Jira field. Review the field mappings.')
    return ids

def pick_allowed(meta, label, wanted):
    allowed=[item for item in (meta.get('allowedValues') or []) if not (isinstance(item,dict) and item.get('disabled'))]
    if not allowed: return None
    matches=[item for item in allowed if any(v.casefold()==wanted.casefold() for v in values(item))]
    if len(matches)!=1: raise JiraError(f'“{wanted}” is not an allowed {label} value in Jira. No fields were changed.')
    return matches[0]

def encode(meta, label, value):
    if 'set' not in meta.get('operations',[]): raise JiraError(f'{label} is not editable for this Story in Jira.')
    kind=EDITABLE[label]['kind']
    if kind=='stage': return encode_stage(meta,value,label)
    schema=meta.get('schema') or {}; typ=schema.get('type'); items=schema.get('items')
    if kind=='multiline' and typ!='string':
        raise JiraError(f'{label} must be mapped to a Jira text field. No fields were changed.')
    empty=value in (None,'',[]) or (kind=='user' and not value.get('name'))
    if empty:
        if meta.get('required'): raise JiraError(f'Jira requires {label}; it cannot be cleared. No fields were changed.')
        return [] if typ=='array' else None
    if kind=='user' or typ=='user': return {'name':value['name']}
    if typ=='string': return str(value)
    if typ=='number': return float(value)
    if typ=='array' and items=='string': return value if isinstance(value,list) else [str(value)]
    if typ in ('priority','option') or (typ=='array' and items=='option'):
        wanted=[v.strip() for v in str(value).split(';') if v.strip()] if typ=='array' else [str(value)]
        chosen=[]
        for item in wanted:
            match=pick_allowed(meta,label,item)
            if match is None:
                if typ=='priority': chosen.append({'name':item}); continue
                raise JiraError(f'{label} has no option list in Jira. Ask your Jira administrator to make its options available.')
            chosen.append({'id':str(match['id'])} if match.get('id') else {'name':item})
        return chosen if typ=='array' else chosen[0]
    raise JiraError(f'{label} uses a Jira field type the planner cannot write yet ({typ or "unknown"}). No fields were changed.')

def observed(label, raw):
    if label=='Assignee': return {'name':(raw or {}).get('name') or (raw or {}).get('key') or '','displayName':(raw or {}).get('displayName','')}
    if label=='Labels': return sorted(str(x) for x in (raw or []))
    if label=='Dev Time': return None if raw in (None,'') else float(raw)
    if EDITABLE.get(label,{}).get('kind')=='multiline':
        if raw is None: return ''
        if not isinstance(raw,str): raise JiraError(f'Jira returned an unsupported value for {label}.')
        return multiline_text(raw)
    return '; '.join(values(raw))

def apply_fields(session, body, connection, validate):
    key=body.get('key','')
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',key): raise JiraError('Invalid Story issue key.')
    if body.get('apply') is not True: raise JiraError('Use Apply changes to Jira to send queued edits.')
    with connection() as c:
        found=c.execute('SELECT data FROM stories WHERE key=?',(key,)).fetchone()
    if not found: raise JiraError('Select an imported planning Story. Dependency-only Stories are read-only.')
    row=json.loads(found['data'])
    if row.get('Source')!='Jira': raise JiraError('Import this Story from Jira first. Sample and manually added Stories cannot write to Jira.')
    pending=dict(row.get('Jira Values') or {})
    if not pending: raise JiraError('This Story has no queued field edits.')
    labels=[label for label in EDITABLE if label in pending]
    ids=field_ids(session,connection,labels)
    wanted={label:current(row,label) for label in labels}
    client=session['client']
    edit=client.request('/issue/'+key+'/editmeta').get('fields',{})
    payload={}
    for label in labels:
        if ids[label] not in edit: raise JiraError(f'{label} is not on this Story’s Jira edit screen. No fields were changed.')
        payload[ids[label]]=encode(edit[ids[label]],label,wanted[label])
    try:
        client.request('/issue/'+key,{'fields':payload},method='PUT')
    except JiraError as error:
        raise JiraError('Jira did not confirm the field update: '+str(error)+' Your edits stay queued. Check the Story in Jira before applying again.',code=error.code,status=error.status) from None
    result=client.request('/issue/'+key+'?fields='+','.join(sorted(set(ids.values()))))
    fields=result.get('fields') or {}
    mismatched=[label for label in labels if comparable(label,observed(label,fields.get(ids[label])))!=comparable(label,wanted[label])]
    if mismatched: raise JiraError('Jira saved different values for '+', '.join(mismatched)+'. Your edits stay queued. Check the Story in Jira.')
    with connection() as c:
        latest=c.execute('SELECT data FROM stories WHERE key=?',(key,)).fetchone()
        if latest:
            data=json.loads(latest['data'])
            remaining=dict(data.get('Jira Values') or {})
            for label in labels:
                # Only clear an edit that did not change again while Jira was being updated.
                if comparable(label,current(data,label))==comparable(label,wanted[label]): remaining.pop(label,None)
            data['Jira Values']=remaining
            c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps(validate(data)),key))
    return {'message':'Saved and verified in Jira: '+', '.join(labels)+'.','fields':labels}

def search_users(session, body):
    query=str(body.get('query') or '').strip()
    if len(query)<2: return {'users':[]}
    from urllib.parse import quote
    found=session['client'].request('/user/search?username='+quote(query,safe='')+'&maxResults=10')
    if not isinstance(found,list): found=[]
    return {'users':[{'name':u.get('name') or u.get('key') or '','displayName':u.get('displayName') or u.get('name') or ''} for u in found if isinstance(u,dict) and (u.get('name') or u.get('key')) and u.get('active',True)]}
