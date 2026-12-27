"""PI Planner Desktop (Electron) end to end: `electron desktop/electron --check` starts its own server
on a throwaway database, loads the planner in a hidden window, checks the desktop bridge and the
navigation lockdown, then quits and confirms the server stopped cleanly. Skipped until Electron is
installed (`npm install` in desktop/electron). No Jira and no live data."""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'app'))
ELECTRON = ROOT / 'desktop' / 'electron' / 'node_modules' / 'electron' / 'dist' / 'electron.exe'
CHECK_OK = ('Desktop check OK: server started, window loaded, desktop bridge present, '
            'external navigation blocked, server stopped cleanly.')
LEAVE_OK = 'Desktop check: a page with unsaved changes asks before it is left.'
REOPEN_OK = 'Desktop check: windows reopened after a server restart keep their title bar.'
IDLE_OK = 'Desktop check: following windows stay put while nothing is saved.'
ZOOM_OK = 'Desktop check: page zoom stays in its window; the title bar keeps its size.'
POPOUT_OK = 'Desktop check: pop-out window opens, presenter zoom stays in its window, it follows live edits, closing it keeps the main window.'
QUICK_OK = 'Desktop check: quick find opens, searches and offers sign-in when signed out.'
LINKS_OK = 'Desktop check: pi-planner:// links open screens.'
TRAY_OK = 'Desktop check: tray icon present, closing the window keeps the app in the tray, settings window shows the defaults.'
TITLE_BAR_OK = 'Desktop check: title bar loaded, its bridge is separate from the page, signed-out state shown.'
JARVIS_OK = 'Desktop check: Jarvis view loaded, session isolated, live PI Planner bridge verified, stopped cleanly.'


@unittest.skipUnless(ELECTRON.is_file(), 'Electron is not installed (run npm install in desktop/electron)')
class ElectronCheckTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        base = Path(self.folder.name)
        self.db = base / 'data' / 'planner.sqlite3'
        self.db.parent.mkdir()
        self.env = {**os.environ, 'PI_PLANNER_DB': str(self.db), 'PI_PLANNER_DESKTOP_STATE': str(base / 'state')}

    def tearDown(self):
        self.folder.cleanup()

    def check(self):
        result = subprocess.run([str(ELECTRON), str(ROOT / 'desktop' / 'electron'), '--check', f'--python={sys.executable}', '--check-link=pi-planner://open/sprint'],
                                cwd=str(ROOT), env=self.env, capture_output=True, timeout=120)
        return result.returncode, (result.stdout + result.stderr).decode('utf-8', 'replace')

    def test_check_run_passes(self):
        code, output = self.check()
        self.assertEqual(code, 0, output)
        self.assertIn(CHECK_OK, output)
        self.assertIn(TITLE_BAR_OK, output)
        self.assertIn(TRAY_OK, output)
        self.assertIn(LINKS_OK, output)
        self.assertIn(QUICK_OK, output)
        self.assertIn(POPOUT_OK, output)
        self.assertIn(IDLE_OK, output)
        self.assertIn(ZOOM_OK, output)
        self.assertIn(REOPEN_OK, output)
        self.assertIn(LEAVE_OK, output)
        self.assertIn(JARVIS_OK, output)

    def test_app_outside_the_project_explains_itself(self):
        import shutil
        copy = Path(self.folder.name) / 'moved' / 'somewhere' / 'electron'
        for part in ('main', 'preload'):
            shutil.copytree(ROOT / 'desktop' / 'electron' / part, copy / part)
        shutil.copy(ROOT / 'desktop' / 'electron' / 'package.json', copy / 'package.json')
        result = subprocess.run([str(ELECTRON), str(copy), '--check'], cwd=str(ROOT), env=self.env, capture_output=True, timeout=60)
        output = (result.stdout + result.stderr).decode('utf-8', 'replace')
        self.assertEqual(result.returncode, 1, output)
        self.assertIn("PI Planner 5 Desktop can't find the planner", output)
        self.assertNotIn('Error: Cannot find module', output)

    def test_check_run_reports_locked_database(self):
        import database_upgrades
        with database_upgrades.database_lease(self.db):
            code, output = self.check()
        self.assertEqual(code, 1, output)
        self.assertIn('Another PI Planner process owns this database', output)


BUILT = ROOT / 'desktop' / 'PI Planner 5 Desktop' / 'PI Planner 5 Desktop.exe'


@unittest.skipUnless(BUILT.is_file(), 'No standalone build (npm run build in desktop/electron)')
class BuiltAppCheckTest(unittest.TestCase):
    """The standalone build finds app/ from inside desktop/PI Planner 5 Desktop and passes the same check."""

    def test_built_app_check_passes(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            (base / 'data').mkdir()
            env = {**os.environ, 'PI_PLANNER_DB': str(base / 'data' / 'planner.sqlite3'), 'PI_PLANNER_DESKTOP_STATE': str(base / 'state')}
            result = subprocess.run([str(BUILT), '--check', f'--python={sys.executable}', '--check-link=pi-planner://open/sprint'],
                                    cwd=str(ROOT), env=env, capture_output=True, timeout=180)
        output = (result.stdout + result.stderr).decode('utf-8', 'replace')
        self.assertEqual(result.returncode, 0, output[-3000:])
        for line in (CHECK_OK, TITLE_BAR_OK, LINKS_OK, POPOUT_OK, IDLE_OK, ZOOM_OK, REOPEN_OK, LEAVE_OK, QUICK_OK, TRAY_OK, JARVIS_OK):
            self.assertIn(line, output)

    @unittest.skipUnless(os.name == 'nt', 'Windows directory junction / short-path check')
    def test_built_app_check_passes_through_junction_db(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            real_dir = base / 'real.profile'
            (real_dir / 'data').mkdir(parents=True)
            junc_dir = base / 'junc-profile'
            subprocess.check_call(['cmd', '/c', 'mklink', '/J', str(junc_dir), str(real_dir)], stdout=subprocess.DEVNULL)
            try:
                env = {
                    **os.environ,
                    'PI_PLANNER_DB': str(junc_dir / 'data' / 'planner.sqlite3'),
                    'PI_PLANNER_DESKTOP_STATE': str(junc_dir / 'state'),
                }
                result = subprocess.run([str(BUILT), '--check', f'--python={sys.executable}', '--check-link=pi-planner://open/sprint'],
                                        cwd=str(ROOT), env=env, capture_output=True, timeout=180)
            finally:
                subprocess.call(['cmd', '/c', 'rmdir', str(junc_dir)], stdout=subprocess.DEVNULL)
        output = (result.stdout + result.stderr).decode('utf-8', 'replace')
        self.assertEqual(result.returncode, 0, output[-3000:])
        self.assertIn(JARVIS_OK, output)
        self.assertIn(CHECK_OK, output)


if __name__ == '__main__':
    unittest.main()
