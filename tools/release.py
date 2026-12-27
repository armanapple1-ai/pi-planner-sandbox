"""Stamp a PI Planner release: bump app/release.json and move changelog entries into history.

Usage (from anywhere):
    py tools/release.py patch                     # fixes        1.31.0 -> 1.31.1
    py tools/release.py minor --name "Desktop"    # new features 1.31.0 -> 1.32.0
    py tools/release.py major --name "..."        # incompatible 1.31.0 -> 2.0.0
    py tools/release.py minor --name "..." --dry-run   # show what would change, change nothing

In order: checks (clean git tree, at least one entry in changelog/unreleased.md, every test
suite via tools/run_tests.py), then stamps app/release.json (version, releaseDate, name),
puts "# v<version> · <date> · <name>" plus the unreleased entries on top of CHANGELOG.md,
empties changelog/unreleased.md, updates the README version line if it has one, commits
"Release v<version>" and adds the annotated tag v<version>. Any failure before the commit
restores the files. Nothing is pushed or packaged; the user decides when to release.

--skip-tests skips the test run (say so in the release notes); --no-commit stamps only.
Standard library only.
"""
import argparse
import datetime
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RELEASE = ROOT / 'app' / 'release.json'
HISTORY = ROOT / 'CHANGELOG.md'
UNRELEASED = ROOT / 'changelog' / 'unreleased.md'
PARTS = ('patch', 'minor', 'major')


class ReleaseError(Exception):
    pass


def next_version(version, part):
    match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)', str(version).strip())
    if not match: raise ReleaseError(f'release.json version {version!r} is not MAJOR.MINOR.PATCH.')
    major, minor, patch = map(int, match.groups())
    if part == 'major': return f'{major + 1}.0.0'
    if part == 'minor': return f'{major}.{minor + 1}.0'
    if part == 'patch': return f'{major}.{minor}.{patch + 1}'
    raise ReleaseError(f'Unknown release part {part!r}; use patch, minor or major.')


def unreleased_entries(text):
    """The '## ' headings in unreleased.md: one per change."""
    return [line[3:].strip() for line in text.splitlines() if line.startswith('## ')]


def stamp(root, part, name, today):
    """Write the new version into release.json and the changelogs. Returns the new release dict."""
    release_path = root / 'app' / 'release.json'
    history_path, unreleased_path = root / 'CHANGELOG.md', root / 'changelog' / 'unreleased.md'
    release = json.loads(release_path.read_text(encoding='utf-8'))
    unreleased = unreleased_path.read_text(encoding='utf-8') if unreleased_path.exists() else ''
    if not unreleased_entries(unreleased):
        raise ReleaseError('changelog/unreleased.md has no "## " entries; there is nothing to release.')
    if part != 'patch' and not (name or '').strip():
        raise ReleaseError('--name is required for minor and major releases.')
    version = next_version(release['version'], part)
    release.update(version=version, releaseDate=today.isoformat(), name=(name or 'Fixes').strip())
    heading = f"# v{version} · {release['releaseDate']} · {release['name']}"
    # Entries become '###' under the version heading, matching the released history.
    body = re.sub(r'^## ', '### ', unreleased.strip(), flags=re.M)
    history = history_path.read_text(encoding='utf-8')
    first, sep, rest = history.partition('\n\n# ')
    if not sep: raise ReleaseError('CHANGELOG.md has no "# v..." release heading to insert above.')
    history_path.write_text(f'{first}\n\n{heading}\n\n{body}\n\n# {rest}', encoding='utf-8')
    unreleased_path.write_text('', encoding='utf-8')
    release_path.write_text(json.dumps(release, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    readme = root / 'README.md'
    if readme.exists():
        text = readme.read_text(encoding='utf-8')
        new = re.sub(r'(Current version: )v?\d+\.\d+\.\d+', rf'\g<1>v{version}', text)
        if new != text: readme.write_text(new, encoding='utf-8')
    return release


def git(*args):
    done = subprocess.run(['git', *args], cwd=ROOT, capture_output=True, text=True, encoding='utf-8')
    if done.returncode: raise ReleaseError(f'git {" ".join(args)} failed: {done.stderr.strip()}')
    return done.stdout


def main(argv=None):
    parser = argparse.ArgumentParser(description='Stamp a PI Planner release.')
    parser.add_argument('part', choices=PARTS)
    parser.add_argument('--name', help='Release name (required for minor and major).')
    parser.add_argument('--dry-run', action='store_true', help='Show the result; change nothing.')
    parser.add_argument('--skip-tests', action='store_true', help='Do not run tools/run_tests.py.')
    parser.add_argument('--no-commit', action='store_true', help='Stamp files but do not commit or tag.')
    args = parser.parse_args(argv)
    try:
        release = json.loads(RELEASE.read_text(encoding='utf-8'))
        version = next_version(release['version'], args.part)
        entries = unreleased_entries(UNRELEASED.read_text(encoding='utf-8'))
        if not entries: raise ReleaseError('changelog/unreleased.md has no entries; nothing to release.')
        if args.part != 'patch' and not (args.name or '').strip():
            raise ReleaseError('--name is required for minor and major releases.')
        print(f"v{release['version']} -> v{version} · {args.name or 'Fixes'} · {len(entries)} changelog entries")
        if args.dry_run: return 0
        if git('status', '--porcelain').strip(): raise ReleaseError('Commit or discard local changes first.')
        if git('tag', '--list', f'v{version}').strip(): raise ReleaseError(f'Tag v{version} already exists.')
        if not args.skip_tests:
            print('Running every test suite (tools/run_tests.py)...')
            if subprocess.run([sys.executable, str(ROOT / 'tools' / 'run_tests.py')], cwd=ROOT).returncode:
                raise ReleaseError('Tests failed; nothing was stamped.')
        try:
            stamp(ROOT, args.part, args.name, datetime.date.today())
            if not args.no_commit:
                git('add', '--', 'app/release.json', 'CHANGELOG.md', 'changelog/unreleased.md', 'README.md')
                git('commit', '-m', f'Release v{version}')
                git('tag', '-a', f'v{version}', '-m', f'v{version} · {args.name or "Fixes"}')
        except Exception:
            subprocess.run(['git', 'checkout', '--', 'app/release.json', 'CHANGELOG.md',
                            'changelog/unreleased.md', 'README.md'], cwd=ROOT)
            raise
        print(f'Released v{version}.' + ('' if args.no_commit else f' Committed and tagged v{version} (not pushed).'))
        return 0
    except ReleaseError as error:
        print(f'Release stopped: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
