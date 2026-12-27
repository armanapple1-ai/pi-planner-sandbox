"""AI Agents (Beta): read-only view of the issue-story case folders. Fictional data in temporary folders only."""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import ai_agents
import access_control
import server
import jira_visibility

CASE = 'DEMO-7-20261203T091200Z-0a1b2c3d'


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(value if isinstance(value, str) else json.dumps(value, ensure_ascii=False), encoding='utf-8')


def make_case(root, name=CASE, report=True):
    folder = Path(root) / name
    write(folder / 'brief.json', {'key': name.split('-2026')[0], 'summary': 'Fictional retry', 'status': 'In Test',
                                  'assignee': 'Ali', 'enabled_sources': ['jira', 'outlook'], 'budget_per_agent': 150,
                                  'fictional': True})
    write(folder / 'evidence/JR-001.json', {'id': 'JR-001', 'source': 'jira', 'agent': 'ic-jira', 'operation': 'issue',
        'args': {'key': 'DEMO-7'}, 'requested_utc': '2026-12-03T09:12:01+00:00', 'status': 'ok', 'error': None,
        'url': 'https://jira.example.invalid/browse/DEMO-7', 'truncated': False, 'why': 'Read the issue', 'round': 1,
        'result': {'records': [{'key': 'DEMO-7'}], 'summary': 'Quoted source data: DEMO-7 In Test'}})
    write(folder / 'evidence/OL-001.json', {'id': 'OL-001', 'source': 'outlook', 'agent': 'ic-outlook',
        'operation': 'read_mail', 'args': {'id': 'AB' * 20}, 'requested_utc': '2026-12-03T09:13:00+00:00',
        'status': 'ok', 'error': None, 'url': '', 'truncated': False, 'why': 'Read the scope email', 'round': 1,
        'result': {'records': [{'subject': 'Scope'}], 'summary': 'Quoted source data: "secret scope text"'}})
    write(folder / 'notes/ic-outlook.jsonl', json.dumps({'agent': 'ic-outlook', 'n': 1, 'utc': '2026-12-03T09:14:00Z',
        'kind': 'lead', 'to': 'ic-jira', 'cites': ['OL-001'], 'reply_to': None, 'relevance': 'high', 'via': None,
        'label': None, 'verdict': None, 'wording': None, 'text': 'secret scope text names PR 12'}) + '\n')
    write(folder / 'notes/ic-jira.jsonl', json.dumps({'agent': 'ic-jira', 'n': 1, 'utc': '2026-12-03T09:15:00Z',
        'kind': 'finding', 'to': None, 'cites': ['JR-001'], 'reply_to': None, 'relevance': 'medium', 'via': None,
        'label': None, 'verdict': None, 'wording': None, 'text': 'Estimate doubled'}) + '\n')
    if report:
        write(folder / 'report.json', {'key': 'DEMO-7', 'summary': 'Fictional retry', 'language': 'en',
            'headline': {'label': 'H1', 'text': 'Scope grew', 'cites': ['OL-001']},
            'facts': [{'label': 'F1', 'text': 'Estimate doubled', 'cites': ['JR-001']}],
            'decision': {'label': 'R1', 'text': 'Re-estimate', 'cites': ['JR-001']},
            'timeline': [{'source': 'outlook', 'what': 'Email Scope'}, {'source': 'jira', 'what': 'Created'}],
            'evidence': [{'id': 'OL-001', 'is_outlook': True}, {'id': 'JR-001', 'is_outlook': False}],
            'not_checked': [{'kind': 'open_item', 'source': 'outlook', 'detail': 'mail'}], 'fictional': True})
    return folder


class ReaderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup); self.root = Path(tmp.name)

    def test_settings_missing_bad_or_pointing_nowhere(self):
        self.assertIsNone(ai_agents.cases_dir(self.root / 'none.json'))
        write(self.root / 'bad.json', '{not json'); self.assertIsNone(ai_agents.cases_dir(self.root / 'bad.json'))
        write(self.root / 'gone.json', {'cases_dir': str(self.root / 'missing')})
        self.assertIsNone(ai_agents.cases_dir(self.root / 'gone.json'))
        (self.root / 'cases').mkdir()
        (self.root / 'bom.json').write_bytes(b'\xef\xbb\xbf' + json.dumps({'cases_dir': str(self.root / 'cases')}).encode())
        self.assertEqual(ai_agents.cases_dir(self.root / 'bom.json'), self.root / 'cases')  # Notepad's BOM is fine
        with patch.object(ai_agents, 'cases_dir', return_value=None):
            self.assertEqual(ai_agents.runs(True), {'configured': False, 'runs': []})

    def test_runs_states_newest_first_and_broken_folders_skipped(self):
        make_case(self.root)
        make_case(self.root, 'DEMO-8-20261203T101500Z-11112222', report=False)
        (self.root / 'DEMO-9-20261203T110000Z-33334444').mkdir()  # no brief: skipped
        write(self.root / 'DEMO-5-20261201T080000Z-55556666' / 'brief.json', '{broken')  # unreadable: skipped
        (self.root / 'not-a-case').mkdir()
        result = ai_agents.runs(True, root=self.root)
        self.assertTrue(result['configured'])
        self.assertEqual([r['case'] for r in result['runs']], ['DEMO-8-20261203T101500Z-11112222', CASE])
        self.assertEqual(result['runs'][0]['state'], 'running')  # just written, no report
        self.assertEqual(result['runs'][1]['state'], 'done')
        old = ai_agents.runs(True, root=self.root, now=time.time() + 3600)
        self.assertEqual(old['runs'][0]['state'], 'stopped')
        self.assertEqual((result['runs'][1]['lookups'], result['runs'][1]['findings'], result['runs'][1]['messages']), (2, 1, 1))

    def test_run_events_in_time_order(self):
        make_case(self.root)
        data = ai_agents.run(CASE, True, root=self.root)
        self.assertEqual([(e['type'], e.get('id') or e['kind']) for e in data['events']],
                         [('query', 'JR-001'), ('query', 'OL-001'), ('note', 'lead'), ('note', 'finding')])
        self.assertEqual(data['events'][0]['why'], 'Read the issue')
        self.assertEqual(data['report']['headline']['text'], 'Scope grew')

    def test_email_withheld_without_mail_permission(self):
        make_case(self.root)
        text = json.dumps(ai_agents.run(CASE, False, root=self.root), ensure_ascii=False)
        self.assertNotIn('secret scope text', text)
        self.assertNotIn('AB' * 20, text)
        data = ai_agents.run(CASE, False, root=self.root)
        self.assertTrue(data['report']['headline']['withheld'])
        self.assertEqual(data['report']['facts'][0]['text'], 'Estimate doubled')
        self.assertEqual([t['source'] for t in data['report']['timeline']], ['jira'])
        self.assertEqual(data['report']['not_checked'], [])
        with self.assertRaises(PermissionError):
            ai_agents.evidence(CASE, 'OL-001', False, root=self.root)
        self.assertEqual(ai_agents.evidence(CASE, 'JR-001', False, root=self.root)['why'], 'Read the issue')

    def test_paths_and_ids_are_checked(self):
        make_case(self.root)
        for bad in ('../x', CASE + '/..', 'DEMO-7', '', None):
            with self.subTest(case=bad), self.assertRaises((ValueError, FileNotFoundError)):
                ai_agents.run(bad, True, root=self.root)
        for bad in ('../brief', 'JR-1', 'XX-001', None):
            with self.subTest(id=bad), self.assertRaises(ValueError):
                ai_agents.evidence(CASE, bad, True, root=self.root)
        with self.assertRaises(FileNotFoundError):
            ai_agents.evidence(CASE, 'BB-001', True, root=self.root)

    def test_imported_mail_filtered_in_every_saved_view(self):
        folder = make_case(self.root)
        private = 'Fictional imported subject'
        record = {'id': 'PL-001', 'source': 'planner', 'operation': 'emails', 'why': private, 'error': private,
                  'args': {'search': private}, 'result': {'records': [{'subject': private}], 'summary': private}}
        write(folder / 'evidence/PL-001.json', record)
        write(folder / 'evidence/PL-002.json', dict(record, id='PL-002', operation='basket_changes',
              result={'records': [{'table': 'basket_plan_emails', 'name': private}]}))
        notes = [
            {'agent': 'ic-planner', 'n': 1, 'utc': '01', 'kind': 'question', 'cites': ['PL-001'], 'text': private},
            {'agent': 'ic-jira', 'n': 2, 'utc': '02', 'kind': 'answer', 'reply_to': 'ic-planner#1', 'text': private},
        ]
        for note in notes:
            write(folder / 'notes' / (note['agent'] + '.jsonl'), json.dumps(note))
        claim = {'text': private, 'cites': ['PL-001']}
        write(folder / 'report.json', {'headline': claim, 'facts': [claim], 'decision': claim,
              'timeline': [{'source': 'planner', 'evidence': 'PL-001', 'what': private},
                           {'source': 'jira', 'via': ['PL-002'], 'what': private}],
              'not_checked': [{'source': 'planner', 'evidence': 'PL-001', 'detail': private},
                              {'kind': 'open_item', 'detail': 'ic-planner#1 question: ' + private}],
              'evidence': [{'id': 'PL-001', 'title': private}]})
        for reader in (lambda mail: ai_agents.runs(mail, self.root),
                       lambda mail: ai_agents.run(CASE, mail, self.root)):
            self.assertNotIn(private, json.dumps(reader(False)))
            self.assertIn(private, json.dumps(reader(True)))
        for eid in ('PL-001', 'PL-002'):
            with self.assertRaises(PermissionError):
                ai_agents.evidence(CASE, eid, False, self.root)
            self.assertIn(private, json.dumps(ai_agents.evidence(CASE, eid, True, self.root)))

    def test_official_sheet_fact_only_report_and_title_withholding(self):
        folder = make_case(self.root, report=False)
        write(folder / 'report.json', {
            'key': 'DEMO-7', 'summary': 'Official sheet case', 'language': 'fa', 'fictional': True,
            'status_line': {'status': 'Done', 'sprint': '', 'owner': 'Ali', 'reporter': 'Sara'},
            'headline': None, 'decision': None,
            'facts': [
                {'label': 'F1', 'title': 'عنوان مخفی ایمیل', 'text': 'secret scope text on 2026-11-10',
                 'quote_free_text': 'email scope on 2026-11-10', 'cites': ['OL-001']},
                {'label': 'F2', 'title': 'تغییر برآورد در جیرا', 'text': 'Estimate doubled on 2026-11-04',
                 'quote_free_text': 'Estimate doubled on 2026-11-04', 'cites': ['JR-001']},
            ],
            'timeline': [{'source': 'outlook', 'what': 'Email Scope', 'evidence': 'OL-001'},
                         {'source': 'jira', 'what': 'Created', 'evidence': 'JR-001'}],
            'evidence': [{'id': 'OL-001', 'is_outlook': True, 'date': '2026-11-10'},
                         {'id': 'JR-001', 'is_outlook': False, 'date': '2026-11-03'}],
            'not_checked': [],
        })
        permitted = ai_agents.run(CASE, True, root=self.root)
        self.assertIsNone(permitted['report']['headline'])
        self.assertIsNone(permitted['report']['decision'])
        self.assertEqual(permitted['run']['headline'], 'عنوان مخفی ایمیل')
        restricted = ai_agents.run(CASE, False, root=self.root)
        self.assertNotIn('عنوان مخفی ایمیل', json.dumps(restricted, ensure_ascii=False))
        self.assertEqual(restricted['report']['facts'][0]['title'], ai_agents.HIDDEN)
        self.assertTrue(restricted['report']['facts'][0]['withheld'])
        self.assertEqual(restricted['run']['headline'], ai_agents.HIDDEN)
        self.assertEqual(restricted['report']['facts'][1]['title'], 'تغییر برآورد در جیرا')

    def test_reader_never_writes(self):
        folder = make_case(self.root)
        before = {p: p.stat().st_mtime_ns for p in folder.rglob('*')}
        ai_agents.runs(False, root=self.root); ai_agents.run(CASE, False, root=self.root)
        self.assertEqual({p: p.stat().st_mtime_ns for p in folder.rglob('*')}, before)


class RouteTests(unittest.TestCase):
    def test_desktop_case_list_details_and_actions_follow_the_viewers_jira_access(self):
        from types import SimpleNamespace
        import ai_agents_start
        import hosting
        with tempfile.TemporaryDirectory() as tmp, patch.object(hosting, 'ACTIVE', False), \
                patch.object(ai_agents, 'cases_dir', return_value=Path(tmp)), \
                patch.object(jira_visibility, '_ask', side_effect=lambda allowed, keys: allowed & keys):
            folder = make_case(tmp)
            write(folder / 'visible.json', {'visible': ['DEMO-7', 'DEMO-9']})
            query = {'case': CASE, 'key': 'DEMO-7', 'id': 'JR-001'}
            h = SimpleNamespace(query=lambda name: query.get(name, ''), reply=lambda status, data: (status, data))
            def read(route):
                h.path = '/api/ai-agents/' + route
                return server.Handler.get_ai_agents(h, {'permissions': ['view', 'mail']})
            for name, keys, can_read in [('case-owner', {'DEMO-7', 'DEMO-9'}, True),
                                         ('other-account', {'DEMO-7'}, False), ('outsider', set(), False)]:
                self.addCleanup(jira_visibility.forget, name)
                h.jira_session = {'info': {'username': name}, 'client': keys}
                self.assertEqual(bool(read('runs')[1]['runs']), can_read)
                for route in ('run', 'evidence'):
                    self.assertEqual(read(route)[0], 200 if can_read else 404)
                with patch.object(ai_agents_start, 'status', return_value={'state': 'running', 'case': CASE}):
                    self.assertEqual(read('start')[0], 200 if can_read else 404)
            with patch.object(ai_agents_start, 'start') as start:
                self.assertEqual(server.Handler.post_ai_agents_start(h, {'key': 'DEMO-7'})[0], 404)
                start.assert_not_called()
            h.jira_session = None
            self.assertEqual(read('run')[0], 401)

    def test_routes_need_view_and_are_served(self):
        for path in ('/api/ai-agents/runs', '/api/ai-agents/run', '/api/ai-agents/evidence'):
            self.assertEqual(access_control.route_requirement('GET', path), ('view', None))
            self.assertIsNotNone(server.find_route(server.GET_ROUTES, server.GET_PREFIXES, path))

    def test_hosted_website_refuses(self):
        import hosting
        sent = []
        handler = type('H', (), {'path': '/api/ai-agents/runs', 'reply': lambda self, s, d: sent.append((s, d))})()
        with patch.object(hosting, 'ACTIVE', True):
            server.Handler.get_ai_agents(handler, {'permissions': ['view', 'mail']})
        self.assertEqual(sent[0][0], 404)
        self.assertEqual(sent[0][1]['code'], 'AI_AGENTS_DESKTOP_ONLY')


if __name__ == '__main__':
    unittest.main()
