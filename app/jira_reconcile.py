"""Confirm changed Jira basket membership before removing any active record."""
import json,re,time
from jira_client import one,values,JiraError,ReadWarnings,bulk_issues
from team_scope import in_scope,canonical_team,TEAMS

def find_departures(client,connection,matched,mapping,selected_team=None):
    field=mapping.get('Basket');team_field=mapping.get('Related Teams');departures=[];warnings=ReadWarnings()
    if not field:
        warnings.incomplete('Basket is not mapped; removed-basket reconciliation was skipped.')
        return departures,warnings
    with connection() as c:existing=[json.loads(r['data']) for r in c.execute('SELECT data FROM stories')]
    candidates=[old for old in existing if in_scope(old)
                and (not selected_team or canonical_team(old.get('Team'))==selected_team or selected_team in (old.get('Teams') or []))
                and old.get('Source')=='Jira' and old['Issue Key'] not in matched]
    print(f'Jira reconciliation: {len(candidates)} candidate issues',flush=True)
    try:
        fetched=bulk_issues(client,[old['Issue Key'] for old in candidates],[x for x in [field,team_field] if x])
    except ValueError as error:
        if isinstance(error,JiraError) and error.code=='JIRA_AUTH_REQUIRED': raise
        warnings.incomplete('Basket reconciliation could not be verified; existing stories kept. '+str(error))
        return [],warnings
    not_returned=[]
    for old in candidates:
        key=old['Issue Key']
        try:
            if key not in fetched:
                # Deleted in Jira, or hidden from this account: kept. On the shared server it is not named to
                # someone who may not be allowed to see it.
                not_returned.append(key);continue
            issue=fetched[key]
            fields=issue.get('fields',{})
            if field not in fields:raise JiraError('Jira did not return the mapped Basket field.')
            label=one(fields[field],'Basket');match=re.fullmatch(r'(\d+)(?:\s*\([^)]*\))?',label)
            if label and not match:raise JiraError('Unrecognized Basket value.')
            basket=match[1] if match else ''
            moved_team=False;teams=[]
            if team_field:
                if team_field not in fields:raise JiraError('Jira did not return Related Teams.')
                teams=sorted({canonical_team(x) for x in values(fields[team_field])}&set(TEAMS))
                moved_team=(selected_team or canonical_team(old.get('Team'))) not in teams
            if basket!=old.get('Basket','') or moved_team:
                # teams: the planner teams Jira still lists; when one remains, the Story stays with it.
                departures.append({'key':key,'oldBasket':old.get('Basket',''),'newBasket':basket,'teams':teams,'reason':'Jira team no longer includes the selected team' if moved_team else 'Jira Basket changed to '+(basket or '(empty)')})
        except ValueError as e:warnings.incomplete(key+': kept locally because basket change could not be verified. '+str(e))
    if not_returned:
        from jira_visibility import enabled
        named='' if enabled() else ': '+', '.join(not_returned[:20])+(', …' if len(not_returned)>20 else '')
        warnings.append(f'{len(not_returned)} saved Stories were not returned by Jira (deleted, or not visible to your account) and were kept{named}.')
    return departures,warnings

def archive(c,row,reason):
    c.execute('INSERT INTO archived_stories VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data,reason=excluded.reason,archived_at=excluded.archived_at',(row['Issue Key'],json.dumps(row),reason,time.strftime('%Y-%m-%d %H:%M:%S')))
