"""Query plans, upgrade preservation, exact read behavior and per-viewer boundaries."""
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
import database_upgrades as upgrades
import server
import workspace_store as store
from team_scope import in_scope,canonical_team


class WorkspacePerformanceTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.root=Path(self.temp.name)
        self.db=self.root/'planner.sqlite3'
        policy=self.root/'owners.json'
        policy.write_text('{"owners":["test.owner"]}',encoding='utf-8')
        self.addCleanup(self.temp.cleanup)
        self.db_patch=patch.object(server,'DB',self.db)
        self.db_patch.start();self.addCleanup(self.db_patch.stop)
        self.env_patch=patch.dict(os.environ,{'PI_PLANNER_ACCESS_POLICY':str(policy)})
        self.env_patch.start();self.addCleanup(self.env_patch.stop)
        import hosting
        self.host_patch=patch.object(hosting,'ACTIVE',False)
        self.host_patch.start();self.addCleanup(self.host_patch.stop)
        server.initialize()

    def put(self,key,table='stories',**fields):
        row={'Issue Key':key,'Team':'Framework','Basket':'2603','Dev Stage':'2603-02',
             'Dev Time':10,'Labels':['java'],'Source':'Jira','customfield_future':{'nested':['a',1,None]},**fields}
        with server.connection() as c:
            c.execute(f'INSERT INTO {table} VALUES (?,?)',(key,json.dumps(row)))
        return row

    def test_workspace_matches_original_full_table_reads_including_legacy_key_mismatch(self):
        self.put('P-1',Team=' team-Framework ',Teams=['Framework','Other'])
        self.put('P-2',Description='overwritten by stored description')
        self.put('P-3',Team='Unknown')
        self.put('DEP-1',table='dependency_stories',Team=' team-Framework ')
        self.put('LEGACY-1',**{'Issue Key':'OTHER-1'})
        with server.connection() as c:
            c.execute("INSERT INTO story_descriptions VALUES ('P-1','saved notes')")
            c.execute("INSERT INTO story_descriptions VALUES ('OTHER-1','legacy notes')")
            c.execute("INSERT INTO story_revisions(key,revision) VALUES ('OTHER-1',42)")
            descriptions=dict(c.execute('SELECT key,description FROM story_descriptions'))
            revisions=dict(c.execute('SELECT key,revision FROM story_revisions'))
            for table in ('stories','dependency_stories'):
                expected=[]
                for raw, in c.execute(f'SELECT data FROM {table} ORDER BY key'):
                    row=json.loads(raw)
                    if table=='stories' and not in_scope(row):continue
                    row.update(Description=descriptions.get(row['Issue Key'],''),Team=canonical_team(row.get('Team')))
                    if table=='stories':row['Revision']=revisions.get(row['Issue Key'],0)
                    expected.append(row)
                self.assertEqual(store.load_records(c,table),expected)

    def test_export_matches_old_owner_team_basket_and_description_semantics(self):
        for key,extra in [('P-1',{}),('P-2',{'Team':' team-Framework '}),('P-3',{'Team':'Other','Teams':['Framework']}),
                          ('P-4',{'Basket':'2602'}),('P-5',{'Basket':None}),('P-6',{'Basket':2603}),('P-7',{'Basket':''})]:
            self.put(key,**extra)
        self.put('LEGACY-1',**{'Issue Key':'OTHER-1'})
        with server.connection() as c:
            c.execute("INSERT INTO story_descriptions VALUES ('OTHER-1','legacy notes')")
            c.execute("INSERT INTO story_descriptions VALUES ('P-1','notes')")
            all_rows=[json.loads(r[0]) for r in c.execute('SELECT data FROM stories ORDER BY key')]
            descriptions=dict(c.execute('SELECT key,description FROM story_descriptions'))
            for basket in ('2603','2602',''):
                expected=[s for s in all_rows if in_scope(s) and canonical_team(s.get('Team'))=='Framework' and s.get('Basket','')==basket]
                actual,notes=store.export_rows(c,'Framework',basket)
                self.assertEqual(actual,expected)
                self.assertEqual({s['Issue Key']:notes.get(s['Issue Key']) for s in actual},
                                 {s['Issue Key']:descriptions.get(s['Issue Key']) for s in expected})

    def test_export_query_uses_basket_index_without_scanning_or_sorting_all_stories(self):
        self.put('P-1')
        with server.connection() as c:
            plan=' '.join(r[3] for r in c.execute('EXPLAIN QUERY PLAN '+store.EXPORT_SQL,('2603',)))
            self.assertIn('stories_basket_key',plan)
            self.assertNotIn('SCAN s',plan)
            self.assertNotIn('TEMP B-TREE',plan)

    def test_workspace_join_looks_up_notes_and_revisions_by_key(self):
        self.put('P-1')
        with server.connection() as c:
            trace=[];c.set_trace_callback(trace.append)
            rows=store.load_records(c,'stories')
            c.set_trace_callback(None)
            self.assertEqual(len(rows),1)
            self.assertEqual(len(trace),1,'No per-story queries or full auxiliary-table reads for normal records')
            self.assertIn('LEFT JOIN story_descriptions',trace[0])
            self.assertIn('LEFT JOIN story_revisions',trace[0])

    def test_migration_1_to_2_preserves_existing_records_and_recovery_version(self):
        # Build an authentic version-1 baseline to exercise the actual registered migration.
        older=self.root/'version-one.sqlite3'
        with patch.object(server,'DB',older),patch.object(upgrades,'SCHEMA_VERSION',1),patch.object(upgrades,'MIGRATIONS',()):
            server.initialize()
            with server.connection() as c:
                row={'Issue Key':'OLD-1','Team':'Framework','Basket':'2603','customfield_99999':{'keep':[1,2,3]}}
                c.execute('INSERT INTO stories VALUES (?,?)',('OLD-1',json.dumps(row)))
                c.execute("INSERT INTO capacities VALUES ('Framework','2603','2603-01',123)")
        with patch.object(server,'DB',older),patch.object(upgrades,'SCHEMA_VERSION',2),patch.object(upgrades,'MIGRATIONS',upgrades.MIGRATIONS[:1]):
            result=server.initialize()
            with server.connection() as c:
                self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0],2)
                self.assertEqual(json.loads(c.execute('SELECT data FROM stories').fetchone()[0]),row)
                self.assertEqual(c.execute('SELECT hours FROM capacities').fetchone()[0],123)
                self.assertEqual([r[0] for r in c.execute('SELECT version FROM schema_migrations ORDER BY version')],[1,2])
            recovery=Path(result['recovery'])
            with closing(upgrades.read_only(recovery/'planner.sqlite3')) as c:
                self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0],1)
            server.initialize()

    def test_index_migration_failure_rolls_back_and_keeps_previous_schema(self):
        older=self.root/'old.sqlite3'
        with patch.object(server,'DB',older),patch.object(upgrades,'SCHEMA_VERSION',1),patch.object(upgrades,'MIGRATIONS',()):
            server.initialize()
        def fail(c):
            c.execute('CREATE INDEX temporary_upgrade_index ON stories(key)')
            raise RuntimeError('injected index failure')
        with patch.object(server,'DB',older),patch.object(store,'add_read_indexes',side_effect=fail):
            with self.assertRaises(upgrades.UpgradeError):server.initialize()
            with server.connection() as c:
                self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0],1)
                self.assertFalse(c.execute("SELECT name FROM sqlite_master WHERE name='temporary_upgrade_index'").fetchone())

    def request(self,path,session):
        handler=object.__new__(server.Handler)
        handler.path=path;handler.headers={};handler.local_request=lambda:True
        handler.jira_session=session;handler.perf_bytes=0
        replies=[];handler.reply=lambda status,payload:replies.append((status,payload))
        with patch('access_control.authorize',return_value={'username':session['username']}):
            handler.get_request()
        return replies[-1]

    def test_workspace_remains_per_viewer_and_capacity_calculation_runs_once(self):
        self.put('VISIBLE-1');self.put('SECRET-1')
        self.put('SECRET-DEP',table='dependency_stories')
        import resource_capacity
        import jira_visibility
        with patch.object(jira_visibility,'enabled',return_value=True),patch.object(jira_visibility,'visible_keys',side_effect=lambda session,keys: {'VISIBLE-1'} if session['username']=='reader' else set(keys)),patch.object(resource_capacity,'effective',wraps=resource_capacity.effective) as calculate:
            status,payload=self.request('/api/data',{'username':'reader'})
            self.assertEqual(status,200)
            self.assertEqual([s['Issue Key'] for s in payload['stories']],['VISIBLE-1'])
            self.assertEqual(payload['dependencies'],[])
            self.assertEqual(calculate.call_count,1)
            status,other=self.request('/api/data',{'username':'owner'})
            self.assertEqual(len(other['stories']),2)
            self.assertEqual(len(other['dependencies']),1)

    def test_local_read_transaction_is_closed_before_visibility_network_work(self):
        self.put('VISIBLE-1')
        def visibility(session,stories,dependencies,resources):
            # In desktop rollback-journal mode, a lingering read transaction would block this writer's commit.
            with closing(sqlite3.connect(self.db,timeout=.1)) as writer:
                with writer:
                    writer.execute("INSERT INTO metadata VALUES ('visibility-test','ok')")
            return stories,dependencies,resources
        with patch('jira_visibility.filter_workspace',side_effect=visibility):
            self.assertEqual(self.request('/api/data',{'username':'reader'})[0],200)

    def test_export_passes_only_visible_rows_and_notes_to_workbook_builder(self):
        self.put('VISIBLE-1');self.put('SECRET-1')
        with server.connection() as c:
            c.execute("INSERT INTO story_descriptions VALUES ('VISIBLE-1','public notes')")
            c.execute("INSERT INTO story_descriptions VALUES ('SECRET-1','private notes')")
        handler=object.__new__(server.Handler)
        handler.path='/api/export.xlsx?team=Framework&basket=2603';handler.headers={}
        handler.local_request=lambda:True;handler.jira_session={'username':'reader'}
        handler.wfile=io.BytesIO();handler.send_response=lambda status:None
        handler.send_header=lambda name,value:None;handler.end_headers=lambda:None
        with patch('access_control.authorize',return_value={'username':'reader'}),patch('jira_visibility.enabled',return_value=True),patch('jira_visibility.visible_keys',return_value={'VISIBLE-1'}),patch('excel_export.export_stories',return_value=b'workbook') as workbook:
            handler.get_request()
            rows,notes,*_=workbook.call_args.args
            self.assertEqual([s['Issue Key'] for s in rows],['VISIBLE-1'])
            self.assertEqual(notes,{'VISIBLE-1':'public notes'})
            self.assertEqual(handler.wfile.getvalue(),b'workbook')


if __name__=='__main__':unittest.main()
