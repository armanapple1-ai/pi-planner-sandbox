"""Bugs of the selected team in a chosen Jira sprint: active by default, or one of its previous sprints."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import sprint_bugs
from jira_client import JiraError
from team_scope import TEAMS, TEAM_NAMES

SPRINT = 'customfield_10020'
SEVERITY = 'customfield_10190'
INFO = {'username': 'Reader', 'fields': [{'id': SPRINT, 'name': 'Sprint'}, {'id': SEVERITY, 'name': 'Severity'}]}


def sprint(sid, state, issues=3, name=None, board=836, done=''):
    return {'id': sid, 'name': name or f'Payments-{sid}', 'state': state, 'boardId': board, 'startDate': '2026-11-02T20:10:28.215+03:30',
            'endDate': '2026-11-15T20:10:00.000+03:30', 'completeDate': done, 'goal': '', 'issues': issues}


TEAM_SPRINTS = {'boards': [{'id': 836, 'name': 'Payments'}], 'warnings': [],
                'sprints': [sprint(13504, 'active'), sprint(13600, 'future'),
                            *[sprint(13400 - i, 'closed', done=f'2026-10-{30 - i:02d}') for i in range(14)],
                            sprint(13000, 'closed', issues=0, name='Other team sprint')]}


def issue(key, status='Open', category='new', sprints=None):
    return {'key': key, 'fields': {
        'summary': f'{key} summary', 'status': {'name': status, 'statusCategory': {'key': category}},
        'priority': {'name': 'High'}, 'assignee': {'displayName': 'Sara'}, 'created': '2026-11-03T09:00:00.000+0330',
        SPRINT: sprints if sprints is not None else [{'id': 13504, 'name': 'Payments-2603-04', 'state': 'active'},
                                                     {'id': 13399, 'name': 'Payments-2603-03', 'state': 'closed'}],
        SEVERITY: {'value': 'Major'}}}


class FakeClient:
    def __init__(self, issues, total=None):
        self.issues, self.total, self.calls = issues, total, []

    def request(self, path, payload=None, method=None):
        self.calls.append((path, payload))
        return {'startAt': 0, 'maxResults': payload['maxResults'], 'total': len(self.issues) if self.total is None else self.total,
                'issues': self.issues}


class SprintBugTests(unittest.TestCase):
    def setUp(self):
        sprint_bugs.SPRINTS.clear(); self.addCleanup(sprint_bugs.SPRINTS.clear)
        self.found = patch.object(sprint_bugs, 'team_sprints', return_value=TEAM_SPRINTS)
        self.team_sprints = self.found.start(); self.addCleanup(self.found.stop)

    def run_for(self, client, **body):
        return sprint_bugs.handle({'client': client, 'info': INFO}, {'team': TEAMS[0], **body})

    def test_sprint_list_is_active_then_previous_with_team_work(self):
        result = self.run_for(FakeClient([]))
        listed = result['sprints']
        self.assertEqual(listed[0]['id'], 13504); self.assertEqual(listed[0]['state'], 'active')
        self.assertNotIn(13600, [s['id'] for s in listed])          # future sprints are not offered
        self.assertNotIn(13000, [s['id'] for s in listed])          # a sprint without the team's issues is not offered
        previous = [s['id'] for s in listed if s['state'] == 'closed']
        self.assertEqual(previous, [13400 - i for i in range(sprint_bugs.MAX_PREVIOUS)])  # newest first, capped
        self.assertEqual(listed[0]['boardName'], 'Payments')

    def test_active_sprint_bugs_by_default(self):
        client = FakeClient([issue('B-2'), issue('B-1', status='Done', category='done')])
        result = self.run_for(client)
        self.assertEqual((result['sprint'], result['sprintIds']), ('active', [13504]))
        self.assertEqual([b['key'] for b in result['bugs']], ['B-2', 'B-1'])
        self.assertEqual(result['bugs'][0]['sprints'], ['Payments-2603-04'])   # only the chosen sprint is named
        self.assertEqual(result['bugs'][0]['severity'], 'Major')
        payload = client.calls[0][1]
        self.assertIn(f'"Related Teams" = "{TEAM_NAMES[TEAMS[0]]}"', payload['jql'])
        self.assertIn('issuetype = Bug AND sprint in (13504)', payload['jql'])
        self.assertNotIn('openSprints', payload['jql'])
        self.assertNotIn('status', payload['jql'].split('ORDER BY')[0].lower())

    def test_previous_sprint_by_id(self):
        client = FakeClient([issue('B-9')])
        result = self.run_for(client, sprint='13399')
        self.assertEqual((result['sprint'], result['sprintIds']), (13399, [13399]))
        self.assertIn('sprint in (13399)', client.calls[0][1]['jql'])
        self.assertEqual(result['bugs'][0]['sprints'], ['Payments-2603-03'])

    def test_unlisted_sprint_is_refused(self):
        for wanted in ('13000', 13600, 'x) OR project = HR', -1):
            with self.assertRaises(JiraError):
                self.run_for(FakeClient([]), sprint=wanted)

    def test_sprint_list_is_reused_until_refresh(self):
        self.run_for(FakeClient([])); self.run_for(FakeClient([]), sprint='13399')
        self.assertEqual(self.team_sprints.call_count, 1)
        self.run_for(FakeClient([]), refresh=True)
        self.assertEqual(self.team_sprints.call_count, 2)

    def test_no_active_sprint(self):
        self.team_sprints.return_value = {**TEAM_SPRINTS, 'sprints': [s for s in TEAM_SPRINTS['sprints'] if s['state'] != 'active']}
        client = FakeClient([])
        result = self.run_for(client)
        self.assertEqual((result['bugs'], result['sprintIds']), ([], []))
        self.assertIn('no active Jira sprint', result['message'])
        self.assertEqual(client.calls, [])

    def test_more_bugs_than_listed_and_unknown_team(self):
        result = self.run_for(FakeClient([issue('B-1')], total=812))
        self.assertEqual((result['total'], result['truncated']), (812, True))
        with self.assertRaises(JiraError):
            sprint_bugs.handle({'client': FakeClient([]), 'info': INFO}, {'team': 'Nobody'})

    def test_route_needs_view_only(self):
        from access_control import route_requirement
        self.assertEqual(route_requirement('POST', '/api/jira/sprint-bugs'), ('view', None))


if __name__ == '__main__':
    unittest.main()
