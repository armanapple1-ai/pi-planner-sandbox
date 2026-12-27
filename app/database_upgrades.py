"""Offline, transactional schema upgrades. No network calls or automatic restores.

The server holds database_lease for its entire lifetime. Upgrade callbacks must use
only the supplied connection, never perform I/O, commit, or change journal mode.
"""
import hashlib
import json
import os
import shutil
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

SCHEMA_VERSION = 9
APPLICATION_ID = 0x5049504C  # PIPL; prevents adoption of another application's versioned database.
# Append (version, permanent name, callback) for each future schema/data change.
# Version 1 adopts the existing schema through the server's baseline callback.
def _workspace_indexes(c):
    from workspace_store import add_read_indexes
    add_read_indexes(c)


def _private_drafts(c):
    from private_drafts import migrate
    migrate(c)


def _suggestion_preference_weights(c):
    row = c.execute("SELECT value FROM metadata WHERE key='suggestion_profile'").fetchone()
    if not row:
        return
    try:
        saved = json.loads(row[0])
        profile = saved.setdefault('profile', {})
        order = profile.setdefault('order', {})
        if not isinstance(order, dict):
            return
    except (ValueError, TypeError, AttributeError):
        return  # Preserve malformed metadata; the profile reader already supplies safe defaults.
    order.setdefault('nonDefault', 100)
    order.setdefault('priorityTarget', 100)
    c.execute("UPDATE metadata SET value=? WHERE key='suggestion_profile'", (json.dumps(saved),))


def _manual_planning_cleanup(c):
    c.execute("DELETE FROM metadata WHERE key IN ('suggestion_profile','stage_rules') OR key LIKE 'suggestion_profile:%'")
    c.execute('DROP TABLE IF EXISTS suggestion_profile_history')


def _epic_cleanup_jobs(c):
    c.execute("""CREATE TABLE epic_cleanup_jobs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, epic TEXT NOT NULL,
        basket TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL,
        UNIQUE(epic,basket))""")


def _test_capacity_calendars(c):
    rows = c.execute("SELECT key,value FROM metadata WHERE key GLOB 'resource_config:*'").fetchall()
    for key, raw in rows:
        try:
            config = json.loads(raw)
        except (ValueError, TypeError):
            continue
        if not isinstance(config, dict) or {'testWorkDays', 'testStageDays'} <= config.keys():
            continue
        import org_config
        preset = key == f'resource_config:{org_config.default_basket()}'
        config.setdefault('testWorkDays', 57 if preset else config.get('devWorkDays'))
        config.setdefault('testStageDays', [0,10,10,10,9,9,9,0] if preset else config.get('stageDays', [None]*8))
        c.execute('UPDATE metadata SET value=? WHERE key=?', (json.dumps(config), key))


def _access_screen_grants(c):
    """Roles saved before Community, Combiner and Trending existed get those screens (once each).

    Before this migration the grants ran on every start; databases where a start already made one keep it.
    PI Planner 3 shipped this same change as its migration 7."""
    from access_store import grant_new_screens
    grant_new_screens(c)


def _stage_review(c):
    from stage_plan_review import migrate
    migrate(c)


MIGRATIONS = ((2, 'workspace-basket-read-index', _workspace_indexes),
              (3, 'account-private-story-drafts', _private_drafts),
              (4, 'suggestion-preference-weights', _suggestion_preference_weights),
              (5, 'manual-planning-cleanup', _manual_planning_cleanup),
              (6, 'epic-cleanup-recovery-jobs', _epic_cleanup_jobs),
              (7, 'separate-test-capacity-calendars', _test_capacity_calendars),
              (8, 'access-screen-grants', _access_screen_grants),
              (9, 'stage-plan-review', _stage_review))
# Histories recorded by PI Planner 3, accepted in place of the names above (version -> its name there).
# PI Planner 3's fifth migration already created the test calendars that migration 7 adds, its seventh is
# migration 8 here, and its eighth only created suggestion_profile_history, which this app does not read.
# Each history is compared up to the database's recorded version; later versions run the migrations above.
PLANNER3_HISTORIES = ({5: 'temporary-suggestion-and-test-capacity-parity'},
                      {5: 'temporary-suggestion-and-test-capacity-parity', 7: 'access-screen-grants'},
                      {5: 'temporary-suggestion-and-test-capacity-parity', 7: 'access-screen-grants',
                       8: 'suggestion-profile-history-table'})
EXIT_UNSAFE = 78


class UpgradeError(RuntimeError):
    pass


class MigrationConnection(sqlite3.Connection):
    """Unlike sqlite3.executescript, scripts cannot implicitly commit our upgrade."""
    migration_transaction = True

    def executescript(self, script):
        statement = ''
        cursor = self.cursor()
        for char in script:
            statement += char
            if char == ';' and sqlite3.complete_statement(statement):
                cursor.execute(statement)
                statement = ''
        if statement.strip():
            cursor.execute(statement)
        return cursor


@contextmanager
def database_lease(db):
    """OS-owned lock survives neither process exit nor crashes; the file may stay."""
    db = Path(db).resolve()
    if not db.parent.is_dir():
        raise UpgradeError(f'Data folder does not exist: {db.parent}')
    handle = open(db.with_name(db.name + '.server-lock'), 'a+b')
    locked = False
    try:
        handle.seek(0, 2)
        if not handle.tell():
            handle.write(b'0')
            handle.flush()
        handle.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
        except OSError as error:
            raise UpgradeError('Another PI Planner process owns this database. Stop it before starting or upgrading.') from error
        yield
    finally:
        if locked:
            handle.seek(0)
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_UN)
        handle.close()


def read_only(db):
    return sqlite3.connect(Path(db).resolve().as_uri() + '?mode=ro', uri=True)


def status(db):
    db = Path(db)
    version = 0
    application_id = 0
    if db.exists():
        with closing(read_only(db)) as c:
            version = c.execute('PRAGMA user_version').fetchone()[0]
            application_id = c.execute('PRAGMA application_id').fetchone()[0]
    return {'database': str(db.resolve()), 'exists': db.exists(), 'schema': version,
            'applicationId': application_id,
            'supportedSchema': SCHEMA_VERSION,
            'compatible': version <= SCHEMA_VERSION and application_id in (0, APPLICATION_ID),
            'upgradePending': version < SCHEMA_VERSION,
            'blocked': failure_path(db).exists()}


def failure_path(db):
    return Path(db).with_name(Path(db).name + '.upgrade-failed.json')


def digest(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def integrity(c):
    results = c.execute('PRAGMA integrity_check').fetchall()
    if [row[0] for row in results] != ['ok']:
        raise UpgradeError('Database integrity check failed; preserve the database and restore a verified backup.')
    if c.execute('PRAGMA foreign_key_check').fetchone():
        raise UpgradeError('Database foreign-key check failed; investigate before upgrading.')


def recovery_copy(db, folder, release, policy=None):
    """A complete, immutable recovery point, separate from rotating hourly backups.

Secrets stay outside these backups, as with the existing backup policy. Preserve
environment, TLS keys and AI credentials separately with restricted permissions.
"""
    db, folder = Path(db), Path(folder) / 'upgrades'
    folder.mkdir(parents=True, exist_ok=True)
    name = datetime.now(timezone.utc).strftime('before-upgrade-%Y%m%d-%H%M%S-') + uuid4().hex[:8]
    partial = folder / (name + '.partial')
    target = folder / name
    attachments = db.parent / 'community-files'
    if attachments.resolve() in folder.resolve().parents or attachments.resolve() == folder.resolve():
        raise UpgradeError('Backup folder cannot be inside Community attachments.')
    attachment_bytes = sum(p.stat().st_size for p in attachments.rglob('*') if p.is_file()) if attachments.exists() else 0
    db_bytes = db.stat().st_size
    if shutil.disk_usage(folder).free < db_bytes + attachment_bytes + 64 * 1024 * 1024:
        raise UpgradeError('Not enough free space for a full recovery copy and safety margin.')
    if shutil.disk_usage(db.parent).free < db_bytes * 2 + 64 * 1024 * 1024:
        raise UpgradeError('Not enough free space on the data drive for migration journals and safety margin.')
    partial.mkdir()
    try:
        with closing(read_only(db)) as source, closing(sqlite3.connect(partial / 'planner.sqlite3')) as copy:
            source.backup(copy)
            integrity(copy)
        if attachments.exists():
            shutil.copytree(attachments, partial / 'community-files',
                            ignore=shutil.ignore_patterns('*.partial'))
        if policy and Path(policy).exists():
            shutil.copyfile(policy, partial / 'access-policy.json')
        files = {p.relative_to(partial).as_posix(): digest(p)
                 for p in partial.rglob('*') if p.is_file()}
        manifest = {'format': 1, 'targetRelease': release,
                    'sourceSchema': status(db)['schema'], 'targetSchema': SCHEMA_VERSION,
                    'createdUtc': datetime.now(timezone.utc).isoformat(), 'files': files,
                    'excluded': ['TLS keys/certificates', 'AI credentials/provider files',
                                 'environment variables', 'Windows service settings', 'browser-only drafts']}
        (partial / 'manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
        verify_recovery(partial)
        partial.rename(target)
    except BaseException:
        # Leave incomplete evidence marked .partial; it must never be used as a recovery point.
        raise
    return target


def verify_recovery(folder):
    folder = Path(folder).resolve()
    manifest = json.loads((folder / 'manifest.json').read_text(encoding='utf-8'))
    if manifest.get('format') != 1 or 'planner.sqlite3' not in manifest.get('files', {}):
        raise UpgradeError('Unrecognized or incomplete recovery manifest.')
    for relative, expected in manifest['files'].items():
        path = (folder / relative).resolve()
        if folder not in path.parents or not path.is_file() or digest(path) != expected:
            raise UpgradeError(f'Recovery file is missing or changed: {relative}')
    with closing(read_only(folder / 'planner.sqlite3')) as c:
        integrity(c)
    return manifest


def upgrade(db, baseline, *, backup_dir=None, release='', policy=None,
            retry=False, startup=None, log=print):
    """Caller must own the lifetime lease. No listener is opened until this returns.

    Back up before EVERY startup, including idempotent legacy access-policy seeding.
    Version history and all schema/data changes commit together or roll back together.
    """
    db = Path(db)
    before = status(db)
    if not before['compatible']:
        raise UpgradeError(f"Database schema {before['schema']} is newer than supported {SCHEMA_VERSION}, or belongs to another application. Use a compatible application; do not downgrade in place.")
    marker = failure_path(db)
    if marker.exists() and not retry:
        raise UpgradeError(f'A previous database upgrade/startup failed. Read {marker}; fix the cause, then use --retry-upgrade explicitly.')
    versions = [(1, 'adopt-existing-schema', baseline), *MIGRATIONS]
    if [v[0] for v in versions] != list(range(1, SCHEMA_VERSION + 1)):
        raise UpgradeError('Migration registry is incomplete or out of order.')
    recovery = None
    try:
        if before['exists']:
            recovery = recovery_copy(db, backup_dir or db.parent / 'backups', release, policy)
            log(f'Verified pre-start recovery point: {recovery}')
        with closing(sqlite3.connect(db, factory=MigrationConnection)) as c:
            c.row_factory = sqlite3.Row
            from field_history import register
            register(c)
            c.execute('PRAGMA foreign_keys=ON')
            # Refuse explicit transaction control inside migration callbacks.
            c.execute('BEGIN IMMEDIATE')
            def authorize(action, first, second, database, trigger):
                if action in (sqlite3.SQLITE_TRANSACTION, sqlite3.SQLITE_SAVEPOINT, sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH):
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK
            c.set_authorizer(authorize)
            try:
                c.execute('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL, release TEXT NOT NULL)')
                recorded = [(r[0], r[1]) for r in c.execute('SELECT version,name FROM schema_migrations ORDER BY version')]
                expected = [(v, name) for v, name, _ in versions if v <= before['schema']]
                # PI Planner 3 shipped different fifth, seventh and eighth migrations. Its suggestion settings
                # stay dormant, migration 7 preserves the calendars it already created, and migration 8
                # (its seventh) only grants screens a role has not been granted before.
                accepted = [expected] + [[(v, names.get(v, name)) for v, name in expected] for names in PLANNER3_HISTORIES]
                if recorded not in accepted:
                    raise UpgradeError('Schema version and migration history disagree. Investigate; do not reset either manually.')
                for version, name, apply in versions:
                    if version <= before['schema']:
                        continue
                    log(f'Applying database migration {version}: {name}')
                    apply(c)
                    c.execute('INSERT INTO schema_migrations VALUES (?,?,?,?)',
                              (version, name, datetime.now(timezone.utc).isoformat(), release))
                    c.execute(f'PRAGMA user_version={version}')
                if startup:
                    startup(c)
                c.execute(f'PRAGMA application_id={APPLICATION_ID}')
                integrity(c)
                if c.execute('PRAGMA user_version').fetchone()[0] != SCHEMA_VERSION:
                    raise UpgradeError('Unexpected schema version after migration.')
                c.set_authorizer(None)
                c.commit()
            except BaseException:
                c.set_authorizer(None)
                c.rollback()
                raise
        marker.unlink(missing_ok=True)
    except Exception as error:
        marker.write_text(json.dumps({'targetRelease': release, 'recovery': str(recovery) if recovery else None,
                                      'errorType': type(error).__name__,
                                      'instruction': 'Inspect service logs, fix the cause, then run --retry-upgrade. Never restore automatically.'}, indent=2), encoding='utf-8')
        raise UpgradeError(f'Database startup/upgrade stopped ({type(error).__name__}: {error}). No users admitted. Recovery: {recovery or "not completed"}. See {marker}.') from error
    return {'schema': SCHEMA_VERSION, 'recovery': str(recovery) if recovery else None}
