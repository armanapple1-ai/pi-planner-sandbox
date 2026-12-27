"""Server speed: kept-alive connections, gzip, per-request worker slots, background Jira visibility recheck."""
import gzip
import http.client
import socket
import ssl
import sys
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import server
import jira_visibility
from hosting import PlannerServer

WEB = Path(server.ROOT) / 'web'


class RunningServer:
    def __init__(self, workers=4):
        self.http = PlannerServer(('127.0.0.1', 0), server.Handler, workers=workers)
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.http.shutdown(); self.http.server_close(); self.thread.join(timeout=5)

    def connect(self):
        return http.client.HTTPConnection('127.0.0.1', self.http.server_port, timeout=5)


class KeepAliveTests(unittest.TestCase):
    def test_app_files_share_one_connection(self):
        with RunningServer() as running:
            conn = running.connect()
            for name in ('themes.css', 'app.js', 'favicon.svg'):
                conn.request('GET', '/' + name)
                response = conn.getresponse(); body = response.read()
                self.assertEqual(response.status, 200, name)
                self.assertEqual(response.version, 11)
                self.assertEqual(body, (WEB / name).read_bytes())
                self.assertNotEqual((response.getheader('Connection') or '').lower(), 'close')
                if conn.sock is None: self.fail('the connection was closed after ' + name)
            conn.close()

    def test_gzip_app_file_and_revalidation(self):
        with RunningServer() as running:
            conn = running.connect()
            conn.request('GET', '/app.js', headers={'Accept-Encoding': 'gzip, deflate, br'})
            response = conn.getresponse(); body = response.read()
            self.assertEqual(response.getheader('Content-Encoding'), 'gzip')
            self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
            self.assertEqual(gzip.decompress(body), (WEB / 'app.js').read_bytes())
            self.assertLess(len(body), (WEB / 'app.js').stat().st_size / 2)
            etag = response.getheader('ETag')
            self.assertTrue(etag.endswith('-gz"'), etag)
            conn.request('GET', '/app.js', headers={'Accept-Encoding': 'gzip', 'If-None-Match': etag})
            response = conn.getresponse(); response.read()
            self.assertEqual(response.status, 304)
            # Without gzip the plain file comes back, with its own ETag.
            conn.request('GET', '/app.js', headers={'If-None-Match': etag})
            response = conn.getresponse(); body = response.read()
            self.assertEqual(response.status, 200)
            self.assertIsNone(response.getheader('Content-Encoding'))
            self.assertEqual(body, (WEB / 'app.js').read_bytes())
            # gzip;q=0 means "not gzip"; images are never compressed.
            conn.request('GET', '/app.js', headers={'Accept-Encoding': 'gzip;q=0'})
            response = conn.getresponse(); response.read()
            self.assertIsNone(response.getheader('Content-Encoding'))
            conn.close()

    def test_large_get_json_is_compressed_but_writes_are_not(self):
        handler = server.Handler.__new__(server.Handler)
        sent = []
        handler.command = 'GET'; handler.headers = {'Accept-Encoding': 'gzip'}
        handler.send_response = lambda status, message=None: sent.append(('status', status))
        handler.send_header = lambda k, v: sent.append((k, v))
        handler.end_headers = lambda: None

        class Sink:
            def __init__(self): self.data = b''
            def write(self, b): self.data += b
        handler.wfile = Sink()
        payload = {'stories': [{'Issue Key': f'P-{i}', 'Summary': 'x' * 50} for i in range(400)]}
        server.Handler.reply(handler, 200, payload)
        self.assertIn(('Content-Encoding', 'gzip'), sent)
        import json
        self.assertEqual(json.loads(gzip.decompress(handler.wfile.data)), payload)
        sent.clear(); handler.wfile = Sink(); handler.command = 'POST'
        server.Handler.reply(handler, 200, payload)
        self.assertNotIn(('Content-Encoding', 'gzip'), sent)
        self.assertEqual(json.loads(handler.wfile.data), payload)

    def test_unread_request_body_closes_the_connection(self):
        with RunningServer() as running:
            conn = running.connect()
            # A wrong Host is refused before the body is read: those bytes must not become the next request.
            body = b'GET /themes.css HTTP/1.1\r\nHost: x\r\n\r\n'
            conn.putrequest('POST', '/api/stage', skip_host=True)
            conn.putheader('Host', 'evil.example'); conn.putheader('Content-Type', 'application/json')
            conn.putheader('Content-Length', str(len(body))); conn.endheaders(body)
            response = conn.getresponse(); response.read()
            self.assertEqual(response.status, 403)
            self.assertEqual(response.getheader('Connection'), 'close')
            conn.close()

    def test_idle_kept_alive_connections_hold_no_worker_slot(self):
        with RunningServer(workers=2) as running:
            idle = []
            for _ in range(5):
                conn = running.connect()
                conn.request('GET', '/themes.css'); conn.getresponse().read()
                idle.append(conn)  # kept open, waiting for a next request
            started = time.monotonic()
            conn = running.connect()
            conn.request('GET', '/favicon.svg')
            self.assertEqual(conn.getresponse().status, 200)
            self.assertLess(time.monotonic() - started, 2)
            for c in idle + [conn]: c.close()

    def test_answer_without_length_closes_connection(self):
        def unmeasured(handler):
            handler.send_response(200); handler.send_header('Content-Type', 'text/plain'); handler.end_headers()
            handler.wfile.write(b'no length')
        with patch.object(server.Handler, 'get_request', unmeasured), RunningServer() as running:
            sock = socket.create_connection(('127.0.0.1', running.http.server_port), timeout=5)
            sock.sendall(f'GET /x HTTP/1.1\r\nHost: 127.0.0.1:{running.http.server_port}\r\n\r\n'.encode())
            data = b''
            while chunk := sock.recv(65536): data += chunk  # ends only because the server closes
            self.assertIn(b'\r\nconnection: close\r\n', data.lower())
            self.assertTrue(data.endswith(b'no length'))
            sock.close()

    def test_closed_idle_connection_is_not_reported_as_an_error(self):
        with RunningServer() as running, patch.object(running.http, 'handle_error') as handle_error:
            conn = running.connect()
            conn.request('GET', '/themes.css'); conn.getresponse().read()
            conn.sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b'\x01\x00\x00\x00\x00\x00\x00\x00')
            conn.close()  # abortive close (reset) while the server waits for the next request
            time.sleep(0.3)
            handle_error.assert_not_called()

    def test_jira_keep_alive_reconnects_on_ssl_eof_for_safe_read(self):
        from jira_client import KeepAliveOpener

        class FakeResponse:
            status = 200
            reason = 'OK'
            msg = {}
            def read(self, limit=None): return b'{}'
            def isclosed(self): return True
            def close(self): pass

        class FakeConn:
            def __init__(self, fail_eof=False):
                self.fail_eof = fail_eof
                self.timeout = None
                self.sock = None
                self.closed = False
            def request(self, method, selector, body=None, headers=None):
                if self.fail_eof:
                    raise ssl.SSLEOFError('EOF occurred in violation of protocol')
            def getresponse(self):
                return FakeResponse()
            def close(self):
                self.closed = True

        stale = FakeConn(fail_eof=True)
        fresh = FakeConn(fail_eof=False)
        opener = KeepAliveOpener('jira.example', None, connect=lambda timeout: fresh)
        opener.give_back(stale, opener.generation)
        req = urllib.request.Request('https://jira.example/rest/api/2/myself', method='GET')
        with opener.open(req, timeout=5) as resp:
            self.assertEqual(resp.read(), b'{}')
        self.assertTrue(stale.closed)


class FakeJira:
    def __init__(self, visible):
        self.visible, self.calls, self.gate = set(visible), 0, threading.Event()
        self.gate.set()

    def request(self, path, payload=None, method=None):
        self.gate.wait(5)
        self.calls += 1
        keys = [k.strip().strip('"') for k in payload['jql'][len('key in ('):-1].split(',')]
        return {'issues': [{'key': k} for k in keys if k in self.visible]}


class VisibilityRecheckTests(unittest.TestCase):
    def setUp(self):
        jira_visibility.forget()
        self.addCleanup(jira_visibility.forget)
        enabled = patch.object(jira_visibility, 'enabled', return_value=True); enabled.start(); self.addCleanup(enabled.stop)
        self.jira = FakeJira({'P-1', 'P-2'})
        self.session = {'client': self.jira, 'info': {'username': 'Reader'}}

    def test_new_keys_are_asked_before_answering(self):
        self.assertEqual(jira_visibility.visible_keys(self.session, {'P-1', 'P-2', 'P-3'}), {'P-1', 'P-2'})
        self.assertEqual(self.jira.calls, 1)
        self.assertEqual(jira_visibility.visible_keys(self.session, {'P-1', 'P-3'}), {'P-1'})
        self.assertEqual(self.jira.calls, 1)

    def test_due_recheck_runs_in_background_and_updates_answers(self):
        jira_visibility.visible_keys(self.session, {'P-1', 'P-2'})
        jira_visibility.KNOWN['reader']['checked'] -= jira_visibility.RECHECK_MINUTES * 60 + 1
        self.jira.visible = {'P-1'}; self.jira.gate.clear()  # Jira is slow and P-2 is now hidden
        started = time.monotonic()
        self.assertEqual(jira_visibility.visible_keys(self.session, {'P-1', 'P-2'}), {'P-1', 'P-2'})
        self.assertLess(time.monotonic() - started, 1, 'the screen did not wait for the recheck')
        # A second screen meanwhile starts no second recheck.
        jira_visibility.visible_keys(self.session, {'P-1', 'P-2'})
        self.jira.gate.set()
        for _ in range(100):
            if not jira_visibility.KNOWN['reader'].get('rechecking'): break
            time.sleep(0.02)
        self.assertEqual(self.jira.calls, 2)
        self.assertEqual(jira_visibility.visible_keys(self.session, {'P-1', 'P-2'}), {'P-1'})

    def test_failed_recheck_keeps_answers_and_retries_later(self):
        jira_visibility.visible_keys(self.session, {'P-1'})
        jira_visibility.KNOWN['reader']['checked'] -= jira_visibility.RECHECK_MINUTES * 60 + 1
        from jira_client import JiraError
        with patch.object(self.jira, 'request', side_effect=JiraError('down', code='JIRA_UNAVAILABLE', status=503)):
            self.assertEqual(jira_visibility.visible_keys(self.session, {'P-1'}), {'P-1'})
            for _ in range(100):
                if not jira_visibility.KNOWN['reader'].get('rechecking'): break
                time.sleep(0.02)
        entry = jira_visibility.KNOWN['reader']
        due_in = entry['checked'] + jira_visibility.RECHECK_MINUTES * 60 - time.monotonic()
        self.assertTrue(0 < due_in <= jira_visibility.RETRY_FAILED_RECHECK_SECONDS, due_in)
        self.assertEqual(jira_visibility.visible_keys(self.session, {'P-1'}), {'P-1'})


if __name__ == '__main__':
    unittest.main()
