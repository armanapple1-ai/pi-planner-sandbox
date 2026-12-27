"""Build and smoke-test a full PI Planner snapshot. Does not stamp a release."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import build_opener, ProxyHandler, Request
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT.parent / 'PIPlanner-releases'
DESKTOP = 'desktop/PI Planner 5 Desktop/'
RUNTIME = 'automation/runtime/python/'
STATIC = {'.css', '.js', '.html', '.woff2', '.woff', '.ttf', '.png', '.svg',
          '.mp4', '.ico', '.jpg', '.jpeg', '.gif', '.webp'}
SKIP = {'node_modules', 'tests', 'test', 'changelog', 'backups', 'community-files',
        'uploads', '__pycache__', 'logs', 'recovery'}
REQUIRED = (
    'app/server.py', 'app/web/index.html', 'app/web/login.html', 'app/web/planner.html',
    'app/pi_plan.py', 'app/web/pi-plan.js', 'app/web/pi-plan-model.js', 'app/web/pi-plan.css',
    'app/web/app.js', 'app/web/media/landing.mp4',
    'app/web/desktop/titlebar-model.js', 'app/web/desktop/quick-find-model.js',
    'app/web/stage-plan-worker.js', 'app/web/stage-snapshot-worker.js',
    'desktop/pi-planner-menu.pyw', 'desktop/open-local.py', 'desktop/pi-planner-desktop.py',
    'desktop/desktop_state.py', DESKTOP + 'PI Planner 5 Desktop.exe',
    DESKTOP + 'resources/app/main/main.js', RUNTIME + 'python.exe', RUNTIME + 'python312.zip',
    'automation/run.py', 'automation/notify.py', 'automation/schedules.py',
    'automation/remote_list.py', 'automation/automation_core.py', 'automation/Daily Remote List.py',
    'automation/Weekend Remote List.py', 'automation/oncall_onsite_with_archive.py',
    'deploy/windows/run-hosting-cmd.bat', 'chrome-extension/manifest.json',
    'jarvis/src/jarvis/__main__.py', 'jarvis/adapters/pi_planner/client.py',
    'jarvis/simulation/dataset.py', 'jarvis/src/jarvis/ui/static/b-nazanin-bold.woff2',
)


def allowed(name):
    parts = name.lower().split('/')
    return (not any(p.startswith('.') or not p or p in SKIP for p in parts)
            and not re.search(r'[:\\]|\.(?:sqlite3?|db|bak|local|secret|key|pem|cer|pfx|p12|log|pyc)(?:$|[.-])',
                              name, re.I)
            and parts[-1] != 'release.py'
            and (not name.lower().endswith('.zip') or name == RUNTIME + 'python312.zip'))


def contents(root):
    for pattern in ('app/*.py', 'desktop/*.py', 'desktop/*.pyw', 'desktop/*.ico', 'desktop/*.png',
                    'automation/*.py', 'deploy/windows/*.py', 'deploy/windows/*.bat',
                    'deploy/windows/*.ps1', 'deploy/iis/*.config', 'deploy/linux/*.service',
                    'deploy/nginx/*.conf', 'chrome-extension/vendor/*.js',
                    'jarvis/src/**/*.py', 'jarvis/src/jarvis/ui/static/*', 'jarvis/adapters/**/*.py',
                    'jarvis/adapters/outlook_addin/*.cs', 'jarvis/adapters/outlook_addin/*.csproj',
                    'jarvis/adapters/outlook_addin/*.xml', 'jarvis/adapters/outlook_addin/*.ps1',
                    'jarvis/adapters/outlook_addin/*.md', 'jarvis/simulation/*.py',
                    'jarvis/samples/*.json', 'jarvis/scripts/*.ps1', 'jarvis/scripts/*.py',
                    'jarvis/docs/*.md'):
        for path in root.glob(pattern):
            name = path.relative_to(root).as_posix()
            if path.is_file() and allowed(name):
                yield name, path
    for name in ('release.json', 'org-config.json', 'resource_catalog.json', 'basket_schedule.json',
                 'jira_field_catalog.json', 'requirements.txt', 'outlook_bridge.ps1',
                 'Send to PI Planner.cmd'):
        yield 'app/' + name, root / 'app' / name
    for name in ('manifest.json', 'background.js', 'content.js', 'core.js', 'extension.css', 'README.md'):
        yield 'chrome-extension/' + name, root / 'chrome-extension' / name
    for path in (root / 'app/web').rglob('*'):
        name = path.relative_to(root).as_posix()
        if allowed(name) and (path.suffix.lower() in STATIC or path.name == 'ai-agents-demo.json'
                              or path.name.endswith(('LICENSES.txt', '.LEGAL.txt'))):
            yield name, path
    # Only the prebuilt dependencies on the reviewed list, never runtime caches or user files.
    for name in (root / 'packaging/runtime-files.txt').read_text(encoding='utf-8').splitlines():
        if not name.startswith((RUNTIME, DESKTOP)):
            raise ValueError(f'Unexpected runtime file: {name}')
        yield name, root / name
    # Electron ships unpacked. Pick up edits even if the portable executable was built earlier.
    electron = root / 'desktop/electron'
    for folder in ('main', 'preload'):
        for path in (electron / folder).rglob('*.js'):
            name = path.relative_to(electron).as_posix()
            if allowed(name):
                yield DESKTOP + 'resources/app/' + name, path
    yield 'Start PI Planner.bat', root / 'Start PI Planner 5.bat'
    yield 'launcher.py', root / 'packaging/launcher.py'
    yield 'START-HERE.txt', root / 'packaging/START-HERE.txt'
    yield 'app/access-policy.json', root / 'packaging/access-policy.json'
    yield 'app/issue-story.local.example.json', root / 'app/issue-story.local.example.json'


def checked_entries(root):
    entries = {}
    seen = set()
    for name, src in contents(root):
        if ((not allowed(name) and name != 'app/issue-story.local.example.json')
                or name.casefold() in seen or not src.is_file() or src.resolve() != src):
            raise ValueError(f'Missing, linked or unexpected package file: {src}')
        entries[name] = src
        seen.add(name.casefold())
    for name in REQUIRED:
        if name not in entries or not entries[name].stat().st_size:
            raise ValueError(f'Missing required release asset: {name}')
    return entries


def smoke_test(folder, home, version):
    # No inherited data paths, account configuration, proxies or automatic adoption.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('PI_PLANNER_', 'STORY_PLANNER_'))}
    env['PI_PLANNER_HOME'] = str(home)
    command = [sys.executable, '-I', '-B', '-X', 'utf8', 'launcher.py', '--port', '0',
               '--no-adopt', '--exit-with-parent', '--jira-traffic', 'off']
    log = folder.parent / 'smoke.log'
    with log.open('wb') as stream, subprocess.Popen(
            command, cwd=folder, env=env, stdin=subprocess.PIPE, stdout=stream, stderr=stream) as server:
        try:
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline and server.poll() is None:
                match = re.search(rb'PI Planner: (http://127\.0\.0\.1:\d+)\r?\n', log.read_bytes())
                if match:
                    break
                time.sleep(.1)
            else:
                raise RuntimeError('Packaged server did not start.\n' + log.read_text(encoding='utf-8', errors='replace')[-1600:])
            url = match[1].decode()
            opener = build_opener(ProxyHandler({}))
            with opener.open(url + '/api/version', timeout=8) as response:
                if json.load(response)['version'] != version:
                    raise RuntimeError('Packaged version mismatch.')
            with opener.open(url + '/api/health', timeout=8) as response:
                if json.load(response).get('sandboxOnly') is not True:
                    raise RuntimeError('Packaged server did not start in sandbox-only mode.')
            with opener.open(url + '/api/config', timeout=8) as response:
                if json.load(response).get('sandboxOnly') is not True:
                    raise RuntimeError('Packaged /api/config missing sandboxOnly: true.')
            with opener.open(url + '/org-config.js', timeout=8) as response:
                if b'PIPlannerConfig' not in response.read():
                    raise RuntimeError('Packaged /org-config.js did not load.')
            # Live Jira sign-in must be blocked in sandbox-only mode.
            request = Request(url + '/api/jira/connect', b'{"username":"demo","password":"demo"}',
                              {'Content-Type': 'application/json', 'Origin': url, 'Sec-Fetch-Site': 'same-origin'})
            try:
                with opener.open(request, timeout=8):
                    raise RuntimeError('Packaged server unexpectedly allowed /api/jira/connect.')
            except HTTPError as error:
                payload = json.loads(error.read().decode('utf-8', errors='replace') or '{}')
                if error.code != 403 or payload.get('code') != 'SANDBOX_ONLY':
                    raise RuntimeError(f'Unexpected /api/jira/connect response: {error.code} {payload}')
            for page, marker in [('/', b'PI Planner'), ('/login.html', b'login-root')]:
                with opener.open(url + page, timeout=8) as response:
                    if marker not in response.read():
                        raise RuntimeError(f'Invalid packaged page: {page}')
            if not (home / 'planner.sqlite3').is_file():
                raise RuntimeError('Packaged launcher did not use the test data folder.')
        finally:
            server.stdin.close()
            try:
                server.wait(timeout=6)
            except subprocess.TimeoutExpired:
                server.kill()


def build(output=OUTPUT, root=ROOT):
    root, output = root.resolve(), output.resolve()
    entries = checked_entries(root)
    version = json.loads(entries['app/release.json'].read_text(encoding='utf-8'))['version']
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
        raise ValueError('Expected MAJOR.MINOR.PATCH in app/release.json.')
    prefix = 'PIPlanner-v' + version
    archive = output / f'{prefix}-Full-{datetime.now():%Y%m%d-%H%M%S}.zip'
    output.mkdir(parents=True, exist_ok=True)
    if archive.exists():
        raise FileExistsError(archive)
    with tempfile.TemporaryDirectory(dir=output, prefix='.building-') as tmp:
        pending = Path(tmp) / 'snapshot.zip'
        print(f'Packing {len(entries)} files for PI Planner v{version}...', flush=True)
        with ZipFile(pending, 'x', ZIP_DEFLATED, compresslevel=5) as bundle:
            for name, src in sorted(entries.items()):
                bundle.write(src, prefix + '/' + name)
        print('Checking ZIP integrity and starting a temporary server...', flush=True)
        with ZipFile(pending) as bundle:
            # Extraction checks each CRC. Only the server and its assets need to touch disk.
            for member in bundle.infolist():
                name = member.filename[len(prefix)+1:]
                if name.startswith('app/') or name == 'launcher.py':
                    bundle.extract(member, tmp)
                else:
                    with bundle.open(member) as stream:
                        while stream.read(1024 * 1024):
                            pass
        smoke_test(Path(tmp) / prefix, Path(tmp) / 'data', version)
        pending.rename(archive)
    return archive


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, nargs='?', default=OUTPUT)
    try:
        result = build(parser.parse_args().output)
    except (OSError, RuntimeError, BadZipFile, ValueError, KeyError) as error:
        sys.exit(f'Build failed: {error}')
    print(f'Checked full ZIP ({result.stat().st_size / 1_000_000:.1f} MB)\n{result}')
