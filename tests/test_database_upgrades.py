"""Upgrade safety tests use disposable databases; no company Jira or live data."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1] / 'app'
sys.path.insert(0, str(APP))
import database_upgrades as upgrades
import server


def baseline(c):
    c.executescript('CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY, value TEXT);')


class DatabaseUpgradeTests(unittest.TestCase):
    def setUp(self):
        # Most tests exercise the generic version-1 runner with a tiny custom baseline.
        # Full application migrations are covered by test_workspace_performance.py.
        self.schema_patch = patch.object(upgrades, 'SCHEMA_VERSION', 1)
        self.registry_patch = patch.object(upgrades, 'MIGRATIONS', ())
        self.schema_patch.start()
        self.registry_patch.start()
        # server.main() sets the server-wide edition; keep it from leaking into later test modules.
        import edition
        for name in ('MODE', 'ACTIVE'):
            restore = patch.object(edition, name, getattr(edition, name)); restore.start(); self.addCleanup(restore.stop)
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.db = self.root / 'planner.sqlite3'
        self.policy = self.root / 'owners.json'
        self.policy.write_text('{"owners":["test.owner"]}', encoding='utf-8')

    def tearDown(self):
        self.temp.cleanup()
        self.registry_patch.stop()
        self.schema_patch.stop()

    def seed(self):
        with closing(sqlite3.connect(self.db)) as c:
            baseline(c)
            c.execute("INSERT INTO records VALUES (1,'latest user change')")
            c.commit()
        files = self.root / 'community-files'
        files.mkdir()
        (files / 'attachment').write_bytes(b'important attachment')

    def run_upgrade(self, apply=baseline, **options):
        with upgrades.database_lease(self.db):
            return upgrades.upgrade(self.db, apply, policy=self.policy, release='test', log=lambda _: None, **options)

    def sql(self, statement):
        with closing(sqlite3.connect(self.db)) as c:
            return c.execute(statement).fetchall()

    def test_legacy_data_and_attachment_recovery_precede_schema_changes(self):
        self.seed()
        result = self.run_upgrade()
        self.assertEqual(self.sql('PRAGMA user_version'), [(1,)])
        self.assertEqual(self.sql('SELECT value FROM records'), [('latest user change',)])
        recovery = Path(result['recovery'])
        self.assertEqual((recovery / 'community-files' / 'attachment').read_bytes(), b'important attachment')
        self.assertEqual((recovery / 'access-policy.json').read_bytes(), self.policy.read_bytes())
        with closing(upgrades.read_only(recovery / 'planner.sqlite3')) as c:
            self.assertEqual(c.execute('PRAGMA user_version').fetchone()[0], 0)
        upgrades.verify_recovery(recovery)

    def test_restart_does_not_repeat_migration_and_recovery_is_not_rotated(self):
        self.seed()
        first = self.run_upgrade()
        second = self.run_upgrade(apply=lambda c: self.fail('Baseline repeated'))
        self.assertNotEqual(first['recovery'], second['recovery'])
        self.assertEqual(self.sql('SELECT count(*) FROM schema_migrations'), [(1,)])
        upgrades.verify_recovery(first['recovery'])

    def test_failed_multi_statement_upgrade_rolls_back_ddl_data_history_and_version(self):
        self.seed()
        def broken(c):
            c.executescript("ALTER TABLE records ADD COLUMN extra TEXT; UPDATE records SET value='wrong'; CREATE TABLE unexpected (id INTEGER);")
            raise ValueError('simulated migration failure')
        with self.assertRaises(upgrades.UpgradeError):
            self.run_upgrade(broken)
        self.assertEqual(self.sql('SELECT * FROM records'), [(1, 'latest user change')])
        self.assertEqual(self.sql('PRAGMA user_version'), [(0,)])
        self.assertFalse(self.sql("SELECT name FROM sqlite_master WHERE name IN ('schema_migrations','unexpected')"))
        with self.assertRaisesRegex(upgrades.UpgradeError, 'previous'):
            self.run_upgrade()
        self.run_upgrade(retry=True)
        self.assertFalse(upgrades.failure_path(self.db).exists())

    def test_two_future_migrations_commit_once_and_failed_chain_rolls_back_all(self):
        self.seed()
        self.run_upgrade()
        def second(c):
            c.execute('ALTER TABLE records ADD COLUMN extra TEXT')
        def third(c):
            c.execute("UPDATE records SET extra='converted'")
            raise ValueError('fail third step')
        with patch.object(upgrades, 'SCHEMA_VERSION', 3), patch.object(upgrades, 'MIGRATIONS', ((2,'extra',second),(3,'convert',third))):
            with self.assertRaises(upgrades.UpgradeError):
                self.run_upgrade()
            self.assertEqual(self.sql('PRAGMA user_version'), [(1,)])
            self.assertEqual(len(self.sql('PRAGMA table_info(records)')), 2)
            self.assertEqual(self.sql('SELECT count(*) FROM schema_migrations'), [(1,)])
        with patch.object(upgrades, 'SCHEMA_VERSION', 2), patch.object(upgrades, 'MIGRATIONS', ((2,'extra',second),)):
            self.run_upgrade(retry=True)
            self.run_upgrade(apply=lambda c: self.fail('baseline repeated'))
            self.assertEqual(len(self.sql('PRAGMA table_info(records)')), 3)

    def test_callback_cannot_commit_part_of_migration(self):
        self.seed()
        def broken(c):
            c.execute("UPDATE records SET value='wrong'")
            c.commit()
        with self.assertRaises(upgrades.UpgradeError):
            self.run_upgrade(broken)
        self.assertEqual(self.sql('SELECT value FROM records'), [('latest user change',)])

    def test_backup_failure_never_calls_migration(self):
        self.seed()
        with patch.object(upgrades, 'recovery_copy', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(upgrades.UpgradeError, 'disk full'):
                self.run_upgrade(lambda c: self.fail('Must not migrate without backup'))
        self.assertEqual(self.sql('PRAGMA user_version'), [(0,)])
        self.assertEqual(self.sql('SELECT value FROM records'), [('latest user change',)])

    def test_attachment_copy_failure_blocks_migration(self):
        self.seed()
        with patch.object(upgrades.shutil, 'copytree', side_effect=OSError('attachment unreadable')):
            with self.assertRaises(upgrades.UpgradeError):
                self.run_upgrade(lambda c: self.fail('Migration must not run'))
        self.assertEqual(self.sql('PRAGMA user_version'), [(0,)])

    def test_low_disk_blocks_migration(self):
        self.seed()
        usage = type('Usage', (), {'free': 1})()
        with patch.object(upgrades.shutil, 'disk_usage', return_value=usage):
            with self.assertRaisesRegex(upgrades.UpgradeError, 'free space'):
                self.run_upgrade()
        self.assertEqual(self.sql('PRAGMA user_version'), [(0,)])

    def test_newer_schema_rejected_without_backup_or_change(self):
        self.seed()
        with closing(sqlite3.connect(self.db)) as c:
            c.execute('PRAGMA user_version=999')
        with self.assertRaisesRegex(upgrades.UpgradeError, 'newer'):
            self.run_upgrade()
        self.assertFalse((self.root / 'backups').exists())
        self.assertEqual(self.sql('PRAGMA user_version'), [(999,)])

    def test_tampered_migration_history_is_rejected(self):
        self.run_upgrade()
        with closing(sqlite3.connect(self.db)) as c:
            c.execute("UPDATE schema_migrations SET name='changed'")
            c.commit()
        with self.assertRaisesRegex(upgrades.UpgradeError, 'history disagree'):
            self.run_upgrade()

    def test_recovery_verification_detects_tampered_attachment(self):
        self.seed()
        recovery = Path(self.run_upgrade()['recovery'])
        (recovery / 'community-files' / 'attachment').write_bytes(b'changed')
        with self.assertRaisesRegex(upgrades.UpgradeError, 'changed'):
            upgrades.verify_recovery(recovery)

    def test_recovery_manifest_rejects_traversal(self):
        self.seed()
        recovery = Path(self.run_upgrade()['recovery'])
        manifest = json.loads((recovery / 'manifest.json').read_text())
        manifest['files']['../outside'] = 'bad'
        (recovery / 'manifest.json').write_text(json.dumps(manifest))
        with self.assertRaises(upgrades.UpgradeError):
            upgrades.verify_recovery(recovery)

    def test_os_lease_blocks_another_process_and_releases_after_exit(self):
        script = "import sys;sys.path.insert(0,sys.argv[1]);from database_upgrades import database_lease;lease=database_lease(sys.argv[2]);lease.__enter__();print('locked',flush=True);sys.stdin.read()"
        child = subprocess.Popen([sys.executable, '-B', '-c', script, str(APP), str(self.db)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(child.stdout.readline().strip(), 'locked')
            with self.assertRaises(upgrades.UpgradeError):
                with upgrades.database_lease(self.db):
                    self.fail('Second owner admitted')
        finally:
            child.kill()
            child.communicate(timeout=10)
        with upgrades.database_lease(self.db):
            pass

    def test_missing_source_cannot_create_an_empty_regular_backup(self):
        import backups
        with self.assertRaises(sqlite3.OperationalError):
            backups.backup_once(self.db, self.root / 'backup', 48)
        self.assertFalse(self.db.exists())

    def test_regular_backups_do_not_collide_and_only_rotate_completed_backups(self):
        import backups
        self.seed()
        first = backups.backup_once(self.db, self.root / 'backup', 2)
        second = backups.backup_once(self.db, self.root / 'backup', 2)
        self.assertNotEqual(first, second)
        with patch.object(backups, 'copy_community_files', side_effect=OSError('failed copy')):
            with self.assertRaises(OSError):
                backups.backup_once(self.db, self.root / 'backup', 1)
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())

    def test_status_does_not_create_a_missing_database(self):
        before = set(self.root.iterdir())
        self.assertTrue(upgrades.status(self.db)['upgradePending'])
        self.assertEqual(before, set(self.root.iterdir()))

    def test_killed_migration_rolls_back_on_next_open_and_lease_is_released(self):
        self.seed()
        script = '''import sys
sys.path.insert(0,sys.argv[1])
from database_upgrades import database_lease,upgrade
def broken(c):
    c.executescript("ALTER TABLE records ADD COLUMN extra TEXT; UPDATE records SET value='wrong';")
    print('inside-transaction',flush=True)
    sys.stdin.read()
with database_lease(sys.argv[2]):
    upgrade(sys.argv[2],broken,log=lambda _:None)
'''
        child = subprocess.Popen([sys.executable,'-B','-c',script,str(APP),str(self.db)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
        try:
            self.assertEqual(child.stdout.readline().strip(),'inside-transaction')
        finally:
            child.kill()
            child.communicate(timeout=10)
        self.assertEqual(self.sql('SELECT * FROM records'),[(1,'latest user change')])
        self.assertEqual(self.sql('PRAGMA user_version'),[(0,)])
        self.run_upgrade()

    def test_foreign_application_database_is_rejected(self):
        self.seed()
        with closing(sqlite3.connect(self.db)) as c:
            c.execute('PRAGMA application_id=123')
        with self.assertRaisesRegex(upgrades.UpgradeError,'another application'):
            self.run_upgrade()

    def test_real_server_rejects_unrecognized_legacy_database(self):
        self.seed()
        with patch.object(server,'DB',self.db),patch.dict(os.environ,{'PI_PLANNER_ACCESS_POLICY':str(self.policy)}):
            with self.assertRaisesRegex(upgrades.UpgradeError,'recognized PI Planner'):
                server.initialize()
        self.assertEqual(self.sql('SELECT * FROM records'),[(1,'latest user change')])

    def test_maintenance_blocks_listener_but_permits_offline_upgrade(self):
        (self.root/'maintenance').touch()
        with patch.object(server,'DB',self.db),patch.dict(os.environ,{'PI_PLANNER_ACCESS_POLICY':str(self.policy)}),patch.object(server,'open_local_server',side_effect=AssertionError('No listener')):
            self.assertEqual(server.main([]),78)
            self.assertFalse(self.db.exists())
            self.assertEqual(server.main(['--upgrade-only']),0)

    @unittest.skipUnless(os.name == 'nt','Windows supervisor fixture')
    def test_windows_runner_stops_retrying_safety_failure(self):
        root = self.root/'deployment'
        app = root/'app'
        deploy = root/'deploy'/'windows'
        app.mkdir(parents=True)
        deploy.mkdir(parents=True)
        data = self.root/'service data'
        data.mkdir()
        import shutil
        shutil.copyfile(APP.parent/'deploy'/'windows'/'run-pi-planner.ps1',deploy/'run-pi-planner.ps1')
        (app/'server.py').write_text("from pathlib import Path\nimport sys\np=Path('starts.txt')\np.write_text(p.read_text()+'x' if p.exists() else 'x')\nsys.exit(78)\n")
        settings = {'Python':sys.executable,'DataFolder':str(data),'PublicUrl':'https://fixture.test','Host':'127.0.0.1','Port':8030,'TlsCert':'','TlsKey':''}
        (deploy/'server-settings.json').write_text(json.dumps(settings))
        completed = subprocess.run(['powershell.exe','-NoProfile','-ExecutionPolicy','Bypass','-File',str(deploy/'run-pi-planner.ps1')],capture_output=True,text=True,timeout=15)
        self.assertEqual(completed.returncode,0,completed.stdout+completed.stderr)
        self.assertEqual((app/'starts.txt').read_text(),'x')
        self.assertTrue(list((data/'logs').glob('*.errors.log')))
        (data/'maintenance').touch()
        completed = subprocess.run(['powershell.exe','-NoProfile','-ExecutionPolicy','Bypass','-File',str(deploy/'run-pi-planner.ps1')],capture_output=True,text=True,timeout=15)
        self.assertEqual(completed.returncode,0,completed.stdout+completed.stderr)
        self.assertEqual((app/'starts.txt').read_text(),'x')

    def test_offline_server_upgrade_preserves_real_story_and_capacity_data(self):
        row = {'Issue Key':'KEEP-1','Basket':'2603','Dev Stage':'2603-03',
               'Planning Locked':True,'Local Dev Stage':'2603-04','Pending Fields':{'Summary':'draft'}}
        with closing(sqlite3.connect(self.db)) as c:
            c.executescript('CREATE TABLE stories(key TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE capacities(team TEXT,basket TEXT,sprint TEXT,hours REAL,PRIMARY KEY(team,basket,sprint));')
            c.execute('INSERT INTO stories VALUES (?,?)',('KEEP-1',json.dumps(row)))
            c.execute("INSERT INTO capacities VALUES ('Framework','2603','03',123)")
            c.commit()
        with patch.object(server,'DB',self.db), patch.dict(os.environ, {'PI_PLANNER_ACCESS_POLICY': str(self.policy)}), patch.object(server,'open_local_server', side_effect=AssertionError('Listener must not start')):
            self.assertEqual(server.main(['--upgrade-only']),0)
            self.assertEqual(server.main(['--upgrade-only']),0)
        self.assertEqual(json.loads(self.sql('SELECT data FROM stories')[0][0]),row)
        self.assertEqual(self.sql('SELECT hours FROM capacities'),[(123,)])

    def test_shared_server_missing_database_requires_explicit_offline_initialization(self):
        import hosting
        with patch.object(server,'DB',self.db), patch.dict(os.environ, {'PI_PLANNER_ACCESS_POLICY':str(self.policy)}), patch.object(hosting,'ACTIVE',False), patch.object(hosting,'SECURE',False), patch.object(hosting,'PUBLIC_ORIGIN',''):
            with patch.object(server,'open_local_server',side_effect=AssertionError('No listener')):
                self.assertEqual(server.main(['--public-url','https://planner.test','--upgrade-only']),78)
                self.assertFalse(self.db.exists())
                self.assertEqual(server.main(['--public-url','https://planner.test','--upgrade-only','--allow-new-database']),0)

    def test_offline_readiness_makes_no_network_calls(self):
        import readiness
        with patch.object(server,'DB',self.db),patch.dict(os.environ,{'PI_PLANNER_ACCESS_POLICY':str(self.policy)}):
            server.initialize()
            with patch.object(readiness,'fetch',side_effect=AssertionError('Offline check contacted network')):
                self.assertEqual(server.main(['--check-offline']),0)

    def test_shared_server_rejects_existing_empty_sqlite_database(self):
        import hosting
        with closing(sqlite3.connect(self.db)) as c:
            c.executescript('CREATE TABLE temporary_table(id INTEGER); DROP TABLE temporary_table;')
        self.assertGreater(self.db.stat().st_size,0)
        with patch.object(server,'DB',self.db),patch.object(hosting,'ACTIVE',False),patch.object(hosting,'SECURE',False),patch.object(hosting,'PUBLIC_ORIGIN',''),patch.object(hosting,'PUBLIC_HOST',''):
            self.assertEqual(server.main(['--upgrade-only','--public-url','https://planner.test']),78)
        self.assertEqual(self.sql('PRAGMA user_version'),[(0,)])

    def test_real_http_process_holds_lease_for_its_entire_lifetime(self):
        import re
        import time
        import urllib.request
        environment = {**os.environ,'PI_PLANNER_DB':str(self.db),'PI_PLANNER_ACCESS_POLICY':str(self.policy),'PYTHONIOENCODING':'utf-8'}
        log_path = self.root/'server.log'
        with log_path.open('w',encoding='utf-8') as stream:
            child = subprocess.Popen([sys.executable,'-B',str(APP/'server.py'),'--port','0'],env=environment,stdout=stream,stderr=stream)
            try:
                address = None
                for _ in range(100):
                    content = log_path.read_text(encoding='utf-8')
                    match = re.search(r'PI Planner: (http://127\.0\.0\.1:\d+)',content)
                    if match:
                        address = match.group(1)
                        break
                    if child.poll() is not None:
                        break
                    time.sleep(.1)
                self.assertIsNotNone(address,log_path.read_text(encoding='utf-8'))
                with urllib.request.urlopen(address+'/api/health',timeout=5) as response:
                    self.assertTrue(json.load(response)['ok'])
                before = list((self.root/'backups').rglob('manifest.json'))
                second = subprocess.run([sys.executable,'-B',str(APP/'server.py'),'--upgrade-only'],env=environment,capture_output=True,text=True,timeout=10)
                self.assertEqual(second.returncode,78,second.stdout+second.stderr)
                self.assertIn('Another PI Planner process',second.stdout)
                self.assertEqual(before,list((self.root/'backups').rglob('manifest.json')))
            finally:
                child.terminate()
                child.wait(timeout=10)


if __name__ == '__main__':
    unittest.main()
