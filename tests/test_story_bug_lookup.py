import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import story_bug_lookup as lookup
import access_control
import edition
from jira_client import JiraError


def issue(key, fields):
    return {'key': key, 'fields': fields}


class StoryBugLookupTests(unittest.TestCase):
    def test_confirm_type_from_freshly_fetched_bug_and_unknowns(self):
        story = issue('ABC-1', {'issuetype': {'name': 'Story'}, 'status': {'name': 'Reopen'}, 'issuelinks': [
            {'type': {'outward': 'relates to'}, 'outwardIssue': {'key': 'BUG-1'}},
            {'type': {'outward': 'blocks'}, 'outwardIssue': {'key': 'ABC-2'}}]})
        bug = issue('BUG-1', {'issuetype': {'name': 'Bug'}, 'status': {'name': 'Ready to Test'},
                              'priority': {'name': 'Urgent'}, 'customfield_2': 'Critical'})
        calls = []

        def bulk(client, keys, fields):
            calls.append((keys, fields))
            return {'ABC-1': story} if keys == ['ABC-1'] else {'BUG-1': bug, 'ABC-2': issue('ABC-2', {
                'issuetype': {'name': 'Story'}})}

        with patch.object(lookup, '_read', bulk), patch.object(
                lookup, 'find_field', return_value={'id': 'customfield_2'}):
            result = lookup.handle(object(), {'fields': []}, {'keys': ['ABC-1', 'ABC-1']})
        self.assertEqual(result['stories'][0]['bugs'], [
            {'key': 'BUG-1', 'severity': 'Critical', 'priority': 'Urgent',
             'status': 'Ready to Test', 'relations': ['relates to']}])
        self.assertEqual(len(calls), 2)

    def test_missing_and_ambiguous_severity_and_priority_unknown(self):
        story = issue('ABC-1', {'issuetype': {'name': 'Story'}, 'status': {'name': 'Reopen'}, 'issuelinks': [
            {'inwardIssue': {'key': 'BUG-1'}}]})
        bug = issue('BUG-1', {'issuetype': {'name': 'Bug'}})
        with patch.object(lookup, 'find_field', return_value=None), patch.object(
                lookup, '_read', side_effect=[{'ABC-1': story}, {'BUG-1': bug}]):
            result = lookup.handle(object(), {'fields': []}, {'keys': ['ABC-1']})
        self.assertEqual(result['stories'][0]['bugs'], [
            {'key': 'BUG-1', 'severity': None, 'priority': None, 'status': None, 'relations': []}])

    def test_multi_value_severity_is_unknown_and_lowercase_key_canonicalized(self):
        story = issue('ABC-1', {'issuetype': {'name': 'Story'}, 'issuelinks': [
            {'outwardIssue': {'key': 'BUG-1'}}]})
        bug = issue('BUG-1', {'issuetype': {'name': 'Bug'}, 'customfield_2': ['Critical', 'Blocker']})
        with patch.object(lookup, 'find_field', return_value={'id': 'customfield_2'}), patch.object(
                lookup, '_read', side_effect=[{'ABC-1': story}, {'BUG-1': bug}]) as bulk:
            result = lookup.handle(object(), {'fields': []}, {'keys': ['abc-1', 'ABC-1']})
        self.assertEqual(bulk.call_args_list[0].args[1], ['ABC-1'])
        self.assertEqual(result['stories'][0]['bugs'][0]['severity'], None)

    def test_malformed_severity_and_priority_are_unknown_without_store_writes(self):
        class Store:
            def __init__(self):
                self.writes = 0
            def put(self, *args, **kwargs):
                self.writes += 1
            def upsert(self, *args, **kwargs):
                self.writes += 1

        class RawClient:
            def __init__(self):
                self.issue_store = Store()
            def search_all(self, jql, fields, validate=False):
                if 'ABC-1' in jql:
                    return [issue('ABC-1', {'issuetype': {'name': 'Story'}, 'status': {'name': 'Reopen'},
                                             'issuelinks': [{'outwardIssue': {'key': 'BUG-1'}}]})]
                return [issue('BUG-1', {'issuetype': {'name': 'Bug'}, 'customfield_2': 123,
                                        'priority': {'name': 9}})]

        client = RawClient()
        with patch.object(lookup, 'find_field', return_value={'id': 'customfield_2'}):
            result = lookup.handle(client, {'fields': []}, {'keys': ['ABC-1']})
        self.assertEqual(result['stories'][0]['bugs'], [
            {'key': 'BUG-1', 'severity': None, 'priority': None, 'status': None, 'relations': []}])
        self.assertEqual(client.issue_store.writes, 0)

    def test_relations_preserve_multiple_wordings_and_status_normalization(self):
        story = issue('ABC-1', {'issuetype': {'name': 'Story'}, 'status': {'name': 'Reopen'}, 'issuelinks': [
            {'type': {'inward': 'is blocked by', 'outward': 'blocks'}, 'inwardIssue': {'key': 'BUG-1'}},
            {'type': {'inward': 'Relates To', 'outward': 'Relates To'}, 'outwardIssue': {'key': 'BUG-1'}},
            {'type': {'inward': 'relates to'}, 'inwardIssue': {'key': 'BUG-999'}},
            {'type': {'inward': 'is blocked by'}, 'inwardIssue': {'key': 'BUG-998'}},
            {'type': {'outward': 'blocks'}, 'outwardIssue': {'key': 'BUG-996'}},
            {'type': {'inward': 'relates to'}, 'inwardIssue': {'key': 'STR-997', 'fields': {'issuetype': {'name': 'Story'}}}},
        ]})
        bug = issue('BUG-1', {'issuetype': {'name': 'Bug'}, 'status': {'name': '  Closed  '},
                              'priority': {'name': 'Normal'}, 'customfield_2': {'value': 'Destructive'}})
        with patch.object(lookup, 'find_field', return_value={'id': 'customfield_2'}), patch.object(
                lookup, '_read', side_effect=[{'ABC-1': story}, {'BUG-1': bug}]):
            result = lookup.handle(object(), {'fields': []}, {'keys': ['ABC-1']})
        self.assertEqual(result['stories'][0]['bugs'], [
            {'key': 'BUG-1', 'severity': 'Destructive', 'priority': 'Normal',
             'status': 'Closed', 'relations': ['is blocked by', 'relates to']}])
        self.assertEqual(result['stories'][0]['unverifiedLinks'], ['BUG-998', 'BUG-999'])

    def test_malformed_bug_status_is_none(self):
        story = issue('ABC-1', {'issuetype': {'name': 'Story'}, 'status': {'name': 'Reopen'}, 'issuelinks': [
            {'type': {'outward': 'relates to'}, 'outwardIssue': {'key': 'BUG-1'}}]})
        bug = issue('BUG-1', {'issuetype': {'name': 'Bug'}, 'status': {'name': 42},
                              'priority': {'name': 'Urgent'}, 'customfield_2': 'Blocker'})
        with patch.object(lookup, 'find_field', return_value={'id': 'customfield_2'}), patch.object(
                lookup, '_read', side_effect=[{'ABC-1': story}, {'BUG-1': bug}]):
            result = lookup.handle(object(), {'fields': []}, {'keys': ['ABC-1']})
        self.assertEqual(result['stories'][0]['bugs'][0]['status'], None)

    def test_invalid_bounds_and_missing_story(self):
        for body in ({'keys': 'ABC-1'}, {'keys': ['bad!']}, {'keys': ['ABC-%d' % i for i in range(201)]}):
            with self.subTest(body=body), self.assertRaises(JiraError):
                lookup._keys(body)
        with patch.object(lookup, 'find_field', return_value=None), patch.object(
                lookup, '_read', return_value={}):
            self.assertEqual(lookup.handle(object(), {'fields': []}, {'keys': ['ABC-1']}),
                             {'stories': [], 'unavailable': ['ABC-1']})

    def test_request_stories_filtered_by_account_visibility(self):
        session = {'info': {'username': 'person'}, 'client': object()}
        story = issue('ABC-1', {'issuetype': {'name': 'Story'}, 'status': {'name': 'Reopen'}, 'issuelinks': []})
        with patch('jira_visibility.account_visible_keys', return_value={'ABC-1'}), \
                patch.object(lookup, 'find_field', return_value=None), \
                patch.object(lookup, '_read', return_value={'ABC-1': story}) as bulk:
            result = lookup.handle(session['client'], {'fields': []},
                                   {'keys': ['ABC-1', 'SECRET-2']}, session=session)
        self.assertEqual([x['key'] for x in result['stories']], ['ABC-1'])
        self.assertEqual(bulk.call_args.args[1], ['ABC-1'])

    def test_routes_require_view_and_planning_context(self):
        handler = type('Handler', (), {'path': '/api/jira/story-bugs'})()
        session = {'info': {'username': 'person'}}
        with patch('jira_routes.current_session', return_value=session), \
                patch('jira_routes.revalidate'), \
                patch.object(access_control, 'access_for', return_value={'permissions': ['view']}):
            self.assertEqual(access_control.authorize(handler, 'POST', None), {'permissions': ['view']})
        with patch('jira_routes.current_session', return_value=session), \
                patch('jira_routes.revalidate'), \
                patch.object(access_control, 'access_for', return_value={'permissions': []}):
            with self.assertRaises(JiraError) as caught:
                access_control.authorize(handler, 'POST', None)
            self.assertEqual(caught.exception.code, 'ACCESS_DENIED')
        self.assertIn(('POST', '/api/jira/story-bugs'), edition.TEMPORARY_API)
        self.assertNotIn(('POST', '/api/jira/bugs'), edition.TEMPORARY_API)
        self.assertEqual(access_control.route_requirement('POST', '/api/jira/bugs')[0], 'refresh')


if __name__ == '__main__':
    unittest.main()
