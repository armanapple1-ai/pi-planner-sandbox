"""Offline calculator publishing tests; no live Jira writes."""
import copy
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import capacity_calculator as calc
from jira_client import JiraError, Client
from access_control import route_requirement

IDS = dict(zip(calc.COEFFICIENTS.values(), ['customfield_1', 'customfield_2', 'customfield_3', 'customfield_4']))
SCOPE = {'teams': ['customfield_10'], 'baskets': ['customfield_11']}
PROPOSED = dict(tsr=0.6, basketBug=0.2, bug=0.1, buffer=0.1)


class FakeClient:
    def __init__(self):
        self.fields = dict(summary='Team', issuetype={'name': 'Team'}, customfield_10='team-Framework', customfield_11='2603 (ASSET-1)',
                           **{i: 0.25 for i in IDS.values()})
        self.calls = []
        self.actions = [{'id': '31', 'name': 'Recalculation'}]
        self.fail = ''

    def request(self, path, payload=None, method=None):
        verb = method or ('GET' if payload is None else 'POST')
        self.calls.append((verb, path, payload))
        if verb == self.fail:
            raise JiraError('Simulated failure')
        if verb == 'PUT':
            self.fields.update(payload['fields'])
            return {}
        if verb == 'POST': return {}
        if path.endswith('/transitions'): return {'transitions': self.actions}
        if path.endswith('/editmeta'): return {'fields': {i: {} for i in IDS.values()}}
        return {'fields': copy.deepcopy(self.fields)}


class CalculatorTests(unittest.TestCase):
    def setUp(self):
        self.client = FakeClient()
        self.session = {'client': self.client, 'info': {'fields': [{'id': i, 'name': label, 'schema': {'type': 'number'}} for label, i in IDS.items()]}}
        self.patches = [patch('jira_routes.resource_fields', return_value=SCOPE), patch.object(calc, 'load', return_value={'resourceKeys': {'Framework': 'TEAM-1'}})]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)
        class Connection:
            def __enter__(self): return self
            def __exit__(self, *args): pass
        self.connection = Connection

    def review(self):
        return calc.handle('/api/jira/calculator/review', self.session, {'team': 'Framework', 'basket': '2603', 'coefs': PROPOSED}, self.connection)

    def apply(self, review):
        return calc.handle('/api/jira/calculator/apply', self.session, {'token': review['token']}, self.connection)

    def writes(self): return [c for c in self.client.calls if c[0] != 'GET']

    def load_capacity(self):
        return calc.handle('/api/jira/calculator/load', self.session, {'team': 'Framework', 'basket': '2603'}, self.connection)

    def add_capacity(self):
        self.capacity_ids = {'Capacity': 'customfield_20', **dict(zip(calc.HOURS.values(), [f'customfield_{i}' for i in range(21, 25)]))}
        self.session['info']['fields'] += [{'id': i, 'name': label, 'schema': {'type': 'number'}} for label, i in self.capacity_ids.items()]
        self.client.fields.update(dict(zip(IDS.values(), [.9, 0, 0, .1])))
        self.client.fields.update(dict(zip(self.capacity_ids.values(), [1008, 907.2, 0, 0, 100.8])))

    def test_load_matches_reported_jira_values_without_writes_or_transition_permission(self):
        self.add_capacity()
        self.client.actions = []
        result = self.load_capacity()
        self.assertEqual(result, {'key': 'TEAM-1', 'team': 'Framework', 'basket': '2603', 'total': 1008,
                                  'coefs': dict(tsr=.9, basketBug=0, bug=0, buffer=.1),
                                  'hours': dict(tsr=907.2, basketBug=0, bug=0, buffer=100.8)})
        self.assertEqual(self.writes(), [])
        self.assertEqual(len(self.client.calls), 1)
        self.assertTrue(all(i in self.client.calls[0][1] for i in self.capacity_ids.values()))
        self.assertEqual(route_requirement('POST', '/api/jira/calculator/load'), ('view', None))

    def test_load_preserves_empty_and_unrecalculated_hours_and_unbalanced_coefficients(self):
        self.add_capacity()
        self.client.fields['customfield_21'] = None
        self.client.fields['customfield_24'] = 77.3
        self.client.fields[IDS['BasketTsr']] = .8
        result = self.load_capacity()
        self.assertIsNone(result['hours']['tsr'])
        self.assertEqual(result['hours']['buffer'], 77.3)
        self.assertEqual(result['coefs']['tsr'], .8)

    def test_load_rejects_bad_scope_fields_and_missing_numeric_mapping(self):
        self.add_capacity()
        for field, value in [('customfield_10', 'team-A-Platform'), ('customfield_11', '26030'),
                             ('issuetype', {'name': 'Story'}), ('customfield_20', None),
                             ('customfield_20', True), ('customfield_20', float('nan')),
                             ('customfield_21', -1), (IDS['BasketTsr'], '0.9')]:
            with self.subTest(field=field, value=value):
                original = self.client.fields[field]
                self.client.fields[field] = value
                with self.assertRaises(JiraError): self.load_capacity()
                self.client.fields[field] = original
        extra = copy.deepcopy(self.session['info']['fields'][-1])
        self.session['info']['fields'].append(extra)
        with self.assertRaisesRegex(JiraError, 'uniquely map'): self.load_capacity()
        self.session['info']['fields'].pop()
        self.session['info']['fields'].pop()
        with self.assertRaisesRegex(JiraError, 'uniquely map'): self.load_capacity()
        self.assertEqual(self.writes(), [])

    def test_review_then_save_then_transition_and_verify(self):
        review = self.review()
        self.assertEqual(self.writes(), [])
        self.assertTrue(self.apply(review)['success'])
        self.assertEqual(self.writes(), [('PUT', '/issue/TEAM-1', {'fields': dict(zip(IDS.values(), PROPOSED.values()))}),
                                         ('POST', '/issue/TEAM-1/transitions', {'transition': {'id': '31'}})])
        self.assertTrue(self.client.calls[-1][1].startswith('/issue/TEAM-1?fields='))
        with self.assertRaises(JiraError): self.apply(review)

    def test_conflict_expiry_and_wrong_token_do_not_write(self):
        for mode in ('conflict', 'expiry', 'token'):
            with self.subTest(mode=mode):
                review = self.review()
                if mode == 'conflict': self.client.fields['customfield_1'] = 0.9
                if mode == 'expiry': self.session['capacityReview']['at'] -= 301
                if mode == 'token': review['token'] = 'wrong'
                with self.assertRaises(JiraError): self.apply(review)
                self.assertEqual(self.writes(), [])

    def test_missing_action_blocks_review_and_apply(self):
        review = self.review()
        self.client.actions = []
        with self.assertRaises(JiraError): self.apply(review)
        with self.assertRaises(JiraError): self.review()
        self.assertEqual(self.writes(), [])

    def test_save_failure_never_sends_transition(self):
        review = self.review()
        self.client.fail = 'PUT'
        result = self.apply(review)
        self.assertFalse(result['success'])
        self.assertEqual([c[0] for c in self.writes()], ['PUT'])

    def test_transition_failure_reports_saved_fields(self):
        review = self.review()
        self.client.fail = 'POST'
        result = self.apply(review)
        self.assertTrue(result['partial'])
        self.assertIn('coefficients saved', result['message'])
        self.assertEqual([c[0] for c in self.writes()], ['PUT', 'POST'])

    def test_target_scope_type_and_invalid_coefficients(self):
        for field, value in [('customfield_10', 'team-Other'), ('customfield_11', '2604'), ('issuetype', {'name': 'Story'})]:
            old = self.client.fields[field]
            self.client.fields[field] = value
            with self.assertRaises(JiraError): self.review()
            self.client.fields[field] = old
        for v in [float('nan'), float('inf'), -1, 2, True, '0.6']:
            with self.assertRaises(JiraError): calc.coefficients({**PROPOSED, 'tsr': v})
        with self.assertRaises(JiraError): calc.coefficients({**PROPOSED, 'tsr': 0})
        self.assertEqual(self.writes(), [])

    def test_permissions(self):
        for action in ('review', 'apply'):
            self.assertEqual(route_requirement('POST', '/api/jira/calculator/' + action), ('publish', None))

    def test_ambiguous_mapping_or_action_cannot_write(self):
        self.session['info']['fields'].append(copy.deepcopy(self.session['info']['fields'][0]))
        with self.assertRaises(JiraError): self.review()
        self.session['info']['fields'].pop()
        self.client.actions *= 2
        with self.assertRaises(JiraError): self.review()
        self.assertEqual(self.writes(), [])

    def test_readback_failure_does_not_claim_success(self):
        review = self.review()
        original = self.client.request
        def request(path, payload=None, method=None):
            result = original(path, payload, method)
            if method == 'POST': self.client.fields['customfield_1'] = 0
            return result
        self.client.request = request
        result = self.apply(review)
        self.assertFalse(result['success'])
        self.assertTrue(result['partial'])
        self.assertIn('verification failed', result['message'])

    def test_transport_rejects_transition_with_extra_fields(self):
        client = Client('offline', 'unused')
        with self.assertRaisesRegex(JiraError, 'Unsupported'):
            client._request_once('/issue/TEAM-1/transitions', {'transition': {'id': '31'}, 'fields': {}}, 'POST')

    def test_transport_accepts_transition_and_never_retries_write(self):
        client = Client('offline', 'unused')
        from unittest.mock import MagicMock
        response = MagicMock()
        response.status = 204
        client.opener = MagicMock()
        client.opener.open.return_value.__enter__.return_value = response
        self.assertEqual(client._request_once('/issue/TEAM-1/transitions', {'transition': {'id': '31'}}, 'POST'), {})
        request = client.opener.open.call_args.args[0]
        self.assertEqual(request.method, 'POST')
        with patch.object(client, '_request_once', side_effect=JiraError('Interrupted', retryable=True)) as send:
            with self.assertRaises(JiraError): client.request('/issue/TEAM-1/transitions', {'transition': {'id': '31'}})
            self.assertEqual(send.call_count, 1)


    def test_load_returns_active_resource_people_when_subtasks_present(self):
        self.add_capacity()
        self.session['info']['fields'].append({'id': 'customfield_30', 'name': 'Plannable', 'schema': {'type': 'number'}})
        self.client.fields['subtasks'] = [{'key': 'RES-1'}, {'key': 'RES-2'}]
        fake_children = {
            'RES-1': {'fields': {'parent': {'key': 'TEAM-1'}, 'issuetype': {'name': 'Resource'},
                                 'status': {'name': 'Open'}, 'assignee': {'displayName': 'Sara'}, 'customfield_30': 0.8}},
            'RES-2': {'fields': {'parent': {'key': 'TEAM-1'}, 'issuetype': {'name': 'Resource'},
                                 'status': {'name': 'Archived'}, 'assignee': {'displayName': 'Old'}, 'customfield_30': 1}},
        }
        with patch('jira_client.bulk_issues', return_value=fake_children):
            result = self.load_capacity()
        self.assertEqual(result['people'], [{'resourceKey': 'RES-1', 'name': 'Sara', 'plannable': 0.8}])

    def test_review_and_apply_save_resource_plannable_and_verify(self):
        self.session['info']['fields'].append({'id': 'customfield_30', 'name': 'Plannable', 'schema': {'type': 'number'}})
        self.client.fields['subtasks'] = [{'key': 'RES-1'}]
        resource_fields = {'parent': {'key': 'TEAM-1'}, 'issuetype': {'name': 'Resource'},
                           'status': {'name': 'Open'}, 'assignee': {'displayName': 'Sara'}, 'customfield_30': 0.8}
        original = self.client.request

        def request(path, payload=None, method=None):
            verb = method or ('GET' if payload is None else 'POST')
            if path.startswith('/issue/RES-1'):
                self.client.calls.append((verb, path, payload))
                if verb == 'PUT':
                    resource_fields.update(payload['fields'])
                    return {}
                if path.endswith('/editmeta'):
                    return {'fields': {'customfield_30': {}}}
                return {'fields': copy.deepcopy(resource_fields)}
            return original(path, payload, method)

        self.client.request = request
        review = calc.handle('/api/jira/calculator/review', self.session,
                             {'team': 'Framework', 'basket': '2603', 'coefs': PROPOSED,
                              'resources': [{'key': 'res-1', 'plannable': 0.5}]},
                             self.connection)
        self.assertEqual(review['resourceChanges'], [{'key': 'RES-1', 'name': 'Sara', 'field': 'Plannable', 'before': 0.8, 'after': 0.5}])
        self.assertEqual(self.writes(), [])
        applied = self.apply(review)
        self.assertTrue(applied['success'])
        self.assertIn('Plannable on 1 resource', applied['message'])
        self.assertEqual(self.writes(), [
            ('PUT', '/issue/RES-1', {'fields': {'customfield_30': 0.5}}),
            ('PUT', '/issue/TEAM-1', {'fields': dict(zip(IDS.values(), PROPOSED.values()))}),
            ('POST', '/issue/TEAM-1/transitions', {'transition': {'id': '31'}}),
        ])

    def test_apply_detects_resource_conflict_without_writing(self):
        self.session['info']['fields'].append({'id': 'customfield_30', 'name': 'Plannable', 'schema': {'type': 'number'}})
        self.client.fields['subtasks'] = [{'key': 'RES-1'}]
        resource_fields = {'parent': {'key': 'TEAM-1'}, 'issuetype': {'name': 'Resource'},
                           'status': {'name': 'Open'}, 'assignee': {'displayName': 'Sara'}, 'customfield_30': 0.8}
        original = self.client.request

        def request(path, payload=None, method=None):
            if path.startswith('/issue/RES-1'):
                if path.endswith('/editmeta'):
                    return {'fields': {'customfield_30': {}}}
                return {'fields': copy.deepcopy(resource_fields)}
            return original(path, payload, method)

        self.client.request = request
        review = calc.handle('/api/jira/calculator/review', self.session,
                             {'team': 'Framework', 'basket': '2603', 'coefs': PROPOSED,
                              'resources': [{'key': 'RES-1', 'plannable': 0.5}]},
                             self.connection)
        resource_fields['customfield_30'] = 0.6
        with self.assertRaises(JiraError) as raised:
            self.apply(review)
        self.assertEqual(raised.exception.code, 'CAPACITY_CONFLICT')
        self.assertEqual(self.writes(), [])

    def test_review_rejects_invalid_and_non_subtask_resources(self):
        self.session['info']['fields'].append({'id': 'customfield_30', 'name': 'Plannable', 'schema': {'type': 'number'}})
        self.client.fields['subtasks'] = [{'key': 'RES-1'}]
        for bad in ([{'key': 'RES-1', 'plannable': 1.2}], [{'key': 'RES-1', 'plannable': -0.1}],
                    [{'key': 'RES-1', 'plannable': True}], [{'key': 'RES-99', 'plannable': 0.5}],
                    [{'key': 'bad', 'plannable': 0.5}], 'RES-1'):
            with self.subTest(bad=bad):
                with self.assertRaises(JiraError):
                    calc.handle('/api/jira/calculator/review', self.session,
                                {'team': 'Framework', 'basket': '2603', 'coefs': PROPOSED, 'resources': bad},
                                self.connection)
        self.assertEqual(self.writes(), [])

    def test_partial_failure_when_team_put_fails_after_resource_put(self):
        self.session['info']['fields'].append({'id': 'customfield_30', 'name': 'Plannable', 'schema': {'type': 'number'}})
        self.client.fields['subtasks'] = [{'key': 'RES-1'}]
        resource_fields = {'parent': {'key': 'TEAM-1'}, 'issuetype': {'name': 'Resource'},
                           'status': {'name': 'Open'}, 'assignee': {'displayName': 'Sara'}, 'customfield_30': 0.8}
        original = self.client.request

        def request(path, payload=None, method=None):
            verb = method or ('GET' if payload is None else 'POST')
            if path.startswith('/issue/RES-1'):
                self.client.calls.append((verb, path, payload))
                if verb == 'PUT':
                    resource_fields.update(payload['fields'])
                    return {}
                if path.endswith('/editmeta'):
                    return {'fields': {'customfield_30': {}}}
                return {'fields': copy.deepcopy(resource_fields)}
            if verb == 'PUT' and path == '/issue/TEAM-1':
                raise JiraError('Simulated team save failure')
            return original(path, payload, method)

        self.client.request = request
        review = calc.handle('/api/jira/calculator/review', self.session,
                             {'team': 'Framework', 'basket': '2603', 'coefs': PROPOSED,
                              'resources': [{'key': 'RES-1', 'plannable': 0.5}]},
                             self.connection)
        result = self.apply(review)
        self.assertFalse(result['success'])
        self.assertTrue(result['partial'])
        self.assertIn('RES-1', result['message'])

    def test_discover_preserves_field_schema_for_calculator_load_and_review(self):
        import jira_catalog
        client = Client('alex.morgan', 'unused')
        catalog_fields = jira_catalog.catalog()
        team_fields = {
            'summary': 'Framework Team',
            'issuetype': {'name': 'Team'},
            'customfield_10101': 'team-Framework',
            'customfield_10102': '2604 (ASSET-2)',
            'customfield_10122': 1008,
            'customfield_10124': 0.9,
            'customfield_10125': 0,
            'customfield_10126': 0,
            'customfield_10127': 0.1,
            'customfield_10121': 907.2,
            'customfield_10128': 0,
            'customfield_10129': 0,
            'customfield_10130': 100.8,
            'subtasks': [{'key': 'RES-1'}],
        }
        resource_fields = {
            'parent': {'key': 'TEAM-1'},
            'issuetype': {'name': 'Resource'},
            'status': {'name': 'Open'},
            'assignee': {'displayName': 'Sara'},
            'customfield_10123': 0.8,
        }

        def fake_request(path, payload=None, method=None):
            if path == '/myself':
                return {'name': 'alex.morgan', 'displayName': 'Alex', 'active': True}
            if path == '/field':
                return copy.deepcopy(catalog_fields)
            if path == '/issueLinkType':
                return {'issueLinkTypes': []}
            if path == '/issue/TEAM-1/editmeta':
                return {'fields': {f: {} for f in ('customfield_10124', 'customfield_10125', 'customfield_10126', 'customfield_10127')}}
            if path == '/issue/TEAM-1/transitions':
                return {'transitions': [{'id': '31', 'name': 'Recalculation'}]}
            if path.startswith('/issue/TEAM-1?fields='):
                return {'fields': copy.deepcopy(team_fields)}
            if path == '/issue/RES-1/editmeta':
                return {'fields': {'customfield_10123': {}}}
            if path.startswith('/issue/RES-1?fields='):
                return {'fields': copy.deepcopy(resource_fields)}
            raise AssertionError(f'Unexpected Jira request: {method} {path}')

        client.request = fake_request
        info = client.discover()
        session = {'client': client, 'info': info}
        fake_children = {'RES-1': {'fields': copy.deepcopy(resource_fields)}}
        with patch('jira_routes.resource_fields', return_value={'teams': ['customfield_10101'], 'baskets': ['customfield_10102']}), \
                patch('jira_client.bulk_issues', return_value=fake_children):
            loaded = calc.handle('/api/jira/calculator/load', session, {'team': 'Framework', 'basket': '2604'}, self.connection)
            review = calc.handle('/api/jira/calculator/review', session,
                                 {'team': 'Framework', 'basket': '2604', 'coefs': PROPOSED,
                                  'resources': [{'key': 'RES-1', 'plannable': 0.5}]},
                                 self.connection)
        self.assertEqual(loaded['total'], 1008)
        self.assertEqual(loaded['coefs'], dict(tsr=0.9, basketBug=0, bug=0, buffer=0.1))
        self.assertEqual(loaded['hours'], dict(tsr=907.2, basketBug=0, bug=0, buffer=100.8))
        self.assertEqual(loaded['people'], [{'resourceKey': 'RES-1', 'name': 'Sara', 'plannable': 0.8}])
        self.assertEqual(review['resourceChanges'], [{'key': 'RES-1', 'name': 'Sara', 'field': 'Plannable', 'before': 0.8, 'after': 0.5}])

    def test_discover_schema_still_rejects_non_numeric_and_tolerates_missing_schema(self):
        client = Client('alex.morgan', 'unused')
        def fake_request(path, payload=None, method=None):
            if path == '/myself':
                return {'name': 'alex.morgan', 'displayName': 'Alex', 'active': True}
            if path == '/field':
                return [
                    {'id': 'customfield_10122', 'name': 'Capacity', 'schema': {'type': 'string'}},
                    {'id': 'customfield_99999', 'name': 'NoSchemaField'},
                ]
            if path == '/issueLinkType':
                return {'issueLinkTypes': []}
            raise AssertionError(f'Unexpected Jira request: {method} {path}')

        client.request = fake_request
        info = client.discover()
        by_id = {f['id']: f for f in info['fields']}
        self.assertEqual(by_id['customfield_10122']['schema'], {'type': 'string'})
        self.assertNotIn('schema', by_id['customfield_99999'])
        with self.assertRaisesRegex(JiraError, 'Cannot uniquely map the numeric Jira field Capacity'):
            calc.field_ids({'info': info}, ['Capacity'])


if __name__ == '__main__': unittest.main()
