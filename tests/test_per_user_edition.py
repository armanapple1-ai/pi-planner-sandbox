"""Combined edition: one server, the signed-in account picks full or temporary. Loopback server and fake
sessions only; no Jira or live data."""
import sys
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import access_control
import edition
import jira_routes
import server
from test_request_routing import RunningServer

OWNER = {'client': object(), 'info': {'username': 'alex.morgan', 'displayName': 'Alex'}}
LISTED = {'client': object(), 'info': {'username': 'jordan.lee', 'displayName': 'Jordan'}}


def mode(name):
    """Server-wide edition as main() sets it."""
    stack = [patch.object(edition, 'MODE', name), patch.object(edition, 'ACTIVE', name == 'temporary')]
    for item in stack: item.start()
    return lambda: [item.stop() for item in reversed(stack)]


def as_user(session):
    return patch.object(jira_routes, 'current_session', return_value=session)


class FullAccessTests(unittest.TestCase):
    def test_only_default_owner_has_full_access(self):
        self.assertEqual(access_control.FULL_ACCESS_USERS, ('alex.morgan',))
        for username in ('alex.morgan', 'Alex.Morgan', ' ALEX.MORGAN '):
            self.assertTrue(access_control.full_access(username), username)
        for username in ('jordan.lee', 'someone.else', 'alex', 'alex.morgan.x', '', None, 42):
            self.assertFalse(access_control.full_access(username), username)

    def test_non_owner_sample_users_get_the_temporary_version(self):
        others = [u for u in access_control.LOGIN_USERS if not access_control.full_access(u)]
        self.assertEqual(len(others), 5)


class CombinedModeRules(unittest.TestCase):
    def setUp(self):
        self.addCleanup(mode('combined'))
        self.handler = SimpleNamespace(headers={}, server=SimpleNamespace(server_port=12345))

    def test_default_server_mode_is_sandbox(self):
        self.assertEqual(server.DEFAULT_EDITION, 'sandbox')

    def test_signed_out_combined_login_can_check_windows_availability(self):
        path = '/api/jira/remembered-login'
        with as_user(None):
            self.assertTrue(edition.allowed('POST', path, edition.restricted(self.handler)))
            self.assertFalse(edition.allowed('GET', path, True))
        with patch.object(edition, 'MODE', 'temporary'):
            self.assertFalse(edition.allowed('POST', path, True))

    def test_roster_applies(self):
        self.assertFalse(access_control.login_allowed('someone.else'))
        self.assertTrue(access_control.login_allowed('jordan.lee'))
        self.assertTrue(access_control.login_allowed(' alex.morgan '))

    def test_restricted_follows_the_signed_in_account(self):
        with as_user(None): self.assertTrue(edition.restricted(self.handler))
        with as_user(LISTED): self.assertTrue(edition.restricted(self.handler))
        with as_user(OWNER): self.assertFalse(edition.restricted(self.handler))

    def test_other_modes_ignore_the_account(self):
        with as_user(OWNER):
            stop = mode('temporary'); self.addCleanup(stop)
            self.assertTrue(edition.restricted(self.handler))
        with as_user(LISTED):
            stop = mode('full'); self.addCleanup(stop)
            self.assertFalse(edition.restricted(self.handler))

    def test_allowed_uses_the_given_restriction(self):
        self.assertTrue(edition.allowed('GET', '/api/bugs', False))
        self.assertFalse(edition.allowed('GET', '/api/bugs', True))
        self.assertTrue(edition.allowed('GET', '/planner.html', True))
        self.assertFalse(edition.allowed('GET', '/story/DEV-1', True))

    def test_unlisted_existing_session_is_ended(self):
        client = MagicMock(invalid=False, authorization='fake')
        jira_routes.SESSIONS['tok'] = {'info': {'username': 'someone.else'}, 'client': client,
                                       'preview': None, 'lock': threading.Lock()}
        self.addCleanup(jira_routes.SESSIONS.clear)
        self.handler.headers = {'Cookie': 'planner_jira_12345=tok'}
        self.assertIsNone(jira_routes.current_session(self.handler))
        self.assertNotIn('tok', jira_routes.SESSIONS)


# Sprint view, Capacity calculator and Ask AI: hidden from temporary users in the browser, and refused by the server.
HIDDEN_SCREEN_APIS = [('POST', '/api/jira/sprint-plan'), ('GET', '/api/sprint-meetings'), ('POST', '/api/sprint-meetings'),
                      ('POST', '/api/jira/calculator/load'), ('POST', '/api/jira/calculator/review'),
                      ('POST', '/api/jira/calculator/apply'), ('GET', '/api/ai/status'), ('POST', '/api/ai/chat')]


class TemporaryApiBoundary(unittest.TestCase):
    """Which API routes the temporary version may call is an explicit list, not whatever has no screen tag."""

    def test_hidden_screens_apis_are_full_only(self):
        for method, path in HIDDEN_SCREEN_APIS:
            with self.subTest(method=method, path=path):
                self.assertFalse(edition.allowed(method, path, True))
                self.assertTrue(edition.allowed(method, path, False))

    def test_temporary_screens_keep_the_apis_they_use(self):
        # Planning (its Sprint capacity chart uses /api/jira/sprint and /api/jira/sprint-bugs), issue preview,
        # CTO Approval, Excel and Settings.
        for method, path in [('GET', '/api/data'), ('POST', '/api/stage'), ('POST', '/api/jira/sprint'),
                             ('POST', '/api/jira/sprint-bugs'), ('GET', '/api/issues/DEV-1/preview'),
                             ('POST', '/api/jira/cto-approval/issues'), ('GET', '/api/excel/workbook'),
                             ('POST', '/api/excel/workbook'), ('POST', '/api/resource-config'),
                             ('POST', '/api/jira/connect'), ('GET', '/api/access')]:
            with self.subTest(method=method, path=path):
                self.assertTrue(edition.allowed(method, path, True))

    def test_a_new_route_is_full_only_until_it_is_listed(self):
        with patch.dict(access_control.ROUTES, {('POST', '/api/new-feature'): ('view', None)}):
            self.assertFalse(edition.allowed('POST', '/api/new-feature', True))
            self.assertTrue(edition.allowed('POST', '/api/new-feature', False))

    def test_every_listed_route_is_a_real_route(self):
        for method, path in edition.TEMPORARY_API:
            with self.subTest(method=method, path=path):
                self.assertTrue((method, path) in access_control.ROUTES or (method, path) in access_control.PUBLIC)


class CombinedModeHttp(unittest.TestCase):
    def setUp(self):
        self.addCleanup(mode('combined'))

    def test_temporary_user_is_refused_hidden_screen_apis(self):
        with RunningServer() as running:
            for path in ('/api/jira/sprint-plan', '/api/ai/chat', '/api/jira/calculator/apply'):
                with self.subTest(path=path):
                    with as_user(LISTED):
                        status, payload, _ = running.call('POST', path, {})
                        self.assertEqual((status, payload.get('code')), (403, 'FEATURE_UNAVAILABLE'))
                    with as_user(OWNER):
                        status, payload, _ = running.call('POST', path, {})
                        self.assertNotEqual(payload.get('code') if isinstance(payload, dict) else None, 'FEATURE_UNAVAILABLE')

    def test_temporary_user_is_refused_full_only_features(self):
        with RunningServer() as running:
            for session in (None, LISTED):
                with self.subTest(session=session), as_user(session):
                    status, payload, _ = running.call('GET', '/api/bugs')
                    self.assertEqual((status, payload['code']), (403, 'FEATURE_UNAVAILABLE'))
                    status, _, _ = running.call('GET', '/story/DEV-1')
                    self.assertEqual(status, 403)
                    status, body, _ = running.call('GET', '/edition.js')
                    self.assertEqual((status, body), (200, b'window.PIPlannerTemporary=true;'))

    def test_full_user_passes_the_edition_gate(self):
        with RunningServer() as running, as_user(OWNER):
            status, payload, _ = running.call('GET', '/api/bugs')
            self.assertNotEqual(payload.get('code') if isinstance(payload, dict) else None, 'FEATURE_UNAVAILABLE')
            status, body, _ = running.call('GET', '/edition.js')
            self.assertEqual((status, body), (200, b'window.PIPlannerTemporary=false;'))

    def test_planner_page_is_per_user_and_never_cached(self):
        import http.client
        with RunningServer() as running:
            for session, expected in ((LISTED, True), (OWNER, False)):
                with self.subTest(session=session['info']['username']), as_user(session):
                    conn = http.client.HTTPConnection('127.0.0.1', running.http.server_port, timeout=5)
                    conn.request('GET', '/planner.html', headers={'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT'})
                    response = conn.getresponse(); body = response.read(); conn.close()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.getheader('Cache-Control'), 'no-store')
                    self.assertIn(b'<script src="/edition.js"></script>', body)
                    self.assertEqual(b'[data-needs="mail"]{display:none!important}' in body, expected)

    def test_combined_root_serves_landing_page_for_unsigned_and_all_users(self):
        import http.client
        with RunningServer() as running:
            for session in (None, LISTED, OWNER):
                for path in ('/', '/index.html'):
                    with self.subTest(session=session['info']['username'] if session else None, path=path), as_user(session):
                        conn = http.client.HTTPConnection('127.0.0.1', running.http.server_port, timeout=5)
                        conn.request('GET', path)
                        response = conn.getresponse(); body = response.read(); conn.close()
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.getheader('Cache-Control'), 'no-store')
                        self.assertIn(b'<script src="/edition.js"></script>', body)
                        self.assertIn(b'id="hero-title"', body)
                        self.assertIn(b'rto-landing.css', body)

    def test_temporary_mode_root_still_redirects_to_planner(self):
        import http.client
        stop = mode('temporary'); self.addCleanup(stop)
        with RunningServer() as running, as_user(None):
            for path in ('/', '/index.html'):
                with self.subTest(path=path):
                    conn = http.client.HTTPConnection('127.0.0.1', running.http.server_port, timeout=5)
                    conn.request('GET', path)
                    response = conn.getresponse(); response.read(); conn.close()
                    self.assertEqual(response.status, 302)
                    self.assertEqual(response.getheader('Location'), '/planner.html')


if __name__ == '__main__':
    unittest.main()
