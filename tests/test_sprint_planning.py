"""Offline Sprint Planning reads: exact Jira membership, estimates, identities, no writes."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import sprint_planning as sp
from jira_client import JiraError
from access_control import route_requirement

INFO={'username':'account-a','fields':[{'id':'cf_sprint','name':'Sprint'},{'id':'cf_dev','name':'Dev Time'},{'id':'cf_stage','name':'Dev Stage'}]}
SPRINTS=[{'id':1,'name':'old','state':'closed'},{'id':2,'name':'now','state':'active'},{'id':3,'name':'next','state':'future'}]
def issue(key,kind='Story',hours=None,sprints=None,assignee='alex',stage='2603-08',status='Open'):
    return {'key':key,'fields':{'issuetype':{'name':kind},'summary':key,'assignee':{'name':assignee,'displayName':assignee},
      'cf_dev':hours,'cf_sprint':[{'id':i,'name':'same name'} for i in ([2] if sprints is None else sprints)],'cf_stage':stage,'status':{'name':status}}}
class Client:
    def __init__(self,rows):self.rows=rows;self.calls=[]
    def search_all(self,jql,fields):self.calls.append((jql,fields));return self.rows
class Tests(unittest.TestCase):
    def run_read(self,rows,body=None):
        client=Client(rows)
        with patch.object(sp,'team_sprint_list',return_value={'sprints':SPRINTS,'allocationSprints':SPRINTS,'warnings':[]}):
            result=sp.handle({'client':client,'info':INFO},{'team':'Framework','sprint':2,**(body or {})})
        return result,client
    def test_membership_is_sprint_id_not_stage_or_name(self):
        rows=[issue('P-1',sprints=[2]),issue('P-2',sprints=[1],stage='2603-02'),issue('P-3',sprints=[]),issue('P-4',sprints=[1,2]),issue('P-5',kind='Task')]
        r,c=self.run_read(rows)
        self.assertEqual([s['Issue Key'] for s in r['issues']],['P-1','P-4'])
        self.assertIn('sprint = 2',c.calls[0][0]);self.assertIn('issuetype in (Story, Bug)',c.calls[0][0]);self.assertIn('cf_sprint',c.calls[0][1])
    def test_bug_defaults_but_zero_and_estimates_preserved(self):
        r,_=self.run_read([issue('P-1','Bug'),issue('P-2','Bug',0),issue('P-3','Bug',6.5),issue('P-4','Story'),issue('P-5','Story',0)])
        self.assertEqual([s['Planned Hours'] for s in r['issues']],[4,0,6.5,None,0])
        self.assertEqual([s['Bug Default Estimate'] for s in r['issues']],[True,False,False,False,False])
    def test_all_statuses_count_and_duplicates_do_not(self):
        r,_=self.run_read([issue('P-1',status='Cancelled'),issue('P-2',status='Done'),issue('P-2')]);self.assertEqual(len(r['issues']),2)
    def test_server_sprint_string_and_accountid(self):
        row=issue('P-1');row['fields']['cf_sprint']=['com.atlassian.greenhopper.service.sprint.Sprint@x[id=2,rapidViewId=4,state=ACTIVE,name=Same,goal=]']
        row['fields']['assignee']={'accountId':'user-42','displayName':'Alex'}
        r,_=self.run_read([row]);self.assertEqual(r['issues'][0]['Assignee ID'],'user-42')
    def test_past_active_future_selectable(self):
        for sprint in (1,2,3):
            r,_=self.run_read([issue('P-1',sprints=[sprint])],{'sprint':sprint});self.assertEqual(r['selectedSprint']['id'],sprint)
    def test_unknown_and_invalid_sprint_rejected(self):
        for sprint in (99,True,'2 OR 1=1',-1):
            with self.assertRaises(JiraError):self.run_read([],{'sprint':sprint})
    def test_owner_body_cannot_select_data_source(self):
        r,c=self.run_read([issue('P-1',assignee='actual-jira-user')],{'owner':'account-b','username':'account-b'})
        self.assertEqual(r['issues'][0]['Assignee ID'],'actual-jira-user');self.assertNotIn('account-b',c.calls[0][0]);self.assertNotIn('Draft Owner',r['issues'][0])
    def test_no_sprints_returns_empty(self):
        with patch.object(sp,'team_sprint_list',return_value={'sprints':[],'allocationSprints':[]}):
            c=Client([]);r=sp.handle({'client':c,'info':INFO},{'team':'Framework'})
            self.assertEqual(r['issues'],[]);self.assertEqual(c.calls,[])
    def test_ambiguous_missing_dev_mapping_fails_instead_of_inventing_values(self):
        with self.assertRaises(JiraError):sp.read_rows({'client':Client([]),'info':{'fields':[INFO['fields'][0]]}},'Framework',2,None)
    def test_view_permission(self):self.assertEqual(route_requirement('POST','/api/jira/sprint-plan'),('view',None))
if __name__=='__main__':unittest.main()
