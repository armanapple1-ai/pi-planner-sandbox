"""Transactional cleanup preserves planning data and account-owned draft baselines."""
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import database_upgrades as upgrades


def baseline(c):
    # Every real baseline has the access tables (server._startup_access); migration 8 grants screens in them.
    from access_store import SCHEMA
    c.executescript(SCHEMA)
    c.executescript('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT);'
                    'CREATE TABLE stories(key TEXT PRIMARY KEY,data TEXT);'
                    'CREATE TABLE private_story_drafts(owner TEXT,issue_key TEXT,data TEXT,revision INTEGER);')


class ManualPlanningUpgradeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / 'planner.sqlite3'
        old = tuple((v, name, lambda c: None) for v, name, _ in upgrades.MIGRATIONS[:3])
        with patch.object(upgrades, 'SCHEMA_VERSION', 4), patch.object(upgrades, 'MIGRATIONS', old):
            upgrades.upgrade(self.db, baseline, log=lambda _: None)
        with closing(sqlite3.connect(self.db)) as c:
            c.execute("INSERT INTO metadata VALUES ('suggestion_profile',?)", (json.dumps({'profile': {'order': {'devTime': 71}}}),))
            c.execute("INSERT INTO metadata VALUES ('stage_rules','old preferences')")
            c.execute("INSERT INTO metadata VALUES ('resource_config','keep capacity')")
            c.execute('CREATE TABLE suggestion_profile_history(at TEXT,old TEXT,new TEXT)')
            c.execute("INSERT INTO suggestion_profile_history VALUES ('today','before','after')")
            c.execute("INSERT INTO stories VALUES ('P-1','shared Jira values')")
            c.executemany('INSERT INTO private_story_drafts VALUES (?,?,?,?)',
                          [('a','P-1','private a and its original baseline',7),
                           ('b','P-1','private b and its original baseline',11)])
            c.commit()

    def sql(self, statement):
        with closing(sqlite3.connect(self.db)) as c:
            return c.execute(statement).fetchall()

    def upgrade(self, **kwargs):
        return upgrades.upgrade(self.db, baseline, log=lambda _: None, **kwargs)

    def test_upgrade_and_repeat_start_preserve_other_data(self):
        before = self.sql('SELECT * FROM private_story_drafts ORDER BY owner')
        self.upgrade()
        self.upgrade()
        self.assertEqual(self.sql('PRAGMA user_version'), [(upgrades.SCHEMA_VERSION,)])
        self.assertEqual(self.sql('SELECT * FROM private_story_drafts ORDER BY owner'), before)
        self.assertEqual(self.sql('SELECT * FROM stories'), [('P-1', 'shared Jira values')])
        self.assertEqual(self.sql('SELECT * FROM metadata'), [('resource_config', 'keep capacity')])
        self.assertEqual(self.sql("SELECT name FROM sqlite_master WHERE name='suggestion_profile_history'"), [])

    def test_failure_rolls_back_cleanup_and_explicit_retry_recovers(self):
        def broken(c):
            upgrades._manual_planning_cleanup(c)
            raise RuntimeError('injected failure after cleanup')
        bad = tuple((v, name, broken if v == 5 else callback) for v, name, callback in upgrades.MIGRATIONS)
        with patch.object(upgrades, 'MIGRATIONS', bad):
            with self.assertRaises(upgrades.UpgradeError):
                self.upgrade()
        self.assertEqual(self.sql('PRAGMA user_version'), [(4,)])
        self.assertEqual(len(self.sql('SELECT * FROM suggestion_profile_history')), 1)
        self.assertEqual(len(self.sql("SELECT * FROM metadata WHERE key='suggestion_profile'")), 1)
        with self.assertRaises(upgrades.UpgradeError):
            self.upgrade()
        self.upgrade(retry=True)
        self.assertEqual(self.sql('PRAGMA user_version'), [(upgrades.SCHEMA_VERSION,)])
        self.assertFalse(upgrades.failure_path(self.db).exists())
        self.assertEqual(len(self.sql('SELECT * FROM private_story_drafts')), 2)


if __name__ == '__main__':
    unittest.main()
