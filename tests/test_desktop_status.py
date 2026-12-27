"""GET /api/desktop/status: what the desktop title bar shows. The signed-in account's own unapplied
edits are counted on the server, never another account's, and no draft value leaves the server. No
Jira call is made. Real loopback server on a throwaway database; fake sessions only."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import edition
import jira_routes
import server
from test_request_routing import RunningServer

STAGE_DRAFT = {'stage': {'Dev Stage': '2603-02'}, 'stageBaseline': {'Dev Stage': '2603-01'}, 'basket': '2603'}
FIELD_DRAFT = {'fields': {'Root Cause Description': 'SECRET-VALUE'}, 'basket': '2603'}


class DesktopStatusTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        policy = root / 'owners.json'; policy.write_text('{"owners":["a"]}', encoding='utf-8')
        for item in (patch.object(server, 'DB', root / 'planner.sqlite3'),
                     patch.dict(os.environ, {'PI_PLANNER_ACCESS_POLICY': str(policy)})):
            item.start(); self.addCleanup(item.stop)
        import hosting
        active = patch.object(hosting, 'ACTIVE', False); active.start(); self.addCleanup(active.stop)
        server.initialize()
        with server.connection() as c:
            for key in ('P-1', 'P-2', 'P-3'):
                c.execute('INSERT INTO stories VALUES (?,?)', (key, json.dumps({'Issue Key': key, 'Summary': key, 'Team': 'Framework', 'Basket': '2603'})))
            drafts = [('a', 'P-1', STAGE_DRAFT), ('a', 'P-2', FIELD_DRAFT), ('a', 'P-3', {}), ('a', 'GONE-1', STAGE_DRAFT),
                      ('b', 'P-2', FIELD_DRAFT)]
            c.executemany("INSERT INTO private_story_drafts VALUES (?,?,?,?,'2026-11-25T08:00:00Z')",
                          [(owner, key, json.dumps(data), 1) for owner, key, data in drafts])
            c.execute("INSERT INTO metadata VALUES ('jira_refreshed:Framework|2603','2026-11-25T08:00:00+00:00')")

    def status(self, username, extra=None):
        session = {'info': {'username': username, 'displayName': username.upper()}, 'client': MagicMock()} if username else None
        if session and extra:
            session.update(extra)
        with patch.object(jira_routes, 'current_session', return_value=session), RunningServer() as running:
            code, body, _ = running.call('GET', '/api/desktop/status')
        return code, body, session

    def test_counts_only_own_stage_and_field_drafts(self):
        code, body, _ = self.status('a')
        self.assertEqual(code, 200, body)
        self.assertEqual(body['unapplied'], 2)
        self.assertEqual(body['account'], 'a')
        self.assertEqual(body['displayName'], 'A')
        self.assertIs(body['connected'], True)
        self.assertEqual(body['refreshed'], {'Framework|2603': '2026-11-25T08:00:00+00:00'})
        self.assertEqual(self.status('b')[1]['unapplied'], 1)

    def test_reply_has_no_draft_values(self):
        code, body, _ = self.status('a')
        self.assertEqual(code, 200)
        text = json.dumps(body)
        self.assertNotIn('SECRET-VALUE', text)
        self.assertNotIn('2603-02', text)

    def test_signed_out_is_401(self):
        code, body, _ = self.status(None)
        self.assertEqual(code, 401)
        self.assertNotIn('unapplied', body)

    def test_no_jira_call(self):
        code, _, session = self.status('a')
        self.assertEqual(code, 200)
        self.assertEqual(session['client'].method_calls, [])

    def test_last_refresh_is_the_finished_refresh_counts_only(self):
        # A preview still in progress is not reported (the header's one-step refresh clears it on import);
        # the summary jira_routes records when an import finishes is, with only its known fields.
        in_progress = {'id': 'preview-1', 'team': 'Framework', 'departures': [{'Issue Key': 'P-9', 'Summary': 'DEPARTED-SUMMARY'}]}
        finished = {'id': 'a1b2c3', 'team': 'Framework', 'basket': '2603', 'label': 'Framework · 2603',
                    'departures': 2, 'dependencyWarnings': 1, 'partial': False, 'stray': 'STRAY-VALUE'}
        code, body, _ = self.status('a', {'preview': in_progress, 'lastRefresh': finished})
        self.assertEqual(code, 200)
        self.assertEqual(body['lastRefresh'], {'id': 'a1b2c3', 'team': 'Framework', 'basket': '2603', 'label': 'Framework · 2603',
                                               'departures': 2, 'dependencyWarnings': 1, 'partial': False})
        text = json.dumps(body)
        for secret in ('DEPARTED-SUMMARY', 'P-9', 'STRAY-VALUE', 'preview-1'):
            self.assertNotIn(secret, text)

    def test_no_finished_refresh_is_null(self):
        self.assertIsNone(self.status('a', {'preview': {'id': 'preview-1'}})[1]['lastRefresh'])

    def test_unapplied_since_is_oldest_counted_draft(self):
        with server.connection() as c:
            c.execute("UPDATE private_story_drafts SET updated_at='2026-11-20T09:00:00Z' WHERE owner='a' AND issue_key='P-2'")
            c.execute("UPDATE private_story_drafts SET updated_at='2026-11-01T09:00:00Z' WHERE owner='a' AND issue_key='P-3'")
        body = self.status('a')[1]
        self.assertEqual(body['unappliedSince'], '2026-11-20T09:00:00Z', 'the empty draft on P-3 does not count')
        self.assertIsNone(self.status('nobody')[1]['unappliedSince'])

    def search(self, username, query):
        session = {'info': {'username': username, 'displayName': username}, 'client': MagicMock()} if username else None
        with patch.object(jira_routes, 'current_session', return_value=session), RunningServer() as running:
            code, body, _ = running.call('GET', '/api/desktop/search?q=' + __import__('urllib.parse').parse.quote(query))
        return code, body, session

    def add_stories(self, rows):
        with server.connection() as c:
            c.executemany('INSERT INTO stories VALUES (?,?)', [(row['Issue Key'], json.dumps(row)) for row in rows])

    def test_search_finds_keys_first_then_summaries(self):
        self.add_stories([
            {'Issue Key': 'DEMO-102', 'Summary': 'پیاده‌سازی سرویس نمای کلی حساب', 'Team': 'Framework', 'Basket': '2603', 'Status': 'In Progress', 'Dev Stage': '2603-02', 'Dev Time': 40, 'Issue Type': 'Story'},
            {'Issue Key': 'DEMO-110', 'Summary': 'Checkout retry', 'Team': 'Framework', 'Basket': '2603', 'Status': 'Open'},
            {'Issue Key': 'PAY-7', 'Summary': 'Refund for DEMO-10 customers', 'Team': 'Framework', 'Basket': '2603', 'Status': 'Open'},
        ])
        code, body, _ = self.search('a', 'demo-1')
        self.assertEqual(code, 200, body)
        self.assertEqual([r['key'] for r in body['results']], ['DEMO-102', 'DEMO-110', 'PAY-7'])
        self.assertEqual(body['results'][0], {'key': 'DEMO-102', 'summary': 'پیاده‌سازی سرویس نمای کلی حساب', 'team': 'Framework', 'basket': '2603',
                                              'status': 'In Progress', 'devStage': '2603-02', 'devTime': 40, 'type': 'Story'})
        self.assertEqual([r['key'] for r in self.search('a', 'سرویس')[1]['results']], ['DEMO-102'], 'Persian summary text')
        self.assertEqual([r['key'] for r in self.search('a', 'CHECKOUT')[1]['results']], ['DEMO-110'])

    def test_search_shows_shared_values_not_drafts(self):
        code, body, _ = self.search('a', 'P-1')
        self.assertEqual(code, 200)
        self.assertNotIn('2603-02', json.dumps(body), "a's own stage draft is not in the results")

    def test_search_limits_and_empty_query(self):
        self.add_stories([{'Issue Key': f'BULK-{i}', 'Summary': 'bulk', 'Team': 'Framework', 'Basket': '2603'} for i in range(40)])
        self.assertEqual(len(self.search('a', 'bulk')[1]['results']), 20)
        self.assertEqual(self.search('a', '   ')[1]['results'], [])

    def test_search_reuses_the_loaded_stories_for_a_few_seconds(self):
        import desktop_status
        import workspace_store
        with patch.object(workspace_store, 'load_records', wraps=workspace_store.load_records) as loads:
            self.search('a', 'P-1')
            self.search('a', 'P-2')
            self.assertEqual(loads.call_count, 1, 'typing does not re-read every story')
            with patch.object(desktop_status.time, 'monotonic', return_value=__import__('time').monotonic() + 60):
                self.search('a', 'P-3')
            self.assertEqual(loads.call_count, 2, 'read again once the copy is old')

    def test_search_signed_out_and_no_jira_call(self):
        self.assertEqual(self.search(None, 'P-1')[0], 401)
        code, _, session = self.search('a', 'P-1')
        self.assertEqual(code, 200)
        self.assertEqual(session['client'].method_calls, [])
        self.assertTrue(edition.allowed('GET', '/api/desktop/search', True))

    def test_status_and_search_say_which_edition(self):
        self.assertEqual(self.status('a')[1]['edition'], 'full', 'full edition server')
        self.assertIs(self.search('a', 'P-1')[1]['temporary'], False)
        with patch.object(edition, 'MODE', 'combined'):
            # A listed account other than the full-access one (as in test_per_user_edition).
            self.assertEqual(self.status('jordan.lee')[1]['edition'], 'temporary')
            body = self.search('jordan.lee', 'P-1')[1]
            self.assertIs(body['temporary'], True)
            self.assertIs(body['storyPage'], False)

    def test_temporary_account_allowed(self):
        self.assertTrue(edition.allowed('GET', '/api/desktop/status', True))
        self.assertTrue(edition.allowed('GET', '/desktop/titlebar.html', True))
        self.assertTrue(edition.allowed('GET', '/desktop/titlebar.js', True))
        self.assertFalse(edition.allowed('GET', '/desktop/../story.html', True))
        self.assertFalse(edition.allowed('POST', '/api/desktop/status', True))


if __name__ == '__main__':
    unittest.main()
