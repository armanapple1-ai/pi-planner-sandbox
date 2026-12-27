"""Both shipped schema-5 histories can reach the merged planner and restart."""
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


class MergedPlannerUpgradeTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)

    def seed(self, db, name, version):
        def baseline(c):
            from access_store import SCHEMA
            c.executescript(SCHEMA)  # every real baseline has the access tables migration 8 uses
            c.execute('CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT)')
            c.execute('CREATE TABLE private_story_drafts(owner TEXT, issue_key TEXT, data TEXT)')
            c.executemany("INSERT INTO private_story_drafts VALUES (?, 'P-1', ?)",
                          [('alice', 'baseline A'), ('bob', 'baseline B')])
            c.executemany('INSERT INTO metadata VALUES (?,?)', [
                ('resource_config:2603', '{"devWorkDays":56,"stageDays":[8,10,10,10,9,9,null,null]}'),
                ('resource_config:4000', '{"testWorkDays":10,"testStageDays":[2,2,2,2,2,0,0,0]}'),
                ('stage_plan_settings', '{"saved":"PI Planner 4"}')])

        registry = [(v, name if v == 5 else label, upgrades._epic_cleanup_jobs if v == 6 else lambda c: None)
                    for v, label, _ in upgrades.MIGRATIONS if v <= version]
        with patch.object(upgrades, 'SCHEMA_VERSION', version), patch.object(upgrades, 'MIGRATIONS', registry):
            upgrades.upgrade(db, baseline, log=lambda _: None)
        with closing(sqlite3.connect(db)) as c:
            if name.startswith('temporary'):
                c.execute("INSERT INTO metadata VALUES ('suggestion_profile','inactive legacy settings')")
            if version == 6:
                c.execute("INSERT INTO epic_cleanup_jobs VALUES ('job','alice','E-1','2603','today','in progress')")
            c.commit()

    def run_upgrade(self, db, **options):
        return upgrades.upgrade(db, lambda c: self.fail('Repeated baseline'), log=lambda _: None, **options)

    def test_both_schema_five_histories_and_planner_three_six(self):
        for name, version in [('manual-planning-cleanup', 5), ('temporary-suggestion-and-test-capacity-parity', 5),
                              ('temporary-suggestion-and-test-capacity-parity', 6)]:
            with self.subTest(name=name, version=version):
                db = self.folder / f'{name}-{version}.db'
                self.seed(db, name, version)
                self.run_upgrade(db)
                self.run_upgrade(db)
                with closing(sqlite3.connect(db)) as c:
                    self.assertEqual(c.execute('SELECT name FROM schema_migrations WHERE version=5').fetchone(), (name,))
                    values = dict(c.execute('SELECT key,value FROM metadata'))
                    self.assertEqual(json.loads(values['resource_config:2603'])['testStageDays'], [0,10,10,10,9,9,9,0])
                    self.assertEqual(json.loads(values['resource_config:4000'])['testWorkDays'], 10)
                    self.assertEqual(values['stage_plan_settings'], '{"saved":"PI Planner 4"}')
                    if name.startswith('temporary'):
                        self.assertEqual(values['suggestion_profile'], 'inactive legacy settings')
                    self.assertEqual(c.execute('SELECT owner,data FROM private_story_drafts ORDER BY owner').fetchall(),
                                     [('alice', 'baseline A'), ('bob', 'baseline B')])
                    self.assertEqual(c.execute('SELECT data FROM epic_cleanup_jobs').fetchall(),
                                     [('in progress',)] if version == 6 else [])

    def seed_planner3(self, db, version):
        """A PI Planner 3 database at schema 7 or 8 (its 7: access grants, its 8: suggestion history table)."""
        names = {5: 'temporary-suggestion-and-test-capacity-parity', 7: 'access-screen-grants',
                 8: 'suggestion-profile-history-table'}
        def baseline(c):
            from access_store import SCHEMA
            c.executescript(SCHEMA)
            c.execute('CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT)')
            c.execute("INSERT INTO metadata VALUES ('resource_config:2603', ?)",
                      ('{"devWorkDays":56,"testWorkDays":57,"testStageDays":[0,10,10,10,9,9,9,0]}',))
            c.execute("INSERT INTO access_roles VALUES ('team','Team','',?,0,'then')", ('["view","screen:polls"]',))
        def planner3_eight(c):
            c.execute('CREATE TABLE suggestion_profile_history (at TEXT, by TEXT, old TEXT, new TEXT)')
            c.execute("INSERT INTO suggestion_profile_history VALUES ('then','admin','{}','{}')")
        registry = [(v, names.get(v, label), upgrades._epic_cleanup_jobs if v == 6 else
                     upgrades._access_screen_grants if v == 7 else planner3_eight if v == 8 else lambda c: None)
                    for v, label in [(v, n) for v, n, _ in upgrades.MIGRATIONS] if v <= version]
        with patch.object(upgrades, 'SCHEMA_VERSION', version), patch.object(upgrades, 'MIGRATIONS', registry):
            upgrades.upgrade(db, baseline, log=lambda _: None)

    def test_planner_three_schema_seven_and_eight_histories(self):
        for version in (7, 8):
            with self.subTest(version=version):
                db = self.folder / f'planner3-{version}.db'
                self.seed_planner3(db, version)
                with closing(sqlite3.connect(db)) as c:
                    before = c.execute('SELECT permissions FROM access_roles').fetchall()
                    audits = c.execute('SELECT count(*) FROM access_audit').fetchone()
                self.run_upgrade(db)
                self.run_upgrade(db)
                with closing(sqlite3.connect(db)) as c:
                    self.assertEqual(c.execute('PRAGMA user_version').fetchone(), (9,))
                    history = c.execute('SELECT version,name FROM schema_migrations WHERE version>=7 ORDER BY version').fetchall()
                    self.assertEqual(history, [(7, 'access-screen-grants'),
                                               (8, 'access-screen-grants' if version == 7 else 'suggestion-profile-history-table'),
                                               (9, 'stage-plan-review')])
                    # PI Planner 3's migration 7 already granted the screens; migration 8 here changes nothing.
                    self.assertEqual(c.execute('SELECT permissions FROM access_roles').fetchall(), before)
                    self.assertEqual(c.execute('SELECT count(*) FROM access_audit').fetchone(), audits)
                    self.assertIn('screen:community', before[0][0])
                    if version == 8:
                        self.assertEqual(c.execute('SELECT at,by FROM suggestion_profile_history').fetchall(), [('then', 'admin')])

    def test_unknown_history_is_refused(self):
        db = self.folder / 'mixed.db'
        self.seed(db, 'manual-planning-cleanup', 5)
        with closing(sqlite3.connect(db)) as c:
            c.execute("UPDATE schema_migrations SET name='something-else' WHERE version=4"); c.commit()
        with self.assertRaises(upgrades.UpgradeError):
            self.run_upgrade(db)

    def test_calendar_failure_rolls_back_both_migrations_and_recovers(self):
        db = self.folder / 'recover.db'
        self.seed(db, 'manual-planning-cleanup', 5)
        def fail_after_calendar(c):
            upgrades._test_capacity_calendars(c)
            raise RuntimeError('Interrupted after conversion')
        registry = [(v, n, fail_after_calendar if v == 7 else f) for v, n, f in upgrades.MIGRATIONS]
        with patch.object(upgrades, 'MIGRATIONS', registry), self.assertRaises(upgrades.UpgradeError):
            self.run_upgrade(db)
        with closing(sqlite3.connect(db)) as c:
            self.assertEqual(c.execute('PRAGMA user_version').fetchone(), (5,))
            self.assertFalse(c.execute("SELECT 1 FROM sqlite_master WHERE name='epic_cleanup_jobs'").fetchall())
            config, = c.execute("SELECT value FROM metadata WHERE key='resource_config:2603'").fetchone()
            self.assertNotIn('testStageDays', json.loads(config))
        with self.assertRaises(upgrades.UpgradeError):
            self.run_upgrade(db)
        result = self.run_upgrade(db, retry=True)
        upgrades.verify_recovery(result['recovery'])
        self.assertEqual(result['schema'], upgrades.SCHEMA_VERSION)
