"""All-issue sprint hours must never masquerade as TSR capacity or missing estimates as zero."""
import sys
import unittest
from pathlib import Path
from contextlib import contextmanager
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import sprint_allocation as allocation

class Result:
    def fetchone(self): return None
class Connection:
    def execute(self, *args): return Result()
@contextmanager
def connection(): yield Connection()

class Client:
    def __init__(self, pages): self.pages=iter(pages); self.calls=[]
    def request(self, path, payload):
        self.calls.append((path,payload)); return next(self.pages)

def issue(key, kind, hours=None, status='Open'):
    return {'key':key, 'fields':{'issuetype':{'name':kind}, 'status':{'name':status}, 'customfield_1':hours}}

class AllocationTests(unittest.TestCase):
    def setUp(self):
        self.config={'resourceKeys':{'Framework':'DEV-1'},'devWorkDays':50,'stageDays':[10],
                     'schedule':[{'gregorianStart':'2026-11-01','gregorianEnd':'2026-11-14'}]}
        self.sprints=[{'id':17,'startDate':'2026-11-01T09:00:00+03:30','endDate':'2026-11-14T18:00:00+03:30'}]
        self.info={'fields':[{'id':'customfield_1','name':'Dev Time'},{'id':'customfield_2','name':'Capacity'},
                             {'id':'customfield_3','name':'BufferCapacity'}]}
        for name,value in [('load',self.config),('read_target',{'customfield_2':500,'customfield_3':50})]:
            p=patch.object(allocation,name,return_value=value);p.start();self.addCleanup(p.stop)
        p=patch('jira_routes.resource_fields',return_value={});p.start();self.addCleanup(p.stop)
    def run_read(self, rows, total=None, pages=None, info=None, team='Framework'):
        client=Client(pages or [{'issues':rows,'total':len(rows) if total is None else total}])
        return allocation.read({'info':info or self.info,'client':client},team,'2603',self.sprints,connection), client
    def test_open_all_shares_one_capacity_read_only_within_the_action(self):
        from sprint_bugs import handle
        stages = []
        sprints = []
        for i in range(1, 9):
            day = f'2026-11-{i:02}'
            stages.append({'stage': f'2603-{i:02}', 'gregorianStart': day, 'gregorianEnd': day})
            sprints.append({'id': i, 'startDate': day, 'endDate': day})
        self.config.update(schedule=stages, stageDays=[1] * 8)
        client = Client([{'issues': [], 'total': 0}] * 11)
        session = {'info': self.info, 'client': client}
        request = {'team': 'Framework', 'basket': '2603', 'capacityGroup': 'a' * 32}
        with patch('sprint_bugs.team_sprint_list', return_value={'sprints': sprints}):
            for stage in stages:
                request['allocationStage'] = stage['stage']
                result = handle(session, request, connection)
                self.assertEqual(result['allocation']['capacity'], 10)
            self.assertEqual(allocation.read_target.call_count, 1)
            self.assertEqual(len(client.calls), 8)
            handle(session, dict(request, refresh=True), connection)
            handle(session, dict(request, capacityGroup='b' * 32), connection)
            handle({'info': self.info, 'client': client}, request, connection)
            self.assertEqual(allocation.read_target.call_count, 4)

    def test_real_capacity_all_types_and_unknown_estimates(self):
        with patch.object(allocation,'buffer_worklogs',return_value=(8,set())):
            result,client=self.run_read([issue('S-1','Story',24),issue('B-1','Bug',8),issue('U-1','Buffer',6),
                                    issue('T-1','Task',2),issue('B-2','Bug'),issue('B-3','Bug',12,'Cancelled'),issue('B-4','Bug',4,'Done')])
        self.assertEqual(result['total'],44);self.assertEqual(result['missing'],1)
        self.assertEqual(result['capacity'],100);self.assertEqual(result['basketCapacity'],500)
        self.assertEqual(result['reserves'],{'BufferCapacity':10})
        self.assertEqual({g['type'] for g in result['groups']},{'Story','Bug','Buffer'})
        self.assertIn('sprint in (17)',client.calls[0][1]['jql']);self.assertNotIn('issuetype =',client.calls[0][1]['jql'])
    def test_pagination_dedup_and_incomplete_page(self):
        result,_=self.run_read([],pages=[{'issues':[issue('S-1','Story',8)],'total':3},
                                       {'issues':[issue('S-1','Story',8),issue('B-1','Bug',4)],'total':3}])
        self.assertEqual(result['total'],12);self.assertFalse(result['truncated'])
        result,_=self.run_read([],pages=[{'issues':[issue('S-1','Story',8)],'total':3},{'issues':[],'total':3}])
        self.assertTrue(result['truncated'])
    def test_dates_not_names_determine_capacity(self):
        self.sprints[0]['startDate']='2026-10-30';self.sprints[0]['name']='Framework-2603-01'
        result,_=self.run_read([issue('B-1','Bug',8)])
        self.assertIsNone(result['capacity']);self.assertEqual(result['basketCapacity'],500)
        self.assertIn('dates',result['warnings'][0])
    def test_test_team_and_missing_mapping(self):
        with patch.object(allocation,'CATALOG',[{'Related Teams':'team-Framework','Type':'Functional Test'}]):
            result,_=self.run_read([issue('B-1','Bug',8)])
        self.assertEqual(result['effortField'],'Test Time');self.assertEqual(result['total'],0);self.assertEqual(result['missing'],1)
    def test_invalid_estimates_and_zero_are_distinct(self):
        result,_=self.run_read([issue('B-'+str(i),'Bug',v) for i,v in enumerate([0,None,'',-1,True,float('nan')])])
        self.assertEqual(result['missing'],5);self.assertEqual(result['total'],0)
    def test_capacity_read_failure_keeps_issue_hours(self):
        from jira_client import JiraError
        with patch.object(allocation,'read_target',side_effect=JiraError('not permitted')):
            result,_=self.run_read([issue('B-1','Bug',8)])
        self.assertIsNone(result['capacity']);self.assertEqual(result['total'],8)
        self.assertIn('not permitted',result['warnings'][0])

    def test_card_uses_calendar_and_includes_future_sprints(self):
        self.config['schedule'][0]['stage']='2603-01'
        listing={'sprints':[], 'allocationSprints':[{**self.sprints[0], 'state':'future'}]}
        with patch.object(allocation,'read',return_value={'total':12}) as reader:
            result=allocation.for_stage({},'Framework','2603','2603-01',listing,connection)
        self.assertEqual(result['sprintIds'],[17]);self.assertEqual(result['allocation']['total'],12)
        self.assertEqual(reader.call_args.args[3][0]['state'],'future')
        listing['allocationSprints'][0]['startDate']='2026-10-01'
        result=allocation.for_stage({},'Framework','2603','2603-01',listing,connection)
        self.assertIn('unknown',result['allocationError']);self.assertNotIn('allocation',result)
    def test_parallel_boards_share_one_capacity_budget(self):
        self.sprints.append({**self.sprints[0],'id':18})
        result,_=self.run_read([issue('S-1','Story',8)])
        self.assertEqual(result['capacity'],100)

    def test_buffer_task_uses_logs_and_skips_child_estimate(self):
        root=issue('T-1','Task',999)
        root['fields']['subtasks']=[{'key':'SUB-1'}]
        with patch.object(allocation,'buffer_worklogs',return_value=(6,{'T-1','SUB-1'})):
            result,_=self.run_read([issue('SUB-1','Sub-task',100),root,issue('S-1','Story',24)])
        self.assertEqual(result['total'],30)
        self.assertEqual({g['type'] for g in result['groups']},{'Story','Buffer'})
        buffer=next(g for g in result['groups'] if g['type']=='Buffer')
        self.assertEqual(buffer['hours'],6);self.assertEqual(buffer['missing'],0)
    def test_unknown_buffer_logs_not_reported_as_zero(self):
        from jira_client import JiraError
        with patch.object(allocation,'buffer_worklogs',side_effect=JiraError('resources missing')):
            result,_=self.run_read([issue('T-1','Task',999)])
        self.assertTrue(result['groups'][0]['unknown']);self.assertEqual(result['missing'],1)
        self.assertIn('resources missing',result['warnings'][-1])

class BufferWorklogTests(unittest.TestCase):
    def log(self,ident,who,hours):
        return {'id':ident,'author':{'name':who},'timeSpentSeconds':hours*3600,'started':'2026-01-01'}
    def test_parent_subtasks_pagination_member_filter_and_dedup(self):
        root={'key':'BUF-1','fields':{'subtasks':[{'key':'SUB-1'},{'key':'SUB-1'}],
              'worklog':{'total':3,'worklogs':[self.log('1','sara',1)]}}}
        outer=self
        class Client:
            def request(self,path):
                if path.startswith('/issue/SUB-1?'):
                    return {'fields':{'subtasks':[],'worklog':{'total':3,'worklogs':[outer.log('3','SARA',2),outer.log('4','sara',3),outer.log('4','sara',3)]}}}
                if 'startAt=0' in path:
                    return {'total':3,'worklogs':[outer.log('1','sara',1),outer.log('2','outsider',9)]}
                return {'total':3,'worklogs':[outer.log('1','sara',1)]}
        with patch('sprint_view.resource_people',return_value=[{'id':'sara','name':'Sara'}]):
            hours,visited=allocation.buffer_worklogs({'client':Client()},'Framework','2603',[root],connection)
        self.assertEqual(hours,6);self.assertEqual(visited,{'BUF-1','SUB-1'})
    def test_no_members_and_truncated_worklogs_are_errors(self):
        from jira_client import JiraError
        with patch('sprint_view.resource_people',return_value=[]):
            with self.assertRaises(JiraError):allocation.buffer_worklogs({},'Framework','2603',[],connection)
        class Client:
            def request(self,path):return {'total':2,'worklogs':[]}
        root={'key':'BUF-1','fields':{'subtasks':[]}}
        with patch('sprint_view.resource_people',return_value=[{'id':'sara'}]):
            with self.assertRaisesRegex(JiraError,'incomplete'):
                allocation.buffer_worklogs({'client':Client()},'Framework','2603',[root],connection)

if __name__=='__main__': unittest.main()
