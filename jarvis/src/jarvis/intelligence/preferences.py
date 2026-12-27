from __future__ import annotations

import json
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import POLICY_DENIED, JarvisError
from jarvis.storage.database import JarvisDatabase

ALLOWED_PREFERENCE_KEYS: frozenset[str] = frozenset(
    {
        "writing_style",
        "report_structure",
        "notification_preferences",
        "frequent_teams",
        "working_schedule",
        "common_workflows",
        "preferred_language",
    }
)

FORBIDDEN_PERMISSION_KEYS: frozenset[str] = frozenset(
    {
        "autonomy_level",
        "allow_itemsend_interception",
        "allow_direct_fallback",
        "verify_tls",
        "opt_in_mailbox_monitoring",
        "permissions",
        "approved_views",
        "read_only",
    }
)


def _validate_key(key: str) -> str:
    clean_key = (key or "").strip()
    if clean_key in FORBIDDEN_PERMISSION_KEYS:
        raise JarvisError(
            component="intelligence.preferences",
            code=POLICY_DENIED,
            technical_message=(
                f"Forbidden security/permission key {clean_key!r} cannot be modified via PreferenceLearner."
            ),
            user_message="Learned preferences cannot change application permissions or security settings.",
            likely_causes=["An inferred or user preference write targeted a restricted setting."],
            suggested_actions=["Modify security or autonomy settings only through explicit configuration."],
        )
    if clean_key not in ALLOWED_PREFERENCE_KEYS:
        raise JarvisError(
            component="intelligence.preferences",
            code=POLICY_DENIED,
            technical_message=(
                f"Preference key {clean_key!r} is not in ALLOWED_PREFERENCE_KEYS."
            ),
            user_message=f"Preference '{clean_key}' is not allowed.",
            likely_causes=[f"Only these keys are editable: {', '.join(sorted(ALLOWED_PREFERENCE_KEYS))}."],
            suggested_actions=["Choose one of the allowed user preference keys."],
        )
    return clean_key


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "key": str(row["key"]),
        "value": json.loads(row["value_json"]),
        "source": str(row["source"]),
        "editable": bool(row["editable"]),
        "updated_at": str(row["updated_at"]),
    }


class PreferenceLearner:
    """Stores inspectable, editable user preferences while blocking permission escalation."""

    def __init__(self, db: JarvisDatabase, clock: Clock) -> None:
        self.db = db
        self.clock = clock

    def record_preference(
        self, key: str, value: Any, source: str = "inferred"
    ) -> dict[str, Any]:
        clean_key = _validate_key(key)
        clean_source = (source or "inferred").strip() or "inferred"
        value_json = json.dumps(value, ensure_ascii=False, sort_keys=True)
        now_iso = self.clock.iso_utc()
        with self.db.transaction() as conn:
            conn.execute(
                """
                INSERT INTO preferences (key, value_json, source, editable, updated_at)
                VALUES (?, ?, ?, 1, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value_json = excluded.value_json,
                    source = excluded.source,
                    editable = 1,
                    updated_at = excluded.updated_at
                """,
                (clean_key, value_json, clean_source, now_iso),
            )
            row = conn.execute(
                "SELECT * FROM preferences WHERE key = ?", (clean_key,)
            ).fetchone()
            assert row is not None
            return _row_to_dict(row)

    def get_preference(self, key: str) -> dict[str, Any] | None:
        clean_key = (key or "").strip()
        if not clean_key:
            return None
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM preferences WHERE key = ?", (clean_key,)
            ).fetchone()
            return _row_to_dict(row) if row is not None else None

    def list_preferences(self) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM preferences ORDER BY key ASC"
            ).fetchall()
            return [_row_to_dict(row) for row in rows]

    def update_preference(
        self, key: str, value: Any, source: str = "user_confirmed"
    ) -> dict[str, Any]:
        return self.record_preference(key, value, source=source)

    def delete_preference(self, key: str) -> bool:
        clean_key = _validate_key(key)
        with self.db.transaction() as conn:
            cursor = conn.execute(
                "DELETE FROM preferences WHERE key = ?", (clean_key,)
            )
            return cursor.rowcount > 0
