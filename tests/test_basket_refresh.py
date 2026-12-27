"""Refresh all teams (basket_refresh.refresh_all): one Jira search for the whole basket, split by Related Teams.

Planning's Suggestion mode uses this admin-only route to gather every related team's stories. Fake Jira and a
disposable database: never contacts a company system.
"""
import json
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import server
import access_control
import basket_refresh
import jira_routes as routes
from jira_client import JiraError, ReadWarnings
from team_scope import TEAMS

MAPPING = {'Related Teams': 'cf_teams', 'Basket': 'cf_basket'}
LABEL = '2603 (ASSET-1)'


class FakeJira:
    def __init__(self, issues):
        self.issues, self.searches = issues, []

    def search_all(self, jql, fields, page_size=1000, **options):
        self.searches.append(jql)
        return list(self.issues)


def issue(key, teams, summary=None):
    return {'key': key, 'fields': {'summary': summary or 'Summary ' + key, 'cf_teams': list(teams)}}


def stub_normalize(fail=()):
    def normalize(item, mapping, rules, validate, selected_team=None):
        if item['key'] in fail: raise ValueError('bad')
        teams = sorted(t for t in item['fields']['cf_teams'] if t in TEAMS)
        return {'Issue Key': item['key'], 'Team': selected_team, 'Teams': teams, 'Basket': '2603', 'Source': 'Jira',
                'Summary': item['fields']['summary'], 'Dev Stage': '', 'Analysis Stage': '', 'Test Stage': ''}
    return normalize


def run_refresh(client, normalize=None, connection=None):
    """refresh_all with every Jira read outside the story search replaced; storage is real."""
    with ExitStack() as stack:
        for target, name, value in [(routes, 'basket_value', lambda *a, **k: LABEL),
                                    (routes, 'read_config', lambda *a: (MAPPING, {})),
                                    (basket_refresh, 'normalize', normalize or stub_normalize()),
                                    (basket_refresh, 'fetch_dependencies', lambda *a, **k: ([], ReadWarnings())),
                                    (basket_refresh, 'fetch_change_fields', lambda *a, **k: ReadWarnings())]:
            stack.enter_context(patch.object(target, name, value))
        stack.enter_context(patch('jira_reconcile.find_departures', return_value=([], ReadWarnings())))
        stack.enter_context(patch('jira_visibility.remember_visible'))
        session = {'info': {'username': 'admin', 'fields': []}, 'client': client}
        return basket_refresh.refresh_all(client, connection or server.connection, session,
                                          {'basket': '2603', 'basketLabel': LABEL}, dict)


class RefreshAllTeamsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        db = patch.object(server, 'DB', Path(self.temp.name) / 'planner.sqlite3'); db.start(); self.addCleanup(db.stop)
        import hosting
        active = patch.object(hosting, 'ACTIVE', False); active.start(); self.addCleanup(active.stop)
        server.initialize()

    def stored(self):
        with server.connection() as c:
            return {r['key']: json.loads(r['data']) for r in c.execute('SELECT key,data FROM stories')}

    def refreshed(self):
        with server.connection() as c:
            return routes.refreshed_times(c)

    def test_one_search_for_the_whole_basket(self):
        client = FakeJira([issue('P-1', ['Framework'])])
        run_refresh(client)
        self.assertEqual(client.searches, ['(Basket = "2603 (ASSET-1)") AND issuetype = Story'])

    def test_stories_split_by_related_teams_and_kept_under_saved_team(self):
        with server.connection() as c:
            c.execute('INSERT INTO stories VALUES (?,?)', ('P-1', json.dumps(
                {'Issue Key': 'P-1', 'Team': 'PlatformTest', 'Teams': ['PlatformTest', 'Framework'], 'Basket': '2603', 'Source': 'Jira'})))
        first = 'Analytics'   # its Development team (PlatformTest is a test team)
        result = run_refresh(FakeJira([issue('P-1', ['Framework', 'PlatformTest']), issue('P-2', ['Analytics', 'PlatformTest'])]))
        stored = self.stored()
        self.assertEqual(stored['P-1']['Team'], 'PlatformTest', 'a shared story stays with the team it is saved under')
        self.assertEqual(stored['P-2']['Team'], first, 'a new shared story goes to its Development team')
        self.assertEqual(stored['P-2']['Teams'], ['Analytics', 'PlatformTest'])
        self.assertEqual(result['teams'], {'PlatformTest': 1, 'Analytics': 1})
        self.assertTrue(result['success'])

    def test_new_shared_story_goes_to_its_development_team(self):
        # The real catalog lists analysis teams (A-…) first; a story they share must still be planned on its
        # development team, whose Dev capacity the stage plan uses (stage-plan-input.js pool()).
        self.assertLess(TEAMS.index('A-Payments'), TEAMS.index('Payments'))
        run_refresh(FakeJira([issue('P-1', ['A-Payments', 'Payments', 'PaymentsTest'])]))
        self.assertEqual(self.stored()['P-1']['Team'], 'Payments')

    def test_story_without_development_team_goes_to_first_in_catalog(self):
        run_refresh(FakeJira([issue('P-1', ['PlatformTest', 'A-Platform'])]))
        self.assertEqual(self.stored()['P-1']['Team'], min(['PlatformTest', 'A-Platform'], key=TEAMS.index))

    def test_records_refresh_time_for_every_team_with_rows(self):
        run_refresh(FakeJira([issue('P-1', ['Framework', 'PlatformTest']), issue('P-2', ['Analytics'])]))
        times = self.refreshed()
        owners = {row['Team'] for row in self.stored().values()}
        self.assertEqual({k for k in times if k.endswith('|2603')}, {t + '|2603' for t in owners})
        self.assertIn('Analytics|2603', times)

    def test_story_without_planner_team_is_skipped(self):
        result = run_refresh(FakeJira([issue('P-1', ['Framework']), issue('P-9', ['Not a planner team'])]))
        self.assertEqual(result['skipped'], 1)
        self.assertNotIn('P-9', self.stored())

    def test_nothing_written_when_a_row_fails(self):
        with server.connection() as c:
            c.execute('INSERT INTO stories VALUES (?,?)', ('P-1', json.dumps(
                {'Issue Key': 'P-1', 'Team': 'Framework', 'Basket': '2603', 'Source': 'Jira', 'Summary': 'old'})))
        before = self.stored()
        with self.assertRaises(JiraError) as raised:
            run_refresh(FakeJira([issue('P-1', ['Framework'], 'new'), issue('P-2', ['Analytics'])]), stub_normalize(fail={'P-2'}))
        self.assertTrue(str(raised.exception).startswith('Refresh all teams stopped; nothing was changed.'))
        self.assertEqual(self.stored(), before)
        self.assertEqual(self.refreshed(), {})

    def test_story_with_two_parent_changes_is_skipped_with_warning(self):
        def two_parents(item, mapping, rules, validate, selected_team=None):
            item['fields']['issuelinks'] = [
                {'type': {'name': 'Parent-Child', 'inward': 'parent', 'outward': 'child'},
                 'inwardIssue': {'key': key, 'fields': {'issuetype': {'name': 'Change'}, 'summary': key}}}
                for key in ('CHG-2', 'CHG-1')] if item['key'] == 'P-2' else []
            if item['key'] == 'P-2':
                from jira_client import resolve_parent, PARENT_LINKS
                resolve_parent(item['fields'], PARENT_LINKS)
            return stub_normalize()(item, mapping, rules, validate, selected_team)
        with server.connection() as c:
            c.execute('INSERT INTO stories VALUES (?,?)', ('P-2', json.dumps(
                {'Issue Key': 'P-2', 'Team': 'Analytics', 'Basket': '2603', 'Source': 'Jira', 'Summary': 'old'})))
        with patch('jira_reconcile.find_departures', return_value=([], ReadWarnings())) as departures:
            result = self._refresh_with(FakeJira([issue('P-1', ['Framework'], 'new'), issue('P-2', ['Analytics'], 'new')]), two_parents, departures)
        stored = self.stored()
        self.assertTrue(result['success'])
        self.assertEqual(stored['P-1']['Summary'], 'new')
        self.assertEqual(stored['P-2']['Summary'], 'old', 'the skipped story keeps its saved row')
        self.assertEqual(result['hierarchySkipped'], ['P-2'])
        self.assertTrue(any('P-2' in w and 'CHG-1, CHG-2' in w for w in result['warnings']))
        self.assertIn('P-2', departures.call_args[0][2], 'a skipped story is not treated as having left the basket')

    def test_other_row_errors_still_stop_the_refresh(self):
        with self.assertRaises(JiraError):
            run_refresh(FakeJira([issue('P-1', ['Framework'])]), stub_normalize(fail={'P-1'}))

    def _refresh_with(self, client, normalize, departures):
        with ExitStack() as stack:
            for target, name, value in [(routes, 'basket_value', lambda *a, **k: LABEL),
                                        (routes, 'read_config', lambda *a: (MAPPING, {})),
                                        (basket_refresh, 'normalize', normalize),
                                        (basket_refresh, 'fetch_dependencies', lambda *a, **k: ([], ReadWarnings())),
                                        (basket_refresh, 'fetch_change_fields', lambda *a, **k: ReadWarnings())]:
                stack.enter_context(patch.object(target, name, value))
            stack.enter_context(patch('jira_visibility.remember_visible'))
            session = {'info': {'username': 'admin', 'fields': []}, 'client': client}
            return basket_refresh.refresh_all(client, server.connection, session, {'basket': '2603', 'basketLabel': LABEL}, dict)

    def test_route_is_admin_only(self):
        self.assertEqual(access_control.ROUTES[('POST', '/api/jira/refresh-all-teams')], ('manage_access', None))
        self.assertEqual(access_control.ROUTES[('POST', '/api/jira/resources')], ('refresh', None))


if __name__ == '__main__':
    unittest.main()
