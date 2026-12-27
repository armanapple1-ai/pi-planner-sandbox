"""Prepare persistent release data, then start the sandbox PI Planner server."""
import argparse
from contextlib import closing
from datetime import datetime
import json
import os
from pathlib import Path
import sqlite3
import sys
from urllib.request import urlopen
from uuid import uuid4


ROOT = Path(__file__).resolve().parent
APP = ROOT / 'app'


def previous_data(home):
    from database_upgrades import read_only

    found = set()
    for base in (ROOT.parent, ROOT.parent.parent):
        for folder, dirs, files in os.walk(base):
            here = Path(folder)
            dirs[:] = [d for d in dirs if not d.startswith('.') and
                       d.lower() not in {'node_modules', 'backups', '__pycache__', 'appdata', 'web'} and
                       len(here.relative_to(base).parts) < 3 and
                       (here / d).resolve() == here / d and
                       (here / d).resolve() != home]
            if 'planner.sqlite3' not in files or here.resolve().is_relative_to(home):
                continue
            source = here / 'planner.sqlite3'
            try:
                with closing(read_only(source)) as db:
                    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stories'").fetchone():
                        found.add(source)
            except (OSError, sqlite3.Error):
                continue
    return max(found, key=lambda p: p.stat().st_mtime, default=None)


def snapshot(source, target):
    from backups import copy_community_files
    from database_upgrades import integrity, read_only

    temporary = target.with_name(target.name + '.' + uuid4().hex + '.partial')
    try:
        with closing(read_only(source)) as old, closing(sqlite3.connect(temporary)) as new:
            old.backup(new)
            integrity(new)
        copy_community_files(source.parent / 'community-files', target.parent / 'community-files')
        # Windows rename refuses an existing destination.
        temporary.rename(target)
    finally:
        temporary.unlink(missing_ok=True)


def prepare(home, version, offer_adoption):
    from database_upgrades import database_lease

    home.mkdir(parents=True, exist_ok=True)
    database = home / 'planner.sqlite3'
    marker = home / 'last-version.txt'
    print(f'Data: {database}', flush=True)
    if database.is_file() and marker.is_file() and marker.read_text().strip() == version:
        return database
    with database_lease(database):
        if not database.exists() and offer_adoption:
            source = previous_data(home)
            if source and input(f'Copy existing PI Planner data from {source}? [y/N] ').strip().lower() in ('y', 'yes'):
                snapshot(source, database)
        if database.exists() and (not marker.exists() or marker.read_text().strip() != version):
            backups = home / 'backups'
            backups.mkdir(exist_ok=True)
            stamp = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
            snapshot(database, backups / f'before-v{version}-{stamp}.sqlite3')
            for old in sorted(backups.glob('before-v*-*.sqlite3'), key=lambda p: p.stat().st_mtime_ns)[:-10]:
                old.unlink()
        temporary = home / 'last-version.txt.partial'
        temporary.write_text(version + '\n')
        temporary.replace(marker)
    return database


def main(argv=None):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('--no-adopt', action='store_true')
    parser.add_argument('--prepare', action='store_true')
    parser.add_argument('--port', type=int)
    args, server_args = parser.parse_known_args(argv)
    sys.path.insert(0, str(APP))
    release = json.loads((APP / 'release.json').read_text(encoding='utf-8'))
    port = args.port if args.port is not None else release['defaultPort']
    if port:
        try:
            with urlopen(f'http://127.0.0.1:{port}/api/version', timeout=1) as response:
                running = json.load(response)
            if isinstance(running, dict) and 'version' in running and 'defaultPort' in running:
                raise SystemExit(f"PI Planner v{running['version']} is running on port {port}. Close it and retry.")
        except (OSError, ValueError):
            pass
    home = Path(os.environ.get('PI_PLANNER_HOME') or Path(os.environ['LOCALAPPDATA']) / 'PIPlanner').resolve()
    database = prepare(home, release['version'], not args.no_adopt)
    if args.prepare:
        return 0
    edition_args = [] if any(arg == '--edition' or arg.startswith('--edition=') for arg in server_args) else ['--edition', 'sandbox']
    os.environ['PI_PLANNER_DB'] = str(database)
    import server
    return server.main([*edition_args, '--port', str(port), *server_args])


if __name__ == '__main__':
    sys.exit(main())
