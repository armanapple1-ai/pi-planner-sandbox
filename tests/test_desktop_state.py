"""The desktop launcher's shared state (the remembered port of a running desktop server) and launcher
choice 1, which opens a running desktop server in the browser instead of starting a second server on
the same, locked database. No servers, browsers or Jira: the network and process calls are patched."""
import importlib.machinery
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / 'desktop'
sys.path.insert(0, str(DESKTOP))
import desktop_state


def load(path, name):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


open_local = load(DESKTOP / 'open-local.py', 'open_local')


class FakeProcess:
    def __init__(self):
        self.returncode = 0

    def wait(self, timeout=None):
        return 0

    def poll(self):
        return 0


class RunningServerPortTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.state = patch.object(desktop_state, 'STATE_DIR', Path(self.folder.name))
        self.state.start()

    def tearDown(self):
        self.state.stop()
        self.folder.cleanup()

    DB = r'C:\Data\Planner.sqlite3'

    def health(self, answers):
        """server_health answering per port: {port: databaseId}; other ports don't answer."""
        def reply(url):
            port = int(url.rsplit(':', 1)[1])
            return {'ok': True, 'database': 'ok', 'version': '1', 'databaseId': answers[port]} if port in answers else None
        return patch.object(desktop_state, 'server_health', side_effect=reply)

    def test_database_id_matches_the_javascript_one(self):
        # The same value is asserted in tests/desktop-server.test.cjs for desktop/electron/main/server.js.
        self.assertEqual(desktop_state.database_id(self.DB), '9f2eaacdf7e920fc')
        # Non-ASCII folders too: the same lower-casing as JavaScript's toLowerCase (no ß -> ss folding).
        self.assertEqual(desktop_state.database_id('C:\\Daten\\Stra\u00dfe\\\u0130.sqlite3'), 'd0c3e0a7dd2484ca')
        sys.path.insert(0, str(ROOT / 'app'))
        import desktop_status
        self.assertEqual(desktop_status.database_id('C:\\Daten\\Stra\u00dfe\\\u0130.sqlite3'), 'd0c3e0a7dd2484ca')

    def test_running_server_port_zero_without_any_server(self):
        with self.health({}):
            self.assertEqual(desktop_state.running_server_port(self.DB), 0)

    def test_running_server_port_ignores_garbage(self):
        desktop_state.last_port_file().write_text('abc', encoding='utf-8')
        with self.health({}):
            self.assertEqual(desktop_state.running_server_port(self.DB), 0)

    def test_running_server_port_requires_the_same_database(self):
        desktop_state.remember_port(5555)
        with self.health({5555: 'someone-elses'}):
            self.assertEqual(desktop_state.running_server_port(self.DB), 0)
        with self.health({5555: desktop_state.database_id(self.DB)}):
            self.assertEqual(desktop_state.running_server_port(self.DB), 5555)

    def test_running_server_port_finds_a_server_on_the_default_port(self):
        # Launcher choice 1 (or the .bat) runs on the release's default port and writes no port file.
        with self.health({30: desktop_state.database_id(self.DB)}):
            self.assertEqual(desktop_state.running_server_port(self.DB), 30)

    def test_health_reports_the_database_id(self):
        sys.path.insert(0, str(ROOT / 'app'))
        import server
        db = Path(self.folder.name) / 'planner.sqlite3'
        with patch.object(server, 'DB', db):
            code, body = server.health()
        self.assertEqual(code, 200)
        self.assertEqual(body['databaseId'], desktop_state.database_id(db))


class OpenLocalTest(unittest.TestCase):
    def test_open_local_reuses_desktop_server(self):
        with patch.object(desktop_state, 'running_server_port', return_value=5555), \
                patch('webbrowser.open') as browser, patch('subprocess.Popen') as popen:
            self.assertEqual(open_local.main([], python='py'), 0)
        # Started through Explorer, so the launcher menu ending its process group can't close the browser.
        browser.assert_not_called()
        popen.assert_called_once()
        self.assertEqual(popen.call_args[0][0], ['explorer.exe', 'http://127.0.0.1:5555'])

    def test_open_local_starts_server_when_none(self):
        with patch.object(desktop_state, 'running_server_port', return_value=0), \
                patch('webbrowser.open') as browser, \
                patch('subprocess.Popen', return_value=FakeProcess()) as popen:
            self.assertEqual(open_local.main([], python='py'), 0)
        browser.assert_not_called()
        args, kwargs = popen.call_args
        self.assertEqual(args[0], ['py', '-B', 'server.py', '--edition', 'sandbox'])
        self.assertEqual(Path(kwargs['cwd']).name, 'app')

    def test_open_local_explicit_port_never_reuses(self):
        with patch.object(desktop_state, 'running_server_port', return_value=5555), \
                patch('webbrowser.open') as browser, \
                patch('subprocess.Popen', return_value=FakeProcess()) as popen:
            self.assertEqual(open_local.main(['--port', '31'], python='py'), 0)
        browser.assert_not_called()
        self.assertEqual(popen.call_args[0][0], ['py', '-B', 'server.py', '--edition', 'sandbox', '--port', '31'])

    def test_open_local_explicit_edition_is_preserved(self):
        with patch.object(desktop_state, 'running_server_port', return_value=0), \
                patch('webbrowser.open'), \
                patch('subprocess.Popen', return_value=FakeProcess()) as popen:
            self.assertEqual(open_local.main(['--edition', 'full', '--port', '31'], python='py'), 0)
        self.assertEqual(popen.call_args[0][0], ['py', '-B', 'server.py', '--edition', 'full', '--port', '31'])


class MenuCommandTest(unittest.TestCase):
    def test_menu_local_command_uses_open_local(self):
        menu = load(DESKTOP / 'pi-planner-menu.pyw', 'pi_planner_menu')
        args, cwd, extra = menu.command('local', 'py')
        self.assertTrue(args[-1].endswith('open-local.py'))
        self.assertEqual(args[:2], ['py', '-B'])
        self.assertTrue(extra['PI_PLANNER_DB'].endswith('planner.sqlite3'))

    def test_menu_has_one_automation_entry_not_the_prototype_rows(self):
        menu = load(DESKTOP / 'pi-planner-menu.pyw', 'pi_planner_menu')
        grouped = [action for _group, actions in menu.GROUPS for action in actions]
        keys = [choice['key'] for choice in menu.CHOICES.values()]
        self.assertEqual(len(keys), len(set(keys)))
        self.assertEqual(menu.CHOICES['automation']['key'], '6')
        self.assertIn('automation', grouped)
        for old in ('daily-remote', 'weekend-remote', 'oncall'):
            self.assertNotIn(old, menu.CHOICES)
        # The runner runs only on the bundled runtime.
        self.assertEqual(menu.runner_command(['send', 'x'])[:2], [str(menu.RUNTIME_PYTHON), '-B'])
        self.assertTrue((menu.AUTOMATION / 'run.py').is_file())


if __name__ == '__main__':
    unittest.main()
