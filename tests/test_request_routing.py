"""Request routing in server.py: feature services behind one sign-in gate, one JSON body reader, and
route tables that cover every access rule. Local loopback server only; no Jira or live data."""
import http.client
import json
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import server
import access_control
import jira_routes
from hosting import PlannerServer

SESSION = {'client': object(), 'info': {'username': 'reader', 'displayName': 'Reader'}}


class RunningServer:
    def __enter__(self):
        self.http = PlannerServer(('127.0.0.1', 0), server.Handler, workers=4)
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True); self.thread.start()
        return self

    def __exit__(self, *exc):
        self.http.shutdown(); self.http.server_close(); self.thread.join(timeout=5)

    def call(self, method, path, body=None, content_type='application/json'):
        conn = http.client.HTTPConnection('127.0.0.1', self.http.server_port, timeout=5)
        data = body if isinstance(body, bytes) or body is None else json.dumps(body).encode()
        headers = {'Content-Type': content_type} if data is not None else {}
        conn.request(method, path, body=data, headers=headers)
        response = conn.getresponse(); raw = response.read()
        result = response.status, (json.loads(raw) if raw and response.getheader('Content-Type', '').startswith('application/json') else raw), response.getheader('Connection')
        conn.close()
        return result


def signed_in():
    return patch.object(jira_routes, 'current_session', return_value=SESSION)


class FeatureGateTests(unittest.TestCase):
    def test_every_feature_route_needs_sign_in_before_its_module_runs(self):
        cases = [('polls', '/api/polls', 'TOOLS_AUTH_REQUIRED'), ('ideas', '/api/suggestions', 'TOOLS_AUTH_REQUIRED'),
                 ('community', '/api/community/posts', 'TOOLS_AUTH_REQUIRED'), ('combiner', '/api/combiner', 'TOOLS_AUTH_REQUIRED'),
                 ('trending', '/api/trending', 'JIRA_AUTH_REQUIRED')]
        with RunningServer() as running:
            for module, path, code in cases:
                for method in ('GET', 'POST'):
                    with self.subTest(path=path, method=method), patch(module + '.handle') as handle:
                        status, payload, _ = running.call(method, path, {} if method == 'POST' else None)
                        self.assertEqual((status, payload['code']), (401, code))
                        handle.assert_not_called()

    def test_features_listed_in_one_table(self):
        self.assertEqual({f.module for f in server.FEATURES}, {'polls', 'ideas', 'community', 'combiner', 'trending', 'confluence'})
        self.assertEqual([f.module for f in server.FEATURES if f.signin is None], ['confluence'])
        self.assertIsNone(next((f for f in server.FEATURES if f.pattern.fullmatch('/api/confluence/config')), None),
                          'Confluence settings stay behind planner authorization')

    def test_confluence_keeps_its_own_session(self):
        with RunningServer() as running, patch('confluence.handle', return_value=(200, {'ok': True})) as handle:
            self.assertEqual(running.call('GET', '/api/confluence/status')[:2], (200, {'ok': True}))
            handle.assert_called_once()

    def test_signed_in_request_reaches_the_module_with_its_body(self):
        with RunningServer() as running, signed_in(), patch('polls.handle', return_value=(201, {'id': 'x'})) as handle:
            self.assertEqual(running.call('POST', '/api/polls', {'title': 'Lunch'})[:2], (201, {'id': 'x'}))
            self.assertEqual(handle.call_args.args[1:2] + handle.call_args.args[3:], ('POST', {'title': 'Lunch'}))


class BodyTests(unittest.TestCase):
    def test_json_rules_are_the_same_for_every_feature(self):
        with RunningServer() as running, signed_in(), patch('polls.handle', return_value=(200, {})) as handle:
            status, payload, _ = running.call('POST', '/api/polls', b'{}', 'text/plain')
            self.assertEqual((status, payload['error']), (415, 'JSON content type is required.'))
            status, payload, connection = running.call('POST', '/api/polls', b'{"a":"' + b'x' * 17000 + b'"}')
            self.assertEqual((status, payload['error']), (413, 'This request is too large (at most 16 KB).'))
            self.assertEqual(connection, 'close', 'an unread body must not be taken for the next request')
            status, payload, _ = running.call('POST', '/api/polls', b'{not json')
            self.assertEqual((status, payload['error']), (400, 'The request is not valid JSON.'))
            handle.assert_not_called()

    def test_community_and_combiner_take_requests_without_a_body(self):
        with RunningServer() as running, signed_in(), patch('community.handle', return_value=(200, {'deleted': True})) as handle:
            self.assertEqual(running.call('DELETE', '/api/community/posts/EXP-1')[:2], (200, {'deleted': True}))
            self.assertIsNone(handle.call_args.args[3])

    def test_oversized_upload_is_refused_with_its_code(self):
        with RunningServer() as running, signed_in(), patch('community.handle') as handle:
            status, payload, _ = running.call('POST', '/api/community/files', b'x' * (10 * 1024 * 1024 + 5000), 'application/octet-stream')
            self.assertEqual((status, payload['code']), (413, 'COMMUNITY_FILE_TOO_LARGE'))
            handle.assert_not_called()

    def test_other_methods_only_reach_feature_services(self):
        with RunningServer() as running:
            self.assertEqual(running.call('PUT', '/api/stage', {})[0], 405)
            self.assertEqual(running.call('PATCH', '/api/polls', {})[0], 405)


class PlannerRouteTests(unittest.TestCase):
    def test_removed_capacities_route_is_unknown(self):
        self.assertNotIn(('POST', '/api/capacities'), access_control.ROUTES)
        self.assertNotIn('/api/capacities', server.WRITE_ROUTES)
        with RunningServer() as running, signed_in():
            status, payload, _ = running.call('POST', '/api/capacities', {})
            self.assertEqual((status, payload['code']), (404, 'API_NOT_FOUND'))

    def test_every_access_rule_has_a_server_route(self):
        """access_control.ROUTES and the server's tables must not drift apart."""
        def served(method, path):
            if path == '/api/excel/workbook' or any(f.pattern.fullmatch(path) for f in server.FEATURES): return True
            if method == 'GET': return server.find_route(server.GET_ROUTES, server.GET_PREFIXES, path) is not None
            tables = ((server.POST_RAW_ROUTES, server.POST_RAW_PREFIXES), (server.POST_ROUTES, server.POST_PREFIXES),
                      (server.POST_STORY_ROUTES, server.POST_STORY_PREFIXES), (server.WRITE_ROUTES, ()))
            return any(server.find_route(exact, prefixes, path) is not None for exact, prefixes in tables)
        missing = sorted((m, p) for m, p in access_control.ROUTES if not served(m, p))
        self.assertEqual(missing, [])

    def test_story_edit_list_is_defined_once(self):
        self.assertEqual(set(server.STORY_EDITS) <= set(server.WRITE_ROUTES), True)
        self.assertTrue(all(p.startswith('/api/jira/') for p in server.STORY_JIRA_ACTIONS))


class RejectedBodyTests(unittest.TestCase):
    """A request refused before its body is read (401) must still end with a clean close: the unread body is
    drained, so the socket is not closed with data waiting (on Windows that sends a reset that can destroy
    the 401 before the browser reads it, and fails the next request)."""

    def raw_post(self, running, body, send_body=True, wait=0.3):
        import socket, time
        sock = socket.create_connection(('127.0.0.1', running.http.server_port), timeout=10)
        try:
            head = (f'POST /api/stage HTTP/1.1\r\nHost: 127.0.0.1:{running.http.server_port}\r\n'
                    f'Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n').encode()
            # Headers and body as separate writes, as http.client and browsers send them: the server answers
            # 401 from the headers alone, so the body reaches a socket the server may already have closed.
            sock.sendall(head)
            time.sleep(wait)
            if send_body: sock.sendall(body)
            time.sleep(wait)  # a reset, if any, arrives before we read
            data = b''
            while True:
                chunk = sock.recv(65536)
                if not chunk: break
                data += chunk
            return data
        finally:
            sock.close()

    def test_consecutive_unauthorized_posts_each_get_their_401(self):
        body = b'{"pad": "' + b'x' * 32 * 1024 + b'"}'
        with RunningServer() as running:
            for attempt in range(5):
                with self.subTest(attempt=attempt):
                    response = self.raw_post(running, body)
                    self.assertTrue(response.startswith(b'HTTP/1.1 401'), response[:80])
                    self.assertIn(b'Connection: close', response)
            self.assertEqual(running.call('POST', '/api/stage', {})[0], 401)  # the server still answers normally

    def test_a_client_that_never_sends_its_body_does_not_hold_the_worker(self):
        import time
        with RunningServer() as running:
            started = time.monotonic()
            response = self.raw_post(running, b'x' * 1000, send_body=False, wait=0)
            self.assertTrue(response.startswith(b'HTTP/1.1 401'), response[:80])
            self.assertLess(time.monotonic() - started, server.REJECTED_BODY_DRAIN_SECONDS + 3)

    def test_drain_is_bounded(self):
        self.assertLessEqual(server.REJECTED_BODY_DRAIN_BYTES, 4 * 1024 * 1024)
        self.assertLessEqual(server.REJECTED_BODY_DRAIN_SECONDS, 5)


if __name__ == '__main__':
    unittest.main()
