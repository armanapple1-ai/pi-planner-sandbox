"""Tests for optional Story Description in Batch Issue Creator (app/batch_create.py)."""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import batch_create
from jira_client import Client, JiraError, allowed_create


class FakeResponse:
    def __init__(self, body, status=200):
        self.status = status
        self.headers = {}
        self._body = json.dumps(body).encode('utf-8')

    def read(self, limit=None):
        return self._body if limit is None else self._body[:limit]

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def base_meta(include_description=True):
    story_fields = {
        'summary': {'fieldId': 'summary', 'name': 'Summary', 'required': True, 'schema': {'type': 'string'}},
        'customfield_100': {'fieldId': 'customfield_100', 'name': 'Business Service', 'required': True,
                            'schema': {'type': 'array', 'custom': 'com.riadalabs.jira.plugins.insight:rlabs-customfield-default-object'}},
        'reporter': {'fieldId': 'reporter', 'name': 'Reporter', 'required': True, 'schema': {'type': 'user'}},
    }
    if include_description:
        story_fields['description'] = {'fieldId': 'description', 'name': 'Description', 'required': False, 'schema': {'type': 'string'}}
    change_fields = {
        'summary': {'fieldId': 'summary', 'name': 'Summary', 'required': True, 'schema': {'type': 'string'}},
        'customfield_1': {'fieldId': 'customfield_1', 'name': 'Customer', 'required': True,
                          'schema': {'type': 'array', 'custom': 'com.riadalabs.jira.plugins.insight:rlabs-customfield-default-object'}},
        'customfield_4': {'fieldId': 'customfield_4', 'name': 'Business Service', 'required': True,
                          'schema': {'type': 'array', 'custom': 'com.riadalabs.jira.plugins.insight:rlabs-customfield-default-object'}},
        'assignee': {'fieldId': 'assignee', 'name': 'Assignee', 'required': True, 'schema': {'type': 'user'}},
        'customfield_2': {'fieldId': 'customfield_2', 'name': 'Primary Customer', 'required': True,
                          'schema': {'type': 'option'}, 'allowedValues': [{'id': '21', 'value': 'Primary'}]},
        'customfield_3': {'fieldId': 'customfield_3', 'name': 'Change Type', 'required': True,
                          'schema': {'type': 'option'}, 'allowedValues': [{'id': '31', 'value': 'Normal'}]},
    }
    return change_fields, story_fields


def options_for(include_description=True):
    _, story_raw = base_meta(include_description=include_description)
    story_desc = batch_create.describe_screen(
        story_raw, batch_create.STORY_FIELDS + batch_create.EXTRA_STORY_FIELDS, 'Story', batch_create.EXTRA_STORY_FIELDS)
    info = {'fields': [{'id': 'customfield_10', 'name': 'Dev Time'},
                       {'id': 'customfield_11', 'name': 'Candidate'}], 'linkTypes': []}
    warnings = batch_create.extra_fields(story_desc['fields'], info)
    return {
        'change': {'fields': {}, 'problems': []},
        'story': story_desc,
        'user': {'name': 'ali', 'displayName': 'Ali'},
        'linkTypes': [],
        'warnings': warnings,
    }


class BatchCreateDescriptionTests(unittest.TestCase):
    def test_extra_fields_handles_description_on_and_off_create_screen(self):
        on_screen = options_for(include_description=True)
        self.assertEqual(on_screen['story']['fields']['Description']['kind'], 'longtext')
        self.assertFalse(on_screen['story']['fields']['Description']['after'])
        self.assertEqual(on_screen['warnings'], [])

        off_screen = options_for(include_description=False)
        self.assertEqual(off_screen['story']['fields']['Description']['id'], 'description')
        self.assertEqual(off_screen['story']['fields']['Description']['kind'], 'longtext')
        self.assertTrue(off_screen['story']['fields']['Description']['after'])
        self.assertEqual(off_screen['warnings'], [])

    def test_normalize_plan_accepts_blank_and_valid_description_and_rejects_too_long(self):
        opts = options_for(include_description=True)
        base_story = lambda desc: {
            'row': 1,
            'fields': {'Summary': 'Child', 'Description': desc, 'Business Service': {'label': 'Customer Accounts', 'key': 'ASSET-1'}},
            'links': [],
        }
        plan_blank = batch_create.normalize_plan(
            {'id': 'batch-1234', 'change': {'mode': 'existing', 'key': 'CHG-1'}, 'stories': [base_story('   ')]}, opts)
        self.assertEqual(plan_blank['stories'][0]['fields']['Description'], '')

        plan_ok = batch_create.normalize_plan(
            {'id': 'batch-1234', 'change': {'mode': 'existing', 'key': 'CHG-1'}, 'stories': [base_story('  توضیحات استوری  ')]}, opts)
        self.assertEqual(plan_ok['stories'][0]['fields']['Description'], 'توضیحات استوری')

        with self.assertRaises(JiraError) as ctx:
            batch_create.normalize_plan(
                {'id': 'batch-1234', 'change': {'mode': 'existing', 'key': 'CHG-1'}, 'stories': [base_story('x' * 32768)]}, opts)
        self.assertIn('32,767 characters or fewer', str(ctx.exception))

    def test_create_issue_and_apply_extra_write_description(self):
        class FakeClient:
            def __init__(self):
                self.calls = []

            def request(self, path, payload=None, method=None):
                self.calls.append((method or ('POST' if payload else 'GET'), path, payload))
                if path == '/issue':
                    return {'key': 'DEV-9001'}
                if path == '/issue/DEV-9001/editmeta':
                    return {'fields': {'description': {'schema': {'type': 'string'}, 'operations': ['set']}}}
                return {}

        # On create screen -> sent directly in POST /issue
        on_screen = options_for(include_description=True)['story']['fields']
        client1 = FakeClient()
        key = batch_create.create_issue(
            client1, batch_create.STORY, on_screen,
            {'Summary': 'Story 1', 'Description': 'Detailed acceptance criteria',
             'Business Service': {'key': 'ASSET-1'}, 'Reporter': {'name': 'ali'}},
            {'name': 'ali'})
        self.assertEqual(key, 'DEV-9001')
        self.assertEqual(client1.calls[0][2]['fields']['description'], 'Detailed acceptance criteria')

        # Off create screen -> written by apply_extra via PUT /issue/{key}
        off_screen = options_for(include_description=False)['story']['fields']
        client2 = FakeClient()
        story = {'key': 'DEV-9001', 'fields': {'Summary': 'Story 1', 'Description': 'Post-create description'}}
        batch_create.apply_extra(client2, story, off_screen)
        self.assertEqual(story['extra'], {'state': 'done', 'error': ''})
        self.assertEqual(client2.calls[1], ('PUT', '/issue/DEV-9001', {'fields': {'description': 'Post-create description'}}))

    def test_template_and_parse_upload_include_description_and_keep_legacy_csv_compat(self):
        self.assertEqual(batch_create.TEMPLATE_COLUMNS[:5], ['Row', 'Type', 'Summary', 'Description', 'Business Service'])
        xlsx = batch_create.template()
        parsed = batch_create.parse_upload(xlsx, 'xlsx')
        self.assertEqual(len(parsed['rows']), 4)
        self.assertIn('Description', parsed['rows'][0])

        legacy_csv = b'Row,Type,Summary,Business Service\n,Change,C1,Customer Accounts\n1,Story,S1,Customer Accounts\n'
        parsed_legacy = batch_create.parse_upload(legacy_csv, 'csv')
        self.assertEqual(parsed_legacy['rows'][1]['Summary'], 'S1')
        self.assertEqual(parsed_legacy['rows'][1]['Description'], '')

    def test_allowed_create_accepts_description_and_rejects_disallowed_fields(self):
        for project, kind in (('DEV', 'Story'), ('CHG', 'Change')):
            self.assertTrue(allowed_create({'fields': {
                'project': {'key': project},
                'issuetype': {'name': kind},
                'summary': 'Title',
                'description': 'Body',
            }}))
        for bad_field in ('status', 'resolution'):
            self.assertFalse(allowed_create({'fields': {
                'project': {'key': 'DEV'},
                'issuetype': {'name': 'Story'},
                'summary': 'Title',
                bad_field: {'name': 'Done'},
            }}))
        self.assertFalse(allowed_create({'fields': {
            'project': {'key': 'BUG'},
            'issuetype': {'name': 'Bug'},
            'summary': 'Title',
            'description': 'Body',
        }}))

    def test_real_client_allows_description_on_create_screen(self):
        on_screen = options_for(include_description=True)['story']['fields']
        client = Client('ali', 'secret')
        seen = []

        def fake_open(req, timeout=None):
            seen.append((req.get_method(), req.full_url, json.loads(req.data.decode('utf-8')) if req.data else None))
            return FakeResponse({'key': 'DEV-9001'}, status=201)

        with patch.object(client.opener, 'open', side_effect=fake_open):
            key = batch_create.create_issue(
                client, batch_create.STORY, on_screen,
                {'Summary': 'Story 1', 'Description': 'Detailed acceptance criteria',
                 'Business Service': {'key': 'ASSET-1'}, 'Reporter': {'name': 'ali'}},
                {'name': 'ali'})
        self.assertEqual(key, 'DEV-9001')
        self.assertEqual(len(seen), 1)
        method, url, body = seen[0]
        self.assertEqual(method, 'POST')
        self.assertTrue(url.endswith('/rest/api/2/issue'))
        self.assertEqual(body['fields']['description'], 'Detailed acceptance criteria')
        client.close()

    def test_real_client_allows_description_off_create_screen_via_apply_extra(self):
        off_screen = options_for(include_description=False)['story']['fields']
        client = Client('ali', 'secret')
        seen = []

        def fake_open(req, timeout=None):
            body = json.loads(req.data.decode('utf-8')) if req.data else None
            seen.append((req.get_method(), req.full_url, body))
            if req.get_method() == 'GET':
                return FakeResponse({'fields': {'description': {'schema': {'type': 'string'}, 'operations': ['set']}}})
            return FakeResponse({}, status=204)

        story = {'key': 'DEV-9001', 'fields': {'Summary': 'Story 1', 'Description': 'Post-create description'}}
        with patch.object(client.opener, 'open', side_effect=fake_open):
            batch_create.apply_extra(client, story, off_screen)
        self.assertEqual(story['extra'], {'state': 'done', 'error': ''})
        self.assertEqual(seen[0][0], 'GET')
        self.assertTrue(seen[0][1].endswith('/rest/api/2/issue/DEV-9001/editmeta'))
        self.assertEqual(seen[1][0], 'PUT')
        self.assertTrue(seen[1][1].endswith('/rest/api/2/issue/DEV-9001'))
        self.assertEqual(seen[1][2], {'fields': {'description': 'Post-create description'}})
        client.close()

    def test_real_client_rejects_disallowed_fields_on_create_and_edit(self):
        client = Client('ali', 'secret')
        with patch.object(client.opener, 'open') as mock_open:
            with self.assertRaises(JiraError) as create_ctx:
                client._request_once('/issue', {'fields': {
                    'project': {'key': 'DEV'},
                    'issuetype': {'name': 'Story'},
                    'summary': 'Title',
                    'status': {'name': 'Done'},
                }}, method='POST')
            with self.assertRaises(JiraError) as edit_ctx:
                client._request_once('/issue/DEV-9001', {'fields': {'resolution': {'name': 'Done'}}}, method='PUT')
        self.assertEqual(str(create_ctx.exception), 'Unsupported Jira operation.')
        self.assertEqual(str(edit_ctx.exception), 'Unsupported Jira operation.')
        mock_open.assert_not_called()
        client.close()


if __name__ == '__main__':
    unittest.main()
