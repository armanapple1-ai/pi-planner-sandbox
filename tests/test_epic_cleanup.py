"""Epic cleanup: offline preflight, creation journal, recovery, and account isolation."""
import copy
import io
import json
import sqlite3
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
import epic_cleanup as ec
import database_upgrades as up
from jira_client import Client, JiraError
from access_control import route_requirement

def basket_editmeta():
    return {'cf_cand':{'name':'BasketCandidate','operations':['set'],'schema':{'type':'array','custom':'insight'}},
        'cf_reason':{'name':'BasketReason','operations':['set'],'schema':{'type':'option'},'allowedValues':[{'id':'1','value':'ورود-ظرفیت'},{'id':'2','value':'خروج-تغییر محدوده'}]},
        'cf_desc':{'name':'BasketDescription','operations':['set'],'schema':{'type':'string'}},
        'cf_scope':{'name':'Scope Change','operations':['set'],'schema':{'type':'option'},'allowedValues':[{'id':'7','value':'جزئی'},{'id':'8','value':'کلی'}]}}

class FakeClient:
    def __init__(self):self.created={};self.calls=[];self.fail_at=None;self.attempts=0;self.edits={};self.editmeta=basket_editmeta()
    def request(self,path,body=None,method=None):
        self.calls.append((path,body,method))
        if path.endswith('/editmeta'):return {'fields':copy.deepcopy(self.editmeta)}
        if method=='PUT':self.edits.setdefault(path.split('/')[2],[]).append(copy.deepcopy(body['fields']));return None
        if path=='/issue':
            self.attempts+=1
            if self.fail_at==self.attempts:raise JiraError('Timeout',code='JIRA_UNAVAILABLE')
            key='CHG-'+str(100+self.attempts);self.created[key]=copy.deepcopy(body['fields']);return {'key':key}
        if path.startswith('/issue/CHG-'):return {'fields':self.created[path.split('/')[2].split('?')[0]]}
        raise AssertionError(path)

class CleanupTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.db=Path(self.tmp.name)/'db.sqlite'
        @contextmanager
        def connection():
            c=sqlite3.connect(self.db);c.row_factory=sqlite3.Row
            try:
                with c:yield c
            finally:c.close()
        self.connection=connection
        with connection() as c:up._epic_cleanup_jobs(c)
        self.client=FakeClient();self.session={'client':self.client,'info':{'username':'Verified-A'}}
        self.rows=[{'key':'P-1','type':'Story','summary':'one','status':'Open','basket':'2603'},
          {'key':'P-2','type':'Story','summary':'two','status':'Open','basket':''},
          {'key':'P-3','type':'Story','summary':'three','status':'Cancelled','basket':''},
          {'key':'P-4','type':'Story','summary':'four','status':'Open','basket':'2604'}]
        self.fields={'Summary':{'id':'summary','kind':'text'},'Epic Link':{'id':'cf_epic','kind':'text'}}
        self.children=patch.object(ec,'children',side_effect=lambda *args:{'change':{'key':'E-1','type':'Epic','summary':'نام'},'children':copy.deepcopy(self.rows),'warnings':[]});self.children.start();self.addCleanup(self.children.stop)
        self.create=patch.object(ec,'create_plan',return_value=(self.fields,{'Summary':'نام','Epic Link':'E-1'}));self.create.start();self.addCleanup(self.create.stop)
        mover_patch=patch.object(ec,'move',side_effect=lambda s,c,b:{'results':[{'key':b['keys'][0],'state':'moved','message':''}]});self.mover=mover_patch.start();self.addCleanup(mover_patch.stop)
    def preview(self):return ec.preview(self.session,self.connection,{'epic':'E-1','basket':'2603'})
    def run_job(self):return ec.run(self.session,self.connection,{'token':self.preview()['token']})['job']
    def test_groups_naming_epic_link_and_cancelled_override(self):
        p=self.preview()['preview'];self.assertEqual([g['summary'] for g in p['groups']],['نام-2603','نام-آتی']);self.assertEqual([r['key'] for r in p['groups'][0]['rows']],['P-1','P-3']);self.assertEqual(p['untouched'][0]['key'],'P-4');self.assertEqual(self.client.calls,[])
        job=self.run_job();self.assertEqual(job['state'],'complete');self.assertEqual(self.client.attempts,2)
        self.assertTrue(all(f['cf_epic']=='E-1' for f in self.client.created.values()));self.assertEqual(self.mover.call_count,3)
    def test_retry_complete_reuses_keys(self):
        job=self.run_job();again=ec.run(self.session,self.connection,{'jobId':job['id']})['job'];self.assertEqual(again['state'],'complete');self.assertEqual(self.client.attempts,2);self.assertEqual(self.mover.call_count,3)
    def test_timeout_no_auto_recreate_and_no_story_moves(self):
        self.client.fail_at=2;job=self.run_job();self.assertEqual(job['state'],'partial');self.assertEqual(job['groups'][1]['state'],'uncertain');self.assertEqual(self.mover.call_count,0)
        ec.run(self.session,self.connection,{'jobId':job['id']});self.assertEqual(self.client.attempts,2)
        ec.resolve(self.session,self.connection,{'jobId':job['id'],'group':'future','notCreated':True})
        done=ec.run(self.session,self.connection,{'jobId':job['id']})['job'];self.assertEqual(done['state'],'complete');self.assertEqual(self.client.attempts,3)
    def test_first_key_persists_across_new_session(self):
        self.client.fail_at=2;job=self.run_job();new={'client':self.client,'info':self.session['info']};r=ec.run(new,self.connection,{'jobId':job['id']})['job'];self.assertEqual(r['groups'][0]['key'],job['groups'][0]['key']);self.assertEqual(self.client.attempts,2)
    def test_reconcile_key_requires_expected_type_summary_and_epic(self):
        self.client.fail_at=1;job=self.run_job();self.client.created['CHG-800']={'summary':'wrong','issuetype':{'name':'Change'},'cf_epic':'E-1'}
        with self.assertRaises(JiraError):ec.resolve(self.session,self.connection,{'jobId':job['id'],'group':'basket','key':'CHG-800'})
        self.client.created['CHG-800']['summary']='نام-2603';ec.resolve(self.session,self.connection,{'jobId':job['id'],'group':'basket','key':'CHG-800'})
        self.assertEqual(ec.run(self.session,self.connection,{'jobId':job['id']})['job']['state'],'complete');self.assertEqual(self.client.attempts,2)
    def test_account_boundary_and_spoofed_owner(self):
        job=self.run_job();other={'client':self.client,'info':{'username':'other'}}
        with self.assertRaises(JiraError):ec.run(other,self.connection,{'jobId':job['id'],'owner':'verified-a'})
        with self.assertRaises(JiraError):ec.resolve(other,self.connection,{'jobId':job['id'],'owner':'verified-a','group':'basket','key':'CHG-101'})
    def test_stale_preview_blocks_creation(self):
        p=self.preview();self.rows[0]['basket']='2604'
        with self.assertRaises(JiraError):ec.run(self.session,self.connection,{'token':p['token']})
        self.assertEqual(self.client.attempts,0)
    def test_missing_child_and_non_epic_block_preview(self):
        self.rows[0]['error']='not visible'
        with self.assertRaises(JiraError):self.preview()
    def test_partial_move_retries_only_unfinished(self):
        self.mover.side_effect=lambda s,c,b:{'results':[{'key':b['keys'][0],'state':'partial' if b['keys'][0]=='P-1' else 'moved','message':'old link remains'}]}
        job=self.run_job();self.assertEqual(job['state'],'partial');self.mover.reset_mock();self.mover.side_effect=lambda s,c,b:{'results':[{'key':b['keys'][0],'state':'moved'}]}
        self.assertEqual(ec.run(self.session,self.connection,{'jobId':job['id']})['job']['state'],'complete');self.assertEqual(self.mover.call_count,1);self.assertEqual(self.client.attempts,2)
    def test_verified_epic_link_required_before_move(self):
        original=self.client.request
        def wrong(path,*args,**kw):
            r=original(path,*args,**kw)
            if path.startswith('/issue/CHG-'):r=copy.deepcopy(r);r['fields']['cf_epic']='E-2'
            return r
        self.client.request=wrong;job=self.run_job();self.assertEqual(job['state'],'partial');self.assertEqual(self.mover.call_count,0)
    def test_other_baskets_stay_even_if_body_requests_inclusion(self):
        result=ec.preview(self.session,self.connection,{'epic':'E-1','basket':'2603','includeOther':True})['preview'];self.assertEqual(result['untouched'][0]['key'],'P-4');self.assertFalse(result['includeOther'])
    def test_real_move_verifies_new_link_before_delete_and_preserves_other_drafts(self):
        from mover import move as real_move
        kind={'id':'10600','name':'Parent-Child','outward':'parent','inward':'child'}
        graph={r['key']:[{'id':str(i+1),'type':kind,'outwardIssue':{'key':'E-1'}}] for i,r in enumerate(self.rows)}
        original=self.client.request;events=[]
        def request(path,body=None,method=None):
            if path.startswith('/issue/E-1?'):return {'fields':{'summary':'Epic','issuetype':{'name':'Epic'},'issuelinks':[]}}
            if path=='/issueLink':
                key=body['inwardIssue']['key'];target=body['outwardIssue']['key'];events.append(('link',key))
                graph[key].append({'id':str(100+len(events)),'type':kind,'outwardIssue':{'key':target}});return {}
            if path.startswith('/issueLink/'):
                link_id=path.split('/')[-1]
                for key,links in graph.items():
                    if any(l['id']==link_id for l in links):
                        self.assertTrue(any(l['outwardIssue']['key'].startswith('CHG-') for l in links));self.assertIn(('read',key),events)
                        graph[key]=[l for l in links if l['id']!=link_id];events.append(('delete',key));return {}
                return {}
            return original(path,body,method)
        def search(jql,fields):
            keys=[k for k in graph if '"'+k+'"' in jql]
            for k in keys:events.append(('read',k))
            return [{'key':k,'fields':{'issuelinks':copy.deepcopy(graph[k])}} for k in keys]
        self.client.request=request;self.client.search_all=search;self.mover.side_effect=real_move
        with self.connection() as c:
            c.execute('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT)')
            for table in ('stories','dependency_stories'):
                c.execute(f'CREATE TABLE {table}(key TEXT PRIMARY KEY,data TEXT)')
                c.execute(f'INSERT INTO {table} VALUES (?,?)',('P-1',json.dumps({'Issue Key':'P-1','Change':'E-1','Dev Stage':'2603-02'})))
            c.execute('CREATE TABLE private_story_drafts(owner TEXT, data TEXT)')
            c.execute("INSERT INTO private_story_drafts VALUES ('other-account','original conflict baseline and pending values')")
        job=self.run_job();self.assertEqual(job['state'],'complete')
        with self.connection() as c:
            self.assertEqual(c.execute('SELECT data FROM private_story_drafts').fetchone()[0],'original conflict baseline and pending values')
            row=json.loads(c.execute("SELECT data FROM stories WHERE key='P-1'").fetchone()[0]);self.assertEqual(row['Change'],job['groups'][0]['key']);self.assertEqual(row['Dev Stage'],'2603-02')
        self.assertEqual(len([e for e in events if e[0]=='delete']),3)

    def test_create_fields_inherit_epic_and_block_missing_required_values(self):
        self.create.stop()
        meta={'summary':{'fieldId':'summary','name':'Summary','schema':{'type':'string'},'required':True},'cf_epic':{'fieldId':'cf_epic','name':'Epic Link','schema':{'type':'string'},'required':False}}
        meta['customer']={'fieldId':'customer','name':'Customer','required':True,'schema':{'type':'string','custom':'insight'}}
        meta['assignee']={'fieldId':'assignee','name':'Assignee','required':False,'schema':{'type':'user'}}
        source={'fields':{'customer':[{'objectKey':'ASSET-1','label':'Company'}],'assignee':{'name':'epic-user'}}}
        with patch.object(ec,'screen_fields',return_value=meta),patch.object(self.client,'request',return_value=source):
            fields,values=ec.create_plan(self.session,'E-1','Name')
            self.assertEqual(values['Customer']['key'],'ASSET-1');self.assertEqual(values['Assignee']['name'],'epic-user');self.assertEqual(values['Epic Link'],'E-1')
            source['fields']['customer']=None
            with self.assertRaises(JiraError):ec.create_plan(self.session,'E-1','Name')

    def test_real_mover_keeps_old_parent_when_new_link_fails(self):
        from mover import move_one
        client=FakeClient()
        class FailedLinker:
            def ensure(self,item,*args):item.update(state='failed',error='Jira refused the new link')
        links=[{'id':'1','type':{'name':'Parent-Child','inward':'child','outward':'parent'},'outwardIssue':{'key':'E-1'}}]
        result=move_one(client,FailedLinker(),links,'P-1','E-1','CHG-1')
        self.assertEqual(result['state'],'failed');self.assertEqual(client.calls,[])
    def test_basket_change_during_creation_leaves_that_story_unchanged(self):
        original=self.client.request
        def change_during_creation(path,*args,**kw):
            result=original(path,*args,**kw)
            if path=='/issue' and self.client.attempts==2:self.rows[0]['basket']='2604'
            return result
        self.client.request=change_during_creation
        job=self.run_job();self.assertEqual(job['state'],'partial')
        self.assertEqual(job['groups'][0]['rows'][0]['state'],'failed')
        self.assertFalse(any(call.args[2]['keys']==['P-1'] for call in self.mover.call_args_list))

    def test_future_change_basket_fields_set_before_moves_without_comment(self):
        original=self.client.request
        def with_populated_candidate(path,body=None,method=None):
            result=original(path,body,method)
            if path.startswith('/issue/CHG-102?') and 'cf_cand' in path:
                result=copy.deepcopy(result);result['fields']['cf_cand']=[{'objectKey':'ASSET-1001'}]
            return result
        self.client.request=with_populated_candidate
        moved_after=[]
        self.mover.side_effect=lambda s,c,b:(moved_after.append(dict(self.client.edits)),{'results':[{'key':b['keys'][0],'state':'moved','message':''}]})[1]
        job=self.run_job();self.assertEqual(job['state'],'complete')
        basket,future=[g['key'] for g in job['groups']]
        self.assertEqual(list(self.client.edits),[future])
        self.assertEqual(self.client.edits[future],[{'cf_cand':[],'cf_reason':{'id':'2'},'cf_desc':'خروج به علت Convert To Epic','cf_scope':{'id':'8'}}])
        self.assertTrue(job['groups'][1]['basketFieldsSet']);self.assertTrue(all(future in seen for seen in moved_after))
        self.assertFalse(any('comment' in path for path,_,_ in self.client.calls))
        self.assertEqual([f['label'] for f in job['futureBasketFields']],['BasketCandidate','BasketReason','BasketDescription','Scope Change'])
        ec.run(self.session,self.connection,{'jobId':job['id']});self.assertEqual(len(self.client.edits[future]),1)

    def test_insight_any_schema_omits_already_empty_candidate_and_clears_populated_with_list(self):
        self.client.editmeta['cf_cand']={'name':'BasketCandidate','operations':['set'],'schema':{'type':'any','custom':'com.riadalabs.jira.plugins.insight:rlabs-customfield-default-object'}}
        job=self.run_job();self.assertEqual(job['state'],'complete')
        future=job['groups'][1]['key']
        self.assertEqual(self.client.edits[future],[{'cf_reason':{'id':'2'},'cf_desc':'خروج به علت Convert To Epic','cf_scope':{'id':'8'}}])

        self.client.edits.clear()
        self.client.created[future]['cf_cand']=[{'objectKey':'ASSET-1001'}]
        ec.set_future_basket(self.client,future)
        self.assertEqual(self.client.edits[future],[{'cf_cand':[],'cf_reason':{'id':'2'},'cf_desc':'خروج به علت Convert To Epic','cf_scope':{'id':'8'}}])

    def test_future_basket_write_failure_stops_moves_with_change_key_and_details(self):
        original=self.client.request
        def fail_put(path,body=None,method=None):
            if method=='PUT':
                raise JiraError('Jira rejected the field update: cf_reason: Option invalid',code='JIRA_API_ERROR',status=400,details={'errors':{'cf_reason':'Option invalid'},'errorMessages':[]},upstream=400)
            return original(path,body,method)
        self.client.request=fail_put
        job=self.run_job()
        self.assertEqual(job['state'],'partial')
        self.assertFalse(job['groups'][1].get('basketFieldsSet'))
        self.assertEqual(self.mover.call_count,0)
        future=job['groups'][1]['key']
        self.assertIn(future,job['message'])
        self.assertIn('Basket fields',job['message'])
        self.assertIn('BasketReason: Option invalid',job['message'])
        self.assertIn('No Stories were moved.',job['message'])

    def test_missing_basket_choice_blocks_moves_then_resume_sets_it(self):
        self.client.editmeta['cf_scope']['allowedValues']=[{'id':'7','value':'جزئی'}]
        job=self.run_job();self.assertEqual(job['state'],'partial');self.assertIn('کلی',job['message']);self.assertEqual(self.mover.call_count,0);self.assertEqual(self.client.edits,{})
        self.client.editmeta=basket_editmeta()
        done=ec.run(self.session,self.connection,{'jobId':job['id']})['job'];self.assertEqual(done['state'],'complete');self.assertEqual(self.client.attempts,2);self.assertEqual(self.mover.call_count,3)

    def test_permissions(self):
        for action in ('run','resolve'):self.assertEqual(route_requirement('POST','/api/jira/mover/epic-cleanup/'+action),('publish','screen:mover'))
        self.assertEqual(route_requirement('POST','/api/jira/mover/epic-cleanup/preview'),('view','screen:mover'))

    def test_manual_assignments_move_stories_between_basket_future_and_other(self):
        p=self.preview()
        job=ec.run(self.session,self.connection,{'token':p['token'],'assignments':{'P-1':'future','P-2':'other','P-4':'basket'}})['job']
        self.assertEqual(job['state'],'complete')
        self.assertEqual(job['groups'][0]['key'],'CHG-101')
        self.assertEqual(job['groups'][1]['key'],'CHG-102')
        self.assertEqual([r['key'] for r in job['groups'][0]['rows']],['P-3','P-4'])
        self.assertEqual([r['key'] for r in job['groups'][1]['rows']],['P-1'])
        self.assertEqual([r['key'] for r in job['untouched']],['P-2'])
        self.assertNotIn('state',job['untouched'][0])
        self.assertNotIn('message',job['untouched'][0])
        self.assertEqual(self.mover.call_count,3)
        moved=[(call.args[2]['to'],call.args[2]['keys']) for call in self.mover.call_args_list]
        self.assertEqual(moved,[('CHG-101',['P-3']),('CHG-101',['P-4']),('CHG-102',['P-1'])])
        resumed=ec.run(self.session,self.connection,{'jobId':job['id']})['job']
        self.assertEqual(resumed['state'],'complete')
        self.assertEqual([r['key'] for r in resumed['groups'][0]['rows']],['P-3','P-4'])
        self.assertEqual([r['key'] for r in resumed['groups'][1]['rows']],['P-1'])
        self.assertEqual([r['key'] for r in resumed['untouched']],['P-2'])
        self.assertEqual(self.mover.call_count,3)
        self.assertEqual(self.client.attempts,2)

    def test_manual_assignments_reject_non_story_unknown_key_invalid_group_and_empty_run(self):
        self.rows.append({'key':'P-5','type':'Bug','summary':'five','status':'Open','basket':'2603'})
        p=self.preview()
        cases=[
            ('bug',{'P-5':'basket'}),
            ('unknown',{'NOPE-1':'basket'}),
            ('invalid',{'P-1':'invalid'}),
            ('empty',{'P-1':'other','P-2':'other','P-3':'other'}),
        ]
        for label,assignments in cases:
            with self.subTest(case=label):
                with self.assertRaises(JiraError):
                    ec.run(self.session,self.connection,{'token':p['token'],'assignments':assignments})
                self.assertEqual(self.client.attempts,0)

    def test_manual_assignment_still_blocks_on_live_jira_drift(self):
        p=self.preview()
        original=self.client.request
        def mutate_during_creation(path,*args,**kw):
            result=original(path,*args,**kw)
            if path=='/issue' and self.client.attempts==2:self.rows[3]['status']='Cancelled'
            return result
        self.client.request=mutate_during_creation
        job=ec.run(self.session,self.connection,{'token':p['token'],'assignments':{'P-4':'basket'}})['job']
        self.assertEqual(job['state'],'partial')
        p4=next(r for r in job['groups'][0]['rows'] if r['key']=='P-4')
        self.assertEqual(p4['state'],'failed')
        self.assertEqual(p4['message'],'Basket/status or issue type changed since review. Left unchanged; check this story in Jira.')
        self.assertFalse(any(call.args[2]['keys']==['P-4'] for call in self.mover.call_args_list))

    def test_stale_preview_with_assignments_blocks_before_creation(self):
        p=self.preview()
        self.rows[0]['basket']='2604'
        with self.assertRaises(JiraError):
            ec.run(self.session,self.connection,{'token':p['token'],'assignments':{'P-1':'future'}})
        self.assertEqual(self.client.attempts,0)


class JiraClientHttpErrorTests(unittest.TestCase):
    def setUp(self):
        self.client=Client('tester','secret')

    def _http_error(self,code,body):
        return urllib.error.HTTPError('https://jira.example/rest/api/2/issue/CHG-1',code,'Error',{},io.BytesIO(body))

    def test_http_500_reports_internal_server_error_not_network_outage(self):
        payload=json.dumps({'errorMessages':['Insight NullPointerException'],'errors':{'customfield_10199':'bad value'}}).encode()
        with patch.object(self.client.opener,'open',side_effect=self._http_error(500,payload)):
            with self.assertRaises(JiraError) as ctx:
                self.client._request_once('/issue/CHG-1',{'fields':{'customfield_10199':None}},method='PUT')
        err=ctx.exception
        self.assertEqual(err.code,'JIRA_UNAVAILABLE')
        self.assertEqual(err.status,503)
        self.assertTrue(err.retryable)
        self.assertEqual(err.upstream,500)
        self.assertEqual(err.details,{'errors':{'customfield_10199':'bad value'},'errorMessages':['Insight NullPointerException']})
        self.assertEqual(str(err),'Jira returned an internal server error (HTTP 500): customfield_10199: bad value; Insight NullPointerException')
        self.assertNotIn('network/VPN',str(err))

    def test_http_500_non_json_keeps_distinct_500_message(self):
        with patch.object(self.client.opener,'open',side_effect=self._http_error(500,b'<html>oops</html>')):
            with self.assertRaises(JiraError) as ctx:
                self.client._request_once('/issue/CHG-1',{'fields':{'summary':'x'}},method='PUT')
        err=ctx.exception
        self.assertEqual(err.code,'JIRA_UNAVAILABLE')
        self.assertEqual(err.upstream,500)
        self.assertEqual(str(err),'Jira returned an internal server error (HTTP 500) while processing this request.')

    def test_http_502_503_504_keep_temporarily_unavailable_message(self):
        for status in (502,503,504):
            with patch.object(self.client.opener,'open',side_effect=self._http_error(status,b'')):
                with self.assertRaises(JiraError) as ctx:
                    self.client._request_once('/myself')
            self.assertEqual(str(ctx.exception),'Jira is temporarily unavailable. Check the network/VPN or Jira server and try again.')
            self.assertEqual(ctx.exception.upstream,status)

    def test_http_400_on_field_write_surfaces_jira_details(self):
        payload=json.dumps({'errorMessages':['Edit failed'],'errors':{'customfield_10199':'Must be an array'}}).encode()
        with patch.object(self.client.opener,'open',side_effect=self._http_error(400,payload)):
            with self.assertRaises(JiraError) as ctx:
                self.client._request_once('/issue/CHG-1',{'fields':{'customfield_10199':None}},method='PUT')
        err=ctx.exception
        self.assertEqual(err.upstream,400)
        self.assertEqual(err.details,{'errors':{'customfield_10199':'Must be an array'},'errorMessages':['Edit failed']})
        self.assertEqual(str(err),'Jira rejected the field update: customfield_10199: Must be an array; Edit failed')

if __name__=='__main__':unittest.main()
