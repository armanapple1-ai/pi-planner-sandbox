"""Trending's JQL typing-help routes have an access rule and are refused without the Trending screen. No live Jira."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import access_control
import jira_routes
import trending
from jira_client import JiraError

JQL_HELP = ('/api/trending/jql/autocomplete', '/api/trending/jql/suggestions')


def handler(path):
    return SimpleNamespace(path=path, headers={})


def permissions(*granted):
    return {'username': 'reader', 'displayName': 'Reader', 'owner': False, 'permissions': list(granted)}


class TrendingJqlRouteTests(unittest.TestCase):
    def test_jql_help_routes_need_view_and_the_trending_screen(self):
        for path in JQL_HELP:
            with self.subTest(path=path):
                self.assertEqual(access_control.route_requirement('GET', path), ('view', 'screen:trending'))

    def test_jql_help_routes_are_refused_without_the_trending_screen(self):
        jira = SimpleNamespace(request=lambda path: self.fail('Jira must not be read'))
        with patch.object(jira_routes, 'current_session', return_value={'client': jira}), \
             patch.object(jira_routes, 'revalidate'), \
             patch.object(access_control, 'access_for', return_value=permissions('view')):
            for path in JQL_HELP:
                with self.subTest(path=path):
                    with self.assertRaises(JiraError) as refused:
                        trending.access(handler(path), None)
                    self.assertEqual((refused.exception.status, refused.exception.code), (403, 'ACCESS_DENIED'))
                    status, payload = trending.handle(handler(path + '?field=status&value=Do'), 'GET', None)
                    self.assertEqual(status, 403)

    def test_jql_help_routes_are_allowed_with_the_trending_screen(self):
        with patch.object(jira_routes, 'current_session', return_value={'client': None}), \
             patch.object(jira_routes, 'revalidate'), \
             patch.object(access_control, 'access_for', return_value=permissions('view', 'screen:trending')):
            self.assertEqual(trending.access(handler(JQL_HELP[0]), None)['username'], 'reader')


if __name__ == '__main__':
    unittest.main()
