"""Calculator edition and permission boundaries; no Jira calls or live database."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import edition
from access_control import route_requirement


class TemporaryCapacityTests(unittest.TestCase):
    def test_calculator_is_full_only_and_keeps_view_and_publish_boundaries(self):
        # The temporary sidebar hides Capacity calculator and a direct ?view= link falls back to Planning,
        # so its API is refused too. The full version keeps View / Publish.
        for action, permission in [('load', 'view'), ('review', 'publish'), ('apply', 'publish')]:
            path = '/api/jira/calculator/' + action
            with self.subTest(action=action):
                self.assertEqual(route_requirement('POST', path), (permission, None))
                self.assertTrue(edition.allowed('POST', path, False))
                with patch.object(edition, 'ACTIVE', True):
                    self.assertFalse(edition.allowed('POST', path))
                    self.assertFalse(edition.allowed('GET', path))
        with patch.object(edition, 'ACTIVE', True):
            self.assertTrue(edition.allowed('GET', '/planner.html?view=Capacity%20calculator'))
            self.assertFalse(edition.allowed('GET', '/capacity-calculator.html'))

    def test_planning_capacity_keeps_its_sprint_reads(self):
        with patch.object(edition, 'ACTIVE', True):
            for path in ['/api/jira/sprint', '/api/jira/sprint-bugs']:
                self.assertTrue(edition.allowed('POST', path), path)

    def test_other_temporary_features_stay_blocked(self):
        with patch.object(edition, 'ACTIVE', True):
            for path in ['/combiner', '/community', '/polls.html', '/suggestions.html', '/story/DEV-1']:
                self.assertFalse(edition.allowed('GET', path), path)
            for path in ['/api/jira/mover/children', '/api/jira/report', '/api/jira/basket-history', '/api/jira/bugs']:
                self.assertFalse(edition.allowed('POST', path), path)


if __name__ == '__main__':
    unittest.main()
