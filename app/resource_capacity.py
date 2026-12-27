"""Basket TSR budgets and person allocations. All Jira resource operations are reads."""
import json, math, re, time
from frozen_paths import data_file
import org_config
DEFAULT_BASKET=org_config.default_basket()
DEFAULT_BASKET_LABEL=org_config.default_basket_label()
_KEY_MATCH=re.search(r'\(([^)]+)\)',DEFAULT_BASKET_LABEL)
DEFAULT_OBJECT_KEY=_KEY_MATCH.group(1).strip() if _KEY_MATCH else 'ASSET-1001'
CATALOG=json.loads(data_file("resource_catalog.json").read_text(encoding="utf-8"))
SCHEDULE=json.loads(data_file(org_config.schedule_file()).read_text(encoding="utf-8"))
TEST_STAGE_DAYS=[0,10,10,10,9,9,9,0]
def preset_keys(basket):
    return {org_config.strip_team_prefix(r['Related Teams']):r['PUT Key'] for r in CATALOG if str(r['Basket'])==basket and r['Type'] in ('Dev','Functional Test') and org_config.strip_team_prefix(r['Related Teams']) in TEAMS}
from team_scope import TEAMS, is_test_team
DEFAULT={'enabled':True,'basket':DEFAULT_BASKET,'objectKey':DEFAULT_OBJECT_KEY,'startDate':SCHEDULE[0]['gregorianStart'] if SCHEDULE else '2026-09-23','durationSource':'User-supplied basket object attributes','devWorkDays':56,'testWorkDays':57,'workingHour':6,'stageDays':[x['workingDays'] for x in SCHEDULE],'resourceKeys':preset_keys(DEFAULT_BASKET)}
_CF=org_config.custom_fields()
FIELDS={'plannable':_CF.get('Plannable','customfield_10123'),'skill':_CF.get('Skill','customfield_10133'),'tsr':_CF.get('TSRCapacity','customfield_10121'),'basket':_CF.get('Basket','customfield_10102'),'team':_CF.get('Related Teams','customfield_10101')}
# A team's resources are the Resource subtasks of its Team issue in the basket.
TEAM_JQL='issuetype = Team'
BASKET_LABEL=re.compile(r'(\d+)(?:\s*\([^)]*\))?')
def load(c,basket):
    r=c.execute('SELECT value FROM metadata WHERE key=?',('resource_config:'+basket,)).fetchone()
    config=json.loads(r['value']) if r else dict(DEFAULT,stageDays=list(DEFAULT['stageDays']),resourceKeys=dict(DEFAULT['resourceKeys'])) if basket==DEFAULT_BASKET else {'enabled':True,'basket':basket,'devWorkDays':None,'workingHour':6,'stageDays':[None]*8,'resourceKeys':{}}
    # Existing basket settings predate the separate testing total.
    config.setdefault('testWorkDays',57 if basket==DEFAULT_BASKET else config.get('devWorkDays'))
    # Keys in use: saved keys, then the catalog's presets, then keys found in Jira by the Team issue
    # search, then keys chosen by hand in Settings (these win).
    presets=preset_keys(basket)
    found={t:k for t,k in (config.get('jiraResourceKeys') or {}).items() if t in TEAMS and k}
    config['enabled']=True
    manual={t:k for t,k in (config.get('manualResourceKeys') or {}).items() if t in TEAMS and k}
    config.update(resourceKeys={**config.get('resourceKeys',{}),**presets,**found,**manual},presetResourceKeys=presets,jiraResourceKeys=found,manualResourceKeys=manual)
    if basket==DEFAULT_BASKET:
        config['schedule']=SCHEDULE
        if config.get('presetVersion',0)<1:
            config.update(devWorkDays=56,stageDays=[x['workingDays'] for x in SCHEDULE],presetVersion=1)
            c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('resource_config:'+basket,json.dumps(config)))
    config.setdefault('testStageDays',list(TEST_STAGE_DAYS if basket==DEFAULT_BASKET else config['stageDays']))
    return config

def basket_work_days(config,team,basket=None):
    if is_test_team(team):
        return config.get('testWorkDays',57 if str(basket or config.get('basket'))==DEFAULT_BASKET else config.get('devWorkDays'))
    return config.get('devWorkDays')

def team_stage_days(config,team):
    return config.get('testStageDays',TEST_STAGE_DAYS if str(config.get('basket'))==DEFAULT_BASKET else config['stageDays']) if is_test_team(team) else config['stageDays']

def save_config(c,body):
    basket=str(body.get('basket',''))
    if not re.fullmatch(r'\d+',basket):raise ValueError('Invalid basket.')
    config=load(c,basket)
    days=number(body.get('devWorkDays'), 'Basket development working days',positive=True)
    test_days=number(body.get('testWorkDays',config.get('testWorkDays') or days), 'Basket test working days',positive=True)
    stage_days=body.get('stageDays')
    if not isinstance(stage_days,list) or len(stage_days)!=8:raise ValueError('Enter eight stage day values; blanks are allowed.')
    stage_days=[None if x is None or x=='' else number(x,'Stage working days') for x in stage_days]
    if sum(x or 0 for x in stage_days)>days+1e-8:raise ValueError('Stage working days must not exceed basket development working days.')
    test_stage_days=body.get('testStageDays',config['testStageDays'])
    if not isinstance(test_stage_days,list) or len(test_stage_days)!=8:raise ValueError('Enter eight test stage day values; blanks are allowed.')
    test_stage_days=[None if x is None or x=='' else number(x,'Test stage working days') for x in test_stage_days]
    if sum(x or 0 for x in test_stage_days)>test_days+1e-8:raise ValueError('Test stage working days must not exceed basket test working days.')
    updates=body.get('resourceKeys',{})
    if not isinstance(updates,dict) or any(t not in TEAMS or (v and not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',str(v).strip())) for t,v in updates.items()):raise ValueError('Enter valid resource keys for the selected team.')
    presets=preset_keys(basket);found=config['jiraResourceKeys'];manual=dict(config['manualResourceKeys']);keys=dict(config.get('resourceKeys',{}))
    for team,value in updates.items():
        value=str(value or '').strip().upper()
        # A key other than Jira's (or the catalog's, before Jira was read) is chosen by hand and wins;
        # empty or that key goes back to it.
        if value and value!=(found.get(team) or presets.get(team)):manual[team]=value
        else:manual.pop(team,None)
        keys[team]=value
    keys={**keys,**presets,**found,**manual}
    config.update(devWorkDays=days,testWorkDays=test_days,stageDays=stage_days,testStageDays=test_stage_days,resourceKeys={t:v for t,v in keys.items() if t in TEAMS and v},manualResourceKeys=manual)
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',('resource_config:'+basket,json.dumps(config)))
    return config

def number(v,label,positive=False):
    if v is None or isinstance(v,bool):raise ValueError(label+' is missing or invalid.')
    try:n=float(v)
    except (ValueError,TypeError):raise ValueError(label+' must be numeric.')
    if not math.isfinite(n) or n<0 or n>1000000 or (positive and n==0):raise ValueError(label+' is out of range.')
    return n

def values(v):
    if v is None:return []
    if isinstance(v,list):return [s for x in v for s in values(x)]
    if isinstance(v,dict):return values(v.get('value',v.get('name',v.get('label',v.get('objectKey','')))))
    return [str(v)]

def jira_fields(mapping=None):
    """FIELDS, plus the Related Teams and Basket fields found by name when connecting (read first)."""
    mapping=mapping or {}
    pick=lambda name,default:list(dict.fromkeys(f for f in (mapping.get(name),default) if f))
    return dict(FIELDS,teams=pick('Related Teams',FIELDS['team']),baskets=pick('Basket',FIELDS['basket']))

def team_fields(fields):
    return ['summary','issuetype','subtasks',fields['tsr'],*fields['teams'],*fields['baskets']]

def field_values(f,ids):
    return [v for i in ids for v in values(f.get(i))]

def team_matches(team,f,fields):
    """Whether the issue names exactly this team (in Related Teams, else in its summary):
    'team-Framework' is Framework; 'team-A-Framework' and 'team-FrameworkTest' are not."""
    prefix=org_config.team_prefix()
    prefix_re=f'(?:{re.escape(prefix)})?' if prefix else ''
    exact=re.compile(r'(?<![\w-])'+prefix_re+re.escape(team)+r'(?![\w-])',re.I)
    return any(exact.search(text) for text in field_values(f,fields['teams']) or [str(f.get('summary',''))])

def find_team_issue(client,team,label,fields=None):
    """Key of the team's Team issue in the basket whose Jira value is `label`, e.g. '2603 (ASSET-1001)'."""
    fields=fields or jira_fields()
    jql=TEAM_JQL+' AND Basket = '+json.dumps(label,ensure_ascii=False)
    found=[i['key'] for i in client.search_all(jql,team_fields(fields)) if team_matches(team,i['fields'],fields)]
    display=org_config.format_team_name(team)
    if not found:raise ValueError(f'No Team issue for {display} was found in Jira with {jql}. Enter its key in Settings → Resource capacity.')
    if len(found)>1:raise ValueError(f'Jira has {len(found)} Team issues for {display} in basket {label}: {", ".join(found)}. Enter the right one in Settings → Resource capacity.')
    return found[0]

def basket_options(labels):
    """One {basket, label} per basket, newest first; the label is Jira's value, e.g. '2603 (ASSET-1001)'."""
    found={}
    for label in labels:
        label=str(label or '').strip();match=BASKET_LABEL.fullmatch(label)
        if match and len(label)>len(found.get(match[1],'')):found[match[1]]=label
    return [{'basket':b,'label':found[b]} for b in sorted(found,key=int,reverse=True)]

def jira_basket_labels(client,fields=None):
    """Basket values of the Team issues created in Jira in the last year."""
    fields=fields or jira_fields()
    return {v for i in client.search_all(TEAM_JQL+' AND created >= -365d',fields['baskets']) for v in field_values(i['fields'],fields['baskets'])}

def local_basket_labels(c):
    """Basket values already known here: basket settings (their CMDB key, or the value their
    resources were fetched with), and saved Stories."""
    labels={f"{DEFAULT['basket']} ({DEFAULT['objectKey']})"}
    for r in c.execute("SELECT value FROM metadata WHERE key LIKE 'resource_config:%'"):
        config=json.loads(r['value'])
        if config.get('objectKey'):labels.add(f"{config.get('basket')} ({config['objectKey']})")
        if config.get('basketLabel'):labels.add(config['basketLabel'])
    labels.update(r[0] for r in c.execute("SELECT DISTINCT json_extract(data,'$.\"Basket Label\"') FROM stories") if r[0])
    return labels

def basket_label(labels,basket):
    """The label among `labels` for this basket number, or ''."""
    return next((o['label'] for o in basket_options(labels) if o['basket']==basket),'')

def fetch_team(client,team,basket,issue_key,fields=None):
    fields=fields or jira_fields()
    from jira_client import bulk_issues
    # Fresh: adding a Resource sub-task may not mark its Team issue as updated, so a saved copy could miss a person.
    parent=bulk_issues(client,[issue_key],team_fields(fields),fresh=True).get(issue_key)
    if not parent: raise ValueError('Resource parent was not returned by Jira.')
    f=parent.get('fields',{})
    basket_values=' '.join(field_values(f,fields['baskets']))
    if not basket_values:basket_values=str(f.get('summary',''))
    if not re.search(r'(?<!\d)'+re.escape(basket)+r'(?!\d)',basket_values):raise ValueError(issue_key+': basket could not be confirmed as '+basket+'.')
    if not team_matches(team,f,fields):raise ValueError(issue_key+': team could not be confirmed as '+team+'.')
    tsr=number(f.get(FIELDS['tsr']),issue_key+' TSRCapacity')
    subtasks=f.get('subtasks')
    if not isinstance(subtasks,list) or not subtasks:raise ValueError(issue_key+': no person resource subtasks found.')
    if len(subtasks)>500:raise ValueError('Too many resource subtasks.')
    keys=[child.get('key','') for child in subtasks]
    child_fields=['parent','issuetype','status','assignee',FIELDS['plannable'],FIELDS['skill']]
    children=bulk_issues(client,keys,child_fields)
    if set(children)!=set(keys): raise ValueError('Incomplete resource result. Previous snapshot retained.')
    people=[];seen=set();warnings=[]
    for child in subtasks:
        k=child.get('key','')
        if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*-\d+',k):raise ValueError('Invalid resource subtask key.')
        item=children[k];sf=item.get('fields',{})
        if sf.get('parent',{}).get('key')!=issue_key or str(sf.get('issuetype',{}).get('name','')).lower()!='resource':raise ValueError(k+': expected a Resource subtask of '+issue_key+'.')
        # An archived Resource is a person no longer in the team; Jira keeps it without Plannable.
        if str((sf.get('status') or {}).get('name','')).strip().casefold()=='archived':continue
        person=sf.get('assignee') or {};pid=person.get('key') or person.get('accountId') or person.get('name')
        if not pid:raise ValueError(k+': resource assignee is missing.')
        if pid in seen:raise ValueError(k+': duplicate person in team resources. Resolve duplicates before refreshing.')
        name=person.get('displayName') or person.get('name') or pid
        seen.add(pid);rate=number(sf.get(FIELDS['plannable']),f'{k} ({name}) Plannable')
        if rate>1:raise ValueError(k+': Plannable must be between 0 and 1.')
        skills=values(sf.get(FIELDS['skill']));normalized={re.sub(r'[^a-z0-9]','',s.lower()) for s in skills};tech='java' if 'java' in normalized and not normalized&{'net','dotnet'} else 'dotnet' if normalized&{'net','dotnet'} and 'java' not in normalized else 'unclassified'
        people.append({'id':pid,'name':name,'resourceKey':k,'plannable':rate,'skill':skills,'technology':tech})
    if not people:raise ValueError(issue_key+': every person resource is archived in Jira.')
    total=sum(p['plannable'] for p in people)
    if not total and tsr:raise ValueError(issue_key+': positive TSRCapacity with zero total Plannable.')
    for p in people:p['basketHours']=tsr*p['plannable']/total if total else 0
    return {'team':team,'basket':basket,'resourceKey':issue_key,'tsrCapacity':tsr,'totalPlannable':total,'people':people,'warnings':warnings,'importedAt':time.strftime('%Y-%m-%d %H:%M:%S')}

def all_state(c):
    # Every workspace load reads this: one query for all snapshots instead of one per team and basket.
    baskets={DEFAULT_BASKET};snapshots={}
    tech_splits=org_config.team_tech_split()
    for r in c.execute("SELECT key,value FROM metadata WHERE key LIKE 'resource_config:%' OR key LIKE 'resource_snapshot:%'"):
        baskets.add(r['key'].split(':')[1])
        if r['key'].startswith('resource_snapshot:'):snapshots[r['key']]=r['value']
    result={}
    for basket in baskets:
        config=load(c,basket);teams={}
        for team in TEAMS:
            raw=snapshots.get(f'resource_snapshot:{basket}:{team}')
            if raw is not None:
                teams[team]=json.loads(raw)
                if team in tech_splits:
                    stale=f'{team} pool totals are unavailable until corrected.'
                    teams[team]['warnings']=[w for w in teams[team].get('warnings',[]) if stale not in w]
        result[basket]={'config':config,'teams':teams}
    return result

def visible_snapshot(c, team, basket, session=None):
    """A cached team snapshot with the same viewer boundary as the workspace/export."""
    from jira_visibility import filter_resources
    row = c.execute('SELECT value FROM metadata WHERE key=?', (f'resource_snapshot:{basket}:{team}',)).fetchone()
    if not row:
        return None
    try:
        snapshot = json.loads(row[0])
        if not isinstance(snapshot, dict): return None
    except (ValueError, TypeError):
        return None
    state = {basket: {'config': {}, 'teams': {team: snapshot}}}
    return filter_resources(session, state)[basket]['teams'].get(team)


def effective(raw,state):
    tech_splits=org_config.team_tech_split()
    out=[]
    for basket,state_basket in state.items():
        config=state_basket['config']
        for team in TEAMS:
            snap=state_basket['teams'].get(team)
            valid=bool(snap and snap.get('resourceKey')==config['resourceKeys'].get(team))
            work_days=basket_work_days(config,team,basket)
            split=tech_splits.get(team)
            for tech in (list(split.keys()) if split else ['']):
                # Split the team TSR by org_config teamTechSplit when configured; resource Skill labels do not gate pool capacity.
                budget=snap['tsrCapacity']*(split[tech] if split else 1) if valid else None
                for i,days in enumerate(team_stage_days(config,team),1):
                    hours=budget*days/work_days if budget is not None and days is not None and work_days else None
                    out.append({'team':team,'basket':basket,'sprint':f'{basket}-{i:02}','technology':tech,'hours':hours,'source':'TSRCapacity','status':'ready' if hours is not None else 'unknown'})
    return out
