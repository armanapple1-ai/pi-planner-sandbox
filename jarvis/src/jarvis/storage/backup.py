from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import uuid

from jarvis.core.crypto import restrict_path_to_current_user
from jarvis.core.errors import JarvisError, PERSISTENCE_FAILED

logger = logging.getLogger(__name__)
_SAFE_LABEL_RE = re.compile(r"[^A-Za-z0-9_-]+")


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _inspect_sqlite(path: Path) -> tuple[bool, str, int]:
    conn = sqlite3.connect(str(path))
    try:
        rows = conn.execute("PRAGMA integrity_check;").fetchall()
        messages = [str(row[0]) for row in rows]
        integrity_ok = len(messages) == 1 and messages[0].lower() == "ok"
        has_migrations = (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
            ).fetchone()
            is not None
        )
        version = 0
        if has_migrations:
            row = conn.execute(
                "SELECT COALESCE(MAX(version), 0) FROM schema_migrations"
            ).fetchone()
            version = int(row[0] or 0)
        return integrity_ok, "; ".join(messages), version
    finally:
        conn.close()


def create_backup(
    db_path: Path | str,
    dest_dir: Path | str,
    label: str = "manual",
) -> Path:
    """Create a consistent SQLite backup via the online backup API plus SHA-256 manifest."""
    source = Path(db_path)
    if not source.exists():
        raise JarvisError(
            component="backup",
            code=PERSISTENCE_FAILED,
            technical_message=f"Source database does not exist: {source}",
            user_message="Cannot back up a database file that does not exist.",
            likely_causes=["The database has not been initialized yet."],
            suggested_actions=["Start Jarvis once to initialize the database."],
        )

    target_dir = Path(dest_dir)
    existed = target_dir.exists()
    target_dir.mkdir(parents=True, exist_ok=True)
    if not existed:
        restrict_path_to_current_user(target_dir)

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    safe_label = _SAFE_LABEL_RE.sub("_", label).strip("_") or "manual"
    backup_path = target_dir / f"{source.stem}-{stamp}-{safe_label}.db"

    src_conn = sqlite3.connect(str(source), timeout=5.0)
    dst_conn: sqlite3.Connection | None = None
    try:
        dst_conn = sqlite3.connect(str(backup_path))
        src_conn.backup(dst_conn)
    except Exception:
        backup_path.unlink(missing_ok=True)
        raise
    finally:
        if dst_conn is not None:
            dst_conn.close()
        src_conn.close()

    integrity_ok, integrity_detail, schema_version = _inspect_sqlite(backup_path)
    checksum = _sha256_file(backup_path)
    manifest = {
        "backup_file": backup_path.name,
        "source_db": str(source),
        "label": safe_label,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "sha256": checksum,
        "size_bytes": backup_path.stat().st_size,
        "schema_version": schema_version,
        "integrity_ok": integrity_ok,
        "integrity_detail": integrity_detail,
    }
    manifest_path = backup_path.with_suffix(backup_path.suffix + ".manifest.json")
    tmp_manifest: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=target_dir,
            prefix=f".{manifest_path.stem}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            handle.write(json.dumps(manifest, indent=2, ensure_ascii=False))
            handle.flush()
            os.fsync(handle.fileno())
            tmp_manifest = Path(handle.name)
        os.replace(tmp_manifest, manifest_path)
        tmp_manifest = None
    finally:
        if tmp_manifest is not None and tmp_manifest.exists():
            tmp_manifest.unlink(missing_ok=True)
    restrict_path_to_current_user(backup_path)
    restrict_path_to_current_user(manifest_path)
    return backup_path


def restore_backup(
    backup_file: Path | str,
    target_db_path: Path | str,
) -> None:
    """Verify backup manifest checksum and SQLite integrity before replacing target DB."""
    source = Path(backup_file)
    target = Path(target_db_path)
    if not source.exists():
        raise JarvisError(
            component="backup",
            code=PERSISTENCE_FAILED,
            technical_message=f"Backup file not found: {source}",
            user_message="The selected backup file could not be found.",
            likely_causes=["The backup file was moved or deleted."],
            suggested_actions=["Choose an existing backup file and try again."],
        )

    manifest_path = source.with_suffix(source.suffix + ".manifest.json")
    if not manifest_path.exists():
        raise JarvisError(
            component="backup",
            code=PERSISTENCE_FAILED,
            technical_message=f"Backup manifest missing: {manifest_path}",
            user_message="Backup verification failed because its manifest is missing.",
            likely_causes=["The backup archive was copied without its .manifest.json file."],
            suggested_actions=["Restore from a complete backup containing its manifest."],
        )

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError) as exc:
        raise JarvisError(
            component="backup",
            code=PERSISTENCE_FAILED,
            technical_message=f"Malformed backup manifest {manifest_path}: {exc}",
            user_message="Backup verification failed because its manifest is unreadable or corrupted.",
            likely_causes=["The .manifest.json file is truncated or contains invalid JSON."],
            suggested_actions=["Restore from a different verified backup file."],
        ) from exc
    if not isinstance(manifest, dict):
        raise JarvisError(
            component="backup",
            code=PERSISTENCE_FAILED,
            technical_message=f"Backup manifest {manifest_path} must be a JSON object.",
            user_message="Backup verification failed because its manifest format is invalid.",
            likely_causes=["The .manifest.json file was modified or corrupted."],
            suggested_actions=["Restore from a different verified backup file."],
        )
    expected_hash = str(manifest.get("sha256", "")).lower()
    actual_hash = _sha256_file(source).lower()
    if not expected_hash or actual_hash != expected_hash:
        raise JarvisError(
            component="backup",
            code=PERSISTENCE_FAILED,
            technical_message=(
                f"Checksum mismatch for {source.name}: expected {expected_hash}, got {actual_hash}"
            ),
            user_message="Backup verification failed because the file checksum did not match.",
            likely_causes=["The backup file was modified or corrupted."],
            suggested_actions=["Use a different verified backup file."],
        )

    target.parent.mkdir(parents=True, exist_ok=True)
    staging_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=target.parent,
            prefix=f".restore-{target.stem}-",
            suffix=".tmp",
            delete=False,
        ) as handle:
            staging_path = Path(handle.name)
        shutil.copy2(source, staging_path)

        integrity_ok, integrity_detail, _ = _inspect_sqlite(staging_path)
        if not integrity_ok:
            raise JarvisError(
                component="backup",
                code=PERSISTENCE_FAILED,
                technical_message=f"Backup integrity check failed: {integrity_detail}",
                user_message="Backup verification failed because the database integrity check failed.",
                likely_causes=["The backup SQLite file is corrupt."],
                suggested_actions=["Use a different verified backup file."],
            )

        moved_sidecars: list[tuple[Path, Path]] = []
        sidecar_token = uuid.uuid4().hex[:8]
        try:
            for sidecar_suffix in ("-wal", "-shm", "-journal"):
                sidecar = target.with_name(target.name + sidecar_suffix)
                if sidecar.exists():
                    sidecar_backup = target.parent / (
                        f".restore-sidecar-{target.stem}-{sidecar_token}{sidecar_suffix}"
                    )
                    os.replace(sidecar, sidecar_backup)
                    moved_sidecars.append((sidecar, sidecar_backup))

            os.replace(staging_path, target)
            staging_path = None
        except BaseException:
            for original_sidecar, sidecar_backup in reversed(moved_sidecars):
                if sidecar_backup.exists():
                    try:
                        os.replace(sidecar_backup, original_sidecar)
                    except OSError as restore_exc:
                        logger.warning(
                            "Could not restore sidecar %s from %s: %s",
                            original_sidecar,
                            sidecar_backup,
                            restore_exc,
                        )
            raise
        else:
            for _, sidecar_backup in moved_sidecars:
                sidecar_backup.unlink(missing_ok=True)
    finally:
        if staging_path is not None and staging_path.exists():
            staging_path.unlink(missing_ok=True)

    restrict_path_to_current_user(target)
