"""Real route/store isolation plus fake-Jira publication: never contacts a company system."""
import copy
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'app'))
import server
import database_upgrades as upgrades
import private_drafts as drafts
import jira_apply
from jira_client import JiraError

MAPPING={'Analysis Stage':'customfield_1','Dev Stage':'customfield_2','Test Stage':'customfield_3','UX Stage':'customfield_4'}
ROOT_CAUSE='Root Cause Description'
FIELD_MAPPING={ROOT_CAUSE:'customfield_10112'}
# What the planner sends with Dev 2603-04 for a Story with Analysis, UI/UX and Test Time (phase 5).
PLACED={'Analysis Stage':'2603-03','UX Stage':'2603-03','Test Stage':'2603-05'}


class FakeJira:
    def __init__(self,rows):
        self.rows={k:copy.deepcopy(v) for k,v in rows.items()}
        self.calls=[];self.puts=[];self.after_put=None

    def issue(self,key):
        row=self.rows[key]
        return {'key':key,'fields':{'issuetype':{'name':'Story'},'status':{'name':'Open'},
                'summary':row['Summary'],**{fid:row[label] for label,fid in {**MAPPING,**FIELD_MAPPING}.items()}}}

    def request(self,path,payload=None,method='GET'):
        self.calls.append((method,path))
        if path=='/search':
            return {'issues':[self.issue(k) for k in self.rows]}
        key=path.split('/')[2].split('?')[0]
        if path.endswith('/editmeta'):
            return {'fields':{fid:{'operations':['set'],'schema':{'type':'string'}} for fid in [*MAPPING.values(),*FIELD_MAPPING.values(),'summary']}}
        if method=='PUT':
            self.puts.append((key,copy.deepcopy(payload)))
            reverse={fid:label for label,fid in {**MAPPING,**FIELD_MAPPING}.items()};reverse['summary']='Summary'
            for field,value in payload['fields'].items():self.rows[key][reverse[field]]=value or ''
            if self.after_put:self.after_put()
            return {}
        return self.issue(key)


class PrivateDraftTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.db=self.root/'planner.sqlite3'
        policy=self.root/'owners.json';policy.write_text('{"owners":["a"]}',encoding='utf-8')
        self.db_patch=patch.object(server,'DB',self.db);self.db_patch.start();self.addCleanup(self.db_patch.stop)
        env=patch.dict(os.environ,{'PI_PLANNER_ACCESS_POLICY':str(policy)});env.start();self.addCleanup(env.stop)
        import hosting
        active=patch.object(hosting,'ACTIVE',False);active.start();self.addCleanup(active.stop)
        visibility=patch('jira_visibility.require_visible',return_value=None);visibility.start();self.addCleanup(visibility.stop)
        server.initialize()
        self.base={key:{'Issue Key':key,'Summary':'Published '+key,'Team':'Framework','Basket':'2603','Source':'Jira',
                  'Dev Time':10,'Dev Stage':'2603-01','Analysis Stage':'2603-01','Test Stage':'2603-02','Labels':['java'],
                  'Analysis Time':4,'Test Time':3,'UX Stage':'',ROOT_CAUSE:''} for key in ('P-1','P-2')}
        with server.connection() as c:
            c.executemany('INSERT INTO stories VALUES (?,?)',[(k,json.dumps(v)) for k,v in self.base.items()])
        self.client=FakeJira(self.base)

    def session(self,owner):
        return {'info':{'username':owner,'fields':[{'id':fid,'name':label} for label,fid in MAPPING.items()],
                       'mapping':FIELD_MAPPING,'writeMapping':MAPPING},'client':self.client}

    def post(self,authenticated_owner,path,**body):
        raw=json.dumps(body).encode();handler=object.__new__(server.Handler)
        handler.path=path;handler.headers={'Content-Type':'application/json','Content-Length':str(len(raw))}
        handler.rfile=io.BytesIO(raw);handler.local_request=lambda:True;handler.jira_session=self.session(authenticated_owner)
        replies=[];handler.reply=lambda status,payload:replies.append((status,payload))
        with patch('access_control.authorize',return_value={'username':authenticated_owner}):handler.post_request()
        return replies[-1]

    def workspace(self,owner,path='/api/data'):
        handler=object.__new__(server.Handler);handler.path=path;handler.headers={};handler.perf_bytes=0
        handler.local_request=lambda:True;handler.jira_session=self.session(owner)
        replies=[];handler.reply=lambda status,payload:replies.append((status,payload))
        with patch('access_control.authorize',return_value={'username':owner}):handler.get_request()
        self.assertEqual(replies[-1][0],200)
        return {s['Issue Key']:s for s in replies[-1][1]['stories']}

    def saved(self,owner,key='P-1'):
        with server.connection() as c:return drafts.read(c,owner,key)

    def stage(self,owner,key='P-1',value='2603-03',**extra):
        status,payload=self.post(owner,'/api/stage',key=key,stage=value,**extra)
        self.assertEqual(status,200,payload)
        return payload

    def field(self,owner,value,key='P-1',label='Summary',**extra):
        status,payload=self.post(owner,'/api/field-edit',key=key,field=label,value=value,**extra)
        self.assertEqual(status,200,payload)
        return payload

    def shared(self,key,**changes):
        # Change the shared (Jira) copy of a Story, as a Refresh from Jira would; None removes a field.
        with server.connection() as c:
            row=json.loads(c.execute('SELECT data FROM stories WHERE key=?',(key,)).fetchone()[0])
            row.update({k:v for k,v in changes.items() if v is not None})
            for k in [k for k,v in changes.items() if v is None]:row.pop(k,None)
            c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps(row),key))
        self.client.rows[key].update({k:v for k,v in changes.items() if k in MAPPING or k in FIELD_MAPPING})

    def review(self,session,keys):return jira_apply.review(session,{'keys':keys},server.connection)
    def apply(self,session,key,review):return jira_apply.apply(session,{'key':key,'token':review['token'],'apply':True},server.connection,server.validate)

    def test_temporary_sprint_reads_shared_stories_without_drafts(self):
        import edition

        self.stage('a', 'P-1', '2603-03')
        self.field('b', 'Private draft', key='P-1')
        with patch.object(edition, 'ACTIVE', True):
            # Planning's Sprint capacity chart reads /api/jira/sprint; Sprint view's own meetings are full-only.
            self.assertTrue(edition.allowed('POST', '/api/jira/sprint'))
            for method, path in (('GET', '/api/sprint-meetings?team=Framework'), ('POST', '/api/sprint-meetings'),
                                 ('POST', '/api/jira/report')):
                self.assertFalse(edition.allowed(method, path))
            for owner in ('a', 'b'):
                row = self.workspace(owner, '/api/data?projection=shared')['P-1']
                self.assertEqual(row['Dev Stage'], '2603-01')
                self.assertEqual(row['Summary'], 'Published P-1')
                self.assertNotIn('Draft Owner', row)
            self.assertEqual(self.workspace('a')['P-1']['Dev Stage'], '2603-03')
            self.assertEqual(self.workspace('b')['P-1']['Summary'], 'Private draft')

    def test_same_team_accounts_see_only_their_own_issue_drafts(self):
        self.stage('a','P-1','2603-03');self.stage('b','P-2','2603-04')
        a,b=self.workspace('a'),self.workspace('b')
        self.assertEqual(a['P-1']['Dev Stage'],'2603-03');self.assertEqual(a['P-2']['Dev Stage'],'2603-01')
        self.assertEqual(b['P-1']['Dev Stage'],'2603-01');self.assertEqual(b['P-2']['Dev Stage'],'2603-04')
        self.assertFalse(a['P-2'].get('Local Dev Stage'));self.assertFalse(b['P-1'].get('Local Dev Stage'))
        with server.connection() as c:
            self.assertEqual([json.loads(r[0]) for r in c.execute('SELECT data FROM stories ORDER BY key')],list(self.base.values()))

    def test_bug_dependency_keeps_jira_details_and_cannot_be_promoted_for_editing(self):
        from workspace_store import load_records

        self.stage('a', 'P-1', '2603-03')
        self.field('a', 'Draft Story summary')
        bug = {**self.base['P-1'], 'Issue Type': 'Bug', 'Summary': 'Jira Bug summary', 'Team': 'MobileApp'}
        with server.connection() as c:
            c.execute('DELETE FROM stories WHERE key=?', ('P-1',))
            c.execute('INSERT INTO dependency_stories VALUES (?,?)', ('P-1', json.dumps(bug)))
            for owner in ('a', 'b'):
                row, = load_records(c, 'dependency_stories', owner=owner)
                self.assertEqual(row['Summary'], 'Jira Bug summary')
                self.assertEqual(row['Dev Stage'], '2603-01')
                self.assertNotIn('Local Dev Stage', row)
        status, _ = self.post('a', '/api/stage', key='P-1', stage='2603-05', actingTeam='WebPortal')
        self.assertEqual(status, 400)
        self.assertNotIn('P-1', self.workspace('a'))
        with server.connection() as c:
            saved, _ = drafts.owned(c, 'a', keys=['P-1'])['P-1']
            self.assertEqual(saved['values']['Summary'], 'Draft Story summary')

    def test_two_accounts_can_draft_the_same_issue_without_overwriting_or_staling_each_other(self):
        b_revision=self.saved('b')['Revision']
        self.stage('a',value='2603-03')
        self.stage('b',value='2603-05',baseRevision=b_revision)
        self.assertEqual(self.saved('a')['Dev Stage'],'2603-03')
        self.assertEqual(self.saved('b')['Dev Stage'],'2603-05')

    def test_field_values_and_estimates_are_private(self):
        self.field('a','my secret summary');self.field('a',99,label='Dev Time')
        a,b=self.workspace('a'),self.workspace('b')
        self.assertEqual(a['P-1']['Summary'],'my secret summary');self.assertEqual(a['P-1']['Dev Time'],99)
        self.assertEqual(b['P-1']['Summary'],'Published P-1');self.assertEqual(b['P-1']['Dev Time'],10)
        self.assertFalse(b['P-1'].get('Planning Locked'))
        self.assertNotIn('my secret summary',json.dumps(b))

    def test_forged_owner_is_ignored(self):
        self.assertEqual(self.post('a','/api/stage',key='P-1',stage='2603-03',owner='b',username='b')[0],200)
        self.assertFalse(self.saved('b').get('Local Dev Stage'))
        with server.connection() as c:self.assertEqual([r[0] for r in c.execute('SELECT owner FROM private_story_drafts')],['a'])

    def test_other_account_cannot_discard_or_revert_a_draft(self):
        self.stage('a');self.field('a','private')
        status,result=self.post('b','/api/pending/discard',keys=['P-1'],owner='a')
        self.assertEqual(status,200);self.assertEqual(result['count'],0)
        self.field('b',None)
        self.assertEqual(self.saved('a')['Summary'],'private');self.assertTrue(self.saved('a')['Local Dev Stage'])

    def test_discard_removes_only_my_overlay_and_shows_latest_shared_values(self):
        self.stage('a');self.stage('b',value='2603-04')
        self.assertEqual(self.post('a','/api/pending/discard',keys=['P-1'])[0],200)
        self.assertEqual(self.saved('a')['Dev Stage'],'2603-01');self.assertFalse(self.saved('a').get('Local Dev Stage'))
        self.assertEqual(self.saved('b')['Dev Stage'],'2603-04')

    def test_bulk_clear_is_personal(self):
        self.assertEqual(self.post('a','/api/stages/clear',team='Framework',basket='2603')[0],200)
        self.assertEqual(self.saved('a')['Dev Stage'],'');self.assertEqual(self.saved('b')['Dev Stage'],'2603-01')

    def test_same_account_other_browser_uses_saved_draft_and_rejects_stale_edits(self):
        revision=self.saved('a')['Revision'];self.stage('a',baseRevision=revision)
        self.assertEqual(self.saved('A')['Dev Stage'],'2603-03')
        status,_=self.post('a','/api/stage',key='P-1',stage='2603-04',baseRevision=revision)
        self.assertEqual(status,409)

    def test_drafts_survive_restart(self):
        self.stage('a');server.initialize()
        self.assertEqual(self.saved('a')['Dev Stage'],'2603-03');self.assertEqual(self.saved('b')['Dev Stage'],'2603-01')

    def test_drafts_do_not_enter_public_history_or_other_export(self):
        self.field('a','secret-before-publish');self.stage('a')
        from workspace_store import export_rows
        with server.connection() as c:
            public_history=json.dumps([dict(r) for r in c.execute('SELECT * FROM field_history')])
            self.assertNotIn('secret-before-publish',public_history)
            a,_=export_rows(c,'Framework','2603',owner='a');b,_=export_rows(c,'Framework','2603',owner='b')
            self.assertEqual(a[0]['Summary'],'secret-before-publish');self.assertEqual(b[0]['Summary'],'Published P-1')

    def test_selected_team_export_unions_related_stories_and_keeps_drafts_private(self):
        self.field('a','private selection edit')
        from workspace_store import export_rows
        with server.connection() as c:
            row=c.execute('SELECT data FROM stories WHERE key=?',('P-1',)).fetchone()
            shared=json.loads(row['data']);shared['Teams']=['Framework','Payments']
            c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps(shared),'P-1'))
            for owner,summary in [('a','private selection edit'),('b','Published P-1')]:
                for teams in [('Payments',),('Payments','Framework')]:
                    rows,_=export_rows(c,'Payments','2603',owner=owner,teams=teams)
                    self.assertEqual([s['Summary'] for s in rows if s['Issue Key']=='P-1'],[summary])

    def test_refresh_updates_shared_fields_without_replacing_or_rebasing_private_values(self):
        self.stage('a');self.field('a','private')
        from jira_routes import store_refreshed
        fresh=copy.deepcopy(self.base['P-1']);fresh.update(Summary='new Jira summary',**{'Dev Stage':'2603-02','Analysis Stage':'2603-01','Test Stage':'2603-03'})
        with server.connection() as c:store_refreshed(c,[fresh],[],[])
        self.assertEqual(self.saved('b')['Summary'],'new Jira summary')
        self.assertEqual(self.saved('a')['Summary'],'private');self.assertEqual(self.saved('a')['Jira Values']['Summary'],'Published P-1')
        self.assertEqual(self.saved('a')['Jira Dev Stage'],'2603-01')

    def test_refresh_all_teams_keeps_private_drafts(self):
        # Suggestion mode's whole-basket fetch (basket_refresh.refresh_all) stores through the same path as a team refresh.
        self.stage('a');self.field('a','private')
        sys.path.insert(0,str(Path(__file__).resolve().parent))
        from test_basket_refresh import FakeJira as BasketJira,run_refresh
        fresh=copy.deepcopy(self.base['P-1']);fresh.update(Summary='new Jira summary',Teams=['Framework'])
        result=run_refresh(BasketJira([{'key':'P-1','fields':{'summary':'new Jira summary','cf_teams':['Framework']}}]),
                           normalize=lambda item,*a,**k:copy.deepcopy(fresh))
        self.assertEqual(result['count'],1)
        self.assertEqual(self.saved('b')['Summary'],'new Jira summary')
        self.assertEqual(self.saved('a')['Summary'],'private')
        self.assertEqual(self.saved('a')['Jira Values']['Summary'],'Published P-1')

    def test_basket_change_keeps_private_draft_but_blocks_publication_and_further_edits(self):
        self.stage('a')
        with server.connection() as c:
            row=json.loads(c.execute("SELECT data FROM stories WHERE key='P-1'").fetchone()[0]);row['Basket']='2604'
            c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps(row),'P-1'))
        self.assertIn('Draft Conflict',self.saved('a'))
        with self.assertRaises(JiraError):self.review(self.session('a'),['P-1'])
        self.assertEqual(self.post('a','/api/stage',key='P-1',stage='2604-01')[0],400)
        self.assertEqual(self.post('a','/api/pending/discard',keys=['P-1'])[0],200)
        self.assertNotIn('Draft Conflict',self.saved('a'))

    def test_review_of_other_users_issue_draft_contains_no_changes(self):
        self.stage('a');result=self.review(self.session('b'),['P-1'])
        self.assertEqual(result['items'],[]);self.assertEqual(result['uniqueIssues'],0)
        self.assertEqual(self.client.puts,[])

    def test_shared_team_dev_stage_pick_is_the_actors_own_draft(self):
        # Full view: a BackOffice planner picks the Dev Stage of a WebPortal story it may plan (shared-stages.js).
        record={'Issue Key':'IB-1','Summary':'Shared','Team':'WebPortal','Basket':'2603','Source':'Jira','Dev Time':8,
                'Dev Stage':'2603-02','Analysis Stage':'2603-01','Test Stage':'2603-03','UX Stage':'','Context':'change-child'}
        with server.connection() as c:
            c.execute('INSERT INTO dependency_stories VALUES (?,?)',('IB-1',json.dumps(record)))
        status,payload=self.post('a','/api/stage',key='IB-1',stage='2603-04',actingTeam='BackOffice',activities={'Test Stage':'2603-05'})
        self.assertEqual(status,400,'the old request with companion stages is refused')
        self.stage('a',key='IB-1',value='2603-04',actingTeam='BackOffice')
        mine=self.workspace('a')['IB-1']
        self.assertEqual([mine['Dev Stage'],mine['Local Dev Stage'],mine['Jira Dev Stage'],mine['Test Stage']],['2603-04',True,'2603-02','2603-03'])
        self.assertEqual(self.workspace('b')['IB-1']['Dev Stage'],'2603-02','another account sees Jira’s value, not the draft')
        status,payload=self.post('a','/api/stage',key='IB-1',stage='2603-05',actingTeam='Payments')
        self.assertEqual(status,400,'a team outside the shared group may not plan it')

    def test_story_without_analysis_time_keeps_jira_analysis(self):
        self.shared('P-1',**{'Analysis Time':None})
        self.stage('a',value='2603-04')
        session=self.session('a');review=self.review(session,['P-1']);self.apply(session,'P-1',review)
        fields=self.client.puts[-1][1]['fields']
        self.assertNotIn('customfield_1',fields);self.assertEqual(fields['customfield_2'],'2603-04')
        self.assertEqual(self.client.rows['P-1']['Analysis Stage'],'2603-01')
        self.assertFalse(self.saved('a').get('Local Dev Stage'))

    def test_old_draft_without_ux_baseline_applies(self):
        self.shared('P-1',**{'UI UX Time':2,'UX Stage':'2603-01'})
        self.stage('a',value='2603-04')
        with server.connection() as c:
            saved=json.loads(c.execute("SELECT data FROM private_story_drafts WHERE owner='a' AND issue_key='P-1'").fetchone()[0])
            saved['values'].update(PLACED)
            c.execute("UPDATE private_story_drafts SET data=? WHERE owner='a' AND issue_key='P-1'",(json.dumps(saved),))
        with server.connection() as c:
            data=json.loads(c.execute("SELECT data FROM private_story_drafts WHERE owner='a' AND issue_key='P-1'").fetchone()[0])
            # A draft saved before UX was managed has no UX value or baseline.
            data['stageBaseline'].pop('UX Stage');data['values'].pop('UX Stage')
            c.execute("UPDATE private_story_drafts SET data=? WHERE owner='a' AND issue_key='P-1'",(json.dumps(data),))
        session=self.session('a');review=self.review(session,['P-1'])
        self.assertEqual([change['field'] for change in review['items'][0]['changes']],['Analysis Stage','Dev Stage','Test Stage'])
        self.apply(session,'P-1',review)
        self.assertEqual(self.client.rows['P-1']['UX Stage'],'2603-01');self.assertEqual(self.client.rows['P-1']['Test Stage'],'2603-05')

    def test_unmapped_ux_is_left_alone(self):
        self.shared('P-1',**{'UI UX Time':2})
        self.stage('a',value='2603-04')
        with server.connection() as c:
            saved=json.loads(c.execute("SELECT data FROM private_story_drafts WHERE owner='a' AND issue_key='P-1'").fetchone()[0])
            saved['values'].update(PLACED)
            c.execute("UPDATE private_story_drafts SET data=? WHERE owner='a' AND issue_key='P-1'",(json.dumps(saved),))
        session=self.session('a');session['info']['writeMapping']={k:v for k,v in MAPPING.items() if k!='UX Stage'}
        review=self.review(session,['P-1']);self.apply(session,'P-1',review)
        fields=self.client.puts[-1][1]['fields']
        self.assertNotIn('customfield_4',fields);self.assertEqual(fields['customfield_2'],'2603-04')
        self.assertFalse(self.saved('a').get('Local Dev Stage'))

    def test_newer_draft_keeps_the_baseline_of_an_unwritten_stage(self):
        self.shared('P-1',**{'Analysis Time':None})
        self.stage('a',value='2603-03');session=self.session('a');review=self.review(session,['P-1'])
        self.client.after_put=lambda:self.stage('a',value='2603-05')
        self.assertTrue(self.apply(session,'P-1',review)['newerDraft'])
        self.assertEqual(self.saved('a')['Jira Stage Values'].get('Analysis Stage'),'2603-01')

    def test_dev_edit_refuses_companion_stage_payload(self):
        status,payload=self.post('a','/api/stage',key='P-1',stage='2603-04',activities={'Test Stage':'2603-03'})
        self.assertEqual((status,payload.get('error')),(400,'Edit each stage separately.'))
        self.assertEqual(self.saved('a')['Dev Stage'],'2603-01');self.assertFalse(self.saved('a').get('Local Dev Stage'))

    def test_stage_without_activities_keeps_jira_stages(self):
        self.stage('a',value='2603-04')
        self.assertEqual([self.saved('a')['Analysis Stage'],self.saved('a')['Test Stage']],['2603-01','2603-02'])
        session=self.session('a');review=self.review(session,['P-1']);self.apply(session,'P-1',review)
        self.assertEqual(self.client.puts[-1][1]['fields'],{'customfield_2':'2603-04'})

    def test_old_draft_applies_saved_stages(self):
        # Preserve an existing account-owned multi-stage draft.
        self.stage('a',value='2603-04')
        with server.connection() as c:
            data=json.loads(c.execute("SELECT data FROM private_story_drafts WHERE owner='a' AND issue_key='P-1'").fetchone()[0])
            data['values'].update({'Analysis Stage':'2603-03','Test Stage':'2603-05'})
            c.execute("UPDATE private_story_drafts SET data=? WHERE owner='a' AND issue_key='P-1'",(json.dumps(data),))
        session=self.session('a');review=self.review(session,['P-1']);self.apply(session,'P-1',review)
        self.assertEqual(self.client.puts[-1][1]['fields'],{'customfield_1':'2603-03','customfield_2':'2603-04','customfield_3':'2603-05'})

    def test_successful_apply_publishes_only_owner_draft(self):
        self.stage('a','P-1','2603-03');self.stage('b','P-2','2603-04')
        session=self.session('a');review=self.review(session,['P-1','P-2'])
        self.assertEqual([i['key'] for i in review['items']],['P-1'])
        self.apply(session,'P-1',review)
        self.assertEqual([k for k,_ in self.client.puts],['P-1'])
        self.assertEqual(self.saved('b','P-1')['Dev Stage'],'2603-03')
        self.assertEqual(self.saved('b','P-2')['Dev Stage'],'2603-04')
        self.assertFalse(self.saved('a').get('Local Dev Stage'))

    def test_summary_apply_publishes_value_only_after_jira_confirmation(self):
        self.field('a','confirmed summary')
        session=self.session('a');review=self.review(session,['P-1']);self.apply(session,'P-1',review)
        self.assertEqual(self.saved('b')['Summary'],'confirmed summary')
        self.assertFalse(self.saved('a').get('Jira Values'))

    def test_multiline_root_cause_is_private_until_verified_in_jira(self):
        from workspace_store import export_rows
        cause='علت ریشه‌ای\n\n' + 'The retry did not reset the transaction. ' * 9
        cause=cause.rstrip()
        status,payload=self.post('a','/api/field-edit',key='P-1',field=ROOT_CAUSE,value=cause.replace('\n','\r\n'),owner='b')
        self.assertEqual(status,200,payload)
        self.assertEqual(self.workspace('a')['P-1'][ROOT_CAUSE],cause)
        self.assertEqual(self.workspace('b')['P-1'][ROOT_CAUSE],'')
        with server.connection() as c:
            self.assertEqual(export_rows(c,'Framework','2603',owner='a')[0][0][ROOT_CAUSE],cause)
            self.assertEqual(export_rows(c,'Framework','2603',owner='b')[0][0][ROOT_CAUSE],'')
            history=[dict(row) for row in c.execute('SELECT * FROM field_history WHERE issue_key=?',('P-1',))]
            self.assertNotIn('The retry did not reset the transaction.',str(history))
        self.field('b','Separate account draft',label=ROOT_CAUSE)
        session=self.session('a')
        review=self.review(session,['P-1'])
        self.assertEqual(review['items'][0]['changes'],[{'field':ROOT_CAUSE,'before':'','after':cause}])
        with patch.object(jira_apply,'confirm_values',side_effect=JiraError('verification unavailable')):
            with self.assertRaises(JiraError):self.apply(session,'P-1',review)
        self.assertEqual(self.client.puts,[('P-1',{'fields':{FIELD_MAPPING[ROOT_CAUSE]:cause}})])
        self.assertEqual(jira_apply.check_status(self.session('b'),{'key':'P-1'},server.connection,server.validate),
                         {'message':'No pending save status for your account.'})
        self.assertEqual(self.saved('b')['Jira Values'][ROOT_CAUSE],'')
        self.assertEqual(jira_apply.check_status(session,{'key':'P-1'},server.connection,server.validate)['message'],
                         'Confirmed saved in Jira.')
        self.assertEqual(len(self.client.puts),1)
        self.assertEqual(self.saved('b')[ROOT_CAUSE],'Separate account draft')
        self.assertEqual(self.saved('b')['Jira Values'][ROOT_CAUSE],'')
        self.field('b',None,label=ROOT_CAUSE)
        self.assertEqual(self.saved('b')[ROOT_CAUSE],cause)

    def test_root_cause_can_be_cleared_with_a_draft(self):
        self.shared('P-1',**{ROOT_CAUSE:'Old cause'})
        self.field('a','',label=ROOT_CAUSE)
        self.assertEqual(self.saved('b')[ROOT_CAUSE],'Old cause')
        session=self.session('a')
        self.apply(session,'P-1',self.review(session,['P-1']))
        self.assertEqual(self.client.puts,[('P-1',{'fields':{FIELD_MAPPING[ROOT_CAUSE]:None}})])
        self.assertEqual(self.saved('b')[ROOT_CAUSE],'')

    def test_same_issue_other_owner_keeps_private_draft_and_conflicts_after_publication(self):
        self.stage('a',value='2603-03');self.stage('b',value='2603-05')
        a,b=self.session('a'),self.session('b');review_a=self.review(a,['P-1']);review_b=self.review(b,['P-1'])
        self.apply(a,'P-1',review_a)
        with self.assertRaisesRegex(JiraError,'Jira changed'):self.apply(b,'P-1',review_b)
        self.assertEqual(len(self.client.puts),1);self.assertEqual(self.saved('b')['Dev Stage'],'2603-05')
        self.assertEqual(self.saved('b')['Jira Dev Stage'],'2603-01')

    def test_same_wanted_stage_after_another_apply_is_a_verified_noop(self):
        self.stage('a');self.stage('b')
        a,b=self.session('a'),self.session('b');ra=self.review(a,['P-1']);rb=self.review(b,['P-1'])
        self.apply(a,'P-1',ra);result=self.apply(b,'P-1',rb)
        self.assertTrue(result['noOp']);self.assertEqual(len(self.client.puts),1)
        self.assertFalse(self.saved('b').get('Local Dev Stage'))

    def test_copied_review_cannot_publish_another_accounts_draft(self):
        self.stage('a');self.stage('b',value='2603-04')
        a,b=self.session('a'),self.session('b');review=self.review(a,['P-1']);b['apply_review']=copy.deepcopy(a['apply_review'])
        with self.assertRaises(JiraError):self.apply(b,'P-1',review)
        self.assertEqual(self.client.puts,[])

    def test_newer_own_edit_during_apply_remains_private_and_pending(self):
        self.stage('a');session=self.session('a');review=self.review(session,['P-1'])
        self.client.after_put=lambda:self.stage('a',value='2603-05')
        result=self.apply(session,'P-1',review)
        self.assertTrue(result['newerDraft']);self.assertEqual(self.saved('a')['Dev Stage'],'2603-05')
        self.assertEqual(self.saved('b')['Dev Stage'],'2603-03');self.assertTrue(self.saved('a')['Local Dev Stage'])

    def test_unconfirmed_save_stays_private_until_the_owner_checks_status(self):
        self.stage('a');session=self.session('a');review=self.review(session,['P-1'])
        with patch.object(jira_apply,'confirm_values',side_effect=JiraError('verification unavailable')):
            with self.assertRaises(JiraError):self.apply(session,'P-1',review)
        self.assertEqual(self.saved('b')['Dev Stage'],'2603-01')
        self.assertTrue(self.saved('a')['Local Dev Stage'])
        self.assertEqual(len(self.client.puts),1)
        result=jira_apply.check_status(session,{'key':'P-1'},server.connection,server.validate)
        self.assertEqual(result['message'],'Confirmed saved in Jira.')
        self.assertEqual(self.saved('b')['Dev Stage'],'2603-03')
        self.assertFalse(self.saved('a').get('Local Dev Stage'))
        self.assertEqual(len(self.client.puts),1,'Status checking must never resend a PUT')

    def test_account_workspace_overlay_uses_one_owner_query_not_one_query_per_issue(self):
        from workspace_store import load_records
        self.stage('a')
        with server.connection() as c:
            trace=[];c.set_trace_callback(trace.append)
            rows=load_records(c,'stories',owner='a')
            c.set_trace_callback(None)
            self.assertEqual(len(rows),2)
            self.assertEqual(len(trace),2)
            self.assertIn('owner=',trace[1])

    def test_save_status_is_account_scoped(self):
        jira_apply.record(server.connection,'P-1','unconfirmed','a',ids={'Dev Stage':'customfield_2'},wanted={'Dev Stage':'2603-03'},stages=['Dev Stage'],draft='private-token')
        calls=len(self.client.calls)
        result=jira_apply.check_status(self.session('b'),{'key':'P-1'},server.connection,server.validate)
        self.assertEqual(result,{'message':'No pending save status for your account.'});self.assertEqual(len(self.client.calls),calls)

    def test_unconfirmed_other_account_write_blocks_new_put_without_exposing_details(self):
        self.stage('b');session=self.session('b');review=self.review(session,['P-1'])
        jira_apply.record(server.connection,'P-1','unconfirmed','a',wanted={'Summary':'secret'})
        with self.assertRaises(JiraError) as caught:self.apply(session,'P-1',review)
        self.assertNotIn('secret',str(caught.exception));self.assertEqual(self.client.puts,[])

    def test_sql_guard_refuses_reintroducing_shared_drafts(self):
        for changed in ({'Local Dev Stage':True},{'Jira Values':{'Summary':'old'}},{'Planning Locked':True}):
            with self.assertRaises(sqlite3.IntegrityError):
                with server.connection() as c:c.execute('UPDATE stories SET data=? WHERE key=?',(json.dumps({**self.base['P-1'],**changed}),'P-1'))

    def test_stage_cancel_keeps_independent_analysis_field_draft(self):
        self.field('a','2603-02',label='Analysis Stage');self.stage('a')
        self.assertEqual(self.post('a','/api/pending/discard',keys=['P-1'],only='stage')[0],200)
        self.assertEqual(self.saved('a')['Analysis Stage'],'2603-02')
        self.assertIn('Analysis Stage',self.saved('a')['Jira Values'])
        self.assertEqual(self.saved('b')['Analysis Stage'],'2603-01')

    def test_file_import_of_jira_fields_creates_only_the_callers_draft(self):
        from story_import import merge
        self.stage('b',value='2603-05')
        row=server.validate({'Issue Key':'P-1','Summary':'imported private summary','Dev Stage':'2603-03'})
        with server.connection() as c:
            result=merge(c,[row],['Issue Key','Summary','Dev Stage'],server.FIELDS,server.validate,'a')
        self.assertEqual(result['drafted'],1)
        self.assertEqual(self.saved('a')['Summary'],'imported private summary');self.assertEqual(self.saved('a')['Dev Stage'],'2603-03')
        self.assertEqual(self.saved('b')['Summary'],'Published P-1');self.assertEqual(self.saved('b')['Dev Stage'],'2603-05')
        with server.connection() as c:self.assertEqual(json.loads(c.execute("SELECT data FROM stories WHERE key='P-1'").fetchone()[0]),self.base['P-1'])

    def test_import_preserves_my_existing_draft_and_rejects_shared_metadata_change(self):
        from story_import import merge
        self.stage('a')
        row=server.validate({'Issue Key':'P-1','Summary':'file edit'})
        with server.connection() as c:
            result=merge(c,[row],['Issue Key','Summary'],server.FIELDS,server.validate,'a')
        self.assertEqual(result['kept'],['P-1']);self.assertEqual(self.saved('a')['Dev Stage'],'2603-03')
        moved=server.validate({'Issue Key':'P-1','Team':'MobileApp','Basket':'2603'})
        with self.assertRaisesRegex(ValueError,'refresh Jira'):
            with server.connection() as c:merge(c,[moved],['Issue Key','Team','Basket'],server.FIELDS,server.validate,'b')

    def test_real_http_requests_keep_accounts_and_history_separate(self):
        import threading
        import urllib.request
        from hosting import PlannerServer
        http=PlannerServer(('127.0.0.1',0),server.Handler,workers=4)
        def authenticated(handler,method,connection):
            owner=handler.headers['X-Test-Account']
            handler.jira_session=self.session(owner)
            return {'username':owner}
        def request(owner,path,body=None):
            raw=json.dumps(body).encode() if body is not None else None
            req=urllib.request.Request(f'http://127.0.0.1:{http.server_port}'+path,data=raw,headers={'X-Test-Account':owner,'Content-Type':'application/json'})
            with urllib.request.urlopen(req,timeout=5) as response:
                self.assertEqual(response.headers.get('Cache-Control'),'no-store')
                return json.load(response)
        with patch('access_control.authorize',side_effect=authenticated):
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            try:
                request('a','/api/field-edit',{'key':'P-1','field':'Summary','value':'HTTP private secret','owner':'b'})
                request('a','/api/stage',{'key':'P-1','stage':'2603-03'})
                a=request('a','/api/data');b=request('b','/api/data')
                self.assertIn('HTTP private secret',json.dumps(a));self.assertNotIn('HTTP private secret',json.dumps(b))
                self.assertNotIn('HTTP private secret',json.dumps(request('b','/api/field-history?key=P-1&field=Summary')))
                self.assertEqual(request('b','/api/pending/discard',{'keys':['P-1']})['count'],0)
            finally:
                http.shutdown();http.server_close();thread.join(timeout=5)

    def test_private_migration_failure_rolls_back_cleanup_and_keeps_original_data(self):
        older=self.root/'rollback.sqlite3'
        with patch.object(server,'DB',older),patch.object(upgrades,'SCHEMA_VERSION',2),patch.object(upgrades,'MIGRATIONS',upgrades.MIGRATIONS[:1]):
            server.initialize()
            with server.connection() as c:c.execute('INSERT INTO stories VALUES (?,?)',('P-1',json.dumps({**self.base['P-1'],'Local Dev Stage':True,'Jira Dev Stage':'2603-01','Dev Stage':'2603-03'})))
        original=drafts.migrate
        def broken(c):original(c);raise RuntimeError('fail after privacy cleanup')
        with patch.object(server,'DB',older),patch.object(drafts,'migrate',side_effect=broken):
            with self.assertRaises(upgrades.UpgradeError):server.initialize()
            with server.connection() as c:
                self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0],2)
                self.assertTrue(json.loads(c.execute('SELECT data FROM stories').fetchone()[0])['Local Dev Stage'])
                self.assertFalse(c.execute("SELECT 1 FROM sqlite_master WHERE name='private_story_drafts'").fetchone())

    def test_migration_quarantines_unowned_drafts_history_and_journals_and_restores_shared_baseline(self):
        older=self.root/'old.sqlite3'
        with patch.object(server,'DB',older),patch.object(upgrades,'SCHEMA_VERSION',2),patch.object(upgrades,'MIGRATIONS',upgrades.MIGRATIONS[:1]):
            server.initialize()
            with server.connection() as c:
                old={**self.base['P-1'],'Summary':'unowned private text','Dev Stage':'2603-03','Analysis Stage':'2603-02','Test Stage':'2603-04',
                     'Jira Dev Stage':'2603-01','Jira Stage Values':{'Analysis Stage':'2603-01','Test Stage':'2603-02'},
                     'Local Dev Stage':True,'Jira Values':{'Summary':'Published P-1'},'Planning Locked':True}
                c.execute('INSERT INTO stories VALUES (?,?)',('P-1',json.dumps(old)))
                c.execute("INSERT INTO metadata VALUES ('jira_apply:P-1',?)",(json.dumps({'state':'unconfirmed','wanted':{'Summary':'unowned private text'}}),))
        with patch.object(server,'DB',older):
            result=server.initialize()
            with server.connection() as c:
                shared=json.loads(c.execute('SELECT data FROM stories').fetchone()[0])
                self.assertEqual(shared,self.base['P-1'])
                self.assertEqual(c.execute('SELECT count(*) FROM private_story_drafts').fetchone()[0],0)
                quarantine=json.dumps([dict(r) for r in c.execute('SELECT * FROM legacy_draft_quarantine')])
                self.assertIn('unowned private text',quarantine)
                self.assertNotIn('unowned private text',json.dumps([dict(r) for r in c.execute('SELECT * FROM field_history')]))
                self.assertEqual(c.execute('SELECT state FROM issue_write_state').fetchone()[0],'unconfirmed')
                self.assertFalse(c.execute("SELECT key FROM metadata WHERE key LIKE 'jira_apply:%'").fetchone())
            with closing(upgrades.read_only(Path(result['recovery'])/'planner.sqlite3')) as c:
                self.assertEqual(json.loads(c.execute('SELECT data FROM stories').fetchone()[0])['Summary'],'unowned private text')


if __name__=='__main__':unittest.main()
