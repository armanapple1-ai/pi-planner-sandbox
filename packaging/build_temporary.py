"""Build a data-free temporary preview from this project's app, without release stamping."""
import argparse
from datetime import date
import json
from pathlib import Path
import re
import shutil
import zipfile

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'app'
BLOCKED = {'.git', 'node_modules', '__pycache__', 'tests', 'changelog', 'backups', 'uploads'}
JSON_FILES = ('access-policy.json', 'basket_schedule.json', 'jira_field_catalog.json',
              'org-config.json', 'release.json', 'resource_catalog.json')


def build(destination, launcher, packaged_on):
    destination = Path(destination).resolve()
    destination.mkdir(parents=True, exist_ok=True)
    packaged_on = date.fromisoformat(packaged_on).isoformat()
    base_name = 'PIPlanner-Temporary-' + packaged_on
    name, serial = base_name, 1
    while (destination / name).exists() or (destination / (name + '.zip')).exists():
        serial += 1
        name = f'{base_name}-{serial}'
    target = destination / name
    target.mkdir()
    inputs = [p for p in APP.glob('*.py') if p.name != 'release.py']
    inputs += [APP / n for n in (*JSON_FILES, 'requirements.txt', 'outlook_bridge.ps1', 'Send to PI Planner.cmd')]
    inputs += [p for p in (APP / 'web').rglob('*') if p.is_file()
               and not any(part in BLOCKED for part in p.relative_to(APP).parts)
               and p.name not in {'VIDEO-INSTRUCTIONS.txt', 'story.html', 'story-view.js', 'story-view.css'}]
    for source in inputs:
        relative = source.relative_to(APP)
        if source.is_symlink() or not source.resolve().is_relative_to(APP.resolve()):
            raise ValueError(f'Unsafe input: {relative}')
        if '.sqlite3' in source.name or source.suffix == '.bak':
            raise ValueError(f'Runtime data cannot be packaged: {relative}')
        output = target / relative
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, output)

    # Keep Planning and Settings exactly as the reference; only hide these two main tabs.
    app_js = target / 'web/app.js'
    content = app_js.read_text(encoding='utf-8')
    old = "if(window.PIPlannerTemporary)return ['Planning','Sprint','Capacity calculator','CTO Approval','Settings'].filter(x=>['Sprint','Capacity calculator'].includes(x)?window.PIPlannerAccess?.can('view')!==false:window.PIPlannerAccess?.canScreen(x)!==false);"
    new = "if(window.PIPlannerTemporary)return ['Planning','CTO Approval','Settings'].filter(x=>window.PIPlannerAccess?.canScreen(x)!==false);"
    if content.count(old) == 1:
        content = content.replace(old, new, 1)
    elif content.count(new) != 1:
        raise ValueError('Reference temporary navigation changed; review the profile before packaging.')
    app_js.write_text(content, encoding='utf-8')
    planner = target / 'web/planner.html'
    content = planner.read_text(encoding='utf-8')
    content, count = re.subn(r'(src="app\.js)(?:\?[^"\s]*)?(\")',
                             lambda m: m[1] + '?v=' + name + '-planning-parity' + m[2], content)
    if count != 1:
        raise ValueError('Planner app script was not found exactly once.')
    planner.write_text(content, encoding='utf-8')
    shutil.copy2(launcher, target / 'launcher.py')
    (target / 'Start PI Planner Temporary.bat').write_text(
        '@echo off\ncd /d "%~dp0"\npy launcher.py\npause\n', encoding='ascii')
    release = json.loads((APP / 'release.json').read_text(encoding='utf-8'))
    metadata = dict(packageName=name, edition='temporary', status='unreleased-preview',
                    packagedOn=packaged_on, baseReleaseVersion=release['version'],
                    sourceProject=ROOT.name, schemaVersion=4, hiddenTabs=['Sprint', 'Capacity calculator'],
                    landingVideoIncluded=(target / 'web/media/landing.mp4').is_file())
    (target / 'package-info.json').write_text(json.dumps(metadata, indent=2) + '\n', encoding='utf-8')
    (target / 'START-HERE.txt').write_text('''PI Planner - Temporary edition (unreleased preview)

Stop the older server, then double-click Start PI Planner Temporary.bat.
Requires Python 3.11 or newer. Keep its window open and use the printed address.
The sidebar exposes PI Planning, CTO Approval, Excel and Settings.
Sprint and Capacity calculator main tabs are hidden. Basket/Sprint controls
inside Planning's Capacity panel are retained, matching pi planner 5.
Planning, capacity calculations, settings controls and default configuration
come from pi planner 5. Sandbox values are fictional; sign in for real Jira data.
Existing account permissions and the other temporary feature restrictions apply.

Data is outside this package in %LOCALAPPDATA%\\PIPlanner\\planner.sqlite3,
or PI_PLANNER_HOME when configured. No database, passwords, local AI provider
configuration or uploaded files are shipped. The launcher may offer to copy
existing data on first use; the original remains unchanged.

This app includes pi planner 5's numbered migrations through schema 8.
Startup creates a verified recovery point before upgrading older data.
Legacy drafts without an account owner are archived for recovery; they are not
automatically assigned to a person. New drafts and locks are account-private.
Retain recovery backups. Older app copies may not read upgraded data.
After updating, reload browser tabs (Ctrl+F5). Never replace saved data with
a development database. Configure local AI providers separately when needed.

Sign-in is restricted to the configured accounts in org_config.sample_users()
(loaded via access_control.py LOGIN_USERS). Matching ignores case and
surrounding spaces. Jira credentials are still required; roles and owner
settings cannot grant sign-in access to an unlisted account. The full and
sandbox editions do not use this list.

This is an unreleased temporary preview; release.json remains at the base
released version. Package name/date are recorded in package-info.json.
''', encoding='utf-8')
    archive = destination / (name + '.zip')
    with zipfile.ZipFile(archive, 'x', zipfile.ZIP_DEFLATED) as z:
        for path in sorted(target.rglob('*')):
            if path.is_file():
                relative = path.relative_to(target)
                if any(part in BLOCKED for part in relative.parts) or '.sqlite3' in path.name or path.suffix == '.bak' or '.local.' in path.name:
                    raise ValueError(f'Forbidden archive entry: {relative}')
                z.write(path, Path(name) / relative)
    with zipfile.ZipFile(archive) as z:
        if z.testzip() is not None:
            raise ValueError('ZIP integrity check failed.')
    result = dict(folder=str(target), zip=str(archive), bytes=archive.stat().st_size)
    print(json.dumps(result))
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--destination', required=True)
    parser.add_argument('--launcher', required=True)
    parser.add_argument('--date', required=True)
    args = parser.parse_args()
    build(args.destination, args.launcher, args.date)
