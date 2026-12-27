"""Starting an issue-story run from PI Planner: a stand-in Hermes Runs API and case server on loopback. Fictional data."""
import json
import socket
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import ai_agents
import ai_agents_start
import access_control
import server
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_ai_agents import make_case


class FakeHermes:
    """Just enough of POST /v1/runs and GET /v1/runs/<id> to see what PI Planner sends."""
    def __init__(self, key='secret-key', status='running'):
        self.calls, self.key, self.status = [], key, status
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def reply(self, code, data):
                body = json.dumps(data).encode(); self.send_response(code)
                self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(body)))
                self.end_headers(); self.wfile.write(body)
            def authorized(self): return self.headers.get('Authorization') == 'Bearer ' + fake.key
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or b'{}')
                fake.calls.append(('POST', self.path, dict(self.headers), body))
                if not self.authorized(): return self.reply(401, {'error': 'bad key'})
                self.reply(202, {'run_id': 'run_abc123', 'status': 'started'})
            def do_GET(self):
                fake.calls.append(('GET', self.path, dict(self.headers), None))
                if not self.authorized(): return self.reply(401, {'error': 'bad key'})
                self.reply(200, {'run_id': self.path.rsplit('/', 1)[-1], 'status': fake.status})
        self.http = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        self.url = f'http://127.0.0.1:{self.http.server_port}'

    def close(self):
        self.http.shutdown(); self.http.server_close()


class StartTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup); self.tmp = Path(tmp.name)
        self.root = self.tmp / 'cases'; self.root.mkdir()
        self.hermes = FakeHermes(); self.addCleanup(self.hermes.close)
        self.case_server = socket.socket(); self.case_server.bind(('127.0.0.1', 0)); self.case_server.listen()
        self.addCleanup(self.case_server.close)
        self.session = self.tmp / 'session.json'
        self.session.write_text(json.dumps({'port': self.case_server.getsockname()[1], 'secret': 'x', 'pid': 1}), encoding='utf-8')
        self.config = {'hermes_url': self.hermes.url, 'hermes_api_key': 'secret-key', 'case_session_file': str(self.session)}
        ai_agents_start.reset(); self.addCleanup(ai_agents_start.reset)

    def start(self, key='DEMO-7', **config):
        return ai_agents_start.start(key, root=self.root, config={**self.config, **config})

    def test_start_asks_hermes_to_run_the_skill_in_persian(self):
        result = self.start()
        self.assertEqual(result, {'state': 'starting', 'run_id': 'run_abc123'})
        method, path, headers, body = self.hermes.calls[0]
        self.assertEqual((method, path), ('POST', '/v1/runs'))
        self.assertEqual(headers['Authorization'], 'Bearer secret-key')
        self.assertTrue(headers['Idempotency-Key'].startswith('pi-planner-'))
        self.assertIn('DEMO-7', body['input']); self.assertIn('ic-issue-story', body['input']); self.assertIn('Persian (fa)', body['input'])
        self.assertTrue(body['session_id'].startswith('pi-planner-DEMO-7-'))

    def test_agents_speak_to_each_other_in_english(self):
        self.start()
        text = self.hermes.calls[0][3]['input']
        self.assertIn('speak to each other in English, never in Persian', text)
        self.assertIn('when you delegate, tell each agent this', text)
        self.assertIn('fact-only Official Sheet', text)
        self.assertIn('YYYY-MM-DD', text)
        self.start(key='DEMO-8', report_language='en')
        posts = [c for c in self.hermes.calls if c[0] == 'POST']
        self.assertEqual(len(posts), 2); self.assertIn('speak to each other in English', posts[-1][3]['input'])

    def test_english_when_configured(self):
        self.start(report_language='en')
        self.assertIn('English (en)', self.hermes.calls[0][3]['input'])

    def test_second_click_does_not_start_twice(self):
        self.start(); again = self.start()
        self.assertEqual(again['state'], 'starting'); self.assertTrue(again['already'])
        self.assertEqual(len([c for c in self.hermes.calls if c[0] == 'POST']), 1)

    def test_concurrent_starts_share_one_gateway_submission(self):
        inside, release = threading.Event(), threading.Event()
        call = ai_agents_start._call
        def delayed(*args):
            inside.set()
            self.assertTrue(release.wait(5))
            return call(*args)
        with patch.object(ai_agents_start, '_call', side_effect=delayed), ThreadPoolExecutor(2) as pool:
            first = pool.submit(self.start)
            self.assertTrue(inside.wait(5))
            second = pool.submit(self.start)
            release.set()
            self.assertEqual(first.result()['run_id'], second.result()['run_id'])
        self.assertEqual(len(self.hermes.calls), 1)

    def test_submission_ignores_old_report_and_finds_a_fast_completed_case(self):
        make_case(self.root)
        accepted = self.start()
        def status(run_id=accepted['run_id']):
            return ai_agents_start.status('DEMO-7', root=self.root, config=self.config, run_id=run_id)
        self.assertEqual(status()['state'], 'starting')
        self.assertEqual(status('different-submission'), {'state': 'none'})
        new = make_case(self.root, 'DEMO-7-20261204T090000Z-00112233')
        for _ in range(2):
            self.assertEqual(status(), {'state': 'done', 'case': new.name})

    def test_terminal_gateway_state_and_timeout_release_the_start(self):
        self.start()
        self.hermes.status = 'completed'
        def status(**kwargs):
            return ai_agents_start.status('DEMO-7', root=self.root, config=self.config, **kwargs)
        self.assertEqual(status()['state'], 'failed')
        self.assertEqual(status()['state'], 'failed')
        self.start()
        self.assertEqual(status(now=float('inf'))['state'], 'failed')
        self.assertEqual(self.start()['state'], 'starting')

    def test_a_running_case_is_returned_instead_of_starting(self):
        make_case(self.root, 'DEMO-7-20261203T091200Z-0a1b2c3d', report=False)
        self.assertEqual(self.start()['state'], 'running'); self.assertEqual(self.hermes.calls, [])

    def test_not_ready_reasons(self):
        self.case_server.close()
        with self.assertRaises(ai_agents_start.NotReady) as caught: self.start()
        self.assertEqual(caught.exception.code, 'case_server'); self.assertEqual(self.hermes.calls, [])
        cases = [({'hermes_url': 'http://192.168.1.5:8642'}, 'hermes_url'), ({'hermes_url': 'http://user:pw@127.0.0.1:1'}, 'hermes_url'),
                 ({'hermes_api_key': ''}, 'hermes_key')]
        for override, code in cases:
            with self.subTest(code=code), self.assertRaises(ai_agents_start.NotReady) as caught:
                ai_agents_start.start('DEMO-7', root=self.root, config={**self.config, **override})
            self.assertEqual(caught.exception.code, code)

    def test_hermes_down_or_key_refused(self):
        self.case_server_ok = True
        with self.assertRaises(ai_agents_start.NotReady) as caught: self.start(hermes_api_key='wrong')
        self.assertEqual(caught.exception.code, 'hermes_key')
        self.hermes.close()
        with self.assertRaises(ai_agents_start.NotReady) as caught: self.start()
        self.assertEqual(caught.exception.code, 'hermes')

    def test_status_follows_the_start(self):
        self.assertEqual(ai_agents_start.status('DEMO-7', root=self.root, config=self.config), {'state': 'none'})
        self.start()
        self.assertEqual(ai_agents_start.status('DEMO-7', root=self.root, config=self.config)['state'], 'starting')
        self.hermes.status = 'failed'
        self.assertEqual(ai_agents_start.status('DEMO-7', root=self.root, config=self.config)['state'], 'failed')
        self.start(); make_case(self.root, 'DEMO-7-20261203T091200Z-0a1b2c3d', report=False)
        self.assertEqual(ai_agents_start.status('DEMO-7', root=self.root, config=self.config)['state'], 'running')

    def test_bad_keys_and_missing_cases_folder(self):
        for bad in ('demo-7', 'DEMO-7/../x', '', None):
            with self.subTest(key=bad), self.assertRaises(ValueError): self.start(bad)
        with patch.object(ai_agents, 'cases_dir', return_value=None), self.assertRaises(ai_agents_start.NotReady) as caught:
            ai_agents_start.start('DEMO-7', config=self.config)
        self.assertEqual(caught.exception.code, 'not_configured')


class StartRouteTests(unittest.TestCase):
    def test_routes_are_view_json_only_and_served(self):
        self.assertEqual(access_control.route_requirement('POST', '/api/ai-agents/start'), ('view', None))
        self.assertEqual(access_control.route_requirement('GET', '/api/ai-agents/start'), ('view', None))
        self.assertTrue('/api/ai-agents/start'.startswith(server.JSON_ONLY))
        self.assertIsNotNone(server.find_route(server.POST_ROUTES, server.POST_PREFIXES, '/api/ai-agents/start'))

    def test_hosted_website_refuses_to_start(self):
        import hosting
        sent = []
        handler = type('H', (), {'reply': lambda self, s, d: sent.append((s, d))})()
        with patch.object(hosting, 'ACTIVE', True), patch.object(ai_agents_start, 'start') as start:
            server.Handler.post_ai_agents_start(handler, {'key': 'DEMO-7'})
        self.assertEqual(sent[0][0], 404); start.assert_not_called()

    def test_not_ready_becomes_409_with_its_code(self):
        sent = []
        handler = type('H', (), {'reply': lambda self, s, d: sent.append((s, d)), 'jira_session': None})()
        with patch('jira_visibility.account_visible_keys', side_effect=lambda session, keys: keys), \
                patch.object(ai_agents_start, 'start', side_effect=ai_agents_start.NotReady('hermes', 'Hermes is not running.')):
            server.Handler.post_ai_agents_start(handler, {'key': 'DEMO-7'})
        self.assertEqual(sent, [(409, {'error': 'Hermes is not running.', 'code': 'AI_AGENTS_HERMES'})])


if __name__ == '__main__':
    unittest.main()
