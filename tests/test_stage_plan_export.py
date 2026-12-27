"""tools/stage-plan-export/export_stage_plan_input.py against a fake Jira on this computer: link directions, the
dependency chain outside the basket, parent ranks, team capacity, and what the file must not contain."""
import base64
import importlib.util
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'tools' / 'stage-plan-export' / 'export_stage_plan_input.py'
spec = importlib.util.spec_from_file_location('stage_plan_export', SCRIPT)
X = importlib.util.module_from_spec(spec)
spec.loader.exec_module(X)

SECRET = 'SECRET SUMMARY TEXT'
DEPENDS = {'id': '10200', 'name': 'Dependency', 'outward': 'depends on', 'inward': 'is depended on by'}
BLOCKS = {'id': '10000', 'name': 'Blocks', 'outward': 'blocks', 'inward': 'is blocked by'}
RELATES = {'id': '10003', 'name': 'Relates', 'outward': 'relates to', 'inward': 'relates to'}
PARENT = {'id': '10600', 'name': 'Parent-Child', 'outward': 'child', 'inward': 'parent'}
FIELD_LIST = [{'id': i, 'name': n} for i, n in [
    ('summary', 'Summary'), ('customfield_10101', 'Related Teams'), ('customfield_10102', 'Basket'), ('customfield_10104', 'Dev Time'),
    ('customfield_10111', 'Test Time'), ('customfield_99999', 'Analysis Time'), ('customfield_10109', 'UI UX Time'),
    ('customfield_10108', 'UI/UX Requirement'), ('customfield_10110', 'Analysis Level'), ('customfield_10191', 'BacklogRank'),
    ('customfield_10121', 'TSRCapacity'), ('customfield_10105', 'Dev Stage'), ('customfield_10106', 'Analysis Stage'),
    ('customfield_10107', 'Test Stage'), ('customfield_10120', 'UX Stage')]]


def linked(key, kind=None):
    # Jira embeds a few of the linked issue's fields, the summary among them.
    return {'key': key, 'fields': {'summary': SECRET, 'status': {'name': 'Open'}, 'issuetype': {'name': kind or 'Story'}}}


def story(key, basket='2603 (ASSET-1001)', links=(), **extra):
    fields = {'summary': SECRET, 'issuetype': {'name': 'Story'}, 'status': {'name': 'Open', 'statusCategory': {'key': 'new'}},
              'labels': ['java', 'confidential-label'], 'issuelinks': list(links),
              'customfield_10101': [{'name': 'team-WebPortal'}, {'name': 'team-A-Platform'}], 'customfield_10102': [{'label': basket}],
              'customfield_10104': 16.0, 'customfield_10111': 4.5, 'customfield_99999': 8.0, 'customfield_10109': None,
              'customfield_10108': {'value': 'No Need'}, 'customfield_10110': {'value': 'Use Case'},
              'customfield_10105': '2603-03', 'customfield_10106': '2603-02', 'customfield_10107': '2603-04', 'customfield_10120': '2603-02'}
    fields.update(extra)
    return {'key': key, 'fields': fields}


ISSUES = {
    # S-1 depends on S-2 (S-2 comes first); X-9 in another basket blocks S-1; its parent is CH-1.
    'S-1': story('S-1', links=[{'type': DEPENDS, 'outwardIssue': linked('S-2')}, {'type': BLOCKS, 'inwardIssue': linked('X-9')},
                               {'type': PARENT, 'inwardIssue': linked('CH-1', 'Change')}]),
    'S-2': story('S-2', links=[{'type': DEPENDS, 'inwardIssue': linked('S-1')}, {'type': RELATES, 'outwardIssue': linked('R-7')}],
                 customfield_10104=None, customfield_10110=None),
    'X-9': story('X-9', basket='2602 (ASSET-1)', links=[{'type': BLOCKS, 'outwardIssue': linked('S-1')}, {'type': DEPENDS, 'outwardIssue': linked('B-1', 'Bug')}]),
    'B-1': {'key': 'B-1', 'fields': {'summary': SECRET, 'issuetype': {'name': 'Bug'}, 'status': {'name': 'Open'}}},
    'CH-1': {'key': 'CH-1', 'fields': {'summary': SECRET, 'issuetype': {'name': 'Change'}, 'customfield_10191': 3.0}},
    'T-1': {'key': 'T-1', 'fields': {'summary': SECRET, 'customfield_10101': [{'name': 'team-WebPortal'}], 'customfield_10121': 240.0,
                                     'customfield_10102': [{'label': '2603 (ASSET-1001)'}]}},
}


class FakeJira(BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *args):
        pass

    def reply(self, status, body):
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        FakeJira.calls.append(('GET', self.path, self.headers.get('Authorization'), None))
        if self.headers.get('Authorization') == 'Basic ' + base64.b64encode(b'u:wrong').decode():
            return self.reply(401, {'errorMessages': ['Unauthorized']})
        if self.path == '/rest/api/2/field':
            return self.reply(200, FIELD_LIST)
        self.reply(404, {})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        FakeJira.calls.append(('POST', self.path, self.headers.get('Authorization'), body))
        if self.path != '/rest/api/2/search':
            return self.reply(404, {})
        jql = body['jql']
        if jql.startswith('issuetype = Story AND Basket'):
            found = [ISSUES['S-1'], ISSUES['S-2']]
        elif jql.startswith('issuetype = Team'):
            found = [ISSUES['T-1']]
        elif jql.startswith('key in ('):
            found = [ISSUES[k] for k in jql[8:-1].split(',') if k in ISSUES]
        else:
            return self.reply(400, {'errorMessages': ['unexpected JQL ' + jql]})
        # Only the requested fields come back, as in Jira; paging by startAt and maxResults.
        page = [{'key': i['key'], 'fields': {k: v for k, v in i['fields'].items() if k in body['fields']}}
                for i in found[body['startAt']:body['startAt'] + body['maxResults']]]
        self.reply(200, {'issues': page, 'total': len(found), 'startAt': body['startAt'], 'maxResults': body['maxResults']})


class StagePlanExportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), FakeJira)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.base = f'http://127.0.0.1:{cls.server.server_address[1]}'

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        FakeJira.calls.clear()
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.out = Path(self.temp.name) / 'out.json'

    def run_main(self, *args, env=None):
        with patch.dict(os.environ, env or {}, clear=False), patch.object(X.Jira, '__init__', self.plain_init), patch('builtins.print'):
            return X.main(['--base-url', self.base, '--out', str(self.out), *args])

    @staticmethod
    def plain_init(jira, base_url, authorization, ca_file=None):
        # The fake Jira speaks plain HTTP; everything else is the script's own client.
        import urllib.request
        jira.base, jira.authorization, jira.requests = base_url.rstrip('/') + '/rest/api/2', authorization, 0
        jira.opener = urllib.request.build_opener(X.NoRedirect())

    def test_links_parents_teams_and_the_chain_outside_the_basket(self):
        self.assertEqual(self.run_main('--user', 'u', env={'JIRA_PASSWORD': 'pw', 'JIRA_TOKEN': ''}), 0)
        data = json.loads(self.out.read_text(encoding='utf-8'))
        by = {s['key']: s for s in data['stories']}
        self.assertEqual(data['format'], 'pi-planner-stage-plan-input/1')
        self.assertEqual([(k, by[k]['inBasket']) for k in ('S-1', 'S-2', 'X-9')], [('S-1', True), ('S-2', True), ('X-9', False)])
        self.assertEqual(sorted((l['key'], l['relation']) for l in by['S-1']['links']), [('S-2', 'predecessor'), ('X-9', 'predecessor')])
        self.assertEqual(sorted((l['key'], l['relation']) for l in by['S-2']['links']), [('R-7', 'relates'), ('S-1', 'successor')])
        self.assertEqual(sorted((l['key'], l['relation']) for l in by['X-9']['links']), [('B-1', 'predecessor'), ('S-1', 'successor')])
        self.assertNotIn('R-7', by, 'a "relates" link is not followed')
        self.assertEqual(data['notStories'], [{'key': 'B-1', 'issueType': 'Bug'}], 'a linked Bug is named, not exported as a story')
        self.assertEqual(by['S-1']['parent'], 'CH-1')
        self.assertEqual(data['parents'], [{'key': 'CH-1', 'issueType': 'Change', 'backlogRank': 3}])
        self.assertEqual(data['teams'], [{'key': 'T-1', 'relatedTeams': ['team-WebPortal'], 'tsrCapacity': 240, 'basket': '2603 (ASSET-1001)'}])
        s1 = by['S-1']
        self.assertEqual([s1['relatedTeams'], s1['basket'], s1['labels']], [['team-WebPortal', 'team-A-Platform'], '2603 (ASSET-1001)', ['java']])
        self.assertEqual([s1['devTime'], s1['testTime'], s1['analysisTime'], s1['uxTime'], s1['uxRequirement'], s1['analysisLevel']], [16, 4.5, 8, None, 'No Need', 'Use Case'])
        self.assertEqual([by['S-2']['devTime'], by['S-2']['analysisLevel']], [None, None], 'blank stays blank, not zero')
        self.assertEqual(data['fieldIds']['Analysis Time'], 'customfield_99999', 'a field Jira moved is found by name')
        types = {t['name']: t['plannerReadsAs'] for t in data['linkTypes']}
        self.assertEqual(types, {'Dependency': 'predecessor', 'Blocks': 'successor', 'Relates': 'relates', 'Parent-Child': 'parent-child'})

    def test_the_file_holds_no_summary_no_stage_and_no_credentials(self):
        self.assertEqual(self.run_main('--user', 'u', env={'JIRA_PASSWORD': 'pw', 'JIRA_TOKEN': ''}), 0)
        text = self.out.read_text(encoding='utf-8')
        for forbidden in (SECRET, 'summary', 'confidential-label', '2603-03', '2603-02', '2603-04', 'devStage', 'analysisStage',
                          'testStage', 'uxStage', 'customfield_10105', 'pw', 'Basic'):
            self.assertNotIn(forbidden, text, forbidden)
        self.assertIs(json.loads(text)['includesStages'], False)
        asked = {f for method, path, auth, body in FakeJira.calls if body for f in body['fields']}
        self.assertNotIn('summary', asked, 'summaries are never even requested')
        self.assertFalse(asked & {'customfield_10105', 'customfield_10106', 'customfield_10107', 'customfield_10120'}, 'nor stages')

    def test_only_reads(self):
        self.assertEqual(self.run_main('--user', 'u', env={'JIRA_PASSWORD': 'pw', 'JIRA_TOKEN': ''}), 0)
        self.assertEqual({(m, p) for m, p, a, b in FakeJira.calls}, {('GET', '/rest/api/2/field'), ('POST', '/rest/api/2/search')})
        self.assertEqual({a for m, p, a, b in FakeJira.calls}, {'Basic ' + base64.b64encode(b'u:pw').decode()})
        key_searches = [b for m, p, a, b in FakeJira.calls if b and b['jql'].startswith('key in')]
        self.assertTrue(key_searches and all(b['validateQuery'] is False for b in key_searches), 'a missing linked key does not fail the export')

    def test_stages_only_when_asked_and_a_token_signs_in(self):
        self.assertEqual(self.run_main('--include-stages', env={'JIRA_TOKEN': 'tok'}), 0)
        s1 = next(s for s in json.loads(self.out.read_text(encoding='utf-8'))['stories'] if s['key'] == 'S-1')
        self.assertEqual([s1['devStage'], s1['analysisStage'], s1['testStage'], s1['uxStage']], ['2603-03', '2603-02', '2603-04', '2603-02'])
        self.assertEqual({a for m, p, a, b in FakeJira.calls}, {'Bearer tok'})

    def test_a_refused_sign_in_is_reported_and_writes_nothing(self):
        with patch('sys.stderr') as err:
            self.assertEqual(self.run_main('--user', 'u', env={'JIRA_PASSWORD': 'wrong', 'JIRA_TOKEN': ''}), 1)
        self.assertIn('401', ''.join(str(c.args[0]) for c in err.write.call_args_list))
        self.assertFalse(self.out.exists())


if __name__ == '__main__':
    unittest.main()
