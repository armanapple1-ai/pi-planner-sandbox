"""PI Planner desktop application.

Runs the real PI Planner server (app/server.py, sandbox edition, same data file as the
Start PI Planner 5.bat menu's option 1) and shows it in a native desktop window instead of a
browser tab. Closing the window stops the server.

Window backends, tried in this order unless --window forces one:

0. electron  - PI Planner 5 Desktop (desktop/electron), once installed with npm install there.
               It starts or reuses the server itself; this script only launches it, passes
               the menu's Stop on to it and waits for it. See docs/desktop.md.
1. webview   - a native window through pywebview/WebView2 (pip install pywebview).
               One process; the server stops the moment the window closes.
2. edge      - Microsoft Edge app mode (--app). No extra install; a separate
               window without tabs or an address bar.
3. browser   - the default browser, with this console kept open until it is closed.

Only one server runs at a time: a launch whose server is already running reuses it
(its port is remembered in %LOCALAPPDATA%\\PI Planner 5 Desktop\\last-port.txt).

Usage:
    py desktop/pi-planner-desktop.py            # open the desktop window
    py desktop/pi-planner-desktop.py --check    # start the server, verify, exit (no window)
    py desktop/pi-planner-desktop.py --window edge
    py desktop/pi-planner-desktop.py --port 8123
"""
import argparse
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP_DIR = ROOT / 'app'
FROZEN = getattr(sys, 'frozen', False)
if FROZEN:
    # A packaged exe keeps its data beside itself, not inside the temporary extraction folder.
    DATA_DIR = Path(sys.executable).resolve().parent / 'PI Planner data'
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    DB_PATH = DATA_DIR / 'planner.sqlite3'
else:
    # The same planner.sqlite3 the Start PI Planner 5.bat launcher uses, or PI_PLANNER_DB when set.
    DB_PATH = Path(os.environ.get('PI_PLANNER_DB') or (APP_DIR / 'planner.sqlite3'))

# Window profile and remembered port live in desktop_state.STATE_DIR (shared with launcher choice 1).
sys.path.insert(0, str(Path(__file__).resolve().parent))
import desktop_state  # noqa: E402


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def server_start(port):
    """Run app/server.py in a background thread. Returns (thread, instance_box);
    the box receives the HTTP server once it is listening, so the real bound port is known."""
    instance_box = {}
    sys.path.insert(0, str(APP_DIR))
    os.environ.setdefault('PI_PLANNER_DB', str(DB_PATH))
    import server
    original = server.open_local_server

    def capturing(*args, **kwargs):
        srv = original(*args, **kwargs)
        instance_box['server'] = srv
        return srv

    server.open_local_server = capturing
    thread = threading.Thread(target=server.main, args=(['--edition', 'sandbox', '--port', str(port)],),
                              name='pi-planner-server', daemon=True)
    thread.start()
    return thread, instance_box


def wait_health(url, timeout=90):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if desktop_state.health_ok(url):
            return True
        time.sleep(0.25)
    return False


def server_stop(thread, instance_box):
    """Stop the planner server cleanly; never leave it running behind a closed window."""
    srv = instance_box.get('server')
    if srv is not None:
        try:
            srv.shutdown()
        except Exception:
            pass
    thread.join(timeout=5)
    if thread.is_alive():
        os._exit(0)  # nothing can close it: leave the process (SQLite WAL keeps the data safe)


# ---- Window backends -----------------------------------------------------------------

def webview_open(url):
    import webview
    window = webview.create_window('PI Planner', url, width=1440, height=900, min_size=(1024, 640))
    webview.start(gui='edgechromium')  # returns after the window is closed


def edge_exe():
    for base in (os.environ.get('ProgramFiles(x86)'), os.environ.get('ProgramFiles')):
        if not base:
            continue
        candidate = Path(base) / 'Microsoft' / 'Edge' / 'Application' / 'msedge.exe'
        if candidate.is_file():
            return str(candidate)
    return ''


def edge_profile():
    return str(desktop_state.STATE_DIR / 'edge-profile')


def edge_using_profile(profile):
    """Whether any msedge process is still using this app's profile. True when the
    answer cannot be read, so the server is never stopped under an open window."""
    command = ("Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | "
               "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:PLANNER_EDGE_PROFILE) } | "
               "Measure-Object | Select-Object -ExpandProperty Count")
    try:
        result = subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', command],
                                capture_output=True, timeout=20, env={**os.environ, "PLANNER_EDGE_PROFILE": profile},
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode != 0 or not result.stdout.strip().isdigit():
            return True  # could not ask: keep the server running
        return int(result.stdout.strip()) > 0
    except Exception:
        return True  # fail open


def edge_watch(process, profile):
    """Wait until the app window(s) of this profile are closed. The launched process is
    usually the profile's main process (alive until the last app window closes). When it
    exits at once, Edge handed the window to an earlier process: fall back to asking
    Windows which processes use the profile, and keep the server while that is unknown."""
    grace = time.monotonic() + 4
    while time.monotonic() < grace and process.poll() is None:
        time.sleep(0.25)
    if process.poll() is None:
        # Our process owns the window: its exit means the window closed.
        closed_for = 0
        while True:
            time.sleep(1.0)
            if process.poll() is None:
                closed_for = 0
                continue
            closed_for += 1
            if closed_for >= 2:
                return True
    # Delegated to an already-running Edge. Only WMI can tell when it closes.
    print('The PI Planner window joined an earlier Edge process; the server keeps running while the window is open.', flush=True)
    closed_for = 0
    while True:
        time.sleep(1.0)
        if edge_using_profile(profile):
            closed_for = 0
            continue
        closed_for += 1
        if closed_for >= 2:
            return True


def edge_open(url, profile):
    """Open the app in an Edge app-mode window and wait until it is closed."""
    exe = edge_exe()
    if not exe:
        return False
    process = subprocess.Popen([exe, '--app=' + url, '--user-data-dir=' + profile,
                                '--window-size=1440,900', '--no-first-run', '--no-default-browser-check'],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return edge_watch(process, profile)


def browser_open(url):
    import webbrowser
    webbrowser.open(url)
    return True


# ---- Electron (PI Planner 5 Desktop) -----------------------------------------------------

ELECTRON_APP = ROOT / 'desktop' / 'electron'
# electron.exe from `npm install` in desktop/electron runs the app's current source files.
DEV_EXE = ELECTRON_APP / 'node_modules' / 'electron' / 'dist' / 'electron.exe'
# The standalone build (npm run build in desktop/electron) carries its own copy of them.
PACKAGED_EXE = ROOT / 'desktop' / 'PI Planner 5 Desktop' / 'PI Planner 5 Desktop.exe'
ELECTRON_STOP_GRACE_SECONDS = 15


def electron_exe():
    """The source run when npm install was done here (never a stale build), else the standalone build
    (a release package has only that), else ''."""
    if DEV_EXE.is_file():
        return str(DEV_EXE)
    return str(PACKAGED_EXE) if PACKAGED_EXE.is_file() else ''


def electron_app_args():
    """The app folder to pass to electron.exe; a standalone build needs none."""
    return [] if electron_exe() == str(PACKAGED_EXE) else [str(ELECTRON_APP)]


def electron_command(args):
    command = [electron_exe(), *electron_app_args(), f'--parent-pid={os.getpid()}', f'--python={sys.executable}']
    if args.port:
        command.append(f'--port={args.port}')
    return command


def electron_request_quit():
    """Ask the running Electron app to quit cleanly: a second launch with --quit is handed to it."""
    try:
        subprocess.run([electron_exe(), *electron_app_args(), '--quit'], cwd=str(ROOT), timeout=30,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        pass


def electron_open(args):
    """Run the Electron app and wait for it. Its output goes straight to this script's output (the
    menu reads it). Ctrl+C (the menu's Stop) asks it to quit cleanly, then ends it after a grace period.
    Raises OSError when it cannot be started."""
    if not electron_exe():
        raise OSError('Electron is not installed; run npm install in desktop\\electron')
    os.environ.setdefault('PI_PLANNER_DB', str(DB_PATH))
    process = subprocess.Popen(electron_command(args), cwd=str(ROOT), stdin=subprocess.DEVNULL)
    stopping_since = None
    while True:
        try:
            return process.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            if stopping_since is not None and time.monotonic() - stopping_since > ELECTRON_STOP_GRACE_SECONDS:
                process.terminate()
                return process.wait()
        except KeyboardInterrupt:
            if stopping_since is None:
                stopping_since = time.monotonic()
                print('Stopping PI Planner…', flush=True)
                electron_request_quit()


# ---- Main ----------------------------------------------------------------------------

def run(argv=None):
    parser = argparse.ArgumentParser(description='Run PI Planner in its own desktop window.')
    parser.add_argument('--port', type=int, default=0, help='Fixed local port (default: any free port).')
    parser.add_argument('--window', choices=('auto', 'electron', 'webview', 'edge', 'browser'), default='auto',
                        help='Window backend (default: auto).')
    parser.add_argument('--check', action='store_true',
                        help='Start the server, verify readiness, and exit without opening a window.')
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535:
        parser.error('--port must be between 0 and 65535.')

    window = args.window
    if window == 'auto' and not args.check and not FROZEN and electron_exe():
        window = 'electron'
    if window == 'electron' and not args.check:
        try:
            return electron_open(args)
        except OSError as error:
            print(f'The Electron window failed to start ({error}). Falling back to the native window.', flush=True)
            window = 'auto'

    thread = instance_box = None
    # Reuse a server that is still running from an earlier launch (its window may have
    # outlived its console); an explicit --port always starts its own server.
    reuse = None if (args.check or args.port) else desktop_state.running_server_port()
    if reuse:
        url = f'http://127.0.0.1:{reuse}'
        print(f'Reusing the PI Planner server already running at {url}', flush=True)
    else:
        port = args.port or free_port()
        print('Starting PI Planner…', flush=True)
        thread, instance_box = server_start(port)
        deadline = time.monotonic() + 90
        while instance_box.get('server') is None:
            if not thread.is_alive() or time.monotonic() > deadline:
                print('PI Planner could not start. Run Start PI Planner 5.bat and choose 1 to see the error details.', file=sys.stderr)
                return 1
            time.sleep(0.2)
        url = f'http://127.0.0.1:{instance_box["server"].server_port}'
        if not wait_health(url):
            print('PI Planner started but did not answer its health check.', file=sys.stderr)
            server_stop(thread, instance_box)
            return 1
        if not args.check:
            desktop_state.remember_port(instance_box['server'].server_port)
        print(f'PI Planner is ready at {url}', flush=True)

    if args.check:
        print('Desktop check OK: server started, migrated and answered /api/health.')
        server_stop(thread, instance_box)
        print('Desktop check finished: server stopped cleanly.')
        return 0

    if window in ('auto', 'electron'):
        if not FROZEN:
            try:
                import webview  # noqa: F401
                window = 'webview'
            except ImportError:
                window = 'edge' if edge_exe() else 'browser'
        else:
            # A packaged exe prefers Edge app mode: no native-window DLL to bundle.
            window = 'edge' if edge_exe() else 'browser'

    opened = False
    try:
        if window == 'webview':
            print('Opening the native PI Planner window. Close the window to stop PI Planner.', flush=True)
            webview_open(url)
            opened = True
        elif window == 'edge':
            print('Opening PI Planner in an Edge app window. Close the window to stop PI Planner.', flush=True)
            opened = edge_open(url, edge_profile())
        else:
            print('Opening PI Planner in your default browser. Close the browser window, or press Ctrl+C here to stop.', flush=True)
            browser_open(url)
            while (thread is None or thread.is_alive()):
                time.sleep(0.5)
            opened = True
    except (ImportError, OSError, RuntimeError) as error:
        print(f'The preferred window backend failed ({error}). Falling back to Edge app mode.', flush=True)
        if edge_exe():
            opened = edge_open(url, edge_profile())

    if not opened:
        print('Opening PI Planner in your default browser instead.', flush=True)
        browser_open(url)
        while (thread is None or thread.is_alive()):
            time.sleep(0.5)

    if thread is None:
        # Reused someone else's server: leave it to its own watcher; nothing to stop here.
        print('PI Planner window closed.', flush=True)
        return 0
    print('PI Planner window closed; stopping the server…', flush=True)
    server_stop(thread, instance_box)
    print('PI Planner stopped.', flush=True)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(run())
    except KeyboardInterrupt:
        print('PI Planner stopped.')
        sys.exit(0)
