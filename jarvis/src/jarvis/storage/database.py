from __future__ import annotations

from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
import sqlite3
import threading

from jarvis.core.clock import Clock, SystemClock
from jarvis.core.errors import DATABASE_LOCKED, JarvisError
from jarvis.storage.backup import create_backup
from jarvis.storage.migrations import MIGRATIONS, Migration, SCHEMA_VERSION


def _is_lock_error(exc: sqlite3.OperationalError) -> bool:
    text = str(exc).lower()
    return "locked" in text or "busy" in text


class JarvisDatabase:
    """Versioned SQLite database manager with WAL mode and transactional migrations."""

    def __init__(
        self,
        db_path: Path | str,
        *,
        target_version: int | None = None,
        migrations: Sequence[Migration] | None = None,
        backup_dir: Path | str | None = None,
        clock: Clock | None = None,
    ) -> None:
        self._is_memory = str(db_path) == ":memory:"
        self.db_path = Path(db_path) if not self._is_memory else Path(":memory:")
        self._clock: Clock = clock or SystemClock()
        self._migrations: list[Migration] = sorted(
            migrations if migrations is not None else MIGRATIONS,
            key=lambda item: item[0],
        )
        self._target_version = (
            SCHEMA_VERSION if target_version is None else int(target_version)
        )
        self._backup_dir = (
            Path(backup_dir)
            if backup_dir is not None
            else (self.db_path.parent / "backups")
        )
        self._conn: sqlite3.Connection | None = None
        self._tx_depth = 0
        self._lock = threading.RLock()

        if not self._is_memory:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)

        self._open_connection()
        try:
            self._apply_migrations()
        except Exception:
            self.close()
            raise

    def _open_connection(self) -> sqlite3.Connection:
        with self._lock:
            conn = sqlite3.connect(
                ":memory:" if self._is_memory else str(self.db_path),
                timeout=5.0,
                isolation_level=None,
                check_same_thread=False,
            )
            try:
                conn.row_factory = sqlite3.Row
                conn.execute("PRAGMA foreign_keys = ON;")
                conn.execute("PRAGMA busy_timeout = 5000;")
                if not self._is_memory:
                    conn.execute("PRAGMA journal_mode = WAL;")
            except Exception:
                conn.close()
                raise
            self._conn = conn
            return conn

    def connect(self) -> sqlite3.Connection:
        with self._lock:
            if self._conn is None:
                return self._open_connection()
            return self._conn

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            conn = self.connect()
            savepoint_name = f"sp_{self._tx_depth}"
            is_outer = self._tx_depth == 0
            try:
                if is_outer:
                    conn.execute("BEGIN IMMEDIATE;")
                else:
                    conn.execute(f"SAVEPOINT {savepoint_name};")
            except sqlite3.OperationalError as exc:
                if _is_lock_error(exc):
                    raise JarvisError(
                        component="database",
                        code=DATABASE_LOCKED,
                        technical_message=str(exc),
                        user_message="The local database is temporarily busy.",
                        likely_causes=["Another Jarvis operation holds a write lock."],
                        suggested_actions=["Retry the action in a moment."],
                    ) from exc
                raise

            self._tx_depth += 1
            try:
                yield conn
            except BaseException:
                self._tx_depth -= 1
                if conn.in_transaction or not is_outer:
                    if is_outer:
                        conn.execute("ROLLBACK;")
                    else:
                        conn.execute(f"ROLLBACK TO SAVEPOINT {savepoint_name};")
                        conn.execute(f"RELEASE SAVEPOINT {savepoint_name};")
                raise
            else:
                self._tx_depth -= 1
                if is_outer:
                    conn.execute("COMMIT;")
                else:
                    conn.execute(f"RELEASE SAVEPOINT {savepoint_name};")

    def schema_version(self) -> int:
        with self._lock:
            conn = self.connect()
            has_table = (
                conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
                ).fetchone()
                is not None
            )
            if not has_table:
                return 0
            row = conn.execute(
                "SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations"
            ).fetchone()
            return int(row["v"] or 0)

    def _apply_migrations(self) -> None:
        current_version = self.schema_version()
        pending = [
            item
            for item in self._migrations
            if current_version < item[0] <= self._target_version
        ]
        if not pending:
            return

        if not self._is_memory and current_version > 0 and self.db_path.exists():
            create_backup(
                self.db_path,
                self._backup_dir,
                label=f"pre_v{self._target_version}",
            )

        for version, name, callback in pending:
            with self.transaction() as conn:
                callback(conn)
                conn.execute(
                    """
                    INSERT INTO schema_migrations (version, name, applied_at)
                    VALUES (?, ?, ?)
                    """,
                    (version, name, self._clock.iso_utc()),
                )

    def integrity_check(self) -> tuple[bool, str]:
        with self._lock:
            rows = self.connect().execute("PRAGMA integrity_check;").fetchall()
            messages = [str(row[0]) for row in rows]
            if len(messages) == 1 and messages[0].lower() == "ok":
                return True, "ok"
            return False, "; ".join(messages)

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None
                self._tx_depth = 0

    def __enter__(self) -> JarvisDatabase:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()
