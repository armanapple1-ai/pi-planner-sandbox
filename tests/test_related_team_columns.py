import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))

import jira_client
import server


MAPPING = {
    'Related Teams': 'cf_teams',
    'Basket': 'cf_basket',
    'Dev Stage': 'cf_stage',
    'Dev Time': 'cf_time',
    'Business Service': 'cf_service',
}


def make_issue(key, teams, basket='2603 (ASSET-1)', issue_type='Story', summary='Sample'):
    return {
        'key': key,
        'fields': {
            'issuetype': {'name': issue_type},
            'summary': summary,
            'status': {'name': 'Open'},
            'cf_teams': [{'value': t} for t in teams],
            'cf_basket': {'value': basket} if basket else None,
            'cf_stage': None,
            'cf_time': 16,
            'cf_service': [{'value': 'Core'}],
            'issuelinks': [],
        },
    }


class RelatedTeamColumnsTest(unittest.TestCase):
    def test_normalize_preserves_raw_related_teams_including_non_catalog(self):
        issue = make_issue('DEV-10', ['team-A-Platform', 'team-Framework', 'team-AutomationTest', 'team-Framework'])
        row = jira_client.normalize(issue, MAPPING, {}, server.validate, selected_team='Framework')
        self.assertEqual(row['Team'], 'Framework')
        self.assertEqual(row['Teams'], ['A-Platform', 'Framework'])
        self.assertEqual(row['Related Teams'], ['team-A-Platform', 'team-Framework', 'team-AutomationTest'])

    def test_dependency_snapshot_preserves_related_teams_without_guessing_owner(self):
        issue = make_issue('DEV-20', ['team-A-Platform', 'team-Payments', 'team-PlatformTest'])
        row = jira_client.dependency_snapshot(issue, MAPPING, {}, server.validate)
        self.assertEqual(row['Team'], '')
        self.assertEqual(row['Teams'], ['A-Platform', 'Payments', 'PlatformTest'])
        self.assertEqual(row['Related Teams'], ['team-A-Platform', 'team-Payments', 'team-PlatformTest'])
        self.assertIn('multiple allowed owners', row['Dependency Warning'])

    def test_issue_detail_snapshot_preserves_related_teams_on_bugs(self):
        issue = make_issue('BUG-5', ['team-Framework', 'team-PlatformTest'], issue_type='Bug')
        row = jira_client.issue_detail_snapshot(issue, MAPPING)
        self.assertEqual(row['Related Teams'], ['team-Framework', 'team-PlatformTest'])

    def test_server_validate_preserves_related_teams_when_present_only(self):
        with_rt = server.validate({
            'Issue Key': 'DEV-30',
            'Team': 'Framework',
            'Related Teams': [' team-A-Platform ', 'team-A-Platform', '', 'team-PlatformTest'],
        })
        self.assertEqual(with_rt['Related Teams'], ['team-A-Platform', 'team-PlatformTest'])

        without_rt = server.validate({'Issue Key': 'DEV-31', 'Team': 'Framework'})
        self.assertNotIn('Related Teams', without_rt)


if __name__ == '__main__':
    unittest.main()
