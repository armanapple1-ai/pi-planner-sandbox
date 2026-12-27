"""Refresh completion semantics with fake Jira and a disposable checkpoint database."""
import json
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager, ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import jira_client as client
import jira_delta
import jira_reconcile
import jira_routes as routes
from refresh_scopes import Scopes


class RefreshCompletionTests(unittest.TestCase):
    BUG_FIELDS = {'issuetype': {'name': 'Bug'}, 'summary': 'Fix the posting error',
                  'status': {'name': 'In Progress', 'statusCategory': {'key': 'indeterminate'}},
                  'assignee': {'displayName': 'Jira User'}, 'priority': {'name': 'High'},
                  'service': {'value': 'Customer Accounts'}, 'time': 0, 'stage': {'value': '2603-03'}}
    BUG_MAPPING = {'Business Service': 'service', 'Dev Time': 'time', 'Dev Stage': 'stage'}

    def test_dependency_placeholders_are_advisory(self):
        root = {'Issue Key': 'P-1', 'Predecessor': 'P-2'}
        with patch.object(client, 'bulk_issues', return_value={}):
            rows, warnings = client.fetch_dependencies(None, [root], {}, {}, dict)
        self.assertTrue(warnings)
        self.assertTrue(warnings.complete)
        self.assertTrue(rows[0]['Dependency Unavailable'])

    def test_linked_task_predecessor_or_successor_keeps_its_details(self):
        task = {'key': 'P-2', 'fields': {'issuetype': {'name': 'Task'}, 'summary': 'Balance not refreshed',
                                        'status': {'name': 'In Progress'}, 'assignee': {'displayName': 'Sara'},
                                        'priority': {'name': 'High'},
                                        'issuelinks': [{'type': {'id': '1', 'outward': 'successor'}, 'outwardIssue': {'key': 'P-9'}}]}}
        for relation in ['Predecessor', 'Successor']:
            with patch.object(client, 'bulk_issues', return_value={'P-2': task}) as read:
                rows, warnings = client.fetch_dependencies(None, [{'Issue Key': 'P-1', relation: 'P-2'}], {}, {}, dict)
            self.assertEqual(len(rows), 1, 'the Task\'s own links are not followed')
            self.assertEqual(read.call_count, 1)
            row = rows[0]
            self.assertEqual((row['Issue Type'], row['Summary'], row['Status'], row['Assignee'], row['Priority']),
                             ('Task', 'Balance not refreshed', 'In Progress', 'Sara', 'High'))
            self.assertTrue(row['Dependency Unavailable'], 'still left out of planning order and stage checks')
            self.assertEqual(row['Dependency Warning'], '')
            self.assertFalse(warnings)
            self.assertTrue(warnings.complete)

    def test_delta_saves_a_linked_bug_with_details_and_rereads_old_type_only_records(self):
        self.assertEqual(jira_delta.unavailable({'B-1': {'Dependency Unavailable': True, 'Issue Type': 'Bug'},
                                                 'B-2': {'Dependency Unavailable': True, 'Issue Type': 'Bug', 'Summary': 'x'}},
                                                ['B-1', 'B-2']), {'B-1'})

    def test_jira_refresh_keeps_details_for_both_bug_dependencies(self):
        root = {'Issue Key': 'P-1', 'Predecessor': 'P-2', 'Successor': 'P-3'}
        issues = {key: {'key': key, 'fields': dict(self.BUG_FIELDS)} for key in ('P-2', 'P-3')}
        issues['P-3']['fields'].update(time=[1, 2], stage=None)
        with patch.object(client, 'bulk_issues', return_value=issues):
            rows, warnings = client.fetch_dependencies(None, [root], self.BUG_MAPPING, {}, dict)
        self.assertEqual(warnings, [])
        self.assertTrue(warnings.complete)
        self.assertEqual([row['Issue Key'] for row in rows], ['P-2', 'P-3'])
        for row in rows:
            self.assertEqual(row['Issue Type'], 'Bug')
            self.assertEqual(row['Summary'], 'Fix the posting error')
            self.assertEqual(row['Status'], 'In Progress')
            self.assertEqual(row['Status Category'], 'indeterminate')
            self.assertEqual(row['Assignee'], 'Jira User')
            self.assertEqual(row['Priority'], 'High')
            self.assertEqual(row['Business Service'], 'Customer Accounts')
            self.assertFalse(row.get('Dependency Unavailable'))
        self.assertEqual(rows[0]['Dev Time'], 0)
        self.assertEqual(rows[0]['Dev Stage'], '2603-03')
        self.assertIsNone(rows[1]['Dev Time'])
        self.assertEqual(rows[1]['Dev Stage'], '')

    def test_changes_only_refresh_updates_bug_as_dependency_only(self):
        from datetime import datetime, timezone
        root = {'Issue Key': 'P-1', 'Successor': 'P-2', 'Predecessor': 'P-3'}
        issue = {'key': 'P-2', 'fields': self.BUG_FIELDS}
        task = {'key': 'P-3', 'fields': {'issuetype': {'name': 'Task'}, 'summary': 'Prepare'}}
        plan = jira_delta.Plan('Framework', '2603', 'signature', datetime.now(timezone.utc), 'alice')
        plan.minutes = 5
        plan.baseline = {'P-1'}
        jira = SimpleNamespace(search_all=lambda *a, **k: [issue, task])
        with patch.object(jira_delta, 'saved_rows', return_value={'P-1': root}), \
                patch.object(jira_delta, 'saved_records', return_value={k: {'Issue Key': k, 'Issue Type': 'Story'} for k in ('P-2', 'P-3')}):
            self.assertEqual(plan.stories(jira, None, 'Basket = 2603', [], self.BUG_MAPPING, {}, dict), [])
        rows, warnings = plan.dependencies(jira, [], self.BUG_MAPPING, {}, dict)
        self.assertEqual(rows[0], client.issue_detail_snapshot(issue, self.BUG_MAPPING))
        self.assertEqual(rows[1]['Summary'], 'Prepare')
        self.assertTrue(rows[1]['Dependency Unavailable'])
        self.assertEqual(warnings, [])

    def test_dependency_interruption_or_limit_is_incomplete_and_auth_still_raises(self):
        root = {'Issue Key': 'P-1', 'Successor': 'P-2'}
        with patch.object(client, 'bulk_issues', side_effect=client.JiraError('Jira timed out')):
            _, warnings = client.fetch_dependencies(None, [root], {}, {}, dict)
        self.assertFalse(warnings.complete)
        _, warnings = client.fetch_dependencies(None, [root], {}, {}, dict, limit=0)
        self.assertFalse(warnings.complete)
        with patch.object(client, 'bulk_issues', side_effect=client.JiraAuthError()):
            with self.assertRaises(client.JiraAuthError):
                client.fetch_dependencies(None, [root], {}, {}, dict)

    def test_optional_change_metadata_does_not_fail_a_completed_read(self):
        rows = [{'Issue Key': 'P-1', 'Change': 'C-1'}]
        with patch.object(client, 'bulk_issues', return_value={}):
            warnings = client.fetch_change_fields(None, rows, [])
        self.assertTrue(warnings)
        self.assertTrue(warnings.complete)
        with patch.object(client, 'bulk_issues', side_effect=client.JiraError('Temporary failure')):
            warnings = client.fetch_change_fields(None, rows, [])
        self.assertFalse(warnings.complete)

    def test_delta_keeps_interruption_flag_when_combining_warning_lists(self):
        from datetime import datetime, timezone
        plan = jira_delta.Plan('Framework', '2603', 'signature', datetime.now(timezone.utc), 'alice')
        plan.minutes = 5
        warnings = client.ReadWarnings()
        warnings.incomplete('Dependency read interrupted')
        with patch.object(jira_delta, 'fetch_dependencies', return_value=([], warnings)):
            _, combined = plan.dependencies(None, [{'Issue Key': 'P-1'}], {}, {}, dict)
        self.assertFalse(combined.complete)
        self.assertIn('Dependency read interrupted', combined)

    def test_import_preserves_warning_details_and_only_checkpoints_complete_context(self):
        for complete in [False, True]:
            with self.subTest(complete=complete), tempfile.TemporaryDirectory() as folder:
                db = Path(folder) / 'test.sqlite3'
                @contextmanager
                def connection():
                    c = sqlite3.connect(db)
                    c.row_factory = sqlite3.Row
                    try:
                        with c:
                            yield c
                    finally:
                        c.close()
                with connection() as c:
                    c.execute('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT)')
                    c.execute('INSERT INTO metadata VALUES (?,?)', ('jira_delta:Framework|2603|alice', '{"old":true}'))
                delta = {'key': 'jira_delta:Framework|2603|alice', 'signature': 'new'}
                preview = {'id': 'test', 'created': time.monotonic(), 'scope': ('Framework', '2603'),
                           'generation': 0, 'team': 'Framework', 'errors': [], 'rows': [], 'delta': delta,
                           'resourceScope': {'basket': '2603', 'team': 'Framework'},
                           'warnings': ['Dependency detail', 'Dependency detail'],
                           'stageResults': {'dependencies': {'success': complete, 'warnings': ['Dependency detail']}}}
                session = {'preview': preview, 'lock': threading.RLock(), 'client': SimpleNamespace(invalid=False)}
                handler = SimpleNamespace(path='/api/jira/import')
                with ExitStack() as stack:
                    for name, replacement in [('cleanup', lambda: None), ('token_from', lambda h: 'test'),
                                              ('current_session', lambda *a, **k: session), ('require_session', lambda *a: None),
                                              ('resource_fields', lambda *a: {}), ('refresh_resources', lambda *a: {'success': True}),
                                              ('store_refreshed', lambda *a: (0, 0))]:
                        stack.enter_context(patch.object(routes, name, replacement))
                    stack.enter_context(patch.object(routes, 'SCOPES', Scopes()))
                    stack.enter_context(patch('jira_visibility.remember_visible'))
                    stack.enter_context(patch('test_allocation.save'))
                    result = routes._handle(handler, {'previewId': 'test'}, connection, dict)
                self.assertEqual(result['partial'], not complete)
                self.assertEqual(result['warnings'], ['Dependency detail'])
                self.assertIsNone(session['preview'])
                with connection() as c:
                    saved = json.loads(c.execute('SELECT value FROM metadata WHERE key=?', (delta['key'],)).fetchone()[0])
                self.assertEqual(saved, {'signature': 'new'} if complete else {'old': True})
                with connection() as c:
                    fresh = c.execute('SELECT value FROM metadata WHERE key=?', ('jira_refreshed:Framework|2603',)).fetchone()
                self.assertEqual(fresh is not None, complete)

    def test_import_records_a_counts_only_last_refresh_for_the_desktop_app(self):
        """PI Planner Desktop's "Refresh ready to review" reads session['lastRefresh'] (desktop_status.py):
        set when an import finishes (the header's one-step refresh too), never with story values."""
        ids = []
        for complete in [True, False]:
            with self.subTest(complete=complete), tempfile.TemporaryDirectory() as folder:
                db = Path(folder) / 'test.sqlite3'
                @contextmanager
                def connection():
                    c = sqlite3.connect(db)
                    c.row_factory = sqlite3.Row
                    try:
                        with c:
                            yield c
                    finally:
                        c.close()
                with connection() as c:
                    c.execute('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT)')
                preview = {'id': 'secret-preview-token', 'created': time.monotonic(), 'scope': ('Framework', '2603'),
                           'generation': 0, 'team': 'Framework', 'errors': [], 'rows': [], 'delta': None,
                           'resourceScope': {'basket': '2603', 'team': 'Framework', 'label': 'Framework · 2603'},
                           'departures': [{'Issue Key': 'P-9', 'Summary': 'SECRET-SUMMARY'}, {'Issue Key': 'P-8'}],
                           'warnings': ['SECRET-WARNING'],
                           'stageResults': {'dependencies': {'success': complete, 'warnings': ['SECRET-WARNING']}}}
                session = {'preview': preview, 'lock': threading.RLock(), 'client': SimpleNamespace(invalid=False)}
                handler = SimpleNamespace(path='/api/jira/import')
                with ExitStack() as stack:
                    for name, replacement in [('cleanup', lambda: None), ('token_from', lambda h: 'test'),
                                              ('current_session', lambda *a, **k: session), ('require_session', lambda *a: None),
                                              ('resource_fields', lambda *a: {}), ('refresh_resources', lambda *a: {'success': True}),
                                              ('store_refreshed', lambda *a: (0, 0))]:
                        stack.enter_context(patch.object(routes, name, replacement))
                    stack.enter_context(patch.object(routes, 'SCOPES', Scopes()))
                    stack.enter_context(patch('jira_visibility.remember_visible'))
                    stack.enter_context(patch('test_allocation.save'))
                    routes._handle(handler, {'previewId': 'secret-preview-token'}, connection, dict)
                last = session['lastRefresh']
                ids.append(last.pop('id'))
                self.assertEqual(last, {'team': 'Framework', 'basket': '2603', 'label': 'Framework · 2603',
                                        'departures': 2, 'dependencyWarnings': 1, 'partial': not complete})
                text = json.dumps(session['lastRefresh'])
                for secret in ('SECRET', 'P-9', 'secret-preview-token'):
                    self.assertNotIn(secret, text)
        self.assertTrue(all(ids) and ids[0] != ids[1], 'each finished refresh is new')

    def test_preview_stage_flags_use_completeness_not_warning_count(self):
        for complete in [True, False]:
            with self.subTest(complete=complete), tempfile.TemporaryDirectory() as folder:
                db = Path(folder) / 'preview.sqlite3'
                @contextmanager
                def connection():
                    c = sqlite3.connect(db)
                    c.row_factory = sqlite3.Row
                    try:
                        with c:
                            yield c
                    finally:
                        c.close()
                with connection() as c:
                    c.execute('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT)')
                notes = client.ReadWarnings(['Linked issue is unavailable'])
                if not complete:
                    notes.incomplete('Jira read timed out')
                changes = client.ReadWarnings(['Optional Target field missing'])
                reconciled = client.ReadWarnings(['Deleted Story kept'])
                row = {'Issue Key': 'P-1', 'Team': 'Framework', 'Basket': '2603', 'Dev Time': 1, 'Change': ''}
                plan = SimpleNamespace(stories=lambda *a: [row], dependencies=lambda *a: ([], notes),
                                       rank_rows=lambda *a: [], matched=lambda *a: {'P-1'}, state=lambda *a: None,
                                       rank_patch=lambda: {}, changes_only=False, baseline=set(), minutes=None, team_saved=set())
                session = {'lock': threading.RLock(), 'client': SimpleNamespace(), 'info': {'username': 'alice',
                           'fields': [{'id': 'teams'}], 'linkTypes': []}}
                with ExitStack() as stack:
                    for name, replacement in [('cleanup', lambda: None), ('token_from', lambda h: 'test'),
                                              ('current_session', lambda *a, **k: session), ('require_session', lambda *a: None),
                                              ('saved_write_config', lambda *a: {}), ('full_view_enabled', lambda *a: False),
                                              ('normalize', lambda *a, **k: row)]:
                        stack.enter_context(patch.object(routes, name, replacement))
                    stack.enter_context(patch.object(routes, 'SCOPES', Scopes()))
                    stack.enter_context(patch.object(jira_delta, 'plan', return_value=plan))
                    stack.enter_context(patch.object(client, 'fetch_change_fields', return_value=changes))
                    stack.enter_context(patch.object(jira_reconcile, 'find_departures', return_value=([], reconciled)))
                    stack.enter_context(patch('test_allocation.read', return_value=(None, [])))
                    result = routes._handle(SimpleNamespace(path='/api/jira/preview'),
                                            {'team': 'Framework', 'mapping': {'Related Teams': 'teams'}}, connection, dict)
                stages = session['preview']['stageResults']
                self.assertEqual(stages['dependencies']['success'], complete)
                self.assertTrue(stages['changes']['success'])
                self.assertTrue(stages['reconciliation']['success'])
                self.assertIn('Optional Target field missing', result['dependencyWarnings'])
                self.assertIn('Deleted Story kept', session['preview']['warnings'])

    def test_deleted_or_hidden_saved_story_is_advisory_but_failed_reconciliation_is_not(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Path(folder) / 'test.sqlite3'
            @contextmanager
            def connection():
                c = sqlite3.connect(db)
                c.row_factory = sqlite3.Row
                try:
                    with c:
                        yield c
                finally:
                    c.close()
            with connection() as c:
                c.execute('CREATE TABLE stories(key TEXT,data TEXT)')
                c.execute('INSERT INTO stories VALUES (?,?)', ('P-1', json.dumps({'Issue Key': 'P-1', 'Source': 'Jira', 'Team': 'Framework', 'Basket': '2603'})))
            with patch.object(jira_reconcile, 'bulk_issues', return_value={}):
                departed, warnings = jira_reconcile.find_departures(None, connection, set(), {'Basket': 'basket'}, 'Framework')
            self.assertEqual(departed, [])
            self.assertTrue(warnings)
            self.assertTrue(warnings.complete)
            with patch.object(jira_reconcile, 'bulk_issues', side_effect=client.JiraError('Unavailable')):
                _, warnings = jira_reconcile.find_departures(None, connection, set(), {'Basket': 'basket'}, 'Framework')
            self.assertFalse(warnings.complete)


if __name__ == '__main__':
    unittest.main()
