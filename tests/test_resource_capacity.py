"""Capacity totals and schedules are independent for development and test teams."""
import copy
import io
import json
from pathlib import Path
import sqlite3
import sys
import unittest
from zipfile import ZipFile
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import resource_capacity as rc
from excel_export import export_stories
from team_scope import TEAM_GROUPS, is_test_team

TEST_TEAM = next(t for t in rc.TEAMS if is_test_team(t))
DEV_TEAM = next(t for t in rc.TEAMS if TEAM_GROUPS[t] == 'Development' and t != 'Framework')


class CapacityTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.db.row_factory = sqlite3.Row
        self.db.execute('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)')
        self.addCleanup(self.db.close)

    def config(self):
        return copy.deepcopy(rc.load(self.db, '2603'))

    def state(self, config):
        teams = {}
        for team, total in ((TEST_TEAM, 570), (DEV_TEAM, 560)):
            teams[team] = dict(resourceKey=config['resourceKeys'][team], tsrCapacity=total,
                people=[dict(id='tester', name='Tester', skill=[], plannable=1, basketHours=total)])
        return dict(config=config, teams=teams)

    def test_defaults_and_legacy_saved_settings_get_separate_totals(self):
        config = self.config()
        self.assertEqual((config['devWorkDays'], config['testWorkDays']), (56, 57))
        self.assertEqual(config['testStageDays'], [0, 10, 10, 10, 9, 9, 9, 0])
        config.pop('testWorkDays')
        config.pop('testStageDays')
        config['presetVersion'] = 1
        self.db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)', ('resource_config:2603', json.dumps(config)))
        loaded = self.config()
        self.assertEqual(rc.basket_work_days(loaded, TEST_TEAM), 57)
        self.assertEqual(rc.basket_work_days(loaded, DEV_TEAM), 56)
        self.assertEqual(loaded['testStageDays'], [0, 10, 10, 10, 9, 9, 9, 0])

    def test_independent_schedules_drive_capacity(self):
        config = self.config()
        rows = rc.effective([], {'2603': self.state(config)})
        testing = [r['hours'] for r in rows if r['team'] == TEST_TEAM]
        development = [r['hours'] for r in rows if r['team'] == DEV_TEAM]
        self.assertEqual(testing, [0, 100, 100, 100, 90, 90, 90, 0])
        self.assertEqual(sum(testing), 570)
        self.assertEqual(development, [80, 100, 100, 100, 90, 90, None, None])

    def test_settings_round_trip_and_old_clients_preserve_test_schedule(self):
        config = self.config()
        schedule = [0, 10, 10, 10, 9, 9, 9, 0]
        body = dict(basket='2603', devWorkDays=56, testWorkDays=57,
                    stageDays=config['stageDays'], testStageDays=schedule)
        rc.save_config(self.db, body)
        self.assertEqual(self.config()['testStageDays'], schedule)
        body.pop('testWorkDays')
        body.pop('testStageDays')
        rc.save_config(self.db, body)
        self.assertEqual((self.config()['testWorkDays'], self.config()['testStageDays']), (57, schedule))

    def test_test_schedule_cannot_exceed_test_total(self):
        config = self.config()
        with self.assertRaisesRegex(ValueError, 'must not exceed basket test'):
            rc.save_config(self.db, dict(basket='2603', devWorkDays=56, testWorkDays=57,
                stageDays=config['stageDays'], testStageDays=[0, 10, 10, 10, 9, 9, 9, 9]))

    def test_excel_team_and_person_budgets_use_test_schedule(self):
        config = self.config()
        config['testStageDays'] = [0, 10, 10, 10, 9, 9, 9, 0]
        data = export_stories([], {}, '2603', self.state(config), TEST_TEAM)
        ns = {'s': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
        with ZipFile(io.BytesIO(data)) as archive:
            def values(sheet, cell):
                root = ET.fromstring(archive.read(f'xl/worksheets/sheet{sheet}.xml'))
                return root.find(f'.//s:c[@r="{cell}"]/s:v', ns).text
            self.assertEqual(float(values(3, 'G2')), 57)
            self.assertEqual(float(values(3, 'E2')), 0)
            self.assertEqual(float(values(3, 'E8')), 90)
            self.assertEqual(float(values(4, 'H2')), 0)
            self.assertEqual(float(values(4, 'H8')), 90)


if __name__ == '__main__':
    unittest.main()
