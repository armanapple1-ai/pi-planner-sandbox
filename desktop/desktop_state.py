"""State shared by the desktop launchers: the folder that keeps the desktop window's profile, and finding
a PI Planner server already running on this PC's database, so a launch (or launcher choice 1) reuses it
instead of starting a second one, which the database lock would refuse.

A server is reused only when its /api/health reports the same databaseId (a hash of the resolved
database path; desktop/electron/main/server.js computes the same value). Candidates: the port the
desktop app last used, then the release's default port (launcher choice 1 and the .bat use it).

PI_PLANNER_DESKTOP_STATE overrides the folder (portable drives, testing).
"""
import hashlib
import json
import os
from pathlib import Path

LOCALAPPDATA = os.environ.get('LOCALAPPDATA') or str(Path.home() / 'AppData' / 'Local')
STATE_DIR = Path(os.environ.get('PI_PLANNER_DESKTOP_STATE') or (Path(LOCALAPPDATA) / 'PI Planner 5 Desktop'))
APP_DIR = Path(__file__).resolve().parents[1] / 'app'


def default_database():
    return Path(os.environ.get('PI_PLANNER_DB') or (APP_DIR / 'planner.sqlite3'))


def default_port():
    try:
        return int(json.loads((APP_DIR / 'release.json').read_text(encoding='utf-8'))['defaultPort'])
    except (OSError, ValueError, KeyError, TypeError):
        return 0


def database_id(path):
    """The same value app/server.py reports as databaseId in /api/health."""
    # lower(), not casefold(): the same as JavaScript toLowerCase (server.js databaseId).
    resolved = str(Path(path).resolve()).lower()
    return hashlib.sha256(resolved.encode('utf-8')).hexdigest()[:16]


def server_health(url, timeout=3):
    from urllib.request import urlopen
    try:
        with urlopen(url + '/api/health', timeout=timeout) as response:
            health = json.load(response)
    except Exception:
        return None
    return health if isinstance(health, dict) else None


def health_ok(url, timeout=3):
    health = server_health(url, timeout)
    return bool(health) and health.get('ok') is True and health.get('database') == 'ok' and bool(health.get('version'))


def last_port_file():
    return STATE_DIR / 'last-port.txt'


def running_server_port(db=None):
    """The port of a healthy PI Planner server on this database (default: the launchers' one), or 0."""
    wanted = database_id(db or default_database())
    candidates = []
    try:
        candidates.append(int(last_port_file().read_text(encoding='utf-8').strip()))
    except (OSError, ValueError):
        pass
    candidates.append(default_port())
    for port in dict.fromkeys(candidates):
        if not 0 < port <= 65535:
            continue
        health = server_health(f'http://127.0.0.1:{port}')
        if (health and health.get('ok') is True and health.get('database') == 'ok' and health.get('version')
                and health.get('databaseId') == wanted):
            return port
    return 0


def remember_port(port):
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        last_port_file().write_text(str(port), encoding='utf-8')
    except OSError:
        pass
