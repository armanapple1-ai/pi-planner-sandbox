import json
import sys
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import mover
from access_control import route_requirement


class DashboardTests(unittest.TestCase):
    def query(self, body):
        return mover.dashboard_jql(body, lambda number, label: label or number)

    def test_child_search_is_not_filtered_by_story_team(self):
        query = self.query({'team': 'team-Framework', 'plannerBasket': '2604', 'basketLabel': '2604 (ASSET-1002)'})
        self.assertNotIn('filter =', query)
        prefix = 'issueFunction in linkedIssuesOf('
        stories, end = json.JSONDecoder().raw_decode(query[len(prefix):])
        self.assertNotIn('"Related Teams" = "team-Framework"', stories)
        self.assertIn('Basket is EMPTY AND issuetype = Story AND status != Canceled', stories)
        self.assertIn('team-AutomationTest', stories)
        self.assertIn('"Related Teams" is EMPTY OR "Related Teams" NOT IN', stories)
        changes, _ = json.JSONDecoder().raw_decode(stories[len(prefix):])
        self.assertEqual(changes, 'Basket = "2604 (ASSET-1002)" AND issuetype = Change')
        self.assertEqual(query[len(prefix)+end:], ', "parent") AND project = Service AND statusCategory != Done AND status != "Environment Confirm"')

    def test_filters(self):
        query = self.query(dict(team='Framework', plannerBasket='2603', epic='has', basket='2602', storyBasket='2602'))
        self.assertIn('2603', query)
        self.assertIn('"Epic Link" is not EMPTY AND Basket = "2602 (ASSET-100002)"', query)
        self.assertIn('linkedIssuesOfAll', query)
        self.assertNotIn('team-Framework', query)
        self.assertIn('2602 (ASSET-100002)', query)
        self.assertTrue(self.query(dict(team='Framework', plannerBasket='2602', epic='empty', basket='empty')).endswith(
            '"Epic Link" is EMPTY AND Basket is EMPTY'))
        for key in ('team', 'plannerBasket', 'epic', 'basket', 'storyBasket'):
            with self.assertRaises(mover.JiraError):
                self.query({'team': 'Framework', 'plannerBasket': '2602', key: '" OR project = Other'})

    def test_no_implicit_basket(self):
        with self.assertRaises(mover.JiraError):
            self.query({'team': 'Framework'})

    def test_production_group_teams_parser(self):
        from jira_catalog import catalog
        self.assertEqual(mover.production_group_field({'fields': catalog()}), 'customfield_10118')
        self.assertEqual(mover.production_group_teams(['team-Framework (ASSET-1001)']), {'Framework'})
        self.assertEqual(mover.production_group_teams('TEAM-Payments (ASSET-99)'), {'Payments'})
        self.assertEqual(mover.production_group_teams([{'label': 'team-Framework', 'objectKey': 'ASSET-12'}]), {'Framework'})
        self.assertEqual(mover.production_group_teams(['team-Framework (ASSET-1)', 'team-WebPortal (ASSET-2)']), {'Framework', 'WebPortal'})
        self.assertEqual(mover.production_group_teams(['team-PlatformTest (ASSET-3)']), {'PlatformTest'})
        self.assertEqual(mover.production_group_teams(None), set())
        self.assertEqual(mover.production_group_teams([]), set())

    @patch.object(mover, 'story_mapping', return_value=({'Basket': 'basket_id'}, {}))
    def test_read_only_and_filters_by_production_group(self, _):
        path = '/api/jira/mover/dashboard'
        self.assertEqual(route_requirement('POST', path), ('view', 'screen:mover'))
        client = Mock(spec=['search_all'])
        client.search_all.return_value = [
            {'key': 'CHG-966408', 'fields': {
                'summary': 'Customer Accounts conflict', 'status': {'name': 'In Progress'}, 'issuetype': {'name': 'Change'},
                'basket_id': ['2603 (ASSET-1001)'], 'epic_id': 'CHG-1', 'pg_id': ['team-Framework (ASSET-100)']}},
            {'key': 'CHG-2', 'fields': {
                'summary': 'Dict PG', 'status': {'name': 'Open'}, 'issuetype': {'name': 'Change'},
                'basket_id': ['2602 (ASSET-100002)'], 'epic_id': None, 'pg_id': [{'label': 'team-Framework', 'objectKey': 'ASSET-100'}]}},
            {'key': 'CHG-3', 'fields': {
                'summary': 'Payments Change', 'status': {'name': 'Open'}, 'issuetype': {'name': 'Change'},
                'basket_id': ['2603 (ASSET-1001)'], 'epic_id': 'CHG-1', 'pg_id': ['TEAM-Payments (ASSET-200)']}},
            {'key': 'CHG-4', 'fields': {
                'summary': 'Test team PG', 'status': {'name': 'Open'}, 'issuetype': {'name': 'Change'},
                'basket_id': ['2603 (ASSET-1001)'], 'epic_id': None, 'pg_id': ['team-PlatformTest (ASSET-201)']}},
            {'key': 'CHG-5', 'fields': {
                'summary': 'No PG', 'status': {'name': 'Open'}, 'issuetype': {'name': 'Change'},
                'basket_id': ['2603 (ASSET-1001)'], 'epic_id': None, 'pg_id': None}},
        ]
        session = {'client': client, 'info': {'fields': [
            {'name': 'Epic Link', 'id': 'epic_id'},
            {'name': 'ProductionGroup', 'id': 'pg_id'},
        ]}}
        body = {'team': 'Framework', 'plannerBasket': '2602', 'basketLabel': '2602 (ASSET-100002)'}
        rows = mover.handle(path, session, body, nullcontext)['rows']
        self.assertIn(body['basketLabel'], client.search_all.call_args.args[0])
        self.assertNotIn('filter =', client.search_all.call_args.args[0])
        self.assertIn('pg_id', client.search_all.call_args.args[1])
        with patch('resource_capacity.local_basket_labels', return_value=['2603 (ASSET-1001)']):
            mover.handle(path, session, {**body, 'plannerBasket': '2603'}, nullcontext)
        self.assertIn('2603 (ASSET-1001)', client.search_all.call_args.args[0])
        self.assertNotIn('2602', client.search_all.call_args.args[0])
        self.assertEqual(rows, [
            dict(key='CHG-966408', summary='Customer Accounts conflict', type='Change', status='In Progress',
                 basket='2603 (ASSET-1001)', epic='CHG-1', productionGroup='team-Framework (ASSET-100)'),
            dict(key='CHG-2', summary='Dict PG', type='Change', status='Open',
                 basket='2602 (ASSET-100002)', epic='', productionGroup='team-Framework'),
        ])

    @patch.object(mover, 'story_mapping', return_value=({'Basket': 'basket_id'}, {}))
    def test_missing_production_group_field_raises(self, _):
        client = Mock(spec=['search_all'])
        session = {'client': client, 'info': {'fields': [{'name': 'Epic Link', 'id': 'epic_id'}]}}
        body = {'team': 'Framework', 'plannerBasket': '2603', 'basketLabel': '2603 (ASSET-1001)'}
        with self.assertRaises(mover.JiraError):
            mover.handle('/api/jira/mover/dashboard', session, body, nullcontext)
        client.search_all.assert_not_called()
