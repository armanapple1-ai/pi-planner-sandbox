"""Offline tests for team sprints (POST /api/jira/team-sprints); no live Jira."""
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import team_sprints as ts
from jira_client import JiraError, Client
from access_control import route_requirement
from team_scope import TEAMS

TEAM = TEAMS[0]
INFO = {'fields': [{'id': 'customfield_10101', 'name': 'Sprint'}, {'id': 'summary', 'name': 'Summary'}]}
SERVER = ('com.atlassian.greenhopper.service.sprint.Sprint@1a2b[id={id},rapidViewId={board},state={state},'
          'name={name},startDate={start},endDate=2026-11-20T10:00:00.000+03:30,completeDate=<null>,sequence={id},goal=Ship it, then rest]')


def issue(key, *values):
    return {'key': key, 'fields': {'customfield_10101': list(values)}}


class FakeClient:
    def __init__(self, issues, boards=None, fail=None):
        self.issues, self.boards, self.fail, self.calls = issues, boards or {}, fail or {}, []

    def search_all(self, jql, fields):
        self.calls.append(('search', jql, fields))
        return self.issues

    def request(self, path, payload=None, method=None):
        self.calls.append(('GET', path))
        for prefix, error in self.fail.items():
            if path.startswith(prefix):
                raise error
        board = int(path.split('/')[3].split('?')[0])
        if '/sprint' not in path:
            return {'id': board, 'name': f'Board {board}', 'type': 'scrum'}
        start = int(path.split('startAt=')[1].split('&')[0])
        values = self.boards.get(board, [])
        return {'values': values[start:start + 2], 'isLast': start + 2 >= len(values)}


def api_sprint(id, state, name, board=7, start='', complete=''):
    return {'id': id, 'state': state, 'name': name, 'originBoardId': board, 'startDate': start, 'completeDate': complete}


class ParseTests(unittest.TestCase):
    def test_server_string_with_commas_in_values(self):
        s = ts.normalize(SERVER.format(id=12, board=7, state='ACTIVE', name='Sprint 12, Payments', start='2026-11-08T10:00:00.000+03:30'))
        self.assertEqual((s['id'], s['boardId'], s['state'], s['name']), (12, 7, 'active', 'Sprint 12, Payments'))
        self.assertEqual(s['goal'], 'Ship it, then rest')
        self.assertEqual(s['completeDate'], '')

    def test_object_value_and_garbage(self):
        self.assertEqual(ts.normalize({'id': 3, 'boardId': 9, 'state': 'future', 'name': 'S3'})['boardId'], 9)
        self.assertIsNone(ts.normalize('not a sprint'))
        self.assertIsNone(ts.normalize({'name': 'no id'}))

    def test_order_active_future_closed(self):
        sprints = [api_sprint(1, 'closed', 'old', complete='2026-01-01'), api_sprint(2, 'future', 'later', start=''),
                   api_sprint(3, 'active', 'now', start='2026-11-01'), api_sprint(4, 'closed', 'recent', complete='2026-10-30'),
                   api_sprint(5, 'future', 'next', start='2026-11-20')]
        self.assertEqual([s['name'] for s in ts.order(ts.normalize(s) for s in sprints)], ['now', 'next', 'later', 'recent', 'old'])


class TeamSprintTests(unittest.TestCase):
    def session(self, client):
        return {'client': client, 'info': INFO}

    def test_boards_from_issues_then_full_sprint_lists(self):
        issues = [issue('A-1', SERVER.format(id=12, board=7, state='ACTIVE', name='S12', start='2026-11-01')),
                  issue('A-2', SERVER.format(id=12, board=7, state='ACTIVE', name='S12', start='2026-11-01'),
                        SERVER.format(id=11, board=7, state='CLOSED', name='S11', start='2026-10-01')),
                  issue('A-3', SERVER.format(id=40, board=9, state='FUTURE', name='Other', start='<null>'))]
        boards = {7: [api_sprint(11, 'closed', 'S11', complete='2026-10-15'), api_sprint(12, 'active', 'S12', start='2026-11-01'),
                      api_sprint(13, 'future', 'S13', start='2026-11-20')],
                  9: [api_sprint(40, 'future', 'Other', board=9)]}
        client = FakeClient(issues, boards)
        result = ts.handle(self.session(client), {'team': TEAM})
        self.assertEqual([b['id'] for b in result['boards']], [7, 9])  # most of the team's issues first
        self.assertEqual(result['boards'][0]['name'], 'Board 7')
        self.assertEqual([s['name'] for s in result['active']], ['S12'])
        self.assertEqual([s['name'] for s in result['sprints']], ['S12', 'S13', 'Other', 'S11'])
        self.assertEqual({s['name']: s['issues'] for s in result['sprints']}, {'S12': 2, 'S13': 0, 'Other': 1, 'S11': 1})
        self.assertIn('active: S12', result['message'])
        jql = client.calls[0][1]
        self.assertIn('"Related Teams" = ', jql)
        self.assertIn('Sprint is not EMPTY', jql)
        self.assertTrue(all(c[0] == 'search' or c[0] == 'GET' for c in client.calls))  # reads only

    def test_kanban_board_falls_back_to_issue_sprints(self):
        issues = [issue('A-1', SERVER.format(id=12, board=7, state='ACTIVE', name='S12', start='2026-11-01'))]
        client = FakeClient(issues, fail={'/agile/board/7/sprint': JiraError('The board does not support sprints', upstream=400)})
        result = ts.handle(self.session(client), {'team': TEAM})
        self.assertEqual([s['name'] for s in result['active']], ['S12'])
        self.assertTrue(any('Board 7' in w for w in result['warnings']))

    def test_no_agile_api_stops_asking_and_warns_once(self):
        issues = [issue('A-1', SERVER.format(id=12, board=7, state='ACTIVE', name='S12', start='x')),
                  issue('A-2', SERVER.format(id=40, board=9, state='FUTURE', name='F', start='<null>'))]
        client = FakeClient(issues, fail={'/agile/': JiraError('Not found', upstream=404)})
        result = ts.handle(self.session(client), {'team': TEAM})
        self.assertEqual(len([c for c in client.calls if c[0] == 'GET']), 1)
        self.assertEqual(len(result['sprints']), 2)
        self.assertEqual(len(result['warnings']), 1)

    def test_auth_error_is_not_swallowed(self):
        issues = [issue('A-1', SERVER.format(id=12, board=7, state='ACTIVE', name='S12', start='x'))]
        client = FakeClient(issues, fail={'/agile/': JiraError('Sign in', code='JIRA_AUTH_REQUIRED')})
        with self.assertRaises(JiraError):
            ts.handle(self.session(client), {'team': TEAM})

    def test_input_checks(self):
        client = FakeClient([])
        with self.assertRaisesRegex(JiraError, 'configured team'):
            ts.handle(self.session(client), {'team': 'nobody'})
        with self.assertRaisesRegex(JiraError, 'days'):
            ts.handle(self.session(client), {'team': TEAM, 'days': '30) OR (1=1'})
        with self.assertRaisesRegex(JiraError, 'Sprint field'):
            ts.handle({'client': client, 'info': {'fields': []}}, {'team': TEAM})
        self.assertEqual(ts.handle(self.session(client), {'team': TEAM})['sprints'], [])

    def test_route_needs_view_only(self):
        self.assertEqual(route_requirement('POST', '/api/jira/team-sprints'), ('view', None))


class ClientAllowlistTests(unittest.TestCase):
    def test_agile_reads_go_to_agile_api_and_writes_are_refused(self):
        client = Client('someone', 'secret')
        response = MagicMock(status=200)
        response.read.return_value = b'{"values": [], "isLast": true}'
        client.opener = MagicMock()
        client.opener.open.return_value.__enter__.return_value = response
        client._request_once('/agile/board/7/sprint?startAt=0&maxResults=50')
        self.assertTrue(client.opener.open.call_args.args[0].full_url.endswith('/rest/agile/1.0/board/7/sprint?startAt=0&maxResults=50'))
        client._request_once('/agile/board/7')
        self.assertTrue(client.opener.open.call_args.args[0].full_url.endswith('/rest/agile/1.0/board/7'))
        for path, payload, method in [('/agile/board/7/sprint?startAt=0&maxResults=50', {'x': 1}, 'POST'),
                                      ('/agile/sprint/12', None, 'GET'), ('/agile/board/7/issue', None, 'GET'),
                                      ('/agile/board/7', None, 'DELETE')]:
            with self.assertRaisesRegex(JiraError, 'Unsupported'):
                client._request_once(path, payload, method)


if __name__ == '__main__':
    unittest.main()
