"""Suggestions are for the admin (alex.morgan) only: Planning's stage suggestions and the Suggestions idea boards.
Loopback server and fake sessions only; no Jira or live data."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import access_control
import edition
import jira_routes
from jira_client import JiraError
from test_request_routing import RunningServer

ADMIN = {'client': object(), 'info': {'username': 'alex.morgan', 'displayName': 'Alex'}}
OTHER = {'client': object(), 'info': {'username': 'jordan.lee', 'displayName': 'Jordan'}}


def started(*patches):
    for item in patches: item.start()
    return lambda: [item.stop() for item in reversed(patches)]


def as_user(session):
    """A signed-in (or, with None, signed-out) request, with nothing sent to Jira."""
    return started(patch.object(jira_routes, 'current_session', return_value=session),
                   patch.object(jira_routes, 'revalidate', return_value=None))


def full_edition():
    return started(patch.object(edition, 'MODE', 'full'), patch.object(edition, 'ACTIVE', False))


class _NoConnection:
    def __enter__(self): return self
    def __exit__(self, *exc): return False


class AllowListTests(unittest.TestCase):
    def test_only_admin_owner(self):
        self.assertEqual(access_control.SUGGESTION_USERS, ('alex.morgan',))
        for username in ('alex.morgan', 'Alex.Morgan', ' ALEX.MORGAN '):
            self.assertTrue(access_control.suggestions_allowed(username), username)
        for username in ('jordan.lee', 'alex', 'alex.morgan.x', '', None, 42):
            self.assertFalse(access_control.suggestions_allowed(username), username)

    def test_access_reports_it_and_owner_settings_do_not_add_to_it(self):
        state = {'people': {}, 'roles': {'viewer': {'permissions': ['view']}}, 'defaultRole': 'viewer', 'applied': False}
        with patch.object(access_control, 'load_owners', return_value=['alex.morgan', 'jordan.lee']), \
             patch('access_store.load_state', return_value=state), \
             patch.object(access_control, 'read_policy_file', return_value={}):
            admin = access_control.access_for(ADMIN, _NoConnection)
            other = access_control.access_for(OTHER, _NoConnection)
        self.assertTrue(admin['suggestions'])
        self.assertTrue(other['owner'], 'an owner, with every permission ...')
        self.assertFalse(other['suggestions'], '... still has no suggestions')


class SaveRouteTests(unittest.TestCase):
    """POST /api/stage-plan-settings needs Manage access and the admin."""

    def authorize(self, suggestions):
        handler = SimpleNamespace(path='/api/stage-plan-settings')
        access = {'username': 'x', 'permissions': list(access_control.ALL_IDS), 'suggestions': suggestions}
        self.addCleanup(as_user(OTHER))
        with patch.object(access_control, 'access_for', return_value=access):
            return access_control.authorize(handler, 'POST', None)

    def test_manage_access_alone_is_refused(self):
        with self.assertRaises(JiraError) as refused:
            self.authorize(False)
        self.assertEqual((refused.exception.status, refused.exception.code), (403, 'ACCESS_DENIED'))

    def test_the_admin_passes(self):
        self.assertTrue(self.authorize(True)['suggestions'])


class IdeaBoardTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(full_edition())

    def test_api_is_refused_before_the_boards_module_runs(self):
        with RunningServer() as running:
            for session, expected in ((None, (401, 'TOOLS_AUTH_REQUIRED')), (OTHER, (403, 'ACCESS_DENIED'))):
                stop = as_user(session)
                try:
                    for method in ('GET', 'POST'):
                        with self.subTest(session=session and session['info']['username'], method=method), \
                             patch('ideas.handle') as handle:
                            status, payload, _ = running.call(method, '/api/suggestions', {} if method == 'POST' else None)
                            self.assertEqual((status, payload['code']), expected)
                            handle.assert_not_called()
                finally:
                    stop()

    def test_admin_reaches_the_boards(self):
        with RunningServer() as running:
            self.addCleanup(as_user(ADMIN))
            with patch('ideas.handle', return_value=(200, {'boards': []})) as handle:
                status, payload, _ = running.call('GET', '/api/suggestions')
            self.assertEqual((status, payload), (200, {'boards': []}))
            handle.assert_called_once()

    def test_page_is_refused_to_everyone_else(self):
        with RunningServer() as running:
            for session, status in ((None, 401), (OTHER, 403), (ADMIN, 200)):
                stop = as_user(session)
                try:
                    for path in ('/suggestions.html', '/Suggestions.html', '/suggestions.html?id=abc', '/suggestions.html.'):
                        with self.subTest(session=session and session['info']['username'], path=path):
                            got, body, _ = running.call('GET', path)
                            self.assertEqual(got, status)
                            self.assertEqual(b'idea-board.js' in body, status == 200)
                finally:
                    stop()

    def test_confluence_snapshot_of_a_board_needs_the_admin(self):
        import confluence
        self.addCleanup(as_user(OTHER))
        with patch('polls.identity', return_value='x'), self.assertRaises(JiraError) as refused:
            confluence.publication_body(SimpleNamespace(headers={}), {'kind': 'board', 'sourceId': 'a' * 24}, None)
        self.assertEqual(refused.exception.status, 403)


if __name__ == '__main__':
    unittest.main()
