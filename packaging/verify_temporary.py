"""Verify a ZIP against pi planner 5 and exercise its launcher with disposable data."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import queue
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def start(command, cwd, env):
    process = subprocess.Popen(command, cwd=cwd, env=env, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, text=True, encoding='utf-8')
    messages = queue.Queue()
    worker = threading.Thread(target=lambda: [messages.put(line) for line in process.stdout], daemon=True)
    worker.start()
    lines = []
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        try:
            line = messages.get(timeout=.5)
        except queue.Empty:
            if process.poll() is not None:
                break
            continue
        lines.append(line)
        found = re.search(r'PI Planner: (http://127.0.0.1:\d+)', line)
        if found:
            return process, worker, found[1]
    process.terminate()
    process.wait(timeout=10)
    worker.join(timeout=2)
    process.stdout.close()
    raise AssertionError('Startup failed:\n' + ''.join(lines))


def stop(process, worker):
    process.terminate()
    process.wait(timeout=10)
    worker.join(timeout=2)
    process.stdout.close()


def verify(archive):
    archive = Path(archive).resolve()
    with tempfile.TemporaryDirectory(prefix='pi-planning-parity-') as temp:
        base = Path(temp)
        with zipfile.ZipFile(archive) as z:
            assert z.testzip() is None
            for name in z.namelist():
                relative = Path(name)
                assert not relative.is_absolute() and '..' not in relative.parts
                assert not any(p in {'.git', 'node_modules', '__pycache__', 'tests', 'changelog', 'uploads', 'backups'} for p in relative.parts)
                assert '.sqlite3' not in name and not name.endswith('.bak') and '.local.' not in name
            z.extractall(base / 'extracted')
            entries = len(z.namelist())
        package = base / 'extracted' / archive.stem
        source = ROOT / 'app'
        for file in package.rglob('*'):
            if not file.is_file():
                continue
            rel = file.relative_to(package)
            if rel.as_posix() in {'web/app.js', 'web/planner.html'}:
                continue
            original = source / rel
            if original.is_file():
                assert file.read_bytes() == original.read_bytes(), f'Reference mismatch: {rel}'
        old_nav = "if(window.PIPlannerTemporary)return ['Planning','Sprint','Capacity calculator','CTO Approval','Settings'].filter(x=>['Sprint','Capacity calculator'].includes(x)?window.PIPlannerAccess?.can('view')!==false:window.PIPlannerAccess?.canScreen(x)!==false);"
        new_nav = "if(window.PIPlannerTemporary)return ['Planning','CTO Approval','Settings'].filter(x=>window.PIPlannerAccess?.canScreen(x)!==false);"
        assert (package / 'web/app.js').read_text(encoding='utf-8') == (source / 'web/app.js').read_text(encoding='utf-8').replace(old_nav, new_nav, 1)
        home = base / 'package-data'
        home.mkdir()
        database = home / 'planner.sqlite3'
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('CREATE TABLE stories (key TEXT PRIMARY KEY, data TEXT NOT NULL)')
            db.execute('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)')
            db.execute("INSERT INTO metadata VALUES ('package-sentinel', 'preserved')")
            story = {'Issue Key': 'KEEP-1', 'Summary': 'Existing saved story', 'Team': 'Framework', 'Basket': '2603', 'Dev Stage': '2603-01', 'Source': 'Jira', 'Dev Time': 12}
            db.execute('INSERT INTO stories VALUES (?,?)', ('KEEP-1', json.dumps(story)))
        env = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'PYTHONDONTWRITEBYTECODE': '1', 'PI_PLANNER_HOME': str(home)}
        proc, worker, address = start([sys.executable, 'launcher.py', '--no-adopt', '--port', '0'], package, env)
        reference = reference_worker = None
        full_reference = full_worker = None
        try:
            def get(path):
                with urllib.request.urlopen(address + path, timeout=5) as response:
                    return response.read()
            assert b'PIPlannerTemporary=true' in get('/edition.js')
            assert b'id="content"' in get('/')
            assert b'login-root' in get('/login.html')
            for path in ['/planner.html', '/excel', '/spreadsheet.html', '/themes.css', '/settings.css', '/people.js']:
                assert get(path), path
            for path in ['/combiner', '/polls.html', '/story/KEEP-1', '/capacity-calculator.html']:
                try:
                    get(path)
                except urllib.error.HTTPError as error:
                    assert error.code == 403, path
                else:
                    raise AssertionError('Hidden standalone page accessible: ' + path)
            expected = json.loads((package / 'release.json').read_text(encoding='utf-8'))
            assert json.loads(get('/api/version'))['version'] == expected['version']
            assert not (package / 'planner.sqlite3').exists()
            assert len(list((home / 'backups').glob('*.sqlite3'))) == 1
            assert list((home / 'backups/upgrades').glob('before-upgrade-*/manifest.json'))
            with closing(sqlite3.connect(database)) as db:
                assert db.execute('PRAGMA user_version').fetchone()[0] == 4
                assert db.execute("SELECT value FROM metadata WHERE key='package-sentinel'").fetchone()[0] == 'preserved'
                assert json.loads(db.execute("SELECT data FROM stories WHERE key='KEEP-1'").fetchone()[0])['Summary'] == 'Existing saved story'
                assert db.execute("SELECT 1 FROM sqlite_master WHERE name='private_story_drafts'").fetchone()
            guard_home = base / 'occupied-port-data'
            guard = subprocess.run([sys.executable, 'launcher.py', '--no-adopt', '--port', address.rsplit(':', 1)[1]],
                                   cwd=package, env={**env, 'PI_PLANNER_HOME': str(guard_home)}, capture_output=True, text=True, encoding='utf-8', timeout=10)
            assert guard.returncode == 1 and 'already running' in guard.stdout and not guard_home.exists()
            reference, reference_worker, reference_address = start(
                [sys.executable, '-B', 'server.py', '--edition', 'temporary', '--port', '0'], source,
                {**env, 'PI_PLANNER_DB': str(base / 'reference.sqlite3')})
            browser = subprocess.run(['node', 'tests/temporary-planning-parity.browser.cjs'], cwd=ROOT,
                                     env={**env, 'REFERENCE_TEST_URL': reference_address, 'TEMPORARY_TEST_URL': address},
                                     capture_output=True, text=True, encoding='utf-8', timeout=120)
            print(browser.stdout, end='')
            assert browser.returncode == 0, browser.stderr
            grouping = subprocess.run(['node', 'tests/planning-grouping.browser.cjs'], cwd=ROOT,
                                      env={**env, 'TEMPORARY_TEST_URL': address},
                                      capture_output=True, text=True, encoding='utf-8', timeout=90)
            print(grouping.stdout, end='')
            assert grouping.returncode == 0, grouping.stderr
            stages = subprocess.run(['node', 'tests/planning-stage-cells.browser.cjs'], cwd=ROOT,
                                    env={**env, 'TEMPORARY_TEST_URL': address},
                                    capture_output=True, text=True, encoding='utf-8', timeout=90)
            print(stages.stdout, end='')
            assert stages.returncode == 0, stages.stderr
            capacity_updates = subprocess.run(['node', 'tests/planning-capacity-update.browser.cjs'], cwd=ROOT,
                                              env={**env, 'TEMPORARY_TEST_URL': address},
                                              capture_output=True, text=True, encoding='utf-8', timeout=90)
            print(capacity_updates.stdout, end='')
            assert capacity_updates.returncode == 0, capacity_updates.stderr
            rows = subprocess.run(['node', 'tests/planning-row-redraw.browser.cjs'], cwd=ROOT,
                                  env={**env, 'TEMPORARY_TEST_URL': address},
                                  capture_output=True, text=True, encoding='utf-8', timeout=120)
            print(rows.stdout, end='')
            assert rows.returncode == 0, rows.stderr
            resize = subprocess.run(['node', 'tests/column-resize.browser.cjs'], cwd=ROOT,
                                    env={**env, 'TEMPORARY_TEST_URL': address},
                                    capture_output=True, text=True, encoding='utf-8', timeout=90)
            print(resize.stdout, end='')
            assert resize.returncode == 0, resize.stderr
            full_reference, full_worker, full_address = start(
                [sys.executable, '-B', 'server.py', '--edition', 'full', '--port', '0'], source,
                {**env, 'PI_PLANNER_DB': str(base / 'full-reference.sqlite3')})
            columns = subprocess.run(['node', 'tests/temporary-columns.browser.cjs'], cwd=ROOT,
                                     env={**env, 'TEMPORARY_TEST_URL': address, 'FULL_EDITION_TEST_URL': full_address},
                                     capture_output=True, text=True, encoding='utf-8', timeout=90)
            print(columns.stdout, end='')
            assert columns.returncode == 0, columns.stderr
            startup = subprocess.run(['node', 'tests/workspace-startup.browser.cjs'], cwd=ROOT,
                                     env={**env, 'TEMPORARY_TEST_URL': address},
                                     capture_output=True, text=True, encoding='utf-8', timeout=120)
            print(startup.stdout, end='')
            assert startup.returncode == 0, startup.stderr
            workload = subprocess.run(['node', 'tests/team-workload.browser.cjs'], cwd=ROOT,
                                      env={**env, 'TEMPORARY_TEST_URL': address},
                                      capture_output=True, text=True, encoding='utf-8', timeout=90)
            print(workload.stdout, end='')
            assert workload.returncode == 0, workload.stderr
            column_search = subprocess.run(['node', 'tests/column-search.browser.cjs'], cwd=ROOT,
                                           env={**env, 'TEMPORARY_TEST_URL': address},
                                           capture_output=True, text=True, encoding='utf-8', timeout=90)
            print(column_search.stdout, end='')
            assert column_search.returncode == 0, column_search.stderr
        finally:
            if full_reference is not None:
                stop(full_reference, full_worker)
            if reference is not None:
                stop(reference, reference_worker)
            stop(proc, worker)
        # Reopening the same upgraded database is idempotent and preserves saved data.
        proc, worker, address = start([sys.executable, 'launcher.py', '--no-adopt', '--port', '0'], package, env)
        try:
            with closing(sqlite3.connect(database)) as db:
                assert db.execute("SELECT value FROM metadata WHERE key='package-sentinel'").fetchone()[0] == 'preserved'
                assert db.execute('PRAGMA user_version').fetchone()[0] == 4
        finally:
            stop(proc, worker)
        result = dict(package=archive.stem, archiveEntries=entries, zipMiB=round(archive.stat().st_size/1048576, 2),
                      checks='PASS: source parity, secret/data exclusions, extracted startup, temporary restrictions, legacy-data upgrade/backup, repeat startup, port guard, Planning/Settings browser parity, Stories grouping, stage-cell layout, stable capacity updates, row-level redraw parity, column resize grip, temporary column defaults/preferences, unchanged full edition, workspace startup readiness/failures/retry/background tabs and Development/Test/Analysis workload calculations')
        print(json.dumps(result))
        return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('archive')
    verify(parser.parse_args().archive)
