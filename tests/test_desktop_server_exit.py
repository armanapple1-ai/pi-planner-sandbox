"""--exit-with-parent: the desktop app starts the server with this flag, so the server stops cleanly
when the app closes its standard input (or the app ends or crashes). Real loopback servers on a
throwaway database; no Jira and no live data."""
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.request import urlopen

APP = Path(__file__).resolve().parents[1] / 'app'
sys.path.insert(0, str(APP))
READY = re.compile(r'^PI Planner: (http://127\.0\.0\.1:\d+)')
STOPPED = 'PI Planner stopped: the desktop app closed.'


class Server:
    """One server process on the given database, its output collected line by line."""

    def __init__(self, db, *flags):
        self.lines = []
        self.ready = threading.Event()
        self.url = None
        env = {**os.environ, 'PI_PLANNER_DB': str(db), 'PYTHONUNBUFFERED': '1', 'PYTHONIOENCODING': 'utf-8'}
        self.process = subprocess.Popen(
            [sys.executable, '-B', 'server.py', '--edition', 'combined', '--port', '0', *flags],
            cwd=str(APP), env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0))
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for raw in self.process.stdout:
            line = raw.decode('utf-8', 'replace').rstrip()
            self.lines.append(line)
            match = READY.match(line)
            if match:
                self.url = match.group(1)
                self.ready.set()

    def wait_ready(self, timeout=60):
        deadline = time.monotonic() + timeout
        while not self.ready.wait(0.2):
            if self.process.poll() is not None or time.monotonic() > deadline:
                time.sleep(0.2)
                raise AssertionError('server did not start:\n' + '\n'.join(self.lines[-20:]))
        return self.url

    def output(self):
        return '\n'.join(self.lines)

    def force_stop(self):
        if self.process.poll() is None:
            try:
                self.process.send_signal(getattr(__import__('signal'), 'CTRL_BREAK_EVENT'))
                self.process.wait(10)
            except (AttributeError, OSError, subprocess.TimeoutExpired):
                self.process.kill()
                self.process.wait(10)
        for stream in (self.process.stdin, self.process.stdout):
            try:
                stream.close()
            except OSError:
                pass


class ExitWithParentTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.db = Path(self.folder.name) / 'planner.sqlite3'
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.force_stop()
        self.folder.cleanup()

    def start(self, *flags):
        server = Server(self.db, *flags)
        self.servers.append(server)
        return server

    def stop_by_closing_input(self, server):
        server.process.stdin.close()
        code = server.process.wait(15)
        time.sleep(0.2)  # let the reader thread take the last lines
        return code

    def test_closing_stdin_stops_server_cleanly(self):
        server = self.start('--exit-with-parent')
        url = server.wait_ready()
        with urlopen(url + '/api/health', timeout=10) as response:
            self.assertIs(json.load(response).get('ok'), True)
        self.assertEqual(self.stop_by_closing_input(server), 0)
        self.assertIn(STOPPED, server.output())

    def test_database_free_after_exit(self):
        first = self.start('--exit-with-parent')
        first.wait_ready()
        self.assertEqual(self.stop_by_closing_input(first), 0)
        second = self.start('--exit-with-parent')
        self.assertTrue(second.wait_ready().startswith('http://127.0.0.1:'))
        self.assertEqual(self.stop_by_closing_input(second), 0)

    def test_without_flag_stdin_close_is_ignored(self):
        server = self.start()
        server.wait_ready()
        server.process.stdin.close()
        time.sleep(2)
        self.assertIsNone(server.process.poll())
        self.assertNotIn(STOPPED, server.output())


class StopWhenInputEndsTest(unittest.TestCase):
    def test_stop_when_input_ends_calls_shutdown(self):
        import server
        stopped = threading.Event()

        class FakeServer:
            def shutdown(self):
                stopped.set()

        server.stop_when_input_ends(io.BytesIO(b''), FakeServer())
        self.assertTrue(stopped.wait(2))


if __name__ == '__main__':
    unittest.main()
