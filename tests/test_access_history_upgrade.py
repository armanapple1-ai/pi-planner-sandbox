"""Schema 8: the startup-time access screen grants became a numbered migration.

Ported from PI Planner 3 (where the same change is migration 7). Disposable databases only; no Jira,
network or live data."""
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import access_store
import database_upgrades as up
import server

SCREENS = ['screen:community', 'screen:combiner', 'screen:trending']


class UpgradeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / 'planner.sqlite3'
        self.prior = tuple((v, name, lambda c: None) for v, name, _ in up.MIGRATIONS if v < 8)

    def baseline(self, granted=False):
        """A schema-7 database whose roles predate Community, Combiner and Trending."""
        def base(c):
            c.executescript(access_store.SCHEMA)
            c.execute('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)')
            c.execute('CREATE TABLE preserved (owner TEXT, value TEXT)')
            c.execute("INSERT INTO preserved VALUES ('A','private baseline'),('B','other account')")
            c.execute("INSERT INTO access_roles VALUES ('team','Team','',?,0,'then')", (json.dumps(['view', 'screen:polls']),))
            c.execute("INSERT INTO access_roles VALUES ('admin','Admin','',?,1,'then')", (json.dumps(['view']),))
            if granted:  # a database whose earlier starts already ran the grants
                for flag in ('community_screen_migrated', 'combiner_screen_migrated', 'trending_screen_migrated'):
                    c.execute('INSERT INTO access_settings VALUES (?,?)', (flag, '1'))
        with patch.object(up, 'SCHEMA_VERSION', 7), patch.object(up, 'MIGRATIONS', self.prior):
            up.upgrade(self.db, base, log=lambda _: None)

    def run_upgrade(self, eight=None, **kw):
        migrations = self.prior + ((8, 'access-screen-grants', eight or up._access_screen_grants),)
        with patch.object(up, 'SCHEMA_VERSION', 8), patch.object(up, 'MIGRATIONS', migrations):
            return up.upgrade(self.db, lambda c: self.fail('Baseline repeated'), log=lambda _: None, **kw)

    def sql(self, query, *args):
        with closing(sqlite3.connect(self.db)) as c: return c.execute(query, args).fetchall()

    def permissions(self, role):
        return json.loads(self.sql('SELECT permissions FROM access_roles WHERE id=?', role)[0][0])

    def test_registry_is_complete(self):
        self.assertEqual(up.SCHEMA_VERSION, 9)
        self.assertEqual([(v, n) for v, n, _ in up.MIGRATIONS][-3:],
                         [(7, 'separate-test-capacity-calendars'), (8, 'access-screen-grants'),
                          (9, 'stage-plan-review')])

    def test_grants_once_preserves_data_and_repeat_start_changes_nothing(self):
        self.baseline()
        before = self.sql('SELECT * FROM preserved')
        self.run_upgrade()
        self.assertEqual(self.sql('PRAGMA user_version'), [(8,)])
        self.assertEqual(self.permissions('team'), ['view', 'screen:polls', *SCREENS])
        self.assertEqual(self.permissions('admin'), ['view'], 'locked roles are not changed')
        self.assertEqual(len(self.sql("SELECT * FROM access_audit WHERE action='migrate'")), 3)
        # An admin later takes Community away; the next start must not hand it back.
        with closing(sqlite3.connect(self.db)) as c:
            c.execute("UPDATE access_roles SET permissions=? WHERE id='team'", (json.dumps(['view', 'screen:polls']),)); c.commit()
        self.run_upgrade(lambda c: self.fail('Migration 8 repeated'))
        self.assertEqual(self.permissions('team'), ['view', 'screen:polls'])
        self.assertEqual(self.sql('SELECT * FROM preserved'), before)

    def test_database_whose_starts_already_granted_is_left_as_it_is(self):
        self.baseline(granted=True)
        self.run_upgrade()
        self.assertEqual(self.permissions('team'), ['view', 'screen:polls'])
        self.assertEqual(self.sql("SELECT * FROM access_audit WHERE action='migrate'"), [])

    def test_failure_rolls_back_and_explicit_retry_recovers(self):
        self.baseline()
        before = self.sql('SELECT * FROM preserved')
        def broken(c):
            up._access_screen_grants(c)
            raise ValueError('Injected failure')
        with self.assertRaises(up.UpgradeError): self.run_upgrade(eight=broken)
        self.assertEqual(self.sql('PRAGMA user_version'), [(7,)])
        self.assertEqual(self.permissions('team'), ['view', 'screen:polls'], 'grants rolled back')
        self.assertEqual(self.sql("SELECT * FROM access_settings"), [])
        with self.assertRaises(up.UpgradeError): self.run_upgrade()  # blocked until an explicit retry
        result = self.run_upgrade(retry=True)
        up.verify_recovery(result['recovery'])
        self.assertEqual(self.permissions('team'), ['view', 'screen:polls', *SCREENS])
        self.assertEqual(self.sql('SELECT * FROM preserved'), before)


class StartupTests(unittest.TestCase):
    def test_startup_no_longer_changes_saved_rules(self):
        with closing(sqlite3.connect(':memory:')) as c:
            c.executescript(access_store.SCHEMA)
            c.execute("INSERT INTO access_roles VALUES ('team','Team','',?,0,'then')", (json.dumps(['view', 'screen:polls']),))
            access_store.startup(c, None)
            self.assertEqual(json.loads(c.execute("SELECT permissions FROM access_roles WHERE id='team'").fetchone()[0]),
                             ['view', 'screen:polls'])
            self.assertIsNone(c.execute("SELECT 1 FROM access_settings").fetchone())

    def test_new_database_reaches_schema_9_and_starts_twice(self):
        with tempfile.TemporaryDirectory() as folder:
            db, policy = Path(folder) / 'planner.sqlite3', Path(folder) / 'owners.json'
            policy.write_text(json.dumps({'owners': ['owner']}), encoding='utf-8')
            with patch.object(server, 'DB', db), patch.dict(os.environ, {'PI_PLANNER_ACCESS_POLICY': str(policy)}):
                server.initialize(backup_dir=Path(folder) / 'backups')
                server.initialize(backup_dir=Path(folder) / 'backups')
            with closing(sqlite3.connect(db)) as c:
                self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0], 9)
                self.assertEqual([r[0] for r in c.execute('SELECT version FROM schema_migrations ORDER BY version')], list(range(1, 10)))


if __name__ == '__main__':
    unittest.main()
