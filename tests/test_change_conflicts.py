import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import change_conflicts as conflicts
from access_control import route_requirement
from jira_client import JiraError
from mover import handle


class Jira:
    def __init__(self):
        self.parents = {
            'CHG-1': ('Change', 'پرداخت کارت مشتری - 2603', 'CHG-9', ['team-Framework (ASSET-100)']),
            'CHG-2': ('Change', 'پرداخت کارت مشتری', 'CHG-9', ['team-Framework (ASSET-100)']),
            'CHG-3': ('Change', 'پرداخت كارت‌ مشتري - آتي', 'CHG-9', ['team-Framework (ASSET-100)']),
            'CHG-4': ('Change', 'Other', 'CHG-8', ['TEAM-Payments (ASSET-200)']),
            'CHG-9': ('Epic', 'Epic', None, ['team-Framework (ASSET-100)'])}
        self.stories = [
            ('DEV-1', ['team-Framework']),
            ('DEV-2', ['TEAM-Payments', 'team-A-Platform', 'team-PlatformTest']),
        ]
        self.basket = None
        self.transitions = [{'id':'22', 'name':'Convert to Epic'}, {'id':'11', 'name':'Convert to Change'}]
        self.writes = []
        self.convert = True

    def request(self, path, payload=None, method=None):
        key = path.split('/')[2].split('?')[0]
        if path.endswith('/transitions'):
            if method == 'POST':
                self.writes.append((key, payload))
                if self.convert:
                    self.parents[key] = ('Epic', 'After conversion', None, ['team-Framework (ASSET-100)'])
                return {}
            return {'transitions': self.transitions}
        kind, summary, epic, pg = self.parents[key]
        return {'key': key, 'fields': {'issuetype': {'name':kind}, 'summary':summary, 'cf_epic':epic, 'cf_pg':pg}}

    def search_all(self, query, fields):
        if query.startswith('key = CHG-1 AND project = Service'):
            return [{'key':'CHG-1'}]
        if query.startswith('issueFunction'):
            assert 'Basket is EMPTY' in query and 'status != Canceled' in query
            assert '"Related Teams" = "team-Framework"' not in query
            assert 'linkedIssuesOf("key = CHG-1", "child")' in query
            return [{'key':key,'fields':{'summary':'Story','cf_basket':self.basket,'cf_team':teams,
                                         'issuetype':{'name':'Story'},'status':{'name':'Open'}}} for key, teams in self.stories]
        assert '"Epic Link" = CHG-9' in query and 'issuetype = Change' in query and 'key != CHG-1' in query
        return [self.request('/issue/'+key) for key in ['CHG-2','CHG-3']]


class ConflictTests(unittest.TestCase):
    def setUp(self):
        mapping = patch.object(conflicts,'story_mapping',return_value=({'Basket':'cf_basket','Related Teams':'cf_team'},{}))
        mapping.start()
        self.addCleanup(mapping.stop)
        self.jira = Jira()
        self.session = {'client':self.jira,'info':{'fields':[
            {'id':'cf_epic','name':'Epic Link'},
            {'id':'cf_pg','name':'ProductionGroup'},
        ]}}
        self.body = {'source':'CHG-1','team':'Framework','epic':'CHG-9'}

    def call(self, operation, **body):
        return handle('/api/jira/mover/conflict/'+operation, self.session, body, None)

    def no_epic(self):
        self.body['epic'] = ''
        self.jira.parents['CHG-1'] = ('Change','Test',None,['team-Framework (ASSET-100)'])

    def test_permissions(self):
        for operation, role in [('preview','view'),('apply','publish')]:
            self.assertEqual(route_requirement('POST','/api/jira/mover/conflict/'+operation),(role,'screen:mover'))

    @patch.object(conflicts, 'move')
    def test_expired_review_and_stale_basket(self, move):
        plan = self.call('preview', **self.body)
        with patch.object(conflicts.time,'monotonic',return_value=10**14), self.assertRaises(JiraError):
            self.call('apply', token=plan['token'], keys=['DEV-1'])
        plan = self.call('preview', **self.body)
        self.jira.basket = ['2603 (ASSET-1001)']
        with self.assertRaises(JiraError):
            self.call('apply', token=plan['token'], keys=['DEV-1'])
        move.assert_not_called()

    @patch.object(conflicts, 'move')
    def test_suggest_and_approve_only_reviewed_keys(self, move):
        plan = self.call('preview', **self.body)
        self.assertEqual(plan['target']['key'],'CHG-3')
        self.assertEqual([s['team'] for s in plan['stories']],
                         ['team-Framework', 'TEAM-Payments; team-A-Platform; team-PlatformTest'])
        self.assertFalse(self.jira.writes)
        move.assert_not_called()
        self.call('apply', token=plan['token'], target='CHG-4', keys=['DEV-2'])
        move.assert_called_once_with(self.session, None, {'from':'CHG-1','to':'CHG-3','keys':['DEV-2']})
        with self.assertRaises(JiraError):
            self.call('apply',token=plan['token'],keys=['DEV-2'])

    @patch.object(conflicts, 'move')
    def test_missing_empty_duplicate_and_unreviewed_selections_blocked(self, move):
        for keys in (None, [], ['DEV-1','DEV-1'], ['DEV-1','DEV-9'], 'DEV-1'):
            plan = self.call('preview', **self.body)
            with self.assertRaises(JiraError):
                self.call('apply',token=plan['token'],keys=keys)
        move.assert_not_called()

    def test_reject_wrong_epic_type_and_self(self):
        for key in ('CHG-4','CHG-9','CHG-1'):
            with self.assertRaises(JiraError):
                self.call('preview', **self.body, target=key)
        self.assertEqual(self.call('preview', **self.body, target='CHG-2')['target']['key'],'CHG-2')

    @patch.object(conflicts, 'move')
    def test_changed_stories_or_destination_stop_move(self, move):
        plan = self.call('preview', **self.body)
        self.jira.stories.pop()
        with self.assertRaises(JiraError):
            self.call('apply',token=plan['token'],keys=['DEV-1'])
        plan = self.call('preview', **self.body)
        self.jira.parents['CHG-3'] = ('Change','New','CHG-8',['team-Framework (ASSET-100)'])
        with self.assertRaises(JiraError):
            self.call('apply',token=plan['token'],keys=['DEV-1'])
        move.assert_not_called()

    def test_no_close_match_requires_manual_key(self):
        self.jira.parents['CHG-1'] = ('Change','Unrelated business process','CHG-9',['team-Framework (ASSET-100)'])
        plan = self.call('preview', **self.body)
        self.assertIsNone(plan['target'])
        self.assertNotIn('token',plan)

    def test_conversion_requires_exact_transition_and_verified_epic(self):
        self.no_epic()
        plan = self.call('preview', **self.body)
        self.assertEqual(plan['action'],'convert')
        self.assertFalse(self.jira.writes)
        result = self.call('apply',token=plan['token'])
        self.assertEqual(result['action'],'clean')
        self.assertEqual(self.jira.writes,[('CHG-1',{'transition':{'id':'22'}})])
        self.assertEqual(self.call('preview', **self.body)['action'],'clean')

    def test_never_run_reverse_transition_or_continue_unverified(self):
        self.no_epic()
        self.jira.convert = False
        plan = self.call('preview', **self.body)
        with self.assertRaises(JiraError):
            self.call('apply', token=plan['token'])
        self.jira.transitions.pop(0)
        self.assertEqual(self.call('preview', **self.body)['action'],'manual')
        self.assertEqual(len(self.jira.writes),1)

    def test_new_epic_link_blocks_conversion(self):
        self.no_epic()
        plan = self.call('preview', **self.body)
        self.jira.parents['CHG-1'] = ('Change','Test','CHG-9',['team-Framework (ASSET-100)'])
        with self.assertRaises(JiraError):
            self.call('apply',token=plan['token'])
        self.assertFalse(self.jira.writes)

    @patch.object(conflicts, 'move')
    def test_production_group_mismatch_and_drift_blocked(self, move):
        self.jira.parents['CHG-1'] = ('Change','پرداخت کارت مشتری - 2603','CHG-9',['TEAM-Payments (ASSET-200)'])
        with self.assertRaises(JiraError):
            self.call('preview', **self.body)
        self.jira.parents['CHG-1'] = ('Change','پرداخت کارت مشتری - 2603','CHG-9',None)
        with self.assertRaises(JiraError):
            self.call('preview', **self.body)
        self.jira.parents['CHG-1'] = ('Change','پرداخت کارت مشتری - 2603','CHG-9',['team-Framework (ASSET-100)'])
        plan = self.call('preview', **self.body)
        self.jira.parents['CHG-1'] = ('Change','پرداخت کارت مشتری - 2603','CHG-9',['TEAM-Payments (ASSET-200)'])
        with self.assertRaises(JiraError):
            self.call('apply', token=plan['token'], keys=['DEV-2'])
        move.assert_not_called()

    def test_missing_production_group_field_blocked(self):
        self.session['info']['fields'] = [{'id':'cf_epic','name':'Epic Link'}]
        with self.assertRaises(JiraError):
            self.call('preview', **self.body)
