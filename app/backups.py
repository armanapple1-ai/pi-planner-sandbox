"""Automatic database backups: a consistent copy of planner.sqlite3 every so often, keeping the newest few.

SQLite's backup API copies a consistent snapshot while people keep working, unlike copying the file.
Restore: stop PI Planner, copy a backup over planner.sqlite3 (delete any planner.sqlite3-wal and -shm
files next to it), copy the backup folder's community-files/ next to the database (Community
attachments; existing files can stay), and start PI Planner again.
"""
import shutil
import sqlite3
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

PREFIX = 'pi-planner-'
SUFFIX = '.sqlite3'
# What the automatic backups did last, for the health check and the Access screen's Server tab.
STATUS = {'folder': '', 'everyMinutes': 0, 'keep': 0, 'lastSuccess': '', 'lastFile': '', 'lastError': '', 'lastErrorAt': ''}
STATUS_LOCK = threading.Lock()


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def status():
    """off (not started: desktop), ok, waiting (started, nothing finished yet) or failing (the last attempt failed)."""
    with STATUS_LOCK: state = dict(STATUS)
    if not state['folder']: state['state'] = 'off'
    elif state['lastErrorAt'] and state['lastErrorAt'] >= state['lastSuccess']: state['state'] = 'failing'
    else: state['state'] = 'ok' if state['lastSuccess'] else 'waiting'
    return state


def backup_once(db, folder, keep):
    """Write one backup and delete the oldest beyond `keep`. Returns the new file."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S-%f-') + uuid4().hex[:8]
    target = folder / f'{PREFIX}{stamp}{SUFFIX}'
    partial = target.with_name(target.name + '.partial')
    # mode=ro refuses a wrong/missing source path instead of backing up a new empty database.
    source = sqlite3.connect(Path(db).resolve().as_uri() + '?mode=ro', uri=True)
    try:
        copy = sqlite3.connect(partial)
        try:
            with copy: source.backup(copy)
            if [row[0] for row in copy.execute('PRAGMA quick_check')] != ['ok']:
                raise sqlite3.DatabaseError('The backup copy failed its integrity check.')
        finally: copy.close()
        copy_community_files(Path(db).parent / 'community-files', folder / 'community-files')
        partial.replace(target)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    finally: source.close()
    for old in sorted(folder.glob(f'{PREFIX}*{SUFFIX}'))[:-keep]:
        old.unlink()
    return target


def copy_community_files(source, target):
    """Community attachments are named by their content and never change: copy only the new ones."""
    if not source.is_dir(): return
    target.mkdir(parents=True, exist_ok=True)
    for path in source.iterdir():
        if '.partial' in path.name or not path.is_file() or (target / path.name).exists(): continue
        partial = target / (path.name + '.' + uuid4().hex + '.partial')
        shutil.copyfile(path, partial)
        partial.replace(target / path.name)


def start(db, folder, every_minutes, keep, log=print):
    """Back up now, then every `every_minutes`, in a background thread. A failure is logged and retried next time."""
    with STATUS_LOCK: STATUS.update(folder=str(folder), everyMinutes=every_minutes, keep=keep)

    def run():
        while True:
            try:
                made = backup_once(db, folder, keep)
                with STATUS_LOCK: STATUS.update(lastSuccess=stamp(), lastFile=made.name)
                log(f'Backup saved: {made}')
            except Exception as error:
                with STATUS_LOCK: STATUS.update(lastError=f'{type(error).__name__}: {error}'[:300], lastErrorAt=stamp())
                log(f'Backup failed: {type(error).__name__}: {error}')
            time.sleep(every_minutes * 60)
    thread = threading.Thread(target=run, name='pi-planner-backups', daemon=True)
    thread.start()
    return thread
