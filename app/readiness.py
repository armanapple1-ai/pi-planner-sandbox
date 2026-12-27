"""Is this shared server ready for people? One list of checks, used three ways: printed when the server
starts, run on demand with `py server.py --check ...` (exit code 1 when something must be fixed), and shown
to admins on the Access screen's Server tab.

Each check is {'id', 'status': 'ok' | 'warn' | 'fail', 'title', 'detail'}. 'fail' means people can't use
the server safely as it is; 'warn' needs someone to look or decide. Nothing here changes data (at most a
missing backup or log folder is created), and the only network calls (Jira, the public address) are made
by --check, never by the running server.
"""
import json
import shutil
import socket
import sqlite3
import ssl
import sys
import tempfile
import urllib.error
import urllib.request
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

APP_DIR = Path(__file__).resolve().parent
MIN_PYTHON = (3, 11)
LOOPBACK = ('127.0.0.1', 'localhost', '::1')
# Anyone who signs in gets the default role, so on a shared server it should not include these.
BROAD = ('edit', 'refresh', 'import', 'export', 'settings', 'publish')
# What main() started with: db, backupDir, host, port, tls (cert, key), logDir.
CONFIG = {}
MARKS = {'ok': 'OK  ', 'warn': 'WARN', 'fail': 'FAIL'}


def configure(**options):
    CONFIG.clear()
    CONFIG.update(options)


def item(id_, status, title, detail=''):
    return {'id': id_, 'status': status, 'title': title, 'detail': detail}


def writable(folder):
    try:
        with tempfile.TemporaryFile(dir=folder, prefix='.pi-planner-check-'): return True
    except OSError: return False


def inside_app(path):
    try: return APP_DIR in Path(path).resolve().parents
    except OSError: return False


def python_version():
    found = '.'.join(map(str, sys.version_info[:3]))
    if sys.version_info[:2] < MIN_PYTHON:
        return item('python', 'fail', f'Python {found} is too old', 'Install Python 3.11 or newer for all users.')
    return item('python', 'ok', f'Python {found}')


def sqlite_features():
    """Community search needs FTS5, planning needs JSON functions, saves need UPSERT: try each."""
    try:
        with closing(sqlite3.connect(':memory:')) as c:
            c.execute('CREATE VIRTUAL TABLE words USING fts5(text)')
            c.execute("SELECT value FROM json_each('[1]')").fetchall()
            c.execute('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)')
            c.execute("INSERT INTO t VALUES ('a','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    except sqlite3.Error as error:
        return item('sqlite', 'fail', f'SQLite {sqlite3.sqlite_version} lacks something PI Planner needs',
                    f'{error}. Use a Python whose SQLite has full-text search (FTS5) and JSON functions, '
                    'such as the python.org installer.')
    return item('sqlite', 'ok', f'SQLite {sqlite3.sqlite_version} with full-text search')


def address():
    import hosting
    if not hosting.ACTIVE:
        return item('address', 'warn', 'Running for this computer only',
                    'Start with --public-url, the address people will open, to run as a shared server.')
    if not hosting.SECURE:
        return item('address', 'fail', f'{hosting.PUBLIC_ORIGIN} is plain HTTP',
                    'Jira passwords would cross the network unencrypted. Use an https:// address, served by a '
                    'reverse proxy or by PI Planner itself with --tls-cert and --tls-key.')
    return item('address', 'ok', f'People open {hosting.PUBLIC_ORIGIN}')


def listening():
    import hosting
    host, port = CONFIG.get('host', '127.0.0.1'), CONFIG.get('port')
    if not hosting.ACTIVE or port is None: return None
    if host in LOOPBACK:
        return item('listening', 'ok', f'Listening on {host}:{port}, for a reverse proxy on this computer',
                    'The proxy must pass the original Host header through. Examples are in the deploy folder.')
    if CONFIG.get('tls'):
        return item('listening', 'ok', f'Serving HTTPS itself on {host}:{port}')
    return item('listening', 'warn', f'Plain HTTP on {host}:{port} is open to other computers',
                'Only the reverse proxy should reach this port. Allow just the proxy in the firewall, or listen on '
                '127.0.0.1 with the proxy on this computer.')


def host_matches(host, name):
    host, name = host.lower(), name.lower()
    if name.startswith('*.'): return host.count('.') == name.count('.') and host.endswith(name[1:])
    return host == name


def certificate():
    tls = CONFIG.get('tls')
    if not tls: return None
    import hosting
    cert, key = tls
    try:
        ssl.create_default_context(ssl.Purpose.CLIENT_AUTH).load_cert_chain(cert, key)
    except (OSError, ssl.SSLError) as error:
        return item('certificate', 'fail', 'The HTTPS certificate or its key cannot be used', f'{cert}: {error}')
    try: info = ssl._ssl._test_decode_cert(cert)
    except Exception:
        return item('certificate', 'ok', 'The HTTPS certificate and key load', 'Its end date could not be read.')
    expires = datetime.fromtimestamp(ssl.cert_time_to_seconds(info['notAfter']), timezone.utc)
    days = (expires - datetime.now(timezone.utc)).days
    names = [value for kind, value in info.get('subjectAltName', ()) if kind == 'DNS']
    host = urlsplit(hosting.PUBLIC_ORIGIN).hostname or ''
    until = expires.strftime('%d %b %Y')
    if days < 0:
        return item('certificate', 'fail', f'The HTTPS certificate expired on {until}', 'Browsers refuse it. Ask IT for a new one.')
    if names and host and not any(host_matches(host, name) for name in names):
        return item('certificate', 'fail', f'The HTTPS certificate is not for {host}',
                    f'It names {", ".join(names[:5])}. Browsers refuse it for this address.')
    if days < 30:
        return item('certificate', 'warn', f'The HTTPS certificate expires in {days} days ({until})', 'Ask IT for a new one now.')
    return item('certificate', 'ok', f'HTTPS certificate valid until {until}')


def database(full):
    db = CONFIG.get('db')
    if not db: return None
    db = Path(db)
    folder = db.parent
    if not folder.is_dir():
        return item('database', 'fail', f'The data folder {folder} does not exist', 'Create it and give PI Planner\'s account change rights.')
    if not writable(folder):
        return item('database', 'fail', f'PI Planner cannot write to {folder}',
                    'The database, its write-ahead log, Community attachments and the AI key live there. '
                    'Give the account PI Planner runs as change rights on the folder.')
    if inside_app(db):
        return item('database', 'warn', f'The database is inside the app folder ({db})',
                    'Upgrading the app could replace it. Set PI_PLANNER_DB to a data folder outside the app '
                    '(the Windows installer uses C:\\ProgramData\\PI Planner).')
    if not db.exists():
        return item('database', 'ok', f'A new database will be created at {db}')
    detail = ''
    size = round(db.stat().st_size / 1048576, 1)
    if full:
        try:
            with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True, timeout=10)) as c:
                result = c.execute('PRAGMA quick_check').fetchone()[0]
        except sqlite3.Error as error:
            return item('database', 'fail', f'The database {db} cannot be read', str(error))
        if result != 'ok':
            return item('database', 'fail', 'The database failed its integrity check',
                        f'{result[:200]}. Stop PI Planner and restore the newest backup (docs/shared-server.md).')
        detail = 'Integrity check passed.'
    return item('database', 'ok', f'Database {db} ({size} MB)', detail)


def disk():
    db = CONFIG.get('db')
    if not db: return None
    try: free = shutil.disk_usage(Path(db).parent).free / 2 ** 30
    except OSError: return None
    if free < 0.5:
        return item('disk', 'fail', f'Only {free:.1f} GB free on the data drive', 'Saves, backups and attachments will start failing.')
    if free < 2:
        return item('disk', 'warn', f'{free:.1f} GB free on the data drive', 'Backups and Community attachments grow over time.')
    return item('disk', 'ok', f'{free:.1f} GB free on the data drive')


def database_schema():
    import database_upgrades
    db = CONFIG.get('db')
    if not db: return None
    try: state = database_upgrades.status(db)
    except (OSError, sqlite3.Error, ValueError) as error:
        return item('schema', 'fail', 'Cannot read database schema version', str(error))
    if state['blocked']:
        return item('schema', 'fail', 'A previous database upgrade/startup failed',
                    'Investigate the .upgrade-failed.json marker and service logs; retry offline explicitly with --retry-upgrade.')
    if not state['compatible']:
        return item('schema', 'fail', 'Database is newer than this application',
                    'Use a compatible application. Never downgrade a live database in place.')
    if not state['exists']:
        return item('schema', 'fail', 'Shared database is missing',
                    'Check the data path or restore a backup. For an intentional first setup use --upgrade-only --allow-new-database.')
    if state['upgradePending']:
        return item('schema', 'warn', f"Database schema {state['schema']} needs an upgrade to {state['supportedSchema']}",
                    'Stop the server and test the new version on a recovery copy before upgrading live data.')
    return item('schema', 'ok', f"Database schema {state['schema']} is compatible")


def backups(running):
    folder = CONFIG.get('backupDir')
    if not folder: return None
    import backups as backup_jobs
    folder = Path(folder)
    try: folder.mkdir(parents=True, exist_ok=True)
    except OSError: pass
    if not folder.is_dir() or not writable(folder):
        return item('backups', 'fail', f'PI Planner cannot write backups to {folder}', 'Give its account change rights on the folder.')
    state = backup_jobs.status()
    utc = lambda stamp: stamp.replace('T', ' ').replace('Z', ' UTC')
    if running and state['state'] == 'failing':
        return item('backups', 'fail', 'The last backup failed', f"{state['lastError']} ({utc(state['lastErrorAt'])})")
    if running and state['lastSuccess']:
        return item('backups', 'ok', f"Last backup {utc(state['lastSuccess'])}",
                    f"{folder}, every {state['everyMinutes']} minutes, keeping {state['keep']}. Include this folder in the company's server backups.")
    found = sorted(folder.glob(f'{backup_jobs.PREFIX}*{backup_jobs.SUFFIX}'))
    if found:
        return item('backups', 'ok', f'Newest backup {found[-1].name}', f"{folder}. Include it in the company's server backups.")
    return item('backups', 'ok', f'Backups go to {folder}', "The first is made at start. Include the folder in the company's server backups.")


def owners():
    from access_control import load_owners, policy_path
    from jira_client import JiraError
    path = policy_path()
    try: found = load_owners()
    except JiraError:
        return item('owners', 'fail', f'The owner file {path} cannot be read',
                    'Every request answers "Application access policy is unavailable" until it is fixed. '
                    'It should look like {"owners": ["jira.username"]}.')
    if not found:
        return item('owners', 'warn', 'No owners are listed', f'Add at least one Jira username to {path}, or no one can manage access.')
    if inside_app(path):
        return item('owners', 'warn', f'Owners: {", ".join(found)}',
                    f'The owner file is inside the app folder ({path}); an upgrade could replace it. '
                    'Set PI_PLANNER_ACCESS_POLICY to a copy in the data folder.')
    return item('owners', 'ok', f'Owners: {", ".join(found)}', f'Change them in {path}.')


def access():
    import hosting
    db = CONFIG.get('db')
    if not hosting.ACTIVE or not db or not Path(db).exists(): return None
    import access_store
    from access_control import ALL_IDS, LABELS
    try:
        with closing(sqlite3.connect(db, timeout=10)) as c: state = access_store.load_state(c)
    except sqlite3.Error:
        return item('access', 'ok', 'Access rules are created at the first start')
    role = state['roles'].get(state['defaultRole'])
    if role is None:
        return item('access', 'fail', 'The default role is missing', 'Choose a default role in Access, Settings.')
    granted = ALL_IDS if role['locked'] else role['permissions']
    broad = [LABELS[p] for p in BROAD if p in granted and p != 'publish']
    if broad:
        return item('access', 'warn', f'Everyone who signs in gets {", ".join(broad)}',
                    f'The default role "{role["name"]}" applies to anyone without a role. In Access, Settings, choose '
                    'a narrower default such as Viewer, and give people Planner or Publisher roles.')
    return item('access', 'ok', f'Access rules apply; new people get the "{role["name"]}" role',
                ', '.join(LABELS[p] for p in ALL_IDS if p in granted) or 'No permissions.')


def outlook():
    import hosting
    if not hosting.ACTIVE: return None
    return item('outlook', 'ok', 'Outlook search is off', 'It would read the server\'s mailbox. Attaching approval emails still works.')


def web_files():
    missing = [name for name in ('index.html', 'login.html', 'planner.html', 'app.js') if not (APP_DIR / 'web' / name).is_file()]
    if missing:
        return item('files', 'fail', 'The app is incomplete', f'Missing in {APP_DIR / "web"}: {", ".join(missing)}. Copy the whole app folder again.')
    return item('files', 'ok', 'App files are complete')


def logs():
    folder = CONFIG.get('logDir')
    if not folder: return None
    folder = Path(folder)
    try: folder.mkdir(parents=True, exist_ok=True)
    except OSError: pass
    if not folder.is_dir() or not writable(folder):
        return item('logs', 'fail', f'PI Planner cannot write request logs to {folder}', 'Give its account change rights on the folder.')
    return item('logs', 'ok', f'Request logs go to {folder}', 'One file a day, kept 30 days.')


def port():
    import hosting
    host, number = CONFIG.get('host', '127.0.0.1'), CONFIG.get('port')
    if not hosting.ACTIVE or not number: return None
    family = socket.AF_INET6 if ':' in host else socket.AF_INET
    try:
        with closing(socket.socket(family, socket.SOCK_STREAM)) as s: s.bind((host, number))
    except OSError:
        return item('port', 'warn', f'Port {number} on {host} is in use',
                    'Expected when PI Planner is already running. Otherwise stop the program using it or choose another --port.')
    return item('port', 'ok', f'Port {number} on {host} is free')


def fetch(url, timeout=10):
    request = urllib.request.Request(url, headers={'Accept': 'application/json', 'User-Agent': 'PI Planner readiness check'})
    with urllib.request.urlopen(request, timeout=timeout, context=ssl.create_default_context()) as response:
        return json.loads(response.read(65536) or b'null')


def trust_problem(error):
    reason = getattr(error, 'reason', error)
    return isinstance(reason, ssl.SSLCertVerificationError) or 'CERTIFICATE_VERIFY_FAILED' in str(reason)


def jira():
    """One anonymous request, the same way the planner connects: HTTPS with this computer's trusted certificates."""
    from jira_client import BASE_URL
    try: info = fetch(BASE_URL + '/rest/api/2/serverInfo')
    except urllib.error.HTTPError as error:
        if error.code in (401, 403): return item('jira', 'ok', f'Jira answers at {BASE_URL}')
        return item('jira', 'warn', f'Jira answered HTTP {error.code}', BASE_URL)
    except (urllib.error.URLError, OSError, ValueError) as error:
        if trust_problem(error):
            return item('jira', 'fail', "Jira's HTTPS certificate is not trusted on this server",
                        "Sign-in will fail. Install the company's root certificate in this server's certificate store.")
        return item('jira', 'fail', f'Jira cannot be reached from this server ({BASE_URL})', str(getattr(error, 'reason', error)))
    version = info.get('version') if isinstance(info, dict) else None
    return item('jira', 'ok', f'Jira {version or ""} answers at {BASE_URL}'.replace('  ', ' '))


def public():
    """Through the reverse proxy, as a browser would: the address, its certificate and the Host header."""
    import hosting
    if not hosting.ACTIVE: return None
    url = hosting.PUBLIC_ORIGIN + '/api/health'
    try: answer = fetch(url, timeout=5)
    except urllib.error.HTTPError as error:
        return item('public', 'fail', f'{url} answered HTTP {error.code}',
                    'Check that the proxy forwards to PI Planner and passes the original Host header.')
    except (urllib.error.URLError, OSError, ValueError) as error:
        if trust_problem(error):
            return item('public', 'fail', f'The certificate at {hosting.PUBLIC_ORIGIN} is not trusted', 'Browsers will warn people too.')
        return item('public', 'warn', f'{hosting.PUBLIC_ORIGIN} does not answer yet',
                    f'{getattr(error, "reason", error)}. Run this check again once PI Planner and the proxy are running.')
    if not isinstance(answer, dict) or not answer.get('ok'):
        return item('public', 'fail', f'{url} answered, but not as a healthy PI Planner', json.dumps(answer)[:200])
    return item('public', 'ok', f'{hosting.PUBLIC_ORIGIN} answers with PI Planner {answer.get("version", "")}')


def run(full=False, network=False, running=False):
    """Every check that applies. full: also the database integrity check. network: Jira, the port and the
    public address (only --check does this). running: inside the running server (backup results are known)."""
    checks = [python_version(), sqlite_features(), web_files(), address(), listening(), certificate(),
              database(full), database_schema(), disk(), backups(running), logs(), owners(), access(), outlook()]
    if network: checks += [port(), jira(), public()]
    return [c for c in checks if c is not None]


def verdict(checks):
    fails = sum(c['status'] == 'fail' for c in checks)
    warns = sum(c['status'] == 'warn' for c in checks)
    if fails: return f'Not ready: {fails} problem{"s" if fails > 1 else ""} to fix' + (f', {warns} to look at.' if warns else '.')
    if warns: return f'Ready, with {warns} thing{"s" if warns > 1 else ""} to look at.'
    return 'Ready.'


def report(checks):
    """Plain ASCII, so a service log in any code page can hold it."""
    lines = []
    for c in checks:
        lines.append(f"  {MARKS[c['status']]}  {c['title']}")
        if c['detail'] and c['status'] != 'ok': lines.append(f"        {c['detail']}")
    lines.append(verdict(checks))
    return '\n'.join(lines)
