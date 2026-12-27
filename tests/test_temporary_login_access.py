"""Temporary edition sign-in roster (ported from the Temporary package); fake Jira and an in-memory database only.

The full edition does not use the roster: FullEditionTests."""
from contextlib import contextmanager
from pathlib import Path
import sqlite3
import sys
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))

import access_control
import access_store
import edition
import hosting
import jira_routes
from jira_client import JiraAuthError, JiraError


EXPECTED_USERS = {
    'alex.morgan', 'jordan.lee', 'sam.taylor',
    'maya.patel', 'liam.chen', 'nina.brooks',
}


class LoginAccessTests(unittest.TestCase):
    def setUp(self):
        active = patch.object(edition, 'ACTIVE', True); active.start(); self.addCleanup(active.stop)
        jira_routes.SESSIONS.clear()
        jira_routes.LOGIN_FAILURES.clear()
        jira_routes.LOGINS['running'] = 0
        self.handler = SimpleNamespace(
            headers={}, server=SimpleNamespace(server_port=12345))
        self.db = sqlite3.connect(':memory:')
        self.db.row_factory = sqlite3.Row
        self.db.execute('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)')
        access_store.ensure(self.db, None)

    def tearDown(self):
        for session in jira_routes.SESSIONS.values():
            jira_routes.end(session)
        jira_routes.SESSIONS.clear()
        self.db.close()

    @contextmanager
    def connection(self):
        with self.db:
            yield self.db

    def test_exact_roster_and_normalization(self):
        self.assertEqual(set(access_control.LOGIN_USERS), EXPECTED_USERS)
        self.assertEqual(len(access_control.LOGIN_ALLOWLIST), 6)
        for username in EXPECTED_USERS:
            for variant in (username, username.lower(), username.upper(), f' {username} '):
                with self.subTest(username=variant):
                    self.assertTrue(access_control.login_allowed(variant))

    def test_unlisted_and_malformed_usernames_rejected_before_jira(self):
        for shared in (False, True):
            for username in ('someone.else', 'alex.morgan.extra', 'alex.morgan@example.com',
                             'alex', '', ' ', None, 42, [], {}):
                with self.subTest(shared=shared, username=username), \
                        patch.object(hosting, 'ACTIVE', shared), \
                        patch.object(jira_routes, 'Client') as client:
                    with self.assertRaises(JiraError) as caught:
                        jira_routes.connect(self.handler, {'username': username, 'password': 'fake'}, self.connection)
                    self.assertEqual(caught.exception.status, 403)
                    self.assertEqual(caught.exception.code, 'ACCESS_DENIED')
                    client.assert_not_called()
                    self.assertFalse(jira_routes.SESSIONS)
                    self.assertFalse(hasattr(self.handler, 'session_cookie'))

    def test_all_listed_users_can_authenticate_in_both_modes(self):
        for shared in (False, True):
            for username in sorted(EXPECTED_USERS):
                with self.subTest(shared=shared, username=username), \
                        patch.object(hosting, 'ACTIVE', shared), \
                        patch.object(jira_routes, 'Client') as factory:
                    jira_routes.SESSIONS.clear()
                    client = factory.return_value
                    client.invalid = False
                    client.discover.return_value = {'username': username.lower(), 'displayName': username}
                    result = jira_routes.connect(
                        self.handler, {'username': f' {username.upper()} ', 'password': 'fake'}, self.connection)
                    self.assertTrue(result['connected'])
                    client.discover.assert_called_once()
                    self.assertEqual(len(jira_routes.SESSIONS), 1)
                    self.assertIn('HttpOnly', self.handler.session_cookie)
                    self.assertEqual(result['access']['owner'], username == 'alex.morgan')

    def test_listed_username_still_needs_valid_jira_credentials(self):
        with patch.object(jira_routes, 'Client') as factory:
            factory.return_value.discover.side_effect = JiraAuthError('Bad credentials')
            with self.assertRaises(JiraAuthError):
                jira_routes.connect(self.handler, {'username': 'alex.morgan', 'password': 'wrong'}, self.connection)
        self.assertFalse(jira_routes.SESSIONS)
        self.assertFalse(hasattr(self.handler, 'session_cookie'))
        self.assertEqual(jira_routes.LOGINS['running'], 0)

    def test_verified_jira_identity_must_also_be_listed(self):
        with patch.object(jira_routes, 'Client') as factory:
            client = factory.return_value
            client.discover.return_value = {'username': 'someone.else'}
            with self.assertRaises(JiraError) as caught:
                jira_routes.connect(self.handler, {'username': 'alex.morgan', 'password': 'fake'}, self.connection)
            self.assertEqual(caught.exception.status, 403)
            self.assertTrue(client.invalid)
            self.assertEqual(client.authorization, '')
            client.close.assert_called_once()
        self.assertFalse(jira_routes.SESSIONS)
        self.assertFalse(hasattr(self.handler, 'session_cookie'))
        self.assertEqual(self.db.execute('SELECT count(*) FROM access_people').fetchone()[0], 0)

    def test_owner_configuration_cannot_bypass_roster(self):
        with patch.object(access_control, 'load_owners', return_value=['someone.else']) as owners:
            with self.assertRaises(JiraError) as caught:
                access_control.access_for({'info': {'username': 'someone.else'}}, self.connection)
        self.assertEqual(caught.exception.status, 403)
        owners.assert_not_called()

    def test_existing_unlisted_sessions_are_ended_and_credentials_cleared(self):
        for username in ('someone.else', 'alex.morgan'):
            client = MagicMock(invalid=False, authorization='fake')
            jira_routes.SESSIONS[username] = {
                'info': {'username': username}, 'client': client,
                'preview': {'private': True}, 'lock': threading.Lock(),
            }
        rejected = jira_routes.SESSIONS['someone.else']
        self.handler.headers = {'Cookie': 'planner_jira_12345=someone.else'}
        self.assertIsNone(jira_routes.current_session(self.handler))
        self.assertNotIn('someone.else', jira_routes.SESSIONS)
        self.assertIn('alex.morgan', jira_routes.SESSIONS)
        self.assertTrue(rejected['client'].invalid)
        self.assertEqual(rejected['client'].authorization, '')
        self.assertIsNone(rejected['preview'])
        rejected['client'].close.assert_called_once()


class FullEditionTests(LoginAccessTests):
    """The same fixtures with the full edition: any verified Jira account may sign in."""
    def setUp(self):
        super().setUp()
        full = patch.object(edition, 'ACTIVE', False); full.start(); self.addCleanup(full.stop)

    def test_unlisted_account_signs_in(self):
        self.assertTrue(access_control.login_allowed('someone.else'))
        self.assertFalse(access_control.login_allowed('  '))
        with patch.object(jira_routes, 'Client') as factory:
            client = factory.return_value
            client.invalid = False
            client.discover.return_value = {'username': 'someone.else', 'displayName': 'Someone'}
            result = jira_routes.connect(self.handler, {'username': 'someone.else', 'password': 'fake'}, self.connection)
        self.assertTrue(result['connected'])
        self.assertEqual(len(jira_routes.SESSIONS), 1)

    def test_existing_unlisted_session_is_kept(self):
        jira_routes.SESSIONS['someone.else'] = {'info': {'username': 'someone.else'}, 'client': MagicMock(invalid=False),
                                                'preview': None, 'lock': threading.Lock()}
        self.handler.headers = {'Cookie': 'planner_jira_12345=someone.else'}
        self.assertIsNotNone(jira_routes.current_session(self.handler))

    # Roster-only expectations from the Temporary edition do not apply to the full edition.
    test_unlisted_and_malformed_usernames_rejected_before_jira = None
    test_verified_jira_identity_must_also_be_listed = None
    test_owner_configuration_cannot_bypass_roster = None
    test_existing_unlisted_sessions_are_ended_and_credentials_cleared = None
    test_all_listed_users_can_authenticate_in_both_modes = None
    test_listed_username_still_needs_valid_jira_credentials = None


if __name__ == '__main__':
    unittest.main()
