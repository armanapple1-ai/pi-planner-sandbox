"""PI Plan read (pi_plan.load): a team's Candidate = Yes Stories with an empty Basket, and the target basket's
Stories as "filled". Read-only: fake Jira and a disposable database; never contacts a company system and
never writes Jira or the shared stories table.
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
import jira_client
import jira_routes as routes
import pi_plan
from jira_client import JiraError, ReadWarnings
from team_scope import team_filter

MAPPING = {'Related Teams': 'customfield_10101', 'Basket': 'customfield_10102', 'Dev Stage': 'customfield_10105',
           'Dev Time': 'customfield_10104', 'Predecessor': ''}
FIELDS = [{'id': 'customfield_10117', 'name': 'Candidate'}, {'id': 'customfield_10102', 'name': 'Basket'},
          {'id': 'customfield_10101', 'name': 'Related Teams'}, {'id': 'customfield_10105', 'name': 'Dev Stage'},
          {'id': 'customfield_10104', 'name': 'Dev Time'}]
LABEL = '2604 (ASSET-9)'


class FakeJira:
    """Candidates for the Candidate search, filled for the Basket search, and Team issues for BasketTSR."""
    def __init__(self, candidates=(), filled=(), teams=()):
        self.candidates, self.filled, self.teams, self.searches = list(candidates), list(filled), list(teams), []

    def search_all(self, jql, fields, **options):
        self.searches.append((jql, list(fields)))
        if jql.startswith('issuetype = Team') or jql.startswith('key = '):
            return list(self.teams)
        return list(self.filled if jql.startswith('Basket =') else self.candidates)

    def request(self, *args, **kwargs):
        raise AssertionError('PI Plan read must not make other Jira requests: %r' % (args,))


def issue(key, teams=('Framework',), basket=None, stage=None, hours=8, links=()):
    return {'key': key, 'fields': {'issuetype': {'name': 'Story'}, 'summary': 'Summary ' + key, 'status': {'name': 'Open'},
                                   'customfield_10101': [{'value': 'team-' + t} for t in teams],
                                   'customfield_10102': basket, 'customfield_10105': stage, 'customfield_10104': hours,
                                   'customfield_10117': {'value': 'Yes'}, 'issuelinks': list(links)}}


def session(client, fields=FIELDS):
    return {'info': {'username': 'account-a', 'fields': list(fields), 'linkTypes': []}, 'client': client}


class PiPlanReadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        db = patch.object(server, 'DB', Path(self.temp.name) / 'planner.sqlite3'); db.start(); self.addCleanup(db.stop)
        import hosting
        active = patch.object(hosting, 'ACTIVE', False); active.start(); self.addCleanup(active.stop)
        server.initialize()

    def load(self, client, body=None, mapping=MAPPING, label=LABEL, dependencies=None, change_fields=None, fields=FIELDS):
        with ExitStack() as stack:
            value = label if callable(label) else (lambda *a, **k: label)
            stack.enter_context(patch.object(routes, 'basket_value', value))
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(mapping), {})))
            stack.enter_context(patch.object(pi_plan, 'fetch_dependencies', dependencies or (lambda *a, **k: ([], ReadWarnings()))))
            stack.enter_context(patch.object(pi_plan, 'fetch_change_fields', change_fields or (lambda *a, **k: ReadWarnings())))
            return pi_plan.load(session(client, fields), {'team': 'Framework', 'basket': '2604', **(body or {})}, server.connection, server.validate)

    def stored(self):
        with server.connection() as c:
            return [r['key'] for r in c.execute('SELECT key FROM stories')]

    def test_candidate_jql(self):
        client = FakeJira()
        self.load(client)
        jql, fields = client.searches[0]
        for part in (team_filter('Framework'), 'cf[10117] = "Yes"', 'cf[10102] is EMPTY', 'issuetype = Story'):
            self.assertIn(part, jql)
        self.assertIn('customfield_10117', fields)
        self.assertIn('customfield_10102', fields)
        self.assertIn('summary', fields)

    def test_cancelled_candidates_do_not_discover_changes_but_can_be_siblings(self):
        links = [{'type': {'id': '10600', 'name': 'Parent-Child', 'inward': 'child', 'outward': 'parent'},
                  'outwardIssue': {'key': 'CHG-1', 'fields': {'issuetype': {'name': 'Change'}}}}]
        active = issue('P-1', links=links)
        mapping = {**MAPPING, 'Parent': jira_client.PARENT_LINKS}
        for status in ('Cancelled', 'Canceled'):
            with self.subTest(status=status):
                cancelled = issue('P-2', links=links)
                cancelled['fields']['status']['name'] = status
                with patch.object(jira_client, 'bulk_issues', return_value={}) as fetch:
                    self.assertEqual(self.load(FakeJira([cancelled]), mapping=mapping)['stories'], [])
                    fetch.assert_not_called()
                change = PiPlanManualChangeTests._change_issue('CHG-1', ['P-1', 'P-2'])
                available = {'CHG-1': change, 'P-2': cancelled}
                def fetch_issues(client, keys, fields, fresh=False):
                    return {k: available[k] for k in keys if k in available}
                with patch.object(jira_client, 'bulk_issues', fetch_issues):
                    rows = self.load(FakeJira([cancelled, active]), mapping=mapping)['stories']
                self.assertCountEqual([row['Issue Key'] for row in rows], ['P-1', 'P-2'])
                sibling = next(row for row in rows if row['Issue Key'] == 'P-2')
                self.assertTrue(sibling['Change Sibling'])
                self.assertEqual(sibling['Status'], status)

    def test_rows_with_basket_are_dropped(self):
        result = self.load(FakeJira([issue('P-1', basket='2603 (ASSET-1)'), issue('P-2')]))
        self.assertEqual([r['Issue Key'] for r in result['stories']], ['P-2'])

    def test_old_dev_stage_marked(self):
        result = self.load(FakeJira([issue('P-1', stage='2603-03'), issue('P-2', stage='2604-02'), issue('P-3')]))
        old = {r['Issue Key']: r['Old Dev Stage'] for r in result['stories']}
        self.assertEqual(old, {'P-1': '2603-03', 'P-2': '', 'P-3': ''})

    def test_candidate_display_preserves_jira_values_and_leaves_unknown_blank(self):
        seed, missing = issue('P-1'), issue('P-2')
        seed['fields']['customfield_10117'] = {'value': 'YES'}
        del missing['fields']['customfield_10117']
        filled = [issue('F-' + str(i), basket=LABEL) for i in range(3)]
        for item, value in zip(filled, [{'value': 'No'}, None, {'unsupported': 'Yes'}]):
            item['fields']['customfield_10117'] = value
        result = self.load(FakeJira([seed, missing], filled))
        self.assertEqual({r['Issue Key']: r['Candidate'] for r in result['stories']}, {'P-1': 'YES', 'P-2': ''})
        self.assertEqual({r['Issue Key']: r['Candidate'] for r in result['filled']}, {'F-0': 'No', 'F-1': '', 'F-2': ''})

    def test_filled_query_uses_target_label(self):
        client = FakeJira([issue('P-1')], [issue('F-1', basket=LABEL, stage='2604-01', hours=5)])
        result = self.load(client)
        self.assertEqual(client.searches[1][0], 'Basket = "2604 (ASSET-9)" AND ' + team_filter('Framework') + ' AND issuetype = Story')
        self.assertEqual([(r['Issue Key'], r['Basket'], r['Dev Time'], r['Team']) for r in result['filled']], [('F-1', '2604', 5, 'Framework')])
        self.assertEqual(result['basket'], '2604')
        self.assertEqual(result['basketLabel'], LABEL)
        self.assertEqual(result['team'], 'Framework')

    def test_change_fields_enriched(self):
        calls = []

        def change_fields(client, rows, fields):
            calls.append([r['Issue Key'] for r in rows])
            for row in rows: row.update({'Change Customer': 'Bank A', 'Change BacklogRank': 3})
            return ReadWarnings(['Target field is missing or ambiguous; Target priority is unavailable.'])
        result = self.load(FakeJira([issue('P-1'), issue('P-2')], [issue('F-1', basket=LABEL)]), change_fields=change_fields)
        self.assertEqual(calls, [['P-1', 'P-2']])
        self.assertEqual({(r['Change Customer'], r['Change BacklogRank']) for r in result['stories']}, {('Bank A', 3)})
        self.assertIn('Target field is missing or ambiguous; Target priority is unavailable.', result['warnings'])

    def test_dependencies_returned_as_context(self):
        link = {'type': {'id': '1', 'name': 'Blocks', 'outward': 'blocks', 'inward': 'is blocked by'}, 'inwardIssue': {'key': 'D-1'}}
        fetched = {'D-1': issue('D-1', teams=('Payments',), basket='2603 (ASSET-1)', stage='2603-02')}
        with patch.object(jira_client, 'bulk_issues', lambda client, keys, fields, fresh=False: {k: fetched[k] for k in keys if k in fetched}):
            result = self.load(FakeJira([issue('P-1', links=[link])]), dependencies=jira_client.fetch_dependencies)
        self.assertEqual([d['Issue Key'] for d in result['dependencies']], ['D-1'])
        self.assertEqual(result['stories'][0]['Predecessor'], 'D-1')

    def test_failed_rows_become_warnings(self):
        result = self.load(FakeJira([issue('P-1', teams=('Payments',)), issue('P-2')]))
        self.assertEqual([r['Issue Key'] for r in result['stories']], ['P-2'])
        self.assertTrue(any(w.startswith('P-1: ') for w in result['warnings']), result['warnings'])

    def test_load_reports_unknown_basket(self):
        def missing(*args, **kwargs): raise JiraError('Basket 2604 was not found in Jira.')
        client = FakeJira([issue('P-1')])
        with self.assertRaises(JiraError) as raised:
            self.load(client, label=missing)
        self.assertEqual(str(raised.exception), 'Basket 2604 was not found in Jira.')
        self.assertEqual(client.searches, [])

    def test_tsr_capacity_from_team_issue(self):
        team_issue = {'key': 'TEAM-2604', 'fields': {
            'summary': 'team-Framework 2604', 'customfield_10121': 320,
            'customfield_10101': [{'value': 'team-Framework'}], 'customfield_10102': LABEL}}
        result = self.load(FakeJira([issue('P-1')], teams=[team_issue]))
        self.assertEqual(result['tsrCapacity'], {'hours': 320.0, 'teamIssue': 'TEAM-2604', 'warning': ''})

    def test_tsr_capacity_missing_team_issue_warns_without_failing(self):
        result = self.load(FakeJira([issue('P-1')]))
        self.assertEqual(result['tsrCapacity']['hours'], None)
        self.assertEqual(result['tsrCapacity']['teamIssue'], '')
        self.assertIn('No Team issue for team-Framework in basket 2604', result['tsrCapacity']['warning'])

    def test_tsr_capacity_missing_field_warns(self):
        team_issue = {'key': 'TEAM-2604', 'fields': {
            'summary': 'team-Framework 2604', 'customfield_10121': None,
            'customfield_10101': [{'value': 'team-Framework'}], 'customfield_10102': LABEL}}
        result = self.load(FakeJira([issue('P-1')], teams=[team_issue]))
        self.assertEqual(result['tsrCapacity'], {'hours': None, 'teamIssue': 'TEAM-2604', 'warning': 'TEAM-2604 has no TSRCapacity.'})

    def test_team_capacity_and_resource_totals(self):
        extra_fields = FIELDS + [
            {'id': 'customfield_10122', 'name': 'Capacity', 'schema': {'type': 'number'}},
            {'id': 'customfield_10121', 'name': 'TSRCapacity', 'schema': {'type': 'number'}},
            {'id': 'customfield_10128', 'name': 'BasketBugCapacity', 'schema': {'type': 'number'}},
            {'id': 'customfield_10129', 'name': 'BugCapacity', 'schema': {'type': 'number'}},
            {'id': 'customfield_10130', 'name': 'BufferCapacity', 'schema': {'type': 'number'}},
            {'id': 'customfield_10123', 'name': 'Plannable', 'schema': {'type': 'number'}},
        ]
        team_issue = {'key': 'TEAM-2604', 'fields': {
            'summary': 'team-Framework 2604',
            'customfield_10122': 371, 'customfield_10121': 260,
            'customfield_10128': 50, 'customfield_10129': 24, 'customfield_10130': 37,
            'customfield_10101': [{'value': 'team-Framework'}], 'customfield_10102': LABEL,
            'subtasks': [{'key': 'RES-1'}, {'key': 'RES-2'}, {'key': 'RES-3'}],
        }}
        resources = {
            'RES-1': {'fields': {'parent': {'key': 'TEAM-2604'}, 'issuetype': {'name': 'Resource'},
                                 'status': {'name': 'Open'}, 'customfield_10123': 1.0}},
            'RES-2': {'fields': {'parent': {'key': 'TEAM-2604'}, 'issuetype': {'name': 'Resource'},
                                 'status': {'name': 'Open'}, 'customfield_10123': 0.75}},
            'RES-3': {'fields': {'parent': {'key': 'TEAM-2604'}, 'issuetype': {'name': 'Resource'},
                                 'status': {'name': 'Archived'}, 'customfield_10123': 1.0}},
        }
        with patch.object(jira_client, 'bulk_issues', lambda client, keys, fields, fresh=False: {k: resources[k] for k in keys if k in resources}):
            result = self.load(FakeJira([issue('P-1')], teams=[team_issue]), fields=extra_fields)
        self.assertEqual(result['tsrCapacity'], {'hours': 260.0, 'teamIssue': 'TEAM-2604', 'warning': ''})
        self.assertEqual(result['teamCapacity'], {
            'teamIssue': 'TEAM-2604', 'tsr': 260.0, 'bug': 74.0, 'basketBug': 50.0, 'bugOnly': 24.0,
            'buffer': 37.0, 'total': 371.0, 'members': 2, 'totalPlannable': 1.75, 'warning': '',
        })

    def test_team_capacity_missing_optional_fields(self):
        team_issue = {'key': 'TEAM-2604', 'fields': {
            'summary': 'team-Framework 2604', 'customfield_10121': 240,
            'customfield_10101': [{'value': 'team-Framework'}], 'customfield_10102': LABEL}}
        result = self.load(FakeJira([issue('P-1')], teams=[team_issue]))
        self.assertEqual(result['teamCapacity'], {
            'teamIssue': 'TEAM-2604', 'tsr': 240.0, 'bug': None, 'basketBug': None, 'bugOnly': None,
            'buffer': None, 'total': None, 'members': None, 'totalPlannable': None, 'warning': '',
        })

    def test_invalid_basket_and_team_rejected(self):
        for body in ({'basket': '26041'}, {'basket': '2605'}, {'basket': '2604 OR 1=1'}, {'team': 'Nope'}, {'team': ''}):
            client = FakeJira([issue('P-1')])
            with self.assertRaises(JiraError, msg=body):
                self.load(client, body)
            self.assertEqual(client.searches, [], body)

    def test_default_basket(self):
        client = FakeJira()
        seen = []
        self.load(client, {'basket': ''}, label=lambda client, connection, session, basket, requested='': seen.append(basket) or LABEL)
        self.assertEqual(seen, [pi_plan.DEFAULT_BASKET])
        self.assertEqual(pi_plan.DEFAULT_BASKET, '2604')

    def test_nothing_stored_in_shared_stories(self):
        self.load(FakeJira([issue('P-1')], [issue('F-1', basket=LABEL)]))
        self.assertEqual(self.stored(), [])

    def test_field_ids(self):
        self.assertEqual(pi_plan.field_ids(session(None), MAPPING),
                         {'basket': 'customfield_10102', 'candidate': 'customfield_10117', 'teams': 'customfield_10101',
                          'stage': 'customfield_10105'})

    def test_missing_basket_or_candidate_field(self):
        with self.assertRaises(JiraError) as raised:
            pi_plan.field_ids(session(None), {k: v for k, v in MAPPING.items() if k != 'Basket'})
        self.assertEqual(str(raised.exception), 'Map Basket in Settings → Jira field mapping.')
        no_candidate = [f for f in FIELDS if f['name'] != 'Candidate'] + [{'id': 'customfield_1', 'name': 'Candidate'},
                                                                          {'id': 'customfield_2', 'name': 'candidate'}]
        with self.assertRaises(JiraError) as raised:
            pi_plan.field_ids(session(None, no_candidate), MAPPING)
        self.assertEqual(str(raised.exception), 'Jira has no single Candidate field.')

    def test_view_permission(self):
        self.assertEqual(access_control.route_requirement('POST', '/api/jira/pi-plan'), ('view', None))

    def test_rows_no_longer_candidate_are_dropped(self):
        no = issue('P-1'); no['fields']['customfield_10117'] = {'value': 'No'}
        empty = issue('P-3'); empty['fields']['customfield_10117'] = None
        result = self.load(FakeJira([no, issue('P-2'), empty]))
        self.assertEqual([r['Issue Key'] for r in result['stories']], ['P-2'])

    def test_target_accepts_ascii_digits_only(self):
        client = FakeJira([issue('P-1')])
        with self.assertRaises(JiraError):
            self.load(client, {'basket': '۲۶۰1'})
        self.assertEqual(client.searches, [])


def meta(basket_type='any', stage_type='string', required=False, basket=True, settable=True, custom=None):
    """Edit screen: Basket and Dev Stage."""
    fields = {'customfield_10105': {'operations': ['set'], 'required': required, 'schema': {'type': stage_type}}}
    if basket:
        schema = {'type': basket_type, **({'custom': custom} if custom else {})}
        fields['customfield_10102'] = {'operations': ['set'] if settable else ['add'], 'schema': schema}
    return fields


class ApplyJira:
    """Issues by key (their fields); a PUT changes them (Basket -> LABEL, Dev Stage cleared) unless the key is in
    `ignored` (Jira accepted the write but the read-back never shows it). Records every request."""
    def __init__(self, issues, edit=None, ignored=(), put_error=None, lag=0, read_errors=None, edit_response=None):
        self.issues = {i['key']: dict(i['fields']) for i in issues}
        self.edit, self.ignored, self.put_error = edit or meta(), set(ignored), put_error
        # lag: read-backs after a PUT that still show the old values. read_errors: {key: error} for issue reads.
        self.lag, self.delayed, self.read_errors, self.edit_response = lag, {}, dict(read_errors or {}), edit_response
        self.requests, self.puts = [], []

    def request(self, path, payload=None, method=None):
        method = method or ('GET' if payload is None else 'POST')
        self.requests.append((method, path))
        import re
        found = re.fullmatch(r'/issue/([A-Z]+-\d+)(/editmeta|\?fields=[a-zA-Z0-9_,]+)?', path)
        if not found: raise AssertionError('Unexpected Jira request: %s %s' % (method, path))
        key, rest = found[1], found[2] or ''
        if method == 'PUT':
            self.assertPayload(payload)
            self.puts.append((key, payload))
            if self.put_error: raise self.put_error
            if key not in self.ignored:
                if self.lag: self.delayed[key] = [self.lag, payload['fields']]
                else: self.save(key, payload['fields'])
            return {}
        if method != 'GET': raise AssertionError('Unexpected Jira request: %s %s' % (method, path))
        if rest == '/editmeta': return self.edit_response if self.edit_response is not None else {'fields': self.edit}
        if key in self.read_errors: raise self.read_errors[key]
        if key in self.delayed:
            if self.delayed[key][0]: self.delayed[key][0] -= 1
            else: self.save(key, self.delayed.pop(key)[1])
        wanted = rest[len('?fields='):].split(',')
        fields = self.issues[key]
        return {'key': key, 'fields': {f: fields.get(f) for f in wanted}}

    def save(self, key, fields):
        if 'customfield_10102' in fields: self.issues[key]['customfield_10102'] = LABEL
        if 'customfield_10105' in fields: self.issues[key]['customfield_10105'] = None

    @staticmethod
    def assertPayload(payload):
        if set(payload) != {'fields'}: raise AssertionError(payload)

    def search_all(self, *args, **kwargs):
        raise AssertionError('Apply must not search Jira.')


class PiPlanApplyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        db = patch.object(server, 'DB', Path(self.temp.name) / 'planner.sqlite3'); db.start(); self.addCleanup(db.stop)
        import hosting
        active = patch.object(hosting, 'ACTIVE', False); active.start(); self.addCleanup(active.stop)
        server.initialize()
        self.sleeps = []
        sleep = patch.object(pi_plan.time, 'sleep', self.sleeps.append); sleep.start(); self.addCleanup(sleep.stop)

    def apply(self, client, keys, body=None, label=LABEL):
        with ExitStack() as stack:
            value = label if callable(label) else (lambda *a, **k: label)
            stack.enter_context(patch.object(routes, 'basket_value', value))
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
            return pi_plan.apply(session(client), {'team': 'Framework', 'basket': '2604', 'keys': keys, **(body or {})},
                                 server.connection)

    def gate(self, key):
        with server.connection() as c:
            found = c.execute('SELECT owner,state FROM issue_write_state WHERE issue_key=?', (key,)).fetchone()
        return dict(found) if found else None

    def journal(self, key):
        from private_drafts import journal_key
        with server.connection() as c:
            found = c.execute('SELECT value FROM metadata WHERE key=?', (journal_key('account-a', key),)).fetchone()
        return json.loads(found['value']) if found else None

    def stored(self):
        with server.connection() as c:
            return [r['key'] for r in c.execute('SELECT key FROM stories')]

    def test_apply_payload_only_basket(self):
        client = ApplyJira([issue('P-1')])
        result = self.apply(client, ['P-1'])
        self.assertEqual(client.puts, [('P-1', {'fields': {'customfield_10102': {'key': 'ASSET-9'}}})])
        self.assertEqual(result, {'results': [{'key': 'P-1', 'outcome': 'moved', 'reason': '', 'clearedStage': ''}],
                                  'basket': '2604'})
        self.assertEqual(self.gate('P-1'), {'owner': 'account-a', 'state': 'verified'})
        self.assertEqual(self.journal('P-1')['state'], 'verified')
        self.assertEqual(self.stored(), [])

    def test_apply_payload_array_basket(self):
        client = ApplyJira([issue('P-1')], meta(basket_type='array'))
        self.assertEqual(self.apply(client, ['P-1'])['results'][0]['outcome'], 'moved')
        self.assertEqual(client.puts, [('P-1', {'fields': {'customfield_10102': [{'key': 'ASSET-9'}]}})])

    def test_apply_payload_assets_field_is_a_list(self):
        # Like the batch creator's proven write: an Insight/Assets field takes a list of object keys.
        for custom in ('com.riadalabs.jira.plugins.insight:rlabs-customfield-default-object', 'x:CMDB-object', 'INSIGHT'):
            client = ApplyJira([issue('P-1')], meta(basket_type='any', custom=custom))
            self.assertEqual(self.apply(client, ['P-1'])['results'][0]['outcome'], 'moved', custom)
            self.assertEqual(client.puts, [('P-1', {'fields': {'customfield_10102': [{'key': 'ASSET-9'}]}})], custom)
        client = ApplyJira([issue('P-1')], meta(basket_type='option', custom='com.atlassian.jira:select'))
        self.apply(client, ['P-1'])
        self.assertEqual(client.puts, [('P-1', {'fields': {'customfield_10102': {'key': 'ASSET-9'}}})])

    def test_apply_clears_old_stage(self):
        client = ApplyJira([issue('P-1', stage='2603-03')])
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual(client.puts, [('P-1', {'fields': {'customfield_10102': {'key': 'ASSET-9'}, 'customfield_10105': None}})])
        self.assertEqual((result['outcome'], result['clearedStage']), ('moved', '2603-03'))
        client = ApplyJira([issue('P-2', stage='2603-03')], meta(stage_type='array'))
        self.apply(client, ['P-2'])
        self.assertEqual(client.puts, [('P-2', {'fields': {'customfield_10102': {'key': 'ASSET-9'}, 'customfield_10105': []}})])

    def test_apply_keeps_target_stage(self):
        client = ApplyJira([issue('P-1', stage='2604-02')])
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual(client.puts, [('P-1', {'fields': {'customfield_10102': {'key': 'ASSET-9'}}})])
        self.assertEqual((result['outcome'], result['clearedStage']), ('moved', ''))

    def test_apply_skips_story_that_gained_a_basket(self):
        client = ApplyJira([issue('P-1', basket='2603 (ASSET-1)')])
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual(result['outcome'], 'skipped')
        self.assertIn('already in basket 2603', result['reason'])
        self.assertEqual(client.puts, [])
        self.assertIsNone(self.gate('P-1'))

    def test_apply_skips_not_candidate(self):
        story = issue('P-1'); story['fields']['customfield_10117'] = {'value': 'No'}
        client = ApplyJira([story])
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual((result['outcome'], result['reason']), ('skipped', 'no longer a candidate'))
        self.assertEqual(client.puts, [])

    def test_apply_skips_team_removed(self):
        client = ApplyJira([issue('P-1', teams=('Payments',))])
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual((result['outcome'], result['reason']), ('skipped', 'team removed'))
        self.assertEqual(client.puts, [])

    def test_apply_required_stage_skipped(self):
        client = ApplyJira([issue('P-1', stage='2603-03')], meta(required=True))
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual((result['outcome'], result['reason']),
                         ('skipped', "Dev Stage 2603-03 can't be cleared (Jira requires it)"))
        self.assertEqual(client.puts, [])
        self.assertIsNone(self.gate('P-1'))

    def test_apply_basket_not_on_edit_screen_stops(self):
        for edit in (meta(basket=False), meta(settable=False)):
            client = ApplyJira([issue('P-1'), issue('P-2'), issue('P-3')], edit)
            results = self.apply(client, ['P-1', 'P-2', 'P-3'])['results']
            self.assertEqual([(r['key'], r['outcome']) for r in results],
                             [('P-1', 'failed'), ('P-2', 'skipped'), ('P-3', 'skipped')])
            self.assertEqual(results[0]['reason'], "Jira doesn't let PI Planner set Basket on this story. "
                                                   "Ask your Jira administrator to add Basket to the Story edit screen.")
            self.assertEqual({r['reason'] for r in results[1:]}, {'Not sent: an earlier story failed'})
            self.assertEqual(client.puts, [])
            # The later keys were not even read.
            self.assertFalse(any('P-2' in path or 'P-3' in path for _, path in client.requests))

    def test_apply_unconfirmed_not_resent(self):
        client = ApplyJira([issue('P-1')], ignored={'P-1'})
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual(result['outcome'], 'unconfirmed')
        self.assertEqual(len(client.puts), 1)
        self.assertEqual(self.gate('P-1')['state'], 'unconfirmed')
        self.assertEqual(self.journal('P-1')['state'], 'unconfirmed')
        reads = [p for m, p in client.requests if m == 'GET' and '?fields=' in p]
        self.assertEqual(len(reads), 3)  # the check before the write, then two read-backs
        self.assertEqual(self.sleeps, [0.5])
        # A second Apply of the same key is refused by the gate: still one PUT.
        again = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual((again['outcome'], again['reason']),
                         ('failed', 'An earlier save of this issue is unconfirmed. Check it in Jira first.'))
        self.assertEqual(len(client.puts), 1)

    def test_apply_recovers_confirmed_earlier_save(self):
        client = ApplyJira([issue('P-1', stage='2603-03')], ignored={'P-1'})
        self.assertEqual(self.apply(client, ['P-1'])['results'][0]['outcome'], 'unconfirmed')
        # Jira did save it after all.
        client.issues['P-1'].update({'customfield_10102': LABEL, 'customfield_10105': None})
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual(result, {'key': 'P-1', 'outcome': 'moved', 'reason': 'Confirmed an earlier save',
                                  'clearedStage': '2603-03'})
        self.assertEqual(len(client.puts), 1)
        self.assertEqual(self.gate('P-1')['state'], 'verified')
        self.assertEqual(self.journal('P-1')['state'], 'verified')

    def test_apply_recovered_save_for_another_basket_is_skipped(self):
        client = ApplyJira([issue('P-1')], ignored={'P-1'})
        self.apply(client, ['P-1'])
        client.issues['P-1']['customfield_10102'] = LABEL
        result = self.apply(client, ['P-1'], {'basket': '2602'})['results'][0]
        self.assertEqual((result['outcome'], result['reason']), ('skipped', 'already in basket 2604'))
        self.assertEqual(len(client.puts), 1)
        self.assertEqual(self.gate('P-1')['state'], 'verified')

    def test_apply_unconfirmed_still_differs_fails(self):
        client = ApplyJira([issue('P-1', stage='2603-03')], ignored={'P-1'})
        self.apply(client, ['P-1'])
        before = self.journal('P-1')
        # The Basket arrived but the old Dev Stage is still there: not the save that was sent.
        client.issues['P-1']['customfield_10102'] = LABEL
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual((result['outcome'], result['reason']),
                         ('failed', 'An earlier save of this issue is unconfirmed. Check it in Jira first.'))
        self.assertEqual(len(client.puts), 1)
        self.assertEqual(self.journal('P-1'), before)
        self.assertEqual(self.gate('P-1')['state'], 'unconfirmed')

    def test_apply_earlier_save_read_error_keeps_journal(self):
        client = ApplyJira([issue('P-1'), issue('P-2'), issue('P-3')], ignored={'P-1'})
        self.apply(client, ['P-1'])
        before = self.journal('P-1')
        # A read error that isn't a stop code: P-1 stays blocked, P-2 is still applied.
        client.read_errors = {'P-1': JiraError('The requested Jira REST endpoint was not found.', code='JIRA_NOT_FOUND',
                                               status=404, upstream=404)}
        results = self.apply(client, ['P-1', 'P-2'])['results']
        self.assertEqual([(r['outcome'], r['reason']) for r in results],
                         [('failed', 'An earlier save of this issue is unconfirmed. Check it in Jira first.'), ('moved', '')])
        # A stop code: P-1 stays blocked and P-3 is not sent.
        client.read_errors = {'P-1': JiraError('Unable to reach Jira.', code='JIRA_UNAVAILABLE', status=503, retryable=True, upstream=0)}
        results = self.apply(client, ['P-1', 'P-3'])['results']
        self.assertEqual([(r['outcome'], r['reason']) for r in results],
                         [('failed', 'An earlier save of this issue is unconfirmed. Check it in Jira first.'),
                          ('skipped', 'Not sent: an earlier story failed')])
        self.assertEqual(self.journal('P-1'), before)
        self.assertEqual(self.gate('P-1')['state'], 'unconfirmed')
        self.assertEqual([k for k, _ in client.puts], ['P-1', 'P-2'])

    def test_apply_keys_ascii_and_upper_case(self):
        client = ApplyJira([issue('P-1')], ignored={'P-1'})
        self.apply(client, ['P-1'])
        # p-1 is the same issue: the gate on P-1 holds it, and nothing is sent again.
        result = self.apply(client, ['p-1'])['results'][0]
        self.assertEqual((result['key'], result['outcome']), ('P-1', 'failed'))
        self.assertEqual(len(client.puts), 1)
        for keys in (['P-۱'], ['P-1', 'p-1']):
            client = ApplyJira([issue('P-1')])
            with self.assertRaises(JiraError) as raised:
                self.apply(client, keys)
            self.assertEqual(raised.exception.status, 400, keys)
            self.assertEqual(client.requests, [], keys)

    def test_apply_other_accounts_pi_plan_save_not_recovered(self):
        client = ApplyJira([issue('P-1')], ignored={'P-1'})
        self.apply(client, ['P-1'])
        client.issues['P-1']['customfield_10102'] = LABEL
        with server.connection() as c:
            c.execute("UPDATE issue_write_state SET owner='account-b' WHERE issue_key='P-1'")
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual((result['outcome'], result['reason']),
                         ('failed', 'An earlier save of this issue is unconfirmed. Check it in Jira first.'))
        self.assertEqual(self.journal('P-1')['state'], 'unconfirmed')

    def test_check_status_pi_plan_entry(self):
        import jira_apply
        client = ApplyJira([issue('P-1', stage='2603-03')], ignored={'P-1'})
        self.apply(client, ['P-1'])
        status = lambda: jira_apply.check_status(session(client), {'key': 'P-1'}, server.connection, server.validate)
        self.assertEqual(status(), {'message': 'Jira differs. Refresh PI Plan and apply again if needed.'})
        self.assertEqual(self.gate('P-1')['state'], 'checked')
        self.assertEqual(self.journal('P-1')['state'], 'checked')
        client.issues['P-1'].update({'customfield_10102': LABEL, 'customfield_10105': None})
        self.assertEqual(status(), {'message': 'Confirmed saved in Jira.'})
        self.assertEqual(self.gate('P-1')['state'], 'verified')
        # Only Basket and Dev Stage were read; nothing was written.
        self.assertEqual(len(client.puts), 1)
        self.assertTrue(all(p.endswith('?fields=issuetype,customfield_10102,customfield_10105')
                            for m, p in client.requests[-2:]))
        # A normal (Planning) journal entry still takes the existing path.
        jira_apply.record(server.connection, 'P-2', 'verified', 'account-a', ids={}, wanted={})
        self.assertEqual(jira_apply.check_status(session(client), {'key': 'P-2'}, server.connection, server.validate),
                         {'message': 'Last combined save was verified.'})
        self.assertEqual(self.stored(), [])

    def test_apply_unreadable_put_response_is_unconfirmed(self):
        # Jira answered 200 with a body that isn't JSON: the write may have been saved.
        unreadable = JiraError('Jira returned a login page or non-JSON response. Username/password API authentication may be disabled.')
        client = ApplyJira([issue('P-1'), issue('P-2')], put_error=unreadable)
        results = self.apply(client, ['P-1', 'P-2'])['results']
        self.assertEqual(results[0]['outcome'], 'unconfirmed')
        self.assertEqual(self.gate('P-1')['state'], 'unconfirmed')
        self.assertEqual(self.journal('P-1')['state'], 'unconfirmed')

    def test_apply_put_refusals_are_failed(self):
        from jira_client import JiraAuthError
        for error in (JiraError('Jira denied access.', status=403, upstream=403),
                      JiraError('Jira redirected the API request.', upstream=302),
                      JiraError('Jira asked the planner to slow down (rate limit).', code='JIRA_RATE_LIMITED', status=429, upstream=429),
                      JiraError('Your access no longer includes Publish. Nothing more was sent to Jira.', code='ACCESS_DENIED', status=403),
                      JiraError('Writing to Jira is stopped by an operator. Nothing was sent.', code='JIRA_WRITES_STOPPED', status=503),
                      JiraError('Jira asked the planner to slow down. Nothing was sent.', code='JIRA_RATE_LIMITED', status=429),
                      JiraAuthError()):
            with server.connection() as c: c.execute('DELETE FROM issue_write_state')
            client = ApplyJira([issue('P-1')], put_error=error)
            result = self.apply(client, ['P-1'])['results'][0]
            self.assertEqual((result['outcome'], result['reason']), ('failed', str(error)), str(error))
            self.assertEqual(self.gate('P-1')['state'], 'failed', str(error))

    def test_apply_server_error_on_put_is_unconfirmed(self):
        error = JiraError('Jira is temporarily unavailable.', code='JIRA_UNAVAILABLE', status=503, retryable=True, upstream=502)
        client = ApplyJira([issue('P-1')], put_error=error)
        self.assertEqual(self.apply(client, ['P-1'])['results'][0]['outcome'], 'unconfirmed')
        self.assertEqual(self.gate('P-1')['state'], 'unconfirmed')

    def test_apply_second_read_back_confirms(self):
        client = ApplyJira([issue('P-1', stage='2603-03')], lag=1)
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual((result['outcome'], result['clearedStage']), ('moved', '2603-03'))
        self.assertEqual(self.sleeps, [0.5])
        self.assertEqual(len(client.puts), 1)
        self.assertEqual(self.gate('P-1')['state'], 'verified')

    def test_apply_stop_code_read_error_skips_the_rest(self):
        down = JiraError('Unable to reach Jira.', code='JIRA_UNAVAILABLE', status=503, retryable=True, upstream=0)
        client = ApplyJira([issue('P-1'), issue('P-2'), issue('P-3')], read_errors={'P-1': down})
        results = self.apply(client, ['P-1', 'P-2', 'P-3'])['results']
        self.assertEqual([(r['outcome'], r['reason']) for r in results],
                         [('failed', 'Unable to reach Jira.'), ('skipped', 'Not sent: an earlier story failed'),
                          ('skipped', 'Not sent: an earlier story failed')])
        self.assertEqual(client.puts, [])
        self.assertFalse(any('P-2' in path or 'P-3' in path for _, path in client.requests))

    def test_apply_unreadable_editmeta_is_missing_fields(self):
        for response in (['not', 'a', 'dict'], 'text', {'fields': ['x']}, {'fields': {'customfield_10102': 'set'}},
                         {'fields': {'customfield_10102': {'operations': 'set', 'schema': {}}}}):
            client = ApplyJira([issue('P-1'), issue('P-2')], edit_response=response)
            results = self.apply(client, ['P-1', 'P-2'])['results']
            self.assertEqual([r['outcome'] for r in results], ['failed', 'skipped'], response)
            self.assertEqual(results[0]['reason'], pi_plan.BASKET_NOT_SETTABLE, response)
            self.assertEqual(client.puts, [], response)
        # A Basket that can be set but has a schema that isn't an object, and a Dev Stage whose schema isn't one.
        odd = {'fields': {'customfield_10102': {'operations': ['set'], 'schema': 'any'},
                          'customfield_10105': {'operations': ['set'], 'schema': 'string'}}}
        client = ApplyJira([issue('P-1'), issue('P-2', stage='2603-03')], edit_response=odd)
        results = self.apply(client, ['P-1', 'P-2'])['results']
        self.assertEqual([r['outcome'] for r in results], ['moved', 'failed'])
        self.assertEqual(client.puts, [('P-1', {'fields': {'customfield_10102': {'key': 'ASSET-9'}}})])

    def test_apply_unreadable_issue_read_is_failed(self):
        class Odd(ApplyJira):
            def request(self, path, payload=None, method=None):
                if '?fields=' in path: self.requests.append(('GET', path)); return ['not', 'a', 'dict']
                return super().request(path, payload, method)
        client = Odd([issue('P-1')])
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual(result['outcome'], 'failed')
        self.assertEqual(client.puts, [])

    def test_apply_lost_put_response_is_unconfirmed(self):
        lost = JiraError('Unable to reach Jira.', code='JIRA_UNAVAILABLE', status=503, retryable=True)
        client = ApplyJira([issue('P-1'), issue('P-2')], put_error=lost)
        results = self.apply(client, ['P-1', 'P-2'])['results']
        self.assertEqual([r['outcome'] for r in results], ['unconfirmed', 'skipped'])
        self.assertEqual(len(client.puts), 1)
        self.assertEqual(self.gate('P-1')['state'], 'unconfirmed')

    def test_apply_rejected_put_is_failed_not_blocking(self):
        rejected = JiraError('Basket: value is not valid.', code='JIRA_API_ERROR', status=400, upstream=400)
        client = ApplyJira([issue('P-1'), issue('P-2')], put_error=rejected)
        results = self.apply(client, ['P-1', 'P-2'])['results']
        self.assertEqual([(r['outcome'], r['reason']) for r in results],
                         [('failed', 'Basket: value is not valid.'), ('failed', 'Basket: value is not valid.')])
        self.assertEqual(len(client.puts), 2)
        self.assertEqual(self.gate('P-1')['state'], 'failed')

    def test_apply_refuses_key_with_unconfirmed_write(self):
        for state in ('sending', 'unconfirmed'):
            with server.connection() as c:
                c.execute('INSERT OR REPLACE INTO issue_write_state VALUES (?,?,?)', ('P-1', 'account-b', state))
            client = ApplyJira([issue('P-1'), issue('P-2')])
            results = self.apply(client, ['P-1', 'P-2'])['results']
            self.assertEqual([(r['key'], r['outcome']) for r in results], [('P-1', 'failed'), ('P-2', 'moved')])
            self.assertEqual(results[0]['reason'], 'An earlier save of this issue is unconfirmed. Check it in Jira first.')
            self.assertEqual([k for k, _ in client.puts], ['P-2'])
            self.assertFalse(any('P-1' in path for _, path in client.requests))

    def test_apply_results_follow_request_order(self):
        client = ApplyJira([issue('P-1'), issue('P-2', basket='2603 (ASSET-1)'), issue('P-3', stage='2603-01')])
        results = self.apply(client, ['P-3', 'P-2', 'P-1'])['results']
        self.assertEqual([(r['key'], r['outcome']) for r in results], [('P-3', 'moved'), ('P-2', 'skipped'), ('P-1', 'moved')])
        self.assertEqual([k for k, _ in client.puts], ['P-3', 'P-1'])

    def test_apply_unknown_basket_writes_nothing(self):
        def missing(*args, **kwargs): raise JiraError('Basket 2604 was not found in Jira.')
        client = ApplyJira([issue('P-1')])
        with self.assertRaises(JiraError) as raised:
            self.apply(client, ['P-1'], label=missing)
        self.assertEqual(str(raised.exception), 'Basket 2604 was not found in Jira.')
        self.assertEqual(client.requests, [])

    def test_apply_ignores_browser_basket_label(self):
        # The Assets object written comes from labels the server knows, never from the request body.
        seen = []
        client = ApplyJira([issue('P-1')])
        self.apply(client, ['P-1'], {'basketLabel': '2604 (ASSET-666)'},
                   label=lambda client, connection, session, basket, requested='': seen.append(requested) or LABEL)
        self.assertEqual(seen, [''])
        self.assertEqual(client.puts, [('P-1', {'fields': {'customfield_10102': {'key': 'ASSET-9'}}})])

    def test_apply_basket_without_object_key_writes_nothing(self):
        client = ApplyJira([issue('P-1')])
        with self.assertRaises(JiraError):
            self.apply(client, ['P-1'], label='2604')
        self.assertEqual(client.requests, [])

    def test_apply_limits(self):
        for keys in ([], ['P-%d' % n for n in range(1, 102)], ['P-1', 'not a key'], ['P-1', 'P-1'], 'P-1', [7]):
            client = ApplyJira([issue('P-1')])
            with self.assertRaises(JiraError, msg=keys) as raised:
                self.apply(client, keys)
            self.assertEqual(raised.exception.status, 400, keys)
            self.assertEqual(client.requests, [], keys)
        client = ApplyJira([issue('P-%d' % n) for n in range(1, 101)])
        self.assertEqual(len(self.apply(client, ['P-%d' % n for n in range(1, 101)])['results']), 100)

    def test_apply_target_accepts_ascii_digits_only(self):
        for basket in ('۲۶۰1', '2605', '26041'):
            client = ApplyJira([issue('P-1')])
            with self.assertRaises(JiraError, msg=basket):
                self.apply(client, ['P-1'], {'basket': basket})
            self.assertEqual(client.requests, [], basket)

    def test_publish_permission(self):
        self.assertEqual(access_control.route_requirement('POST', '/api/jira/pi-plan/apply'), ('publish', None))

    # ---- Unexpected errors (not JiraError) during Apply ---------------------------------------------------------
    def test_apply_non_dict_issuetype_is_failed_and_the_rest_continue(self):
        client = ApplyJira([issue('P-1'), issue('P-2')])
        client.issues['P-1']['issuetype'] = 'Story'
        results = self.apply(client, ['P-1', 'P-2'])['results']
        self.assertEqual([(r['key'], r['outcome']) for r in results], [('P-1', 'failed'), ('P-2', 'moved')])
        self.assertEqual(results[0]['reason'], 'Jira did not confirm the Story identity.')
        self.assertEqual([k for k, _ in client.puts], ['P-2'])
        self.assertIsNone(self.gate('P-1'))

    def test_apply_unexpected_error_before_write_is_failed(self):
        class Odd(ApplyJira):
            def request(self, path, payload=None, method=None):
                if path == '/issue/P-1/editmeta': raise RuntimeError('boom')
                return super().request(path, payload, method)
        client = Odd([issue('P-1'), issue('P-2')])
        results = self.apply(client, ['P-1', 'P-2'])['results']
        self.assertEqual([(r['key'], r['outcome'], r['reason']) for r in results],
                         [('P-1', 'failed', pi_plan.UNEXPECTED), ('P-2', 'moved', '')])
        self.assertEqual([k for k, _ in client.puts], ['P-2'])
        self.assertIsNone(self.gate('P-1'))

    def test_apply_unexpected_error_after_write_is_unconfirmed(self):
        class Odd(ApplyJira):
            def request(self, path, payload=None, method=None):
                if method is None and path.startswith('/issue/P-1?') and self.puts: raise TypeError('odd answer')
                return super().request(path, payload, method)
        client = Odd([issue('P-1'), issue('P-2')], ignored={'P-1'})
        results = self.apply(client, ['P-1', 'P-2'])['results']
        self.assertEqual([(r['key'], r['outcome']) for r in results], [('P-1', 'unconfirmed'), ('P-2', 'moved')])
        self.assertEqual(results[0]['reason'], pi_plan.UNCONFIRMED)
        self.assertEqual(self.gate('P-1')['state'], 'unconfirmed')
        self.assertEqual(self.journal('P-1')['state'], 'unconfirmed')
        self.assertEqual(self.journal('P-1')['source'], 'pi-plan')
        # Never sent again.
        self.assertEqual(self.apply(client, ['P-1'])['results'][0]['outcome'], 'failed')
        self.assertEqual([k for k, _ in client.puts], ['P-1', 'P-2'])


class PiPlanStatusTests(unittest.TestCase):
    """POST /api/jira/pi-plan/status {key}: Check save status for a PI Plan save. PI Plan stories are not in the
    shared stories table, so this route must not go through check_story_access (require_story)."""
    setUp = PiPlanApplyTests.setUp
    apply = PiPlanApplyTests.apply
    gate = PiPlanApplyTests.gate
    journal = PiPlanApplyTests.journal

    def status(self, client, key):
        return pi_plan.check_status(session(client), {'key': key}, server.connection)

    def unconfirmed(self, stage='2603-03'):
        client = ApplyJira([issue('P-1', stage=stage)], ignored={'P-1'})
        self.assertEqual(self.apply(client, ['P-1'])['results'][0]['outcome'], 'unconfirmed')
        return client

    def test_view_permission_and_no_story_check(self):
        self.assertEqual(access_control.route_requirement('POST', '/api/jira/pi-plan/status'), ('view', None))
        self.assertNotIn('/api/jira/pi-plan/status', server.STORY_JIRA_ACTIONS)

    def test_status_differs_then_confirmed(self):
        client = self.unconfirmed()
        self.assertEqual(self.status(client, 'p-1'), {'message': 'Jira differs. Refresh PI Plan and apply again if needed.'})
        self.assertEqual((self.gate('P-1')['state'], self.journal('P-1')['state']), ('checked', 'checked'))
        client.issues['P-1'].update({'customfield_10102': LABEL, 'customfield_10105': None})
        self.assertEqual(self.status(client, 'P-1'), {'message': 'Confirmed saved in Jira.'})
        self.assertEqual(self.gate('P-1')['state'], 'verified')
        self.assertEqual(self.status(client, 'P-1'), {'message': 'Confirmed saved in Jira.'})
        self.assertEqual(len(client.puts), 1)

    def test_status_refuses_missing_or_other_journal(self):
        import jira_apply
        client = ApplyJira([issue('P-1'), issue('P-2')])
        for key in ('P-1', 'P-2'):
            if key == 'P-2':
                jira_apply.record(server.connection, 'P-2', 'unconfirmed', 'account-a', ids={}, wanted={}, stages=[])
            with self.assertRaises(JiraError) as raised:
                self.status(client, key)
            self.assertEqual((raised.exception.status, str(raised.exception)), (400, f'No PI Plan save to check for {key}.'))
        for bad in ('', 'P-۱', 'not a key', 7, None):
            with self.assertRaises(JiraError, msg=bad) as raised:
                self.status(client, bad)
            self.assertEqual(raised.exception.status, 400)
        self.assertEqual(client.requests, [])

    def test_other_accounts_pi_plan_save_is_not_checked(self):
        client = self.unconfirmed()
        other = session(client); other['info'] = {**other['info'], 'username': 'account-b'}
        with self.assertRaises(JiraError) as raised:
            pi_plan.check_status(other, {'key': 'P-1'}, server.connection)
        self.assertEqual(str(raised.exception), 'No PI Plan save to check for P-1.')
        self.assertEqual(self.gate('P-1')['state'], 'unconfirmed')

    def test_checked_save_no_longer_blocks_apply(self):
        client = self.unconfirmed()
        blocked = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual(blocked['reason'], pi_plan.EARLIER_UNCONFIRMED)
        self.status(client, 'P-1')
        self.assertEqual(self.gate('P-1')['state'], 'checked')
        client.ignored.clear()
        result = self.apply(client, ['P-1'])['results'][0]
        self.assertEqual((result['outcome'], result['clearedStage']), ('moved', '2603-03'))
        self.assertEqual(len(client.puts), 2)
        self.assertEqual(self.gate('P-1')['state'], 'verified')

    def test_route_reaches_the_check_for_an_unstored_key(self):
        """Through the real server: authorization, routing and dispatch, for a key the stories table doesn't have."""
        import http.client, threading
        from hosting import PlannerServer
        client = self.unconfirmed()
        self.assertEqual(self.stored(), [])
        http_server = PlannerServer(('127.0.0.1', 0), server.Handler, workers=2)
        thread = threading.Thread(target=http_server.serve_forever, daemon=True); thread.start()

        def call(path, body):
            conn = http.client.HTTPConnection('127.0.0.1', http_server.server_port, timeout=10)
            try:
                conn.request('POST', path, body=json.dumps(body).encode(), headers={'Content-Type': 'application/json'})
                response = conn.getresponse()
                return response.status, json.loads(response.read())
            finally: conn.close()
        signed_in = {**session(client), 'lock': threading.RLock()}
        try:
            # Signed in (as test_jira_refresh_completion does); authorization, routing and story checks are the server's own.
            with patch.object(routes, 'current_session', return_value=signed_in), patch.object(routes, 'require_session', lambda *a: None):
                self.assertEqual(call('/api/jira/pi-plan/status', {'key': 'P-1'}),
                                 (200, {'message': 'Jira differs. Refresh PI Plan and apply again if needed.'}))
                self.assertEqual(self.gate('P-1')['state'], 'checked')
                # The shared check refuses it: it needs a story planned here.
                status, payload = call('/api/jira/stage-status', {'key': 'P-1'})
                self.assertEqual((status, payload['error']), (400, 'Choose a story belonging to a configured team.'))
                status, payload = call('/api/jira/pi-plan/status', {'key': 'P-7'})
                self.assertEqual((status, payload['error']), (400, 'No PI Plan save to check for P-7.'))
        finally:
            http_server.shutdown(); http_server.server_close(); thread.join(timeout=5)
        self.assertEqual(self.stored(), [])

    stored = PiPlanApplyTests.stored


class PiPlanManualChangeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        db = patch.object(server, 'DB', Path(self.temp.name) / 'planner.sqlite3'); db.start(); self.addCleanup(db.stop)
        import hosting
        active = patch.object(hosting, 'ACTIVE', False); active.start(); self.addCleanup(active.stop)
        server.initialize()
        self.sleeps = []
        sleep = patch.object(pi_plan.time, 'sleep', self.sleeps.append); sleep.start(); self.addCleanup(sleep.stop)

    @staticmethod
    def _change_issue(key, child_keys, kind='Change', summary='Manual change'):
        links = [{'type': {'id': '10600', 'name': 'Parent-Child', 'inward': 'child', 'outward': 'parent'},
                  'inwardIssue': {'key': ck}} for ck in child_keys]
        return {'key': key, 'fields': {'summary': summary, 'issuetype': {'name': kind},
                                       'status': {'name': 'Open'}, 'issuelinks': links}}

    @staticmethod
    def _story_issue(key, teams=('Framework',), basket=None, stage=None, candidate='No', kind='Story'):
        data = issue(key, teams=teams, basket=basket, stage=stage)
        data['fields']['issuetype'] = {'name': kind}
        data['fields']['customfield_10117'] = {'value': candidate} if candidate else None
        return data

    def _run_load_change(self, client, key='CHG-1', fetched=None, change_map=None, change_fields=None):
        def fake_request(path, *args, **kwargs):
            for ck, obj in (change_map or {}).items():
                if path.startswith(f'/issue/{ck}?'):
                    return obj
            raise JiraError(f'{key} not found', code='JIRA_NOT_FOUND', status=404, upstream=404)
        client.request = fake_request
        with ExitStack() as stack:
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
            stack.enter_context(patch.object(jira_client, 'bulk_issues', lambda c, keys, fields, fresh=False: {k: (fetched or {})[k] for k in keys if k in (fetched or {})}))
            stack.enter_context(patch.object(pi_plan, 'fetch_dependencies', lambda *a, **k: ([], ReadWarnings())))
            stack.enter_context(patch.object(pi_plan, 'fetch_change_fields', change_fields or (lambda *a, **k: ReadWarnings())))
            return pi_plan.load_change(session(client), {'team': 'Framework', 'basket': '2604', 'key': key},
                                       server.connection, server.validate)

    def test_load_change_includes_all_story_children_and_reports_counts(self):
        client = FakeJira()
        fetched = {
            'M-1': self._story_issue('M-1', candidate='No'),
            'M-2': self._story_issue('M-2', candidate='Yes', stage='2603-04'),
            'M-3': self._story_issue('M-3', basket='2603 (ASSET-1)'),
            'M-4': self._story_issue('M-4', teams=('Payments',)),
            'M-5': self._story_issue('M-5', kind='Task'),
        }
        change_map = {'CHG-1': self._change_issue('CHG-1', ['M-1', 'M-2', 'M-3', 'M-4', 'M-5', 'M-6'])}
        result = self._run_load_change(client, 'chg-1', fetched=fetched, change_map=change_map)
        self.assertEqual(result['change']['key'], 'CHG-1')
        self.assertEqual([r['Issue Key'] for r in result['stories']], ['M-1', 'M-2', 'M-3', 'M-4'])
        by_key = {r['Issue Key']: r for r in result['stories']}
        self.assertTrue(by_key['M-1']['Manual Added'])
        self.assertEqual([by_key[k]['Candidate'] for k in ('M-1', 'M-2', 'M-3')], ['No', 'Yes', 'No'])
        self.assertFalse(by_key['M-3']['Not Candidate'])
        self.assertTrue(by_key['M-1']['Not Candidate'])
        self.assertFalse(by_key['M-1']['Other Team'])
        self.assertTrue(by_key['M-2']['Manual Added'])
        self.assertFalse(by_key['M-2']['Not Candidate'])
        self.assertEqual(by_key['M-2']['Old Dev Stage'], '2603-04')
        self.assertEqual(by_key['M-3']['Basket'], '2603')
        self.assertEqual(by_key['M-3']['Old Dev Stage'], '')
        self.assertTrue(by_key['M-4']['Other Team'])
        self.assertEqual(by_key['M-4']['Team'], 'Payments')
        self.assertEqual(by_key['M-1']['Change'], 'CHG-1')
        self.assertEqual(result['skipped'], {'alreadyBasketed': 1, 'otherTeam': 1, 'nonStory': 1, 'unreadable': 1})

    def test_load_expands_seed_changes_to_include_all_sibling_stories(self):
        seed = self._story_issue('P-1', teams=('Framework',), candidate='Yes')
        seed['fields']['issuelinks'] = [{'type': {'id': '10600', 'name': 'Parent-Child', 'inward': 'child', 'outward': 'parent'},
                                         'outwardIssue': {'key': 'CHG-1', 'fields': {'issuetype': {'name': 'Change'}, 'summary': 'Shared change'}}}]
        sib_noncand = self._story_issue('P-2', teams=('Framework',), candidate='No', stage='2603-02')
        sib_other_team = self._story_issue('P-3', teams=('Payments',), candidate='No')
        sib_basketed = self._story_issue('P-4', teams=('Framework',), candidate='Yes', basket='2603 (ASSET-1)')
        sib_multi = self._story_issue('P-5', teams=('Framework', 'Payments'), candidate='No')
        sib_ext = self._story_issue('P-6', teams=(), candidate='No')
        sib_ext['fields']['customfield_10101'] = [{'value': 'team-NonListedTeam'}]
        sib_task = self._story_issue('P-7', teams=('Framework',), kind='Task')
        change_obj = self._change_issue('CHG-1', ['P-1', 'P-2', 'P-3', 'P-4', 'P-5', 'P-6', 'P-7'])
        all_issues = {'CHG-1': change_obj, 'P-2': sib_noncand, 'P-3': sib_other_team, 'P-4': sib_basketed,
                      'P-5': sib_multi, 'P-6': sib_ext, 'P-7': sib_task}
        client = FakeJira([seed])
        with ExitStack() as stack:
            stack.enter_context(patch.object(routes, 'basket_value', lambda *a, **k: LABEL))
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: ({**MAPPING, 'Parent': jira_client.PARENT_LINKS}, {})))
            stack.enter_context(patch.object(jira_client, 'bulk_issues', lambda c, keys, fields, fresh=False: {k: all_issues[k] for k in keys if k in all_issues}))
            stack.enter_context(patch.object(pi_plan, 'fetch_dependencies', lambda *a, **k: ([], ReadWarnings())))
            stack.enter_context(patch.object(pi_plan, 'fetch_change_fields', lambda *a, **k: ReadWarnings()))
            result = pi_plan.load(session(client), {'team': 'Framework', 'basket': '2604'}, server.connection, server.validate)
        by_key = {r['Issue Key']: r for r in result['stories']}
        self.assertEqual(sorted(by_key), ['P-1', 'P-2', 'P-3', 'P-4', 'P-5', 'P-6'])
        self.assertTrue(by_key['P-2']['Change Sibling'])
        self.assertEqual([by_key[k]['Candidate'] for k in ('P-2', 'P-4', 'P-6')], ['No', 'Yes', 'No'])
        self.assertTrue(by_key['P-2']['Not Candidate'])
        self.assertEqual(by_key['P-2']['Old Dev Stage'], '2603-02')
        self.assertTrue(by_key['P-3']['Other Team'])
        self.assertEqual(by_key['P-3']['Team'], 'Payments')
        self.assertEqual(by_key['P-4']['Basket'], '2603')
        self.assertEqual(by_key['P-4']['Old Dev Stage'], '')
        self.assertFalse(by_key['P-5']['Other Team'])
        self.assertTrue(by_key['P-6']['Other Team'])
        self.assertEqual(by_key['P-6']['External Team Label'], 'team-NonListedTeam')

    def test_load_enriches_dependencies_with_other_team_and_old_stage(self):
        client = FakeJira([issue('P-1')])
        deps = [
            {'Issue Key': 'D-1', 'Issue Type': 'Story', 'Team': 'Payments', 'Basket': '', 'Dev Stage': '2603-05'},
            {'Issue Key': 'D-2', 'Issue Type': 'Story', 'Team': 'Framework', 'Basket': '2603', 'Dev Stage': '2603-01'},
            {'Issue Key': 'D-3', 'Issue Type': 'Bug', 'Dependency Unavailable': True},
        ]
        with ExitStack() as stack:
            stack.enter_context(patch.object(routes, 'basket_value', lambda *a, **k: LABEL))
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
            stack.enter_context(patch.object(pi_plan, 'fetch_dependencies', lambda *a, **k: (deps, ReadWarnings())))
            stack.enter_context(patch.object(pi_plan, 'fetch_change_fields', lambda *a, **k: ReadWarnings()))
            result = pi_plan.load(session(client), {'team': 'Framework', 'basket': '2604'}, server.connection, server.validate)
        by_key = {d['Issue Key']: d for d in result['dependencies']}
        self.assertTrue(by_key['D-1']['Other Team'])
        self.assertEqual(by_key['D-1']['Old Dev Stage'], '2603-05')
        self.assertFalse(by_key['D-2']['Other Team'])
        self.assertNotIn('Old Dev Stage', by_key['D-2'])

    def test_apply_other_team_keys(self):
        other_unbasketed = self._story_issue('O-1', teams=('Payments',), candidate='No')
        other_unlisted = self._story_issue('O-2', teams=('Payments',), candidate='Yes')
        other_basketed = self._story_issue('O-3', teams=('Payments',), candidate='Yes', basket='2603 (ASSET-1)')
        client = ApplyJira([other_unbasketed, other_unlisted, other_basketed])
        with ExitStack() as stack:
            stack.enter_context(patch.object(routes, 'basket_value', lambda *a, **k: LABEL))
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
            results = pi_plan.apply(session(client),
                                    {'team': 'Framework', 'basket': '2604',
                                     'keys': ['O-1', 'O-2', 'O-3'],
                                     'manualKeys': ['O-1'],
                                     'otherTeamKeys': ['o-1', 'O-3']},
                                    server.connection)['results']
        self.assertEqual([(r['key'], r['outcome'], r['reason']) for r in results],
                         [('O-1', 'moved', ''), ('O-2', 'skipped', 'team removed'),
                          ('O-3', 'skipped', 'already in basket 2603')])
        self.assertEqual(client.puts, [('O-1', {'fields': {'customfield_10102': {'key': 'ASSET-9'}}})])
        for bad in (['O-9'], ['not a key'], 'O-1'):
            with ExitStack() as stack:
                stack.enter_context(patch.object(routes, 'basket_value', lambda *a, **k: LABEL))
                stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
                with self.assertRaises(JiraError, msg=bad) as raised:
                    pi_plan.apply(session(client),
                                  {'team': 'Framework', 'basket': '2604', 'keys': ['O-1'], 'otherTeamKeys': bad},
                                  server.connection)
            self.assertEqual(raised.exception.status, 400, bad)

    def test_load_change_rejects_invalid_missing_and_non_parent(self):
        client = FakeJira()
        for bad in ('', 'bad key', 'CHG-۱'):
            with self.assertRaises(JiraError) as raised:
                self._run_load_change(client, key=bad)
            self.assertEqual(raised.exception.status, 400, bad)
        with self.assertRaises(JiraError) as raised:
            self._run_load_change(client, key='CHG-404', change_map={})
        self.assertEqual(raised.exception.code, 'MOVER_NOT_FOUND')
        with self.assertRaises(JiraError) as raised:
            self._run_load_change(client, key='STORY-1', change_map={'STORY-1': self._change_issue('STORY-1', [], kind='Story')})
        self.assertEqual(raised.exception.code, 'MOVER_NOT_A_PARENT')

    def test_load_with_manual_changes_merges_deduplicates_and_warns_on_missing(self):
        cand_same = issue('P-1')
        cand_same['fields']['customfield_10117'] = {'value': 'Yes'}
        manual_new = self._story_issue('M-1', candidate='No')
        client = FakeJira([cand_same])
        change_obj = self._change_issue('CHG-1', ['P-1', 'M-1'])

        def fake_request(path, *args, **kwargs):
            if path.startswith('/issue/CHG-1?'):
                return change_obj
            raise JiraError('missing', code='JIRA_NOT_FOUND', status=404, upstream=404)
        client.request = fake_request
        with ExitStack() as stack:
            stack.enter_context(patch.object(routes, 'basket_value', lambda *a, **k: LABEL))
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
            stack.enter_context(patch.object(jira_client, 'bulk_issues', lambda c, keys, fields, fresh=False: {'P-1': cand_same, 'M-1': manual_new}))
            stack.enter_context(patch.object(pi_plan, 'fetch_dependencies', lambda *a, **k: ([], ReadWarnings())))
            stack.enter_context(patch.object(pi_plan, 'fetch_change_fields', lambda *a, **k: ReadWarnings()))
            result = pi_plan.load(session(client), {'team': 'Framework', 'basket': '2604', 'manualChanges': ['chg-1', 'CHG-1', 'CHG-404']},
                                  server.connection, server.validate)
        self.assertEqual([r['Issue Key'] for r in result['stories']], ['P-1', 'M-1'])
        self.assertEqual(result['manualChanges'][0]['key'], 'CHG-1')
        self.assertEqual(result['manualChanges'][0]['added'], 1)
        self.assertTrue(any('Manual Change CHG-404:' in w for w in result['warnings']), result['warnings'])

    def test_apply_manual_keys_allows_non_candidate_while_protecting_normal_candidates(self):
        non_cand_manual = self._story_issue('M-1', candidate='No')
        non_cand_normal = self._story_issue('P-1', candidate='No')
        client = ApplyJira([non_cand_manual, non_cand_normal])
        with ExitStack() as stack:
            stack.enter_context(patch.object(routes, 'basket_value', lambda *a, **k: LABEL))
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
            results = pi_plan.apply(session(client),
                                    {'team': 'Framework', 'basket': '2604', 'keys': ['M-1', 'P-1'], 'manualKeys': ['m-1']},
                                    server.connection)['results']
        self.assertEqual([(r['key'], r['outcome'], r['reason']) for r in results],
                         [('M-1', 'moved', ''), ('P-1', 'skipped', 'no longer a candidate')])
        # Only Basket is written; Candidate is untouched.
        self.assertEqual(client.puts, [('M-1', {'fields': {'customfield_10102': {'key': 'ASSET-9'}}})])

    def test_apply_manual_keys_still_skips_basketed_and_team_removed(self):
        basketed = self._story_issue('M-1', candidate='No', basket='2603 (ASSET-1)')
        other_team = self._story_issue('M-2', candidate='No', teams=('Payments',))
        client = ApplyJira([basketed, other_team])
        with ExitStack() as stack:
            stack.enter_context(patch.object(routes, 'basket_value', lambda *a, **k: LABEL))
            stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
            results = pi_plan.apply(session(client),
                                    {'team': 'Framework', 'basket': '2604', 'keys': ['M-1', 'M-2'], 'manualKeys': ['M-1', 'M-2']},
                                    server.connection)['results']
        self.assertEqual([(r['key'], r['outcome'], r['reason']) for r in results],
                         [('M-1', 'skipped', 'already in basket 2603'), ('M-2', 'skipped', 'team removed')])
        self.assertEqual(client.puts, [])

    def test_apply_rejects_unknown_or_invalid_manual_keys(self):
        for bad in (['M-9'], ['not a key'], 'M-1', [42]):
            client = ApplyJira([self._story_issue('M-1', candidate='No')])
            with ExitStack() as stack:
                stack.enter_context(patch.object(routes, 'basket_value', lambda *a, **k: LABEL))
                stack.enter_context(patch.object(routes, 'read_config', lambda *a: (dict(MAPPING), {})))
                with self.assertRaises(JiraError, msg=bad) as raised:
                    pi_plan.apply(session(client),
                                  {'team': 'Framework', 'basket': '2604', 'keys': ['M-1'], 'manualKeys': bad},
                                  server.connection)
            self.assertEqual(raised.exception.status, 400, bad)
            self.assertEqual(client.requests, [], bad)

    def test_change_route_requires_view_permission(self):
        self.assertEqual(access_control.route_requirement('POST', '/api/jira/pi-plan/change'), ('view', None))


if __name__ == '__main__':
    unittest.main()
