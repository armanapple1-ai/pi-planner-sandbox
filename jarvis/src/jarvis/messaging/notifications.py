from __future__ import annotations

from collections.abc import Callable
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.text_utils import new_id, preserve_zwnj
from jarvis.storage.database import JarvisDatabase


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "dedup_key": str(row["dedup_key"]),
        "conversation_id": (
            str(row["conversation_id"]) if row["conversation_id"] is not None else None
        ),
        "reminder_id": (
            str(row["reminder_id"]) if row["reminder_id"] is not None else None
        ),
        "objective_id": (
            str(row["objective_id"]) if row["objective_id"] is not None else None
        ),
        "title": str(row["title"]),
        "body": str(row["body"]),
        "severity": str(row["severity"]),
        "read": bool(row["read"]),
        "created_at": str(row["created_at"]),
    }


class NotificationDispatcher:
    """Deduplicated local notification persistence and optional desktop notifier dispatch."""

    def __init__(
        self,
        db: JarvisDatabase,
        clock: Clock,
        desktop_notifier: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self.db = db
        self.clock = clock
        self.desktop_notifier = desktop_notifier

    def emit(
        self,
        dedup_key: str,
        title: str,
        body: str,
        conversation_id: str | None = None,
        reminder_id: str | None = None,
        objective_id: str | None = None,
        severity: str = "info",
    ) -> tuple[str | None, bool]:
        """Insert a deduplicated notification; invoke desktop_notifier only if newly inserted."""
        notif_id = new_id("ntf")
        clean_title = preserve_zwnj(title or "")
        clean_body = preserve_zwnj(body or "")
        now_iso = self.clock.iso_utc()
        inserted = False

        with self.db.transaction() as conn:
            cursor = conn.execute(
                """
                INSERT OR IGNORE INTO notifications (
                    id, dedup_key, conversation_id, reminder_id, objective_id,
                    title, body, severity, read, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    notif_id,
                    dedup_key,
                    conversation_id,
                    reminder_id,
                    objective_id,
                    clean_title,
                    clean_body,
                    severity,
                    0,
                    now_iso,
                ),
            )
            inserted = cursor.rowcount > 0

        if not inserted:
            return None, False

        self.notify_desktop(
            {
                "id": notif_id,
                "dedup_key": dedup_key,
                "conversation_id": conversation_id,
                "reminder_id": reminder_id,
                "objective_id": objective_id,
                "title": clean_title,
                "body": clean_body,
                "severity": severity,
                "read": False,
                "created_at": now_iso,
            }
        )
        return notif_id, True

    def notify_desktop(self, payload: dict[str, Any]) -> None:
        """Invoke the optional desktop callback safely without breaking persistence."""
        if self.desktop_notifier is None:
            return
        try:
            self.desktop_notifier(dict(payload))
        except Exception:
            pass

    def list_notifications(
        self, unread_only: bool = False, limit: int = 50
    ) -> list[dict[str, Any]]:
        if limit <= 0:
            return []
        where_sql = "WHERE read = 0" if unread_only else ""
        with self.db.transaction() as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM notifications
                {where_sql}
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
                """,
                (int(limit),),
            ).fetchall()
            return [_row_to_dict(row) for row in rows]

    def mark_read(self, notification_id: str) -> bool:
        with self.db.transaction() as conn:
            cursor = conn.execute(
                "UPDATE notifications SET read = 1 WHERE id = ?",
                (notification_id,),
            )
            return cursor.rowcount > 0
