"""Tests for white-label org configuration and clean sample catalogs."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
APP_DIR = ROOT / 'app'
sys.path.insert(0, str(APP_DIR))

import frozen_paths
import org_config


class OrgConfigTests(unittest.TestCase):
    def setUp(self):
        clean_env = {k: v for k, v in os.environ.items() if not k.startswith('PI_PLANNER_')}
        patcher = mock.patch.dict(os.environ, clean_env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_config_path_uses_frozen_paths_by_default(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('PI_PLANNER_ORG_CONFIG', None)
            self.assertEqual(org_config.config_path(), frozen_paths.data_file('org-config.json'))

    def test_frozen_mode_uses_meipass_app_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_dir = Path(tmp) / 'app'
            app_dir.mkdir()
            (app_dir / 'org-config.json').write_text(
                json.dumps({'orgName': 'Frozen Org'}),
                encoding='utf-8',
            )
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop('PI_PLANNER_ORG_CONFIG', None)
                with mock.patch.object(sys, 'frozen', True, create=True), mock.patch.object(
                    sys, '_MEIPASS', tmp, create=True
                ):
                    self.assertEqual(org_config.config_path(), app_dir / 'org-config.json')
                    self.assertEqual(org_config.get('orgName'), 'Frozen Org')

    def test_default_json_and_fresh_dict_loading(self):
        cfg = org_config.load_config()
        self.assertEqual(cfg['orgName'], 'PI Planner')
        self.assertEqual(cfg['orgShortName'], 'Northstar')
        self.assertIs(cfg['sandboxOnly'], True)
        self.assertEqual(cfg['jiraBaseUrl'], 'https://jira.example.com')
        self.assertEqual(cfg['confluenceBaseUrl'], 'https://confluence.example.com')
        self.assertEqual(cfg['teamPrefix'], 'team-')
        self.assertEqual(cfg['defaultBasket'], '2603')
        self.assertEqual(cfg['defaultBasketLabel'], '2603 (ASSET-1001)')
        self.assertEqual(cfg['secondaryBasket'], '2604')
        self.assertEqual(cfg['secondaryBasketLabel'], '2604 (ASSET-1002)')
        self.assertEqual(cfg['scheduleFile'], 'basket_schedule.json')
        self.assertEqual(cfg['defaultCustomer'], 'ACME')
        self.assertEqual(cfg['sampleBusinessService'], 'Customer Accounts')
        self.assertEqual(len(cfg['customFields']), 32)

        cfg['orgName'] = 'Mutated'
        cfg['customFields']['Basket'] = 'mutated'
        fresh = org_config.load_config()
        self.assertEqual(fresh['orgName'], 'PI Planner')
        self.assertEqual(fresh['customFields']['Basket'], 'customfield_10102')

    def test_convenience_accessors(self):
        self.assertEqual(org_config.get('orgShortName'), 'Northstar')
        self.assertEqual(org_config.get('missingKey', 'fallback'), 'fallback')
        self.assertIs(org_config.is_sandbox_only(), True)
        self.assertEqual(org_config.jira_base_url(), 'https://jira.example.com')
        self.assertEqual(org_config.confluence_base_url(), 'https://confluence.example.com')
        self.assertEqual(org_config.team_prefix(), 'team-')
        self.assertEqual(org_config.line_order(), ('Platform', 'Payments', 'Channels', 'Data'))
        self.assertEqual(
            org_config.line_colors(),
            {
                'Platform': '#0d9488',
                'Payments': '#2563eb',
                'Channels': '#059669',
                'Data': '#7c3aed',
            },
        )
        self.assertEqual(
            org_config.shared_stage_teams(),
            frozenset({'BackOffice', 'WebPortal', 'ApiGateway', 'MobileApp'}),
        )
        self.assertEqual(
            org_config.team_tech_split(),
            {'Framework': {'java': 0.7142857142857143, 'dotnet': 0.2857142857142857}},
        )
        self.assertEqual(org_config.default_basket(), '2603')
        self.assertEqual(org_config.default_basket_label(), '2603 (ASSET-1001)')
        self.assertEqual(org_config.schedule_file(), 'basket_schedule.json')
        self.assertEqual(org_config.creatable_types(), {('CHG', 'Change'), ('DEV', 'Story')})
        self.assertEqual(org_config.default_customer(), 'ACME')
        self.assertEqual(org_config.default_owners(), ('alex.morgan',))
        self.assertEqual(
            org_config.sample_users(),
            ('alex.morgan', 'jordan.lee', 'sam.taylor', 'maya.patel', 'liam.chen', 'nina.brooks'),
        )
        fields = org_config.custom_fields()
        self.assertEqual(fields['Related Teams'], 'customfield_10101')
        self.assertEqual(fields['Sprint'], 'customfield_10132')

    def test_env_overrides(self):
        env = {
            'PI_PLANNER_JIRA_URL': 'https://jira.northstar.test///',
            'PI_PLANNER_CONFLUENCE_URL': 'https://wiki.northstar.test/',
            'PI_PLANNER_SANDBOX_ONLY': '0',
            'PI_PLANNER_ORG_NAME': 'Northstar Planner',
            'PI_PLANNER_TEAM_PREFIX': 'squad-',
            'PI_PLANNER_DEFAULT_BASKET': '2701',
            'PI_PLANNER_DEFAULT_BASKET_LABEL': '2701 (ASSET-2001)',
        }
        with mock.patch.dict(os.environ, env, clear=False):
            self.assertEqual(org_config.jira_base_url(), 'https://jira.northstar.test')
            self.assertEqual(org_config.confluence_base_url(), 'https://wiki.northstar.test')
            self.assertIs(org_config.is_sandbox_only(), False)
            self.assertEqual(org_config.get('orgName'), 'Northstar Planner')
            self.assertEqual(org_config.team_prefix(), 'squad-')
            self.assertEqual(org_config.default_basket(), '2701')
            self.assertEqual(org_config.default_basket_label(), '2701 (ASSET-2001)')
            self.assertEqual(org_config.format_team_name('Framework'), 'squad-Framework')
            self.assertEqual(org_config.strip_team_prefix('SQUAD-Framework'), 'Framework')

        for truthy in ('1', 'true', 'TRUE', 'yes'):
            with mock.patch.dict(os.environ, {'PI_PLANNER_SANDBOX_ONLY': truthy}, clear=False):
                self.assertIs(org_config.is_sandbox_only(), True)
        for falsy in ('0', 'false', 'FALSE', 'no'):
            with mock.patch.dict(os.environ, {'PI_PLANNER_SANDBOX_ONLY': falsy}, clear=False):
                self.assertIs(org_config.is_sandbox_only(), False)

    def test_org_config_env_path_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            custom_path = Path(tmp) / 'custom-org.json'
            custom_path.write_text(
                json.dumps({
                    'orgName': 'Acme Custom',
                    'orgShortName': 'Acme',
                    'apiSecretToken': 'should-not-leak',
                    'secretKey': 'hidden',
                }),
                encoding='utf-8',
            )
            with mock.patch.dict(os.environ, {'PI_PLANNER_ORG_CONFIG': str(custom_path)}, clear=False):
                self.assertEqual(org_config.config_path(), custom_path)
                cfg = org_config.load_config()
                self.assertEqual(cfg['orgName'], 'Acme Custom')
                self.assertEqual(cfg['customFields']['Dev Time'], 'customfield_10104')
                pub = org_config.public_config()
                self.assertEqual(pub['orgName'], 'Acme Custom')
                self.assertNotIn('apiSecretToken', pub)
                self.assertNotIn('secretKey', pub)
                self.assertNotIn('customFields', pub)

    def test_public_config_shape_and_json_serializable(self):
        pub = org_config.public_config()
        expected_keys = {
            'orgName',
            'orgShortName',
            'sandboxOnly',
            'jiraBaseUrl',
            'confluenceBaseUrl',
            'teamPrefix',
            'lineOrder',
            'lineColors',
            'sharedStageTeams',
            'defaultBasket',
            'defaultBasketLabel',
            'secondaryBasket',
            'secondaryBasketLabel',
            'creatable',
            'defaultCustomer',
            'sampleBusinessService',
            'sampleUsers',
        }
        self.assertEqual(set(pub.keys()), expected_keys)
        roundtrip = json.loads(json.dumps(pub))
        self.assertEqual(roundtrip, pub)

    def test_format_and_strip_team_prefix(self):
        self.assertEqual(org_config.format_team_name('Framework'), 'team-Framework')
        self.assertEqual(org_config.format_team_name('team-Framework'), 'team-Framework')
        self.assertEqual(org_config.format_team_name('TEAM-Framework'), 'TEAM-Framework')
        self.assertEqual(org_config.format_team_name('  Payments  '), 'team-Payments')
        self.assertEqual(org_config.format_team_name(''), '')

        self.assertEqual(org_config.strip_team_prefix('team-Framework'), 'Framework')
        self.assertEqual(org_config.strip_team_prefix('TEAM-Framework'), 'Framework')
        self.assertEqual(org_config.strip_team_prefix('Framework'), 'Framework')
        self.assertEqual(org_config.strip_team_prefix(''), '')


class SampleCatalogsTests(unittest.TestCase):
    def test_resource_catalog(self):
        raw = (APP_DIR / 'resource_catalog.json').read_text(encoding='utf-8')
        self.assertNotIn('to' + 'san', raw.lower())
        self.assertNotIn('40' + '53', raw)
        self.assertNotIn('pr' + 'd-', raw.lower())
        catalog = json.loads(raw)
        self.assertEqual(len(catalog), 12)
        expected = [
            ('team-Framework', 'Platform', 'Dev', 'DEV-1001'),
            ('team-A-Platform', 'Platform', 'Analysis', 'DEV-1002'),
            ('team-PlatformTest', 'Platform', 'Functional Test', 'DEV-1003'),
            ('team-Payments', 'Payments', 'Dev', 'DEV-1004'),
            ('team-A-Payments', 'Payments', 'Analysis', 'DEV-1005'),
            ('team-PaymentsTest', 'Payments', 'Functional Test', 'DEV-1006'),
            ('team-WebPortal', 'Channels', 'Dev', 'DEV-1007'),
            ('team-MobileApp', 'Channels', 'Dev', 'DEV-1008'),
            ('team-ApiGateway', 'Channels', 'Dev', 'DEV-1009'),
            ('team-BackOffice', 'Channels', 'Dev', 'DEV-1010'),
            ('team-Analytics', 'Data', 'Dev', 'DEV-1011'),
            ('team-DataTest', 'Data', 'Functional Test', 'DEV-1012'),
        ]
        self.assertEqual(
            [(r['Related Teams'], r['Line'], r['Type'], r['PUT Key']) for r in catalog],
            expected,
        )
        self.assertTrue(all(str(r['Basket']) == '2603' for r in catalog))
        self.assertEqual({r['Line'] for r in catalog}, set(org_config.line_order()))

    def test_basket_schedule(self):
        raw = (APP_DIR / 'basket_schedule.json').read_text(encoding='utf-8')
        self.assertNotIn('40' + '53', raw)
        self.assertNotIn('to' + 'san', raw.lower())
        schedule = json.loads(raw)
        self.assertEqual(len(schedule), 8)
        expected_keys = {
            'startDate', 'startDay', 'endDate', 'endDay', 'deadline', 'deadlineDay',
            'workingDays', 'stage', 'stageDays', 'gregorianStart', 'gregorianEnd', 'gregorianSprintDay',
        }
        self.assertEqual([row['stage'] for row in schedule], [f'2603-0{i}' for i in range(1, 9)])
        for row in schedule:
            self.assertEqual(set(row.keys()), expected_keys)
            self.assertRegex(row['gregorianStart'], r'^\d{4}-\d{2}-\d{2}$')
            self.assertRegex(row['gregorianEnd'], r'^\d{4}-\d{2}-\d{2}$')
            self.assertRegex(row['gregorianSprintDay'], r'^\d{4}-\d{2}-\d{2}$')
            self.assertGreaterEqual(row['gregorianStart'], '2026-09-23')
            self.assertLessEqual(row['gregorianEnd'], '2027-01-05')
            self.assertLessEqual(row['gregorianSprintDay'], '2027-01-05')
        self.assertEqual(schedule[0]['gregorianStart'], '2026-09-23')
        self.assertEqual(schedule[0]['startDate'], '1405/07/01')
        self.assertEqual([row['workingDays'] for row in schedule], [8, 10, 10, 10, 9, 9, None, None])

    def test_jira_field_catalog(self):
        raw = (APP_DIR / 'jira_field_catalog.json').read_text(encoding='utf-8')
        self.assertNotIn('to' + 'san', raw.lower())
        fields = json.loads(raw)
        by_id = {f['id']: f for f in fields}
        self.assertEqual(len(by_id), len(fields))
        for std_id in (
            'summary', 'status', 'assignee', 'priority', 'labels', 'issuetype', 'issuelinks',
            'description', 'reporter', 'project', 'parent', 'created', 'updated',
            'resolution', 'resolutiondate', 'fixVersions', 'components',
        ):
            self.assertIn(std_id, by_id)
            self.assertFalse(by_id[std_id]['custom'])
            self.assertIn('type', by_id[std_id]['schema'])

        custom_fields = org_config.custom_fields()
        self.assertEqual(len(custom_fields), 32)
        for name, field_id in custom_fields.items():
            self.assertIn(field_id, by_id, f'Missing {field_id} ({name})')
            entry = by_id[field_id]
            self.assertEqual(entry['name'], name)
            self.assertIs(entry['custom'], True)
            self.assertIn('type', entry['schema'])
            self.assertIn('custom', entry['schema'])
            self.assertEqual(entry['schema']['customId'], int(field_id.split('_')[1]))

    def test_policies_and_local_example(self):
        app_policy = json.loads((APP_DIR / 'access-policy.json').read_text(encoding='utf-8'))
        self.assertEqual(app_policy, {'owners': ['alex.morgan'], 'publishForAllSignedIn': True})
        pkg_policy = json.loads((ROOT / 'packaging' / 'access-policy.json').read_text(encoding='utf-8'))
        self.assertEqual(pkg_policy, {'owners': ['alex.morgan']})
        example_raw = (APP_DIR / 'issue-story.local.example.json').read_text(encoding='utf-8')
        self.assertNotIn('to' + 'san', example_raw.lower())
        self.assertNotIn('<you>', example_raw)
        example = json.loads(example_raw)
        self.assertTrue(example['cases_dir'])


if __name__ == '__main__':
    unittest.main()
