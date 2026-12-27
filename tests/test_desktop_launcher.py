"""Launcher choice 2 (desktop/pi-planner-desktop.py): hands over to the Electron app when it is
installed, keeps today's pywebview / Edge / browser order when it is not, and passes the menu's Stop
on to Electron. No windows, servers or Electron runs: those calls are patched."""
import importlib.machinery
import importlib.util
import io
import os
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'desktop'))


def load_launcher():
    path = ROOT / 'desktop' / 'pi-planner-desktop.py'
    loader = importlib.machinery.SourceFileLoader('pi_planner_desktop', str(path))
    spec = importlib.util.spec_from_loader('pi_planner_desktop', loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


launcher = load_launcher()


class PythonServerPatches:
    """The old path's own server, replaced by a fake that is ready at once."""

    def __init__(self):
        fake_server = SimpleNamespace(server_port=5555)
        thread = MagicMock()
        thread.is_alive.return_value = False
        self.patches = [
            patch.object(launcher, 'server_start', return_value=(thread, {'server': fake_server})),
            patch.object(launcher, 'wait_health', return_value=True),
            patch.object(launcher, 'server_stop'),
            patch.object(launcher.desktop_state, 'running_server_port', return_value=0),
            patch.object(launcher.desktop_state, 'remember_port'),
        ]

    def __enter__(self):
        return [item.start() for item in self.patches]

    def __exit__(self, *exc):
        for item in reversed(self.patches):
            item.stop()


class LauncherTest(unittest.TestCase):
    def test_auto_prefers_electron_when_installed(self):
        with patch.object(launcher, 'electron_exe', return_value='C:\\e.exe'), \
                patch.object(launcher, 'electron_open', return_value=0) as electron_open, \
                patch.object(launcher, 'server_start') as server_start:
            self.assertEqual(launcher.run([]), 0)
        electron_open.assert_called_once()
        server_start.assert_not_called()

    def test_auto_without_electron_keeps_old_order(self):
        with patch.object(launcher, 'electron_exe', return_value=''), \
                patch.dict(sys.modules, {'webview': None}), \
                patch.object(launcher, 'edge_exe', return_value='msedge'), \
                patch.object(launcher, 'edge_open', return_value=True) as edge_open, \
                PythonServerPatches(), redirect_stdout(io.StringIO()):
            self.assertEqual(launcher.run([]), 0)
        edge_open.assert_called_once()

    @patch.object(launcher, 'electron_exe', return_value='electron.exe')
    def test_electron_command_line(self, _dev_exe):
        command = launcher.electron_command(SimpleNamespace(port=8123))
        self.assertEqual(command[1], str(ROOT / 'desktop' / 'electron'))
        self.assertIn(f'--parent-pid={os.getpid()}', command)
        self.assertEqual(command[-2:], [f'--python={sys.executable}', '--port=8123'])
        self.assertNotIn('--port=0', launcher.electron_command(SimpleNamespace(port=0)))

    def test_built_app_is_preferred_and_needs_no_app_path(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            built = Path(folder) / 'PI Planner 5 Desktop.exe'
            built.write_text('app', encoding='utf-8')
            # A release package has only the build (no node_modules): the build runs.
            with patch.object(launcher, 'PACKAGED_EXE', built), patch.object(launcher, 'DEV_EXE', Path(folder) / 'missing.exe'):
                self.assertEqual(launcher.electron_exe(), str(built))
                command = launcher.electron_command(SimpleNamespace(port=0))
            # The project folder with npm install done: the current sources run, never a stale build.
            dev = Path(folder) / 'electron.exe'
            dev.write_text('dev', encoding='utf-8')
            with patch.object(launcher, 'PACKAGED_EXE', built), patch.object(launcher, 'DEV_EXE', dev):
                self.assertEqual(launcher.electron_exe(), str(dev))
                self.assertIn(str(ROOT / 'desktop' / 'electron'), launcher.electron_command(SimpleNamespace(port=0)))
        self.assertEqual(command[0], str(built))
        self.assertNotIn(str(ROOT / 'desktop' / 'electron'), command, 'a built app carries its own files')
        self.assertIn(f'--python={sys.executable}', command)

    def test_electron_open_forwards_stop(self):
        process = MagicMock()
        process.wait.side_effect = [KeyboardInterrupt(), subprocess.TimeoutExpired('electron', 0.5), 0]
        with patch.object(launcher, 'electron_exe', return_value='C:\\e.exe'), \
                patch('subprocess.Popen', return_value=process), \
                patch('subprocess.run') as run, redirect_stdout(io.StringIO()):
            self.assertEqual(launcher.electron_open(SimpleNamespace(port=0)), 0)
        run.assert_called_once()
        self.assertEqual(run.call_args[0][0][-1], '--quit')
        process.terminate.assert_not_called()

    def test_electron_start_failure_falls_back(self):
        output = io.StringIO()
        with patch.object(launcher, 'electron_exe', return_value='C:\\e.exe'), \
                patch('subprocess.Popen', side_effect=OSError('blocked by policy')), \
                patch.dict(sys.modules, {'webview': None}), \
                patch.object(launcher, 'edge_exe', return_value='msedge'), \
                patch.object(launcher, 'edge_open', return_value=True) as edge_open, \
                PythonServerPatches(), redirect_stdout(output):
            self.assertEqual(launcher.run([]), 0)
        self.assertIn('Falling back to the native window.', output.getvalue())
        edge_open.assert_called_once()


if __name__ == '__main__':
    unittest.main()
