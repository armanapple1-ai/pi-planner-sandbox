from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, time, timedelta, timezone
import json
import sqlite3
import threading
from typing import Any
from zoneinfo import ZoneInfo

from jarvis.core.clock import Clock
from jarvis.core.errors import JarvisError, PERSISTENCE_FAILED, REVISION_CONFLICT
from jarvis.core.models import ObjectiveRecord, ReminderRecord
from jarvis.core.text_utils import new_id
from jarvis.scheduling.conditions import ConditionEvaluator
from jarvis.scheduling.objectives import (
    DEFAULT_OBJECTIVE_BUDGET,
    ObjectiveStore,
    TERMINAL_STATES,
)
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.ledger import ActionLedger

_EVALUATABLE_STATES = ("active", "waiting_for_event", "at_risk")


def _normalize_utc(value: datetime | str) -> datetime:
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)
    raw = str(value).strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    parsed = datetime.fromisoformat(raw)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _dump_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _load_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    parsed = json.loads(raw)
    return dict(parsed) if isinstance(parsed, dict) else {}


def _row_to_reminder(row: sqlite3.Row) -> ReminderRecord:
    return ReminderRecord(
        id=str(row["id"]),
        conversation_id=str(row["conversation_id"]),
        objective_id=str(row["objective_id"] or ""),
        title=str(row["title"]),
        body=str(row["body"]),
        due_at_utc=str(row["due_at_utc"]),
        superseded_due_at_utc=str(row["superseded_due_at_utc"] or ""),
        status=str(row["status"]),
        source_ref=str(row["source_ref"] or ""),
        meeting_id=str(row["meeting_id"] or ""),
        dedup_key=str(row["dedup_key"] or ""),
        recurrence=_load_json_dict(row["recurrence_json"]),
        revision=int(row["revision"]),
        fired_at_utc=str(row["fired_at_utc"] or ""),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _objective_links_meeting(obj: ObjectiveRecord, meeting_id: str) -> bool:
    if str(obj.monitoring_spec.get("meeting_id") or "") == meeting_id:
        return True
    if meeting_id in obj.source_refs:
        return True
    if meeting_id in obj.dependencies:
        return True
    for entity in obj.entities:
        if (
            str(entity.get("id") or "") == meeting_id
            or str(entity.get("external_key") or "") == meeting_id
        ):
            return True
    return False


def _next_recurrence_utc(recurrence: dict[str, Any], after_utc: datetime) -> datetime | None:
    freq = str(recurrence.get("freq") or "").lower()
    if not freq:
        return None
    tz_name = str(recurrence.get("tz") or "Asia/Tehran")
    tz = ZoneInfo(tz_name)
    hour = int(recurrence.get("hour", 9))
    minute = int(recurrence.get("minute", 0))
    local_after = after_utc.astimezone(tz)
    if freq == "daily":
        candidate = datetime.combine(
            local_after.date(), time(hour=hour, minute=minute), tzinfo=tz
        )
        while candidate <= local_after:
            candidate = candidate + timedelta(days=1)
        return candidate.astimezone(timezone.utc)
    if freq == "weekly":
        weekday = int(recurrence.get("weekday", 0)) % 7
        days_ahead = (weekday - local_after.weekday()) % 7
        candidate = datetime.combine(
            local_after.date() + timedelta(days=days_ahead),
            time(hour=hour, minute=minute),
            tzinfo=tz,
        )
        if candidate <= local_after:
            candidate = candidate + timedelta(days=7)
        return candidate.astimezone(timezone.utc)
    return None


@dataclass
class SchedulerEvent:
    kind: str
    reminder_id: str | None
    objective_id: str | None
    notification_id: str | None
    title: str
    body: str
    fired_at_utc: str
    missed_recovery: bool = False


class PersistentScheduler:
    """Persistent, idempotent reminder and autonomous objective scheduler."""

    def __init__(
        self,
        db: JarvisDatabase,
        ledger: ActionLedger,
        objective_store: ObjectiveStore,
        clock: Clock,
        notification_sink: Callable[[SchedulerEvent], None] | None = None,
        condition_context_provider: Callable[[ObjectiveRecord], dict[str, Any]] | None = None,
        poll_interval_seconds: float = 1.0,
        post_tick_hook: Callable[[], None] | None = None,
    ) -> None:
        self.db = db
        self.ledger = ledger
        self.objective_store = objective_store
        self.clock = clock
        self.notification_sink = notification_sink
        self.condition_context_provider = condition_context_provider
        self.poll_interval_seconds = float(poll_interval_seconds)
        self.post_tick_hook = post_tick_hook
        self.evaluator = ConditionEvaluator()

        self._state_lock = threading.RLock()
        self._paused = False
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._last_tick_utc: str = ""
        self._last_error: str = ""

    def _revision_check(self, reminder_id: str):
        def _check(conn: sqlite3.Connection) -> int | None:
            row = conn.execute(
                "SELECT revision FROM reminders WHERE id = ?", (reminder_id,)
            ).fetchone()
            return int(row["revision"]) if row is not None else None

        return _check

    def _fetch_reminder_or_raise(
        self, conn: sqlite3.Connection, reminder_id: str
    ) -> sqlite3.Row:
        row = conn.execute(
            "SELECT * FROM reminders WHERE id = ?", (reminder_id,)
        ).fetchone()
        if row is None:
            raise JarvisError(
                component="scheduling.scheduler",
                code=PERSISTENCE_FAILED,
                technical_message=f"Reminder not found: {reminder_id}",
                user_message="The requested reminder could not be found.",
                likely_causes=["The reminder ID does not exist in local storage."],
                suggested_actions=["Refresh reminders and verify the reminder ID."],
            )
        return row

    def create_reminder(
        self,
        conversation_id: str,
        title: str,
        body: str,
        due_at_utc: datetime | str,
        source_ref: str = "",
        operation_id: str | None = None,
        request_id: str | None = None,
        objective_id: str | None = None,
        meeting_id: str | None = None,
        recurrence: dict[str, Any] | None = None,
    ) -> ReminderRecord:
        op_id = operation_id or new_id("op")
        req_id = request_id or new_id("req")
        reminder_id = new_id("rem")
        due_iso = _normalize_utc(due_at_utc).isoformat()
        rec_dict = dict(recurrence or {})
        payload = {
            "conversation_id": conversation_id,
            "title": title,
            "body": body,
            "due_at_utc": due_iso,
            "source_ref": source_ref,
            "objective_id": objective_id or "",
            "meeting_id": meeting_id or "",
            "recurrence": rec_dict,
        }

        def _commit(conn: sqlite3.Connection) -> dict[str, Any]:
            now_iso = self.clock.iso_utc()
            dedup_key = f"reminder:{reminder_id}:{due_iso}"
            conn.execute(
                """
                INSERT INTO reminders (
                    id, conversation_id, objective_id, title, body,
                    due_at_utc, superseded_due_at_utc, status, source_ref,
                    meeting_id, dedup_key, recurrence_json, revision,
                    fired_at_utc, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    reminder_id,
                    conversation_id,
                    objective_id or "",
                    title,
                    body,
                    due_iso,
                    "",
                    "scheduled",
                    source_ref,
                    meeting_id or "",
                    dedup_key,
                    _dump_json(rec_dict) if rec_dict else None,
                    1,
                    "",
                    now_iso,
                    now_iso,
                ),
            )
            return _row_to_reminder(
                self._fetch_reminder_or_raise(conn, reminder_id)
            ).to_dict()

        outcome = self.ledger.commit_operation(
            operation_id=op_id,
            request_id=req_id,
            action_type="reminder.create",
            target_id=reminder_id,
            payload=payload,
            commit_fn=_commit,
        )
        return ReminderRecord(**outcome.outcome)

    def reschedule_reminder(
        self,
        reminder_id: str,
        new_due_at_utc: datetime | str,
        operation_id: str | None = None,
        request_id: str | None = None,
        expected_revision: int | None = None,
        reason: str = "",
    ) -> ReminderRecord:
        op_id = operation_id or new_id("op")
        req_id = request_id or new_id("req")
        new_due_iso = _normalize_utc(new_due_at_utc).isoformat()
        payload = {
            "reminder_id": reminder_id,
            "new_due_at_utc": new_due_iso,
            "reason": reason,
        }

        def _commit(conn: sqlite3.Connection) -> dict[str, Any]:
            row = self._fetch_reminder_or_raise(conn, reminder_id)
            status = str(row["status"])
            if status != "scheduled":
                raise JarvisError(
                    component="scheduling.scheduler",
                    code=REVISION_CONFLICT,
                    technical_message=(
                        f"Cannot reschedule reminder {reminder_id} in status {status!r}."
                    ),
                    user_message="Only scheduled reminders can be rescheduled.",
                    likely_causes=[f"Reminder is currently '{status}'."],
                    suggested_actions=["Create a new reminder if needed."],
                )
            old_due_iso = str(row["due_at_utc"])
            new_dedup_key = f"reminder:{reminder_id}:{new_due_iso}"
            new_rev = int(row["revision"]) + 1
            now_iso = self.clock.iso_utc()
            conn.execute(
                """
                UPDATE reminders
                SET superseded_due_at_utc = ?,
                    due_at_utc = ?,
                    dedup_key = ?,
                    revision = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (old_due_iso, new_due_iso, new_dedup_key, new_rev, now_iso, reminder_id),
            )
            return _row_to_reminder(
                self._fetch_reminder_or_raise(conn, reminder_id)
            ).to_dict()

        outcome = self.ledger.commit_operation(
            operation_id=op_id,
            request_id=req_id,
            action_type="reminder.reschedule",
            target_id=reminder_id,
            payload=payload,
            commit_fn=_commit,
            expected_revision=expected_revision,
            revision_check_fn=self._revision_check(reminder_id),
        )
        return ReminderRecord(**outcome.outcome)

    def cancel_reminder(
        self,
        reminder_id: str,
        operation_id: str | None = None,
        request_id: str | None = None,
        expected_revision: int | None = None,
    ) -> ReminderRecord:
        op_id = operation_id or new_id("op")
        req_id = request_id or new_id("req")
        payload = {"reminder_id": reminder_id}

        def _commit(conn: sqlite3.Connection) -> dict[str, Any]:
            row = self._fetch_reminder_or_raise(conn, reminder_id)
            new_rev = int(row["revision"]) + 1
            now_iso = self.clock.iso_utc()
            conn.execute(
                """
                UPDATE reminders
                SET status = 'cancelled', revision = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_rev, now_iso, reminder_id),
            )
            return _row_to_reminder(
                self._fetch_reminder_or_raise(conn, reminder_id)
            ).to_dict()

        outcome = self.ledger.commit_operation(
            operation_id=op_id,
            request_id=req_id,
            action_type="reminder.cancel",
            target_id=reminder_id,
            payload=payload,
            commit_fn=_commit,
            expected_revision=expected_revision,
            revision_check_fn=self._revision_check(reminder_id),
        )
        return ReminderRecord(**outcome.outcome)

    def get_reminder(self, reminder_id: str) -> ReminderRecord | None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM reminders WHERE id = ?", (reminder_id,)
            ).fetchone()
            return _row_to_reminder(row) if row is not None else None

    def list_reminders(
        self,
        conversation_id: str | None = None,
        status: str | None = None,
        meeting_id: str | None = None,
    ) -> list[ReminderRecord]:
        clauses: list[str] = []
        params: list[Any] = []
        if conversation_id is not None:
            clauses.append("conversation_id = ?")
            params.append(conversation_id)
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        if meeting_id is not None:
            clauses.append("meeting_id = ?")
            params.append(meeting_id)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.db.transaction() as conn:
            rows = conn.execute(
                f"SELECT * FROM reminders {where_sql} ORDER BY due_at_utc ASC",
                tuple(params),
            ).fetchall()
            return [_row_to_reminder(row) for row in rows]

    def sync_meeting_change(
        self,
        meeting_id: str,
        new_start_utc: datetime | None = None,
        offset_minutes: int = 0,
        cancelled: bool = False,
    ) -> list[SchedulerEvent]:
        events_to_emit: list[SchedulerEvent] = []
        sink_events: list[SchedulerEvent] = []
        now_iso = self.clock.iso_utc()

        with self.db.transaction() as conn:
            rem_rows = conn.execute(
                "SELECT * FROM reminders WHERE meeting_id = ? AND status = 'scheduled'",
                (meeting_id,),
            ).fetchall()
            all_objectives = self.objective_store.list_objectives(limit=1000)
            linked_objectives = [
                obj
                for obj in all_objectives
                if obj.state not in TERMINAL_STATES
                and _objective_links_meeting(obj, meeting_id)
            ]

            if cancelled:
                cancelled_rem_ids: list[str] = []
                for row in rem_rows:
                    rem_id = str(row["id"])
                    self.cancel_reminder(
                        rem_id,
                        expected_revision=int(row["revision"]),
                    )
                    cancelled_rem_ids.append(rem_id)

                affected_obj_ids: list[str] = []
                for obj in linked_objectives:
                    if obj.state != "waiting_for_information":
                        self.objective_store.transition(
                            obj.id,
                            "waiting_for_information",
                            "Linked meeting cancelled",
                        )
                    affected_obj_ids.append(obj.id)

                notif_dedup = f"meeting_cancelled:{meeting_id}"
                notif_id = new_id("ntf")
                title = f"Meeting cancelled: {meeting_id}"
                body = (
                    f"Linked meeting {meeting_id} was cancelled. "
                    f"Cancelled reminders: {len(cancelled_rem_ids)}; "
                    f"paused objectives awaiting update: {len(affected_obj_ids)}."
                )
                cursor = conn.execute(
                    """
                    INSERT OR IGNORE INTO notifications (
                        id, dedup_key, conversation_id, reminder_id, objective_id,
                        title, body, severity, read, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        notif_id,
                        notif_dedup,
                        str(rem_rows[0]["conversation_id"]) if rem_rows else None,
                        cancelled_rem_ids[0] if cancelled_rem_ids else None,
                        affected_obj_ids[0] if affected_obj_ids else None,
                        title,
                        body,
                        "warning",
                        0,
                        now_iso,
                    ),
                )
                if cursor.rowcount > 0:
                    ev = SchedulerEvent(
                        kind="meeting_cancelled",
                        reminder_id=cancelled_rem_ids[0] if cancelled_rem_ids else None,
                        objective_id=affected_obj_ids[0] if affected_obj_ids else None,
                        notification_id=notif_id,
                        title=title,
                        body=body,
                        fired_at_utc=now_iso,
                        missed_recovery=False,
                    )
                    events_to_emit.append(ev)
                    sink_events.append(ev)
            elif new_start_utc is not None:
                target_iso = (
                    _normalize_utc(new_start_utc) + timedelta(minutes=int(offset_minutes))
                ).isoformat()
                for row in rem_rows:
                    rem_id = str(row["id"])
                    old_due = str(row["due_at_utc"])
                    self.reschedule_reminder(
                        rem_id,
                        target_iso,
                        expected_revision=int(row["revision"]),
                        reason=f"Meeting {meeting_id} rescheduled",
                    )
                    events_to_emit.append(
                        SchedulerEvent(
                            kind="meeting_rescheduled",
                            reminder_id=rem_id,
                            objective_id=str(row["objective_id"] or "") or None,
                            notification_id=None,
                            title=f"Reminder rescheduled for meeting {meeting_id}",
                            body=f"Moved from {old_due} to {target_iso}.",
                            fired_at_utc=now_iso,
                        )
                    )
                for obj in linked_objectives:
                    self.objective_store.update_plan_and_monitoring(
                        obj.id,
                        deadline_utc=target_iso,
                        next_evaluation_utc=target_iso,
                    )
                    events_to_emit.append(
                        SchedulerEvent(
                            kind="meeting_rescheduled",
                            reminder_id=None,
                            objective_id=obj.id,
                            notification_id=None,
                            title=f"Objective updated for meeting {meeting_id}",
                            body=f"Deadline and next evaluation updated to {target_iso}.",
                            fired_at_utc=now_iso,
                        )
                    )

        self._notify_sink(sink_events)
        return events_to_emit

    def _notify_sink(self, events: list[SchedulerEvent]) -> None:
        if self.notification_sink is None:
            return
        for ev in events:
            try:
                self.notification_sink(ev)
            except Exception as exc:
                with self._state_lock:
                    self._last_error = str(exc)

    def tick(
        self, max_due_reminders: int = 50, max_objectives: int = 25
    ) -> list[SchedulerEvent]:
        with self._state_lock:
            if self._paused:
                return []

        now_utc = self.clock.now_utc()
        now_iso = now_utc.isoformat()
        emitted: list[SchedulerEvent] = []
        sink_events: list[SchedulerEvent] = []

        # 1. Due & missed reminders first (priority over objective evaluations)
        due_candidates: list[tuple[datetime, str]] = []
        with self.db.transaction() as conn:
            rows = conn.execute(
                "SELECT id, due_at_utc FROM reminders WHERE status = 'scheduled'"
            ).fetchall()
            for row in rows:
                due_dt = _normalize_utc(row["due_at_utc"])
                if due_dt <= now_utc:
                    due_candidates.append((due_dt, str(row["id"])))
        due_candidates.sort(key=lambda item: item[0])

        for _, rem_id in due_candidates[: int(max_due_reminders)]:
            ev = self._fire_reminder_if_due(rem_id, now_utc, now_iso)
            if ev is not None:
                emitted.append(ev)
                sink_events.append(ev)

        # 2. Due autonomous objectives
        due_objectives: list[tuple[datetime, ObjectiveRecord]] = []
        for obj in self.objective_store.list_objectives(
            states=_EVALUATABLE_STATES, limit=500
        ):
            if not obj.next_evaluation_utc:
                continue
            eval_dt = _normalize_utc(obj.next_evaluation_utc)
            if eval_dt <= now_utc:
                due_objectives.append((eval_dt, obj))
        due_objectives.sort(key=lambda item: item[0])

        for _, obj in due_objectives[: int(max_objectives)]:
            try:
                ev, notify = self._evaluate_objective(obj, now_utc, now_iso)
            except JarvisError as exc:
                if exc.code == REVISION_CONFLICT:
                    continue
                with self._state_lock:
                    self._last_error = str(exc)
                continue
            except Exception as exc:
                with self._state_lock:
                    self._last_error = str(exc)
                continue
            if ev is not None:
                emitted.append(ev)
                if notify:
                    sink_events.append(ev)

        with self._state_lock:
            self._last_tick_utc = now_iso

        self._notify_sink(sink_events)

        if self.post_tick_hook is not None:
            try:
                self.post_tick_hook()
            except Exception as exc:
                with self._state_lock:
                    self._last_error = str(exc)

        return emitted

    def _fire_reminder_if_due(
        self, reminder_id: str, now_utc: datetime, now_iso: str
    ) -> SchedulerEvent | None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM reminders WHERE id = ? AND status = 'scheduled'",
                (reminder_id,),
            ).fetchone()
            if row is None:
                return None
            due_iso = str(row["due_at_utc"])
            due_dt = _normalize_utc(due_iso)
            if due_dt > now_utc:
                return None

            missed_recovery = (now_utc - due_dt).total_seconds() > 60
            notif_id = new_id("ntf")
            notif_dedup = f"reminder:{reminder_id}:{due_iso}"
            title = str(row["title"])
            body = str(row["body"])
            cursor = conn.execute(
                """
                INSERT OR IGNORE INTO notifications (
                    id, dedup_key, conversation_id, reminder_id, objective_id,
                    title, body, severity, read, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    notif_id,
                    notif_dedup,
                    str(row["conversation_id"]),
                    reminder_id,
                    str(row["objective_id"] or "") or None,
                    title,
                    body,
                    "info",
                    0,
                    now_iso,
                ),
            )
            inserted = cursor.rowcount > 0

            recurrence = _load_json_dict(row["recurrence_json"])
            next_due = _next_recurrence_utc(recurrence, now_utc) if recurrence else None
            new_rev = int(row["revision"]) + 1
            if next_due is not None:
                next_due_iso = next_due.isoformat()
                conn.execute(
                    """
                    UPDATE reminders
                    SET superseded_due_at_utc = ?,
                        due_at_utc = ?,
                        dedup_key = ?,
                        fired_at_utc = ?,
                        revision = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        due_iso,
                        next_due_iso,
                        f"reminder:{reminder_id}:{next_due_iso}",
                        now_iso,
                        new_rev,
                        now_iso,
                        reminder_id,
                    ),
                )
            else:
                conn.execute(
                    """
                    UPDATE reminders
                    SET status = 'fired',
                        fired_at_utc = ?,
                        revision = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (now_iso, new_rev, now_iso, reminder_id),
                )

            if not inserted:
                return None

            return SchedulerEvent(
                kind="reminder_fired",
                reminder_id=reminder_id,
                objective_id=str(row["objective_id"] or "") or None,
                notification_id=notif_id,
                title=title,
                body=body,
                fired_at_utc=now_iso,
                missed_recovery=missed_recovery,
            )

    def _record_objective_failed_notification(
        self, obj: ObjectiveRecord, title: str, body: str, now_iso: str
    ) -> tuple[str | None, bool]:
        notif_id = new_id("ntf")
        notif_dedup = f"objective:{obj.id}:failed"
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
                    notif_dedup,
                    obj.conversation_id or None,
                    None,
                    obj.id,
                    title,
                    body,
                    "error",
                    0,
                    now_iso,
                ),
            )
            inserted = cursor.rowcount > 0
        return (notif_id if inserted else None), inserted

    def _evaluate_objective(
        self, obj: ObjectiveRecord, now_utc: datetime, now_iso: str
    ) -> tuple[SchedulerEvent | None, bool]:
        spec = obj.monitoring_spec
        if not spec:
            return None, False
        if self.condition_context_provider is None and spec.get("type") != "time_due":
            return None, False

        budget = dict(DEFAULT_OBJECTIVE_BUDGET)
        budget.update(obj.budget or {})
        used_iterations = int(budget.get("used_iterations", 0))
        max_iterations = int(budget.get("max_iterations", 10))
        used_tokens = int(budget.get("used_tokens", 0))
        max_tokens = int(budget.get("max_tokens", 20000))
        if used_iterations >= max_iterations or used_tokens >= max_tokens:
            if used_iterations >= max_iterations:
                reason = f"Budget exhausted before evaluation: iterations {used_iterations}/{max_iterations}"
            else:
                reason = f"Budget exhausted before evaluation: tokens {used_tokens}/{max_tokens}"
            updated = self.objective_store.transition(
                obj.id,
                "failed",
                reason,
                expected_revision=obj.revision,
                last_evaluation_outcome=reason,
            )
            title = f"Objective budget exhausted: {obj.title}"
            notif_id, inserted = self._record_objective_failed_notification(
                obj, title, updated.last_evaluation_outcome, now_iso
            )
            if not inserted:
                return None, False
            return (
                SchedulerEvent(
                    kind="objective_failed",
                    reminder_id=None,
                    objective_id=obj.id,
                    notification_id=notif_id,
                    title=title,
                    body=updated.last_evaluation_outcome,
                    fired_at_utc=now_iso,
                ),
                True,
            )

        try:
            context = (
                self.condition_context_provider(obj)
                if self.condition_context_provider is not None
                else {}
            )
        except Exception as exc:
            updated = self.objective_store.record_evaluation(
                obj.id,
                outcome_summary=f"Condition provider error: {exc}",
                failed=True,
                expected_revision=obj.revision,
            )
            if updated.state == "failed":
                title = f"Objective evaluation failed: {obj.title}"
                notif_id, inserted = self._record_objective_failed_notification(
                    obj, title, updated.last_evaluation_outcome, now_iso
                )
                if not inserted:
                    return None, False
                return (
                    SchedulerEvent(
                        kind="objective_failed",
                        reminder_id=None,
                        objective_id=obj.id,
                        notification_id=notif_id,
                        title=title,
                        body=updated.last_evaluation_outcome,
                        fired_at_utc=now_iso,
                    ),
                    True,
                )
            return (
                SchedulerEvent(
                    kind="objective_retry_scheduled",
                    reminder_id=None,
                    objective_id=obj.id,
                    notification_id=None,
                    title=f"Objective evaluation error: {obj.title}",
                    body=updated.last_evaluation_outcome,
                    fired_at_utc=now_iso,
                ),
                False,
            )

        evaluation = self.evaluator.evaluate(spec, context, self.clock)
        if evaluation.matched:
            updated = self.objective_store.record_evaluation(
                obj.id,
                outcome_summary=evaluation.summary,
                next_evaluation_utc="",
                failed=False,
                expected_revision=obj.revision,
            )
            if updated.state == "failed":
                title = f"Objective budget exhausted: {obj.title}"
                notif_id, inserted = self._record_objective_failed_notification(
                    obj, title, updated.last_evaluation_outcome, now_iso
                )
                if not inserted:
                    return None, False
                return (
                    SchedulerEvent(
                        kind="objective_failed",
                        reminder_id=None,
                        objective_id=obj.id,
                        notification_id=notif_id,
                        title=title,
                        body=updated.last_evaluation_outcome,
                        fired_at_utc=now_iso,
                    ),
                    True,
                )
            notif_id = new_id("ntf")
            notif_dedup = f"objective:{obj.id}:condition_matched"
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
                        notif_dedup,
                        obj.conversation_id or None,
                        None,
                        obj.id,
                        f"Condition met: {obj.title}",
                        evaluation.summary,
                        "info",
                        0,
                        now_iso,
                    ),
                )
                inserted = cursor.rowcount > 0
            if not inserted:
                return None, False
            return (
                SchedulerEvent(
                    kind="objective_condition_matched",
                    reminder_id=None,
                    objective_id=obj.id,
                    notification_id=notif_id,
                    title=f"Condition met: {obj.title}",
                    body=evaluation.summary,
                    fired_at_utc=now_iso,
                ),
                True,
            )

        interval_minutes = int(spec.get("check_interval_minutes", 5))
        next_eval = now_utc + timedelta(minutes=max(1, interval_minutes))
        updated = self.objective_store.record_evaluation(
            obj.id,
            outcome_summary=evaluation.summary,
            next_evaluation_utc=next_eval,
            failed=False,
            expected_revision=obj.revision,
        )
        if updated.state == "failed":
            title = f"Objective budget exhausted: {obj.title}"
            notif_id, inserted = self._record_objective_failed_notification(
                obj, title, updated.last_evaluation_outcome, now_iso
            )
            if not inserted:
                return None, False
            return (
                SchedulerEvent(
                    kind="objective_failed",
                    reminder_id=None,
                    objective_id=obj.id,
                    notification_id=notif_id,
                    title=title,
                    body=updated.last_evaluation_outcome,
                    fired_at_utc=now_iso,
                ),
                True,
            )
        return (
            SchedulerEvent(
                kind="objective_evaluated",
                reminder_id=None,
                objective_id=obj.id,
                notification_id=None,
                title=f"Objective checked: {obj.title}",
                body=updated.last_evaluation_outcome,
                fired_at_utc=now_iso,
            ),
            False,
        )

    def start_background(self) -> None:
        with self._state_lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_event = threading.Event()
            self._thread = threading.Thread(
                target=self._run_loop,
                name="jarvis-scheduler",
                daemon=True,
            )
            self._thread.start()

    def stop_background(self, timeout: float = 5.0) -> None:
        with self._state_lock:
            thread = self._thread
            stop_event = self._stop_event
            stop_event.set()
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=timeout)
        with self._state_lock:
            if self._thread is thread:
                self._thread = None

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.tick()
            except Exception as exc:
                with self._state_lock:
                    self._last_error = str(exc)
            self._stop_event.wait(self.poll_interval_seconds)

    def pause_automation(self) -> None:
        with self._state_lock:
            self._paused = True

    def resume_automation(self) -> None:
        with self._state_lock:
            self._paused = False

    def is_running(self) -> bool:
        with self._state_lock:
            return self._thread is not None and self._thread.is_alive()

    def health_status(self) -> dict[str, Any]:
        with self._state_lock:
            running = self._thread is not None and self._thread.is_alive()
            paused = self._paused
            last_tick = self._last_tick_utc
            last_error = self._last_error
        scheduled_count = 0
        active_obj_count = 0
        with self.db.transaction() as conn:
            scheduled_count = int(
                conn.execute(
                    "SELECT COUNT(*) FROM reminders WHERE status = 'scheduled'"
                ).fetchone()[0]
            )
            placeholders = ",".join("?" for _ in _EVALUATABLE_STATES)
            active_obj_count = int(
                conn.execute(
                    f"SELECT COUNT(*) FROM objectives WHERE state IN ({placeholders})",
                    _EVALUATABLE_STATES,
                ).fetchone()[0]
            )
        return {
            "running": running,
            "paused": paused,
            "last_tick_utc": last_tick,
            "last_error": last_error,
            "poll_interval_seconds": self.poll_interval_seconds,
            "scheduled_reminders": scheduled_count,
            "active_objectives": active_obj_count,
        }
