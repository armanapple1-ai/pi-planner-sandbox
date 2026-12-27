"""Launcher choice 1: PI Planner 5.1 on this PC, in the browser.

When PI Planner 5 Desktop is already running a server on this PC's database, that server is opened
in the browser: a second server would be refused by the database lock. Otherwise the local server
starts as before (app/server.py --edition sandbox, with any extra arguments). An explicit --port
always starts its own server.

Usage:
    py desktop/open-local.py [server arguments]
"""
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import desktop_state  # noqa: E402

APP = Path(__file__).resolve().parents[1] / 'app'
STOP_GRACE_SECONDS = 15


def open_in_browser(url):
    """Open url in the default browser. On Windows through Explorer: the launcher menu runs this script in
    a process group it ends when the script finishes, and a browser started from inside it would end too."""
    if sys.platform == 'win32':
        subprocess.Popen(['explorer.exe', url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        webbrowser.open(url)


def main(argv, python=sys.executable):
    explicit_port = any(arg == '--port' or arg.startswith('--port=') for arg in argv)
    port = 0 if explicit_port else desktop_state.running_server_port()
    if port:
        url = f'http://127.0.0.1:{port}'
        open_in_browser(url)
        print(f'PI Planner 5 Desktop is already running this database at {url}. '
              'Opened it in your browser; stop it from the desktop app.', flush=True)
        return 0
    edition_args = [] if any(arg == '--edition' or arg.startswith('--edition=') for arg in argv) else ['--edition', 'sandbox']
    process = subprocess.Popen([python, '-B', 'server.py', *edition_args, *argv], cwd=str(APP))
    stopping_since = None
    while True:
        try:
            code = process.wait(timeout=0.5)
            return code
        except subprocess.TimeoutExpired:
            if stopping_since is not None and time.monotonic() - stopping_since > STOP_GRACE_SECONDS:
                process.kill()
                return process.wait()
        except KeyboardInterrupt:
            # The server shares this console and received the same Ctrl+C: wait for it to stop.
            if stopping_since is None:
                stopping_since = time.monotonic()


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
