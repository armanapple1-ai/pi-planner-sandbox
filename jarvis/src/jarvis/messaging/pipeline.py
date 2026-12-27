from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import re
import sqlite3
import threading
from typing import Any
from zoneinfo import ZoneInfo

from jarvis.ai.contracts import CoordinatorRequest, CoordinatorResult, ProposedAction
from jarvis.ai.coordinators import CoordinatorRouter
from jarvis.ai.specialists import get_role_allowed_actions, select_specialist_role
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig
from jarvis.core.models import AssistantMessage, ReminderRecord
from jarvis.core.text_utils import (
    detect_text_direction,
    new_id,
    normalize_conversation_topic,
    preserve_zwnj,
    to_persian_digits,
)
from jarvis.intelligence.knowledge_qa import collect_pi_planner_context
from jarvis.memory.models import MEMORY_CATEGORIES
from jarvis.memory.retrieval import HybridRetriever
from jarvis.memory.store import MemoryStore
from jarvis.messaging.capture import CaptureResult, CaptureService
from jarvis.messaging.inbox import LocalAssistantInbox, format_threaded_reply_body
from jarvis.messaging.notifications import NotificationDispatcher
from jarvis.scheduling.nl_parser import NaturalLanguageScheduler
from jarvis.scheduling.objectives import ObjectiveStore
from jarvis.scheduling.scheduler import PersistentScheduler, SchedulerEvent
from jarvis.security.autonomy import (
    CANCEL_PRIVATE_REMINDER,
    CREATE_OBJECTIVE,
    CREATE_PRIVATE_MEMORY,
    CREATE_PRIVATE_REMINDER,
    RESCHEDULE_PRIVATE_REMINDER,
    UPDATE_OBJECTIVE,
    UPDATE_PRIVATE_MEMORY,
)
from jarvis.security.policy_gateway import ActionOutcome, ActionRequest, PolicyGateway
from jarvis.security.prompt_defense import InjectionSignal, PromptDefense
from jarvis.storage.database import JarvisDatabase

# Safe local specialist action names accepted by Task 5 SPECIALIST_ROLES and implemented
# in _execute_action. High-risk outbound actions (send_real_email, modify_jira_issue, etc.)
# and unimplemented actions (draft_email, delete_memory, create_note) are intentionally excluded.
_SAFE_COORDINATOR_ACTIONS: tuple[str, ...] = (
    "create_memory",
    "update_memory",
    "create_reminder",
    "reschedule_reminder",
    "cancel_reminder",
    "create_objective",
    "update_objective",
)

_SPECIALIST_TO_POLICY_ACTION: dict[str, str] = {
    "create_memory": CREATE_PRIVATE_MEMORY,
    "update_memory": UPDATE_PRIVATE_MEMORY,
    "create_reminder": CREATE_PRIVATE_REMINDER,
    "reschedule_reminder": RESCHEDULE_PRIVATE_REMINDER,
    "cancel_reminder": CANCEL_PRIVATE_REMINDER,
    "create_objective": CREATE_OBJECTIVE,
    "update_objective": UPDATE_OBJECTIVE,
}

_IDENTITY_ROLE_PREFIXES: tuple[tuple[str, str], ...] = (
    ("scrum@", "scrum"),
    ("secretary@", "secretary"),
    ("analyst@", "analyst"),
    ("critic@", "critic"),
    ("memory@", "memory"),
)


def _extract_identity_role(target_identity: str) -> str | None:
    ident = (target_identity or "").strip().lower()
    if "<" in ident and ">" in ident:
        ident = ident.split("<", 1)[1].split(">", 1)[0].strip()
    for prefix, role in _IDENTITY_ROLE_PREFIXES:
        if ident.startswith(prefix):
            return role
    return None

_REMINDER_ID_RE = re.compile(r"\b(rem_[A-Za-z0-9_]+)\b")
_OBJECTIVE_ID_RE = re.compile(r"\b(obj_[A-Za-z0-9_]+)\b")

_REMEMBER_EN_CUES = ("remember", "save note", "memorize")
_REMEMBER_FA_CUES = ("یادت باشه", "یادداشت کن", "به خاطر بسپار", "به‌خاطر بسپار")
_REMIND_EN_CUES = ("remind", "reminder")
_REMIND_FA_CUES = ("یادآور", "یادآوری")
_RESCHEDULE_EN_CUES = ("reschedule", "postpone", "move reminder", "defer", "push ")
_RESCHEDULE_FA_CUES = ("به تعویق", "تعویق", "تغییر زمان", "موکول", "عقب بنداز", "عقب بینداز")
_CANCEL_EN_CUES = ("cancel reminder", "delete reminder", "cancel this")
_CANCEL_FA_CUES = ("لغو یادآور", "حذف یادآور", "لغو کن")


def _parse_utc(value: datetime | str | None) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
    raw = str(value).strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    parsed = datetime.fromisoformat(raw)
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)


def _has_any(text: str, cues: tuple[str, ...]) -> bool:
    return any(cue in text for cue in cues)


def _build_source_ref(
    subject: str, sender: str, outlook_message_id: str, jira_keys: Sequence[str]
) -> str:
    parts: list[str] = []
    if subject:
        parts.append(f"Email: {subject}")
    if sender:
        parts.append(f"From: {sender}")
    if outlook_message_id:
        parts.append(f"Message-ID: {outlook_message_id}")
    if jira_keys:
        parts.append(f"Keys: {', '.join(jira_keys)}")
    return " | ".join(parts)


@dataclass
class PipelineResult:
    request_id: str
    conversation_id: str
    status: str
    coordinator_result: CoordinatorResult
    action_outcomes: list[ActionOutcome]
    assistant_message: AssistantMessage
    reminder_ids: list[str]
    memory_ids: list[str]
    objective_ids: list[str]
    pending_approval_ids: list[str]
    injection_signals: list[InjectionSignal]
    replayed: bool = False


class JarvisPipeline:
    """End-to-end Phase 1 MVP pipeline connecting capture, defense, routing, policy, storage, and delivery."""

    def __init__(
        self,
        capture_service: CaptureService,
        inbox: LocalAssistantInbox,
        notifications: NotificationDispatcher,
        prompt_defense: PromptDefense,
        policy_gateway: PolicyGateway,
        memory_store: MemoryStore,
        retriever: HybridRetriever,
        nl_scheduler: NaturalLanguageScheduler,
        objective_store: ObjectiveStore,
        scheduler: PersistentScheduler,
        coordinator_router: CoordinatorRouter,
        config: AppConfig,
        db: JarvisDatabase,
        clock: Clock,
        adapter_registry: Any = None,
    ) -> None:
        self.capture_service = capture_service
        self.inbox = inbox
        self.notifications = notifications
        self.prompt_defense = prompt_defense
        self.policy_gateway = policy_gateway
        self.memory_store = memory_store
        self.retriever = retriever
        self.nl_scheduler = nl_scheduler
        self.objective_store = objective_store
        self.scheduler = scheduler
        self.coordinator_router = coordinator_router
        self.config = config
        self.db = db
        self.clock = clock
        self.adapter_registry = adapter_registry
        self._prior_sink: Callable[[SchedulerEvent], None] | None = None
        self._attach_scheduler_sink()

    def _attach_scheduler_sink(self) -> None:
        existing = self.scheduler.notification_sink
        if existing is not None and getattr(existing, "__self__", None) is self:
            return
        self._prior_sink = existing
        self.scheduler.notification_sink = self._on_scheduler_event

    def _on_scheduler_event(self, event: SchedulerEvent) -> None:
        try:
            if event.kind == "reminder_fired" and event.reminder_id:
                self._deliver_fired_reminder(event)
            elif event.kind == "meeting_cancelled":
                self._deliver_meeting_cancelled(event)
            elif (
                event.kind in ("objective_condition_matched", "objective_failed")
                and event.objective_id
            ):
                self._deliver_objective_event(event)
        finally:
            if self._prior_sink is not None:
                self._prior_sink(event)

    def _format_local_time(self, dt_utc: datetime, is_fa: bool) -> tuple[str, str]:
        tz_name = self.config.calendar.timezone or "Asia/Tehran"
        local_dt = dt_utc.astimezone(ZoneInfo(tz_name))
        time_str = f"{local_dt.hour:02d}:{local_dt.minute:02d}"
        if is_fa:
            jalali_str = self.nl_scheduler.calendar.format_jalali(
                local_dt, include_time=True, persian_digits=True
            )
            return jalali_str, to_persian_digits(time_str, preserve_codes=False)
        return f"{local_dt.date().isoformat()} at {time_str}", time_str

    def _lookup_thread_context(
        self, conversation_id: str, request_id: str | None = None
    ) -> dict[str, Any]:
        if not conversation_id:
            return {}
        ext_conv_id = ""
        orig_email: dict[str, Any] = {}
        with self.db.transaction() as conn:
            conv_row = conn.execute(
                "SELECT external_conversation_id, subject FROM conversations WHERE id = ?",
                (conversation_id,),
            ).fetchone()
            if conv_row is not None:
                ext_conv_id = str(conv_row["external_conversation_id"] or "")
            cap_rows = []
            if request_id:
                req_row = conn.execute(
                    "SELECT metadata_json, subject, sender, quoted_content, original_timestamp, outlook_message_id FROM captured_messages WHERE request_id = ?",
                    (request_id,),
                ).fetchone()
                if req_row is not None:
                    cap_rows.append(req_row)
            extra_rows = conn.execute(
                """
                SELECT metadata_json, subject, sender, quoted_content, original_timestamp, outlook_message_id
                FROM captured_messages
                WHERE conversation_id = ?
                ORDER BY created_at DESC, rowid DESC
                LIMIT 10
                """,
                (conversation_id,),
            ).fetchall()
            cap_rows.extend(extra_rows)

        for row in cap_rows:
            raw_meta = row["metadata_json"]
            try:
                meta = json.loads(raw_meta) if raw_meta else {}
            except (TypeError, ValueError):
                meta = {}
            candidate = meta.get("original_email") if isinstance(meta, dict) else None
            if isinstance(candidate, dict) and (
                candidate.get("subject")
                or candidate.get("sender")
                or candidate.get("body_text")
                or candidate.get("conversation_index")
                or candidate.get("internet_message_id")
            ):
                orig_email = dict(candidate)
                if not orig_email.get("body_text") and row["quoted_content"]:
                    orig_email["body_text"] = str(row["quoted_content"])
                break

        if not orig_email and cap_rows:
            first = cap_rows[0]
            if first["subject"] or first["sender"] or first["quoted_content"]:
                orig_email = {
                    "subject": str(first["subject"] or ""),
                    "sender": str(first["sender"] or ""),
                    "body_text": str(first["quoted_content"] or ""),
                    "timestamp": str(first["original_timestamp"] or ""),
                    "outlook_message_id": str(first["outlook_message_id"] or ""),
                }

        topic = str(
            orig_email.get("conversation_topic")
            or normalize_conversation_topic(str(orig_email.get("subject") or ""))
        ).strip()
        parent_idx = str(orig_email.get("conversation_index") or "").strip()
        in_reply_to = str(orig_email.get("internet_message_id") or "").strip()
        return {
            "original_email": orig_email,
            "external_conversation_id": ext_conv_id
            or str(orig_email.get("external_conversation_id") or ""),
            "conversation_topic": topic,
            "parent_conversation_index": parent_idx,
            "in_reply_to": in_reply_to,
            "references": in_reply_to,
        }

    def _deliver_fired_reminder(self, event: SchedulerEvent) -> None:
        assert event.reminder_id is not None
        rem = self.scheduler.get_reminder(event.reminder_id)
        if rem is None:
            return
        combined = f"{rem.title}\n{rem.body}\n{rem.source_ref}"
        is_fa = detect_text_direction(combined) == "rtl"
        tz_name = self.config.calendar.timezone or "Asia/Tehran"
        if is_fa:
            subject = f"یادآور: {rem.title}"
            lines = [f"زمان یادآوری فرا رسیده است ({tz_name}).", f"موضوع: {rem.title}"]
            if rem.body:
                lines.append(rem.body)
            if rem.source_ref and rem.source_ref not in rem.body:
                lines.append(f"منبع: {rem.source_ref}")
        else:
            subject = f"Reminder: {rem.title}"
            lines = [f"Reminder due ({tz_name}).", f"Title: {rem.title}"]
            if rem.body:
                lines.append(rem.body)
            if rem.source_ref and rem.source_ref not in rem.body:
                lines.append(f"Source: {rem.source_ref}")

        nudge_text = preserve_zwnj("\n".join(lines))
        thread_ctx = self._lookup_thread_context(rem.conversation_id)
        orig_email = thread_ctx.get("original_email")
        body_html: str | None = None
        if isinstance(orig_email, dict) and (
            orig_email.get("subject")
            or orig_email.get("sender")
            or orig_email.get("body_text")
        ):
            topic = str(
                thread_ctx.get("conversation_topic")
                or normalize_conversation_topic(str(orig_email.get("subject") or rem.title))
            ).strip()
            if topic:
                subject = f"RE: {topic}"
                thread_ctx["conversation_topic"] = topic
            body_text, body_html = format_threaded_reply_body(
                nudge_text, orig_email, language="fa" if is_fa else "en"
            )
        else:
            body_text = nudge_text

        self.inbox.deliver_message(
            conversation_id=rem.conversation_id,
            subject=subject,
            body_text=body_text,
            body_html=body_html,
            request_id=f"reminder_fired:{rem.id}:{event.notification_id or event.fired_at_utc}",
            record_links=[{"kind": "reminder", "id": rem.id}],
            provisional=False,
            thread_meta=thread_ctx,
        )
        self.notifications.notify_desktop(
            {
                "id": event.notification_id,
                "kind": event.kind,
                "conversation_id": rem.conversation_id,
                "reminder_id": rem.id,
                "objective_id": event.objective_id,
                "title": event.title,
                "body": body_text,
                "fired_at_utc": event.fired_at_utc,
                "missed_recovery": event.missed_recovery,
            }
        )

    def _deliver_meeting_cancelled(self, event: SchedulerEvent) -> None:
        conv_id: str | None = None
        if event.notification_id:
            with self.db.transaction() as conn:
                row = conn.execute(
                    "SELECT conversation_id FROM notifications WHERE id = ?",
                    (event.notification_id,),
                ).fetchone()
            if row is not None and row["conversation_id"]:
                conv_id = str(row["conversation_id"])
        if conv_id is None and event.reminder_id:
            rem = self.scheduler.get_reminder(event.reminder_id)
            if rem is not None:
                conv_id = rem.conversation_id
        if conv_id is None and event.objective_id:
            obj = self.objective_store.get_objective(event.objective_id)
            if obj is not None and obj.conversation_id:
                conv_id = obj.conversation_id
        if conv_id:
            self.inbox.deliver_message(
                conversation_id=conv_id,
                subject=event.title,
                body_text=event.body,
                request_id=f"meeting_cancelled:{event.notification_id or event.fired_at_utc}",
                record_links=(
                    [{"kind": "objective", "id": event.objective_id}]
                    if event.objective_id
                    else ()
                ),
                provisional=False,
            )
        self.notifications.notify_desktop(
            {
                "id": event.notification_id,
                "kind": event.kind,
                "conversation_id": conv_id,
                "reminder_id": event.reminder_id,
                "objective_id": event.objective_id,
                "title": event.title,
                "body": event.body,
                "fired_at_utc": event.fired_at_utc,
            }
        )

    def _deliver_objective_event(self, event: SchedulerEvent) -> None:
        if not event.objective_id:
            return
        obj = self.objective_store.get_objective(event.objective_id)
        conv_id = obj.conversation_id if obj is not None and obj.conversation_id else ""
        if not conv_id and event.notification_id:
            with self.db.transaction() as conn:
                row = conn.execute(
                    "SELECT conversation_id FROM notifications WHERE id = ?",
                    (event.notification_id,),
                ).fetchone()
            if row is not None and row["conversation_id"]:
                conv_id = str(row["conversation_id"])
        if not conv_id:
            conv_id = f"objective:{event.objective_id}"

        combined = f"{event.title}\n{event.body}"
        is_fa = detect_text_direction(combined) == "rtl"
        if event.kind == "objective_failed":
            subject = (
                f"هدف متوقف شد: {obj.title}"
                if (is_fa and obj is not None)
                else (event.title or f"Objective failed: {event.objective_id}")
            )
        else:
            subject = (
                f"شرط هدف برآورده شد: {obj.title}"
                if (is_fa and obj is not None)
                else (event.title or f"Condition met: {event.objective_id}")
            )
        nudge_text = preserve_zwnj(f"{event.title}\n{event.body}".strip())
        thread_ctx = self._lookup_thread_context(conv_id)
        if not thread_ctx.get("original_email") and obj is not None:
            spec_last = (obj.monitoring_spec or {}).get("last_email")
            if isinstance(spec_last, dict):
                thread_ctx["original_email"] = dict(spec_last)
                topic = str(
                    spec_last.get("conversation_topic")
                    or normalize_conversation_topic(str(spec_last.get("subject") or ""))
                ).strip()
                thread_ctx["conversation_topic"] = topic
                thread_ctx["parent_conversation_index"] = str(
                    spec_last.get("conversation_index") or ""
                )
                in_rep = str(spec_last.get("internet_message_id") or "")
                thread_ctx["in_reply_to"] = in_rep
                thread_ctx["references"] = in_rep

        orig_email = thread_ctx.get("original_email")
        spec_type = str((obj.monitoring_spec or {}).get("type") or "").strip().lower() if obj else ""
        body_html: str | None = None
        if (
            spec_type in ("unanswered_email", "unanswered_elapsed")
            and isinstance(orig_email, dict)
            and (orig_email.get("subject") or orig_email.get("sender") or orig_email.get("body_text"))
        ):
            topic = str(
                thread_ctx.get("conversation_topic")
                or normalize_conversation_topic(str(orig_email.get("subject") or ""))
            ).strip()
            if topic:
                subject = f"RE: {topic}"
                thread_ctx["conversation_topic"] = topic
            body_text, body_html = format_threaded_reply_body(
                nudge_text, orig_email, language="fa" if is_fa else "en"
            )
        else:
            body_text = nudge_text

        self.inbox.deliver_message(
            conversation_id=conv_id,
            subject=subject,
            body_text=body_text,
            body_html=body_html,
            request_id=f"{event.kind}:{event.objective_id}:{event.notification_id or event.fired_at_utc}",
            record_links=[{"kind": "objective", "id": event.objective_id}],
            provisional=False,
            thread_meta=thread_ctx,
        )
        self.notifications.notify_desktop(
            {
                "id": event.notification_id,
                "kind": event.kind,
                "conversation_id": conv_id,
                "reminder_id": event.reminder_id,
                "objective_id": event.objective_id,
                "title": event.title,
                "body": body_text,
                "fired_at_utc": event.fired_at_utc,
            }
        )

    def _persist_injection_signals(
        self,
        req_id: str,
        conv_id: str,
        target_identity: str,
        signals: Sequence[InjectionSignal],
    ) -> None:
        if not signals:
            return
        serialized = [sig.to_dict() for sig in signals]
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT metadata_json FROM captured_messages WHERE request_id = ?",
                (req_id,),
            ).fetchone()
            if row is not None:
                raw_meta = row["metadata_json"]
                try:
                    meta = json.loads(raw_meta) if raw_meta else {}
                except (TypeError, ValueError):
                    meta = {}
                if not isinstance(meta, dict):
                    meta = {}
                meta["injection_signals"] = serialized
                conn.execute(
                    "UPDATE captured_messages SET metadata_json = ? WHERE request_id = ?",
                    (
                        json.dumps(
                            meta,
                            ensure_ascii=False,
                            sort_keys=True,
                            separators=(",", ":"),
                        ),
                        req_id,
                    ),
                )

            existing_audit = conn.execute(
                """
                SELECT 1 FROM audit_log
                WHERE correlation_id = ? AND action_type = 'prompt_injection_detected'
                LIMIT 1
                """,
                (req_id,),
            ).fetchone()
            if existing_audit is None:
                detail = {
                    "conversation_id": conv_id,
                    "signal_count": len(serialized),
                    "signals": serialized,
                }
                conn.execute(
                    """
                    INSERT INTO audit_log (
                        id, correlation_id, actor, action_type, target_id,
                        decision, autonomy_level, approval_id, detail_json, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        new_id("aud"),
                        req_id,
                        target_identity,
                        "prompt_injection_detected",
                        conv_id,
                        "quarantined",
                        int(self.config.security.autonomy_level),
                        None,
                        json.dumps(
                            detail,
                            ensure_ascii=False,
                            sort_keys=True,
                            separators=(",", ":"),
                        ),
                        self.clock.iso_utc(),
                    ),
                )

    @staticmethod
    def _load_injection_signals(
        conn: sqlite3.Connection, req_id: str
    ) -> list[InjectionSignal]:
        row = conn.execute(
            "SELECT metadata_json FROM captured_messages WHERE request_id = ?",
            (req_id,),
        ).fetchone()
        if row is None or not row["metadata_json"]:
            return []
        try:
            meta = json.loads(row["metadata_json"])
        except (TypeError, ValueError):
            return []
        if not isinstance(meta, dict):
            return []
        raw_signals = meta.get("injection_signals")
        if not isinstance(raw_signals, list):
            return []
        restored: list[InjectionSignal] = []
        for entry in raw_signals:
            if not isinstance(entry, dict):
                continue
            restored.append(
                InjectionSignal(
                    pattern_name=str(entry.get("pattern_name") or ""),
                    matched_text=str(entry.get("matched_text") or ""),
                    severity=str(entry.get("severity") or ""),
                    source_field=str(entry.get("source_field") or ""),
                )
            )
        return restored

    @staticmethod
    def _collect_committed_ledger_rows(
        conn: sqlite3.Connection, req_id: str
    ) -> tuple[list[ActionOutcome], list[str], list[str], list[str]]:
        ledger_rows = conn.execute(
            """
            SELECT operation_id, action_type, target_id, status, outcome_json
            FROM action_ledger
            WHERE request_id = ? AND operation_id LIKE ? AND status = 'committed'
            ORDER BY created_at ASC, rowid ASC
            """,
            (req_id, f"{req_id}:%"),
        ).fetchall()

        reminder_ids: list[str] = []
        memory_ids: list[str] = []
        objective_ids: list[str] = []
        outcomes: list[ActionOutcome] = []
        for row in ledger_rows:
            op_id = str(row["operation_id"])
            if op_id.endswith(":exec"):
                continue
            action_type = str(row["action_type"])
            target_id = str(row["target_id"] or "")
            parsed_out = (
                json.loads(row["outcome_json"]) if row["outcome_json"] else None
            )
            if isinstance(parsed_out, dict) and parsed_out.get("id"):
                target_id = str(parsed_out["id"])
            if (
                action_type
                in (
                    CREATE_PRIVATE_REMINDER,
                    RESCHEDULE_PRIVATE_REMINDER,
                    CANCEL_PRIVATE_REMINDER,
                )
                and target_id
                and target_id not in reminder_ids
            ):
                reminder_ids.append(target_id)
            elif (
                action_type in (CREATE_PRIVATE_MEMORY, UPDATE_PRIVATE_MEMORY)
                and target_id
                and target_id not in memory_ids
            ):
                memory_ids.append(target_id)
            elif (
                action_type in (CREATE_OBJECTIVE, UPDATE_OBJECTIVE)
                and target_id
                and target_id not in objective_ids
            ):
                objective_ids.append(target_id)
            outcomes.append(
                ActionOutcome(
                    status="replayed",
                    operation_id=op_id,
                    result=parsed_out,
                    replayed=True,
                )
            )
        return outcomes, reminder_ids, memory_ids, objective_ids

    def _reconstruct_replayed_result(
        self, capture: CaptureResult, existing_msg: AssistantMessage
    ) -> PipelineResult:
        req_id = capture.request_id
        with self.db.transaction() as conn:
            outcomes, reminder_ids, memory_ids, objective_ids = (
                self._collect_committed_ledger_rows(conn, req_id)
            )
            injection_signals = self._load_injection_signals(conn, req_id)

        coord_res = CoordinatorResult(
            kind="answer",
            request_id=req_id,
            answer_text=existing_msg.body_text,
            coordinator_backend="replayed",
        )
        return PipelineResult(
            request_id=req_id,
            conversation_id=capture.conversation_id,
            status="replayed",
            coordinator_result=coord_res,
            action_outcomes=outcomes,
            assistant_message=existing_msg,
            reminder_ids=reminder_ids,
            memory_ids=memory_ids,
            objective_ids=objective_ids,
            pending_approval_ids=[],
            injection_signals=injection_signals,
            replayed=True,
        )

    def _recover_from_committed_ledger(
        self,
        capture: CaptureResult,
        target_identity: str,
        subject: str,
    ) -> PipelineResult | None:
        req_id = capture.request_id
        conv_id = capture.conversation_id
        with self.db.transaction() as conn:
            outcomes, reminder_ids, memory_ids, objective_ids = (
                self._collect_committed_ledger_rows(conn, req_id)
            )
            injection_signals = self._load_injection_signals(conn, req_id)

        if not outcomes:
            return None

        coord_res = CoordinatorResult(
            kind="proposed_action",
            request_id=req_id,
            answer_text="",
            coordinator_backend="recovered",
        )
        confirm_text = self._compose_confirmation_text(
            user_instruction=capture.user_instruction,
            coordinator_result=coord_res,
            action_outcomes=outcomes,
            pending_approval_ids=[],
        )
        record_links: list[dict[str, Any]] = [
            *[{"kind": "memory", "id": mid} for mid in memory_ids],
            *[{"kind": "reminder", "id": rid} for rid in reminder_ids],
            *[{"kind": "objective", "id": oid} for oid in objective_ids],
        ]
        thread_ctx = self._lookup_thread_context(conv_id, req_id)
        assistant_msg = self.inbox.deliver_message(
            conversation_id=conv_id,
            subject=subject or "Jarvis",
            body_text=confirm_text,
            sender_address=target_identity,
            request_id=req_id,
            source_message_id=capture.message_id,
            record_links=record_links,
            provisional=False,
            thread_meta=thread_ctx,
        )
        self.capture_service.update_status(req_id, "completed")
        return PipelineResult(
            request_id=req_id,
            conversation_id=conv_id,
            status="replayed",
            coordinator_result=coord_res,
            action_outcomes=outcomes,
            assistant_message=assistant_msg,
            reminder_ids=reminder_ids,
            memory_ids=memory_ids,
            objective_ids=objective_ids,
            pending_approval_ids=[],
            injection_signals=injection_signals,
            replayed=True,
        )

    def _find_active_reminder(
        self, conversation_id: str, preferred_id: str = ""
    ) -> ReminderRecord | None:
        if preferred_id:
            candidate = self.scheduler.get_reminder(preferred_id)
            if candidate is not None and candidate.conversation_id == conversation_id:
                return candidate
        scheduled = self.scheduler.list_reminders(
            conversation_id=conversation_id, status="scheduled"
        )
        return scheduled[-1] if scheduled else None

    def _filter_fast_path_actions(
        self,
        *,
        request_id: str,
        actions: list[ProposedAction],
        effective_allowed: tuple[str, ...],
        role: str,
        is_fa: bool,
    ) -> CoordinatorResult:
        allowed_set = set(effective_allowed)
        permitted = [a for a in actions if a.action_type in allowed_set]
        if permitted:
            return CoordinatorResult(
                kind="proposed_action",
                request_id=request_id,
                answer_text="",
                proposed_actions=permitted,
                model_used="deterministic",
                coordinator_backend="deterministic",
            )
        msg = (
            f"نقش «{role}» اجازه اجرای این اقدام را ندارد."
            if is_fa
            else f"Role '{role}' is read-only or not permitted to execute this action."
        )
        return CoordinatorResult(
            kind="answer",
            request_id=request_id,
            answer_text=msg,
            proposed_actions=[],
            model_used="deterministic",
            coordinator_backend="deterministic",
        )

    def _try_deterministic_fast_path(
        self,
        *,
        request_id: str,
        conversation_id: str,
        user_instruction: str,
        active_reminder: ReminderRecord | None,
        reference_meetings: list[dict[str, Any]] | None,
        role: str,
        effective_allowed: tuple[str, ...],
    ) -> CoordinatorResult | None:
        if (self.config.mode or "simulation").lower() == "production":
            return None
        backend = (self.config.coordinator_backend or "auto").lower()
        if backend not in ("auto", "simulator"):
            return None

        raw = (user_instruction or "").strip()
        if not raw or raw.startswith("/"):
            return None
        lower = raw.lower()
        is_fa = detect_text_direction(raw) == "rtl"

        wants_remember = _has_any(lower, _REMEMBER_EN_CUES) or _has_any(
            raw, _REMEMBER_FA_CUES
        )
        wants_remind = _has_any(lower, _REMIND_EN_CUES) or _has_any(
            raw, _REMIND_FA_CUES
        )
        wants_reschedule = _has_any(lower, _RESCHEDULE_EN_CUES) or _has_any(
            raw, _RESCHEDULE_FA_CUES
        )
        wants_cancel = _has_any(lower, _CANCEL_EN_CUES) or _has_any(
            raw, _CANCEL_FA_CUES
        )

        # 1. Compound Remember + Remind
        if wants_remember and wants_remind:
            if not ({"create_memory", "create_reminder"} & set(effective_allowed)):
                return self._filter_fast_path_actions(
                    request_id=request_id,
                    actions=[],
                    effective_allowed=effective_allowed,
                    role=role,
                    is_fa=is_fa,
                )
            parsed = self.nl_scheduler.parse(
                raw, reference_meetings=reference_meetings
            )
            if "create_reminder" in effective_allowed and (
                parsed.ambiguous or parsed.trigger_at_utc is None
            ):
                return CoordinatorResult(
                    kind="clarification",
                    request_id=request_id,
                    clarification_question=parsed.clarification_question
                    or (
                        "لطفاً تاریخ و ساعت دقیق یادآوری را مشخص کنید."
                        if is_fa
                        else "Please specify the exact date and time for this reminder."
                    ),
                    model_used="deterministic",
                    coordinator_backend="deterministic",
                )
            proposed: list[ProposedAction] = [
                ProposedAction(
                    action_type="create_memory",
                    target_id="",
                    payload={"title": raw[:80], "content": raw},
                    rationale="Deterministic compound memory instruction.",
                ),
            ]
            if parsed.trigger_at_utc is not None:
                proposed.append(
                    ProposedAction(
                        action_type="create_reminder",
                        target_id="",
                        payload={
                            "title": raw[:100],
                            "due_at_utc": parsed.trigger_at_utc.isoformat(),
                            "recurrence": parsed.recurrence,
                            "meeting_id": parsed.matched_meeting_id,
                        },
                        rationale="Deterministic compound reminder instruction.",
                    )
                )
            return self._filter_fast_path_actions(
                request_id=request_id,
                actions=proposed,
                effective_allowed=effective_allowed,
                role=role,
                is_fa=is_fa,
            )

        # 2. Reschedule existing active reminder (preserves original hour via base_due_utc)
        if wants_reschedule:
            if "reschedule_reminder" not in effective_allowed:
                return self._filter_fast_path_actions(
                    request_id=request_id,
                    actions=[],
                    effective_allowed=effective_allowed,
                    role=role,
                    is_fa=is_fa,
                )
            target_match = _REMINDER_ID_RE.search(raw)
            target_rem = self._find_active_reminder(
                conversation_id, target_match.group(1) if target_match else ""
            )
            if target_rem is None:
                return CoordinatorResult(
                    kind="clarification",
                    request_id=request_id,
                    clarification_question=(
                        "یادآور فعالی برای تغییر زمان پیدا نشد. آیا یادآور جدیدی بسازم؟"
                        if is_fa
                        else "No active reminder was found in this conversation to reschedule."
                    ),
                    model_used="deterministic",
                    coordinator_backend="deterministic",
                )
            base_due = _parse_utc(target_rem.due_at_utc)
            parsed = self.nl_scheduler.parse(
                raw,
                reference_meetings=reference_meetings,
                base_due_utc=base_due,
            )
            if parsed.ambiguous or parsed.trigger_at_utc is None:
                return CoordinatorResult(
                    kind="clarification",
                    request_id=request_id,
                    clarification_question=parsed.clarification_question
                    or (
                        "زمان جدید یادآوری را مشخص کنید."
                        if is_fa
                        else "Please specify the new date and time for this reminder."
                    ),
                    model_used="deterministic",
                    coordinator_backend="deterministic",
                )
            return self._filter_fast_path_actions(
                request_id=request_id,
                actions=[
                    ProposedAction(
                        action_type="reschedule_reminder",
                        target_id=target_rem.id,
                        payload={
                            "reminder_id": target_rem.id,
                            "due_at_utc": parsed.trigger_at_utc.isoformat(),
                            "shift_days": parsed.shift_days,
                        },
                        rationale="Deterministic reschedule instruction.",
                    )
                ],
                effective_allowed=effective_allowed,
                role=role,
                is_fa=is_fa,
            )

        # 3. Cancel active reminder
        if wants_cancel:
            if "cancel_reminder" not in effective_allowed:
                return self._filter_fast_path_actions(
                    request_id=request_id,
                    actions=[],
                    effective_allowed=effective_allowed,
                    role=role,
                    is_fa=is_fa,
                )
            target_match = _REMINDER_ID_RE.search(raw)
            target_rem = self._find_active_reminder(
                conversation_id, target_match.group(1) if target_match else ""
            )
            if target_rem is None:
                return CoordinatorResult(
                    kind="clarification",
                    request_id=request_id,
                    clarification_question=(
                        "یادآور فعالی برای لغو پیدا نشد."
                        if is_fa
                        else "No active reminder was found to cancel."
                    ),
                    model_used="deterministic",
                    coordinator_backend="deterministic",
                )
            return self._filter_fast_path_actions(
                request_id=request_id,
                actions=[
                    ProposedAction(
                        action_type="cancel_reminder",
                        target_id=target_rem.id,
                        payload={"reminder_id": target_rem.id},
                        rationale="Deterministic cancel instruction.",
                    )
                ],
                effective_allowed=effective_allowed,
                role=role,
                is_fa=is_fa,
            )

        # 4. Standalone reminder (with meeting-relative validation)
        if wants_remind:
            if "create_reminder" not in effective_allowed:
                return self._filter_fast_path_actions(
                    request_id=request_id,
                    actions=[],
                    effective_allowed=effective_allowed,
                    role=role,
                    is_fa=is_fa,
                )
            parsed = self.nl_scheduler.parse(
                raw, reference_meetings=reference_meetings
            )
            if parsed.ambiguous or parsed.trigger_at_utc is None:
                return CoordinatorResult(
                    kind="clarification",
                    request_id=request_id,
                    clarification_question=parsed.clarification_question
                    or (
                        "لطفاً تاریخ و ساعت دقیق یادآوری را مشخص کنید."
                        if is_fa
                        else "Please specify the exact date and time for this reminder."
                    ),
                    model_used="deterministic",
                    coordinator_backend="deterministic",
                )
            return self._filter_fast_path_actions(
                request_id=request_id,
                actions=[
                    ProposedAction(
                        action_type="create_reminder",
                        target_id="",
                        payload={
                            "title": raw[:100],
                            "due_at_utc": parsed.trigger_at_utc.isoformat(),
                            "recurrence": parsed.recurrence,
                            "meeting_id": parsed.matched_meeting_id,
                        },
                        rationale="Deterministic reminder instruction.",
                    )
                ],
                effective_allowed=effective_allowed,
                role=role,
                is_fa=is_fa,
            )

        return None

    def _build_conversation_context(
        self, conversation_id: str, user_instruction: str, jira_keys: Sequence[str]
    ) -> tuple[
        list[dict[str, Any]],
        list[dict[str, Any]],
        list[dict[str, Any]],
        ReminderRecord | None,
    ]:
        active_reminders = self.scheduler.list_reminders(
            conversation_id=conversation_id, status="scheduled"
        )
        primary_reminder = active_reminders[-1] if active_reminders else None
        recent_msgs = self.inbox.list_messages(conversation_id=conversation_id, limit=10)
        recalled_untrusted: list[dict[str, Any]] = []
        history: list[dict[str, Any]] = []
        for m in recent_msgs:
            clean_subj = self.prompt_defense.sanitize_untrusted_text(m.subject)
            clean_body = self.prompt_defense.sanitize_untrusted_text(m.body_text)
            if "<UNTRUSTED_DATA" in clean_body:
                prefix, _, rest = clean_body.partition("<UNTRUSTED_DATA")
                recalled_untrusted.append(
                    {
                        "message_id": m.id,
                        "subject": clean_subj,
                        "excerpt": ("<UNTRUSTED_DATA" + rest)[:400],
                    }
                )
                safe_text = prefix.strip()[:300]
            else:
                safe_text = clean_body[:300]
            history.append(
                {
                    "role": "assistant",
                    "subject": clean_subj,
                    "text": safe_text,
                    "created_at": m.created_at,
                }
            )

        memory_hits = self.retriever.search(
            query=user_instruction,
            entity_keys=list(jira_keys),
            limit=5,
        )
        memory_ctx: list[dict[str, Any]] = []
        for hit in memory_hits:
            mem = hit.memory
            clean_title = self.prompt_defense.sanitize_untrusted_text(mem.title)
            clean_content = self.prompt_defense.sanitize_untrusted_text(mem.content)
            clean_ref = self.prompt_defense.sanitize_untrusted_text(mem.source_ref or "")
            raw_excerpt = mem.metadata.get("untrusted_source_excerpt")
            if isinstance(raw_excerpt, str) and raw_excerpt.strip():
                recalled_untrusted.append(
                    {
                        "memory_id": mem.id,
                        "source_ref": clean_ref,
                        "excerpt": self.prompt_defense.sanitize_untrusted_text(
                            raw_excerpt
                        )[:400],
                    }
                )
            memory_ctx.append(
                {
                    "id": mem.id,
                    "title": clean_title,
                    "content": clean_content[:240],
                    "source_ref": clean_ref,
                    "provenance": mem.provenance,
                }
            )
        return memory_ctx, recalled_untrusted, history, primary_reminder

    def _execute_action(
        self,
        *,
        action: ProposedAction,
        idx: int,
        request_id: str,
        conversation_id: str,
        target_identity: str,
        user_instruction: str,
        subject: str,
        sender: str,
        quoted_content: str,
        source_ref: str,
        jira_keys: list[str],
        reference_meetings: list[dict[str, Any]] | None,
    ) -> ActionOutcome:
        policy_action = _SPECIALIST_TO_POLICY_ACTION.get(
            action.action_type, action.action_type
        )
        op_id = f"{request_id}:{idx}:{policy_action}"
        payload = dict(action.payload or {})
        target_id = action.target_id or str(payload.get("reminder_id") or "")
        expected_rev: int | None = None
        revision_check_fn: Callable[[sqlite3.Connection], int | None] | None = None

        def _fail_executor(_conn: sqlite3.Connection) -> Any:
            raise RuntimeError(
                f"Policy action '{policy_action}' cannot be executed automatically."
            )

        executor_fn: Callable[[sqlite3.Connection], Any] = _fail_executor

        sanitized_quoted = self.prompt_defense.sanitize_untrusted_text(
            quoted_content or ""
        )
        sanitized_subject = self.prompt_defense.sanitize_untrusted_text(subject or "")
        sanitized_source_ref = self.prompt_defense.sanitize_untrusted_text(
            source_ref or ""
        )

        if policy_action == CREATE_PRIVATE_MEMORY:
            raw_category = str(payload.get("category") or "episodic")
            category = raw_category if raw_category in MEMORY_CATEGORIES else "episodic"
            mem_title = preserve_zwnj(
                str(payload.get("title") or sanitized_subject or user_instruction[:80])
            )
            content_parts = [preserve_zwnj(str(payload.get("content") or user_instruction))]
            if sanitized_source_ref and sanitized_source_ref not in content_parts[0]:
                content_parts.append(sanitized_source_ref)
            mem_content = preserve_zwnj("\n".join(p for p in content_parts if p))
            mem_meta: dict[str, Any] = {
                "conversation_id": conversation_id,
                "request_id": request_id,
            }
            if sanitized_quoted:
                mem_meta["untrusted_source_excerpt"] = sanitized_quoted[:400]
                mem_meta["untrusted_source_trust"] = "untrusted_external"
            entities: list[tuple[str, str, str | None]] = [
                ("jira_issue", key, key) for key in jira_keys
            ]
            if sender:
                entities.append(("person", sender, sender))
            target_id = target_id or f"mem:{request_id}:{idx}"

            def _exec_memory(_conn: sqlite3.Connection) -> dict[str, Any]:
                rec = self.memory_store.add_memory(
                    category=category,
                    title=mem_title,
                    content=mem_content,
                    provenance="explicit_fact",
                    confidence=0.9,
                    source_ref=sanitized_source_ref or None,
                    metadata=mem_meta,
                    entities=entities or None,
                )
                return rec.to_dict()

            executor_fn = _exec_memory

        elif policy_action == UPDATE_PRIVATE_MEMORY:
            mem_id = target_id or str(payload.get("memory_id") or "")
            existing_mem = self.memory_store.get_memory(mem_id) if mem_id else None
            if existing_mem is None:
                return ActionOutcome(status="failed", operation_id=op_id)
            target_id = existing_mem.id
            expected_rev = existing_mem.revision
            new_title = (
                preserve_zwnj(str(payload["title"]))
                if payload.get("title") is not None
                else None
            )
            new_content = (
                preserve_zwnj(str(payload["content"]))
                if payload.get("content") is not None
                else None
            )
            merged_meta = dict(existing_mem.metadata or {})
            if sanitized_quoted:
                merged_meta["untrusted_source_excerpt"] = sanitized_quoted[:400]
                merged_meta["untrusted_source_trust"] = "untrusted_external"

            def _mem_rev_check(conn: sqlite3.Connection) -> int | None:
                row = conn.execute(
                    "SELECT revision FROM memories WHERE id = ?",
                    (existing_mem.id,),
                ).fetchone()
                return int(row["revision"]) if row is not None else None

            revision_check_fn = _mem_rev_check

            def _exec_update_memory(_conn: sqlite3.Connection) -> dict[str, Any]:
                rec = self.memory_store.update_memory(
                    existing_mem.id,
                    title=new_title,
                    content=new_content,
                    metadata=merged_meta,
                    expected_revision=existing_mem.revision,
                )
                return rec.to_dict()

            executor_fn = _exec_update_memory

        elif policy_action == CREATE_PRIVATE_REMINDER:
            due_iso = str(payload.get("due_at_utc") or "").strip()
            meeting_id = payload.get("meeting_id")
            recurrence = payload.get("recurrence")
            if not due_iso:
                parsed = self.nl_scheduler.parse(
                    user_instruction, reference_meetings=reference_meetings
                )
                if parsed.trigger_at_utc is not None:
                    due_iso = parsed.trigger_at_utc.isoformat()
                if not meeting_id:
                    meeting_id = parsed.matched_meeting_id
                if recurrence is None:
                    recurrence = parsed.recurrence
            if not due_iso:
                return ActionOutcome(
                    status="failed",
                    operation_id=op_id,
                )
            rem_title = preserve_zwnj(
                str(payload.get("title") or sanitized_subject or user_instruction[:100])
            )
            body_parts = [preserve_zwnj(user_instruction)]
            if sanitized_source_ref:
                body_parts.append(sanitized_source_ref)
            if sanitized_quoted:
                excerpt_env = self.prompt_defense.separate_untrusted_content(
                    "", {"quoted_email": sanitized_quoted[:400]}
                )
                if excerpt_env.untrusted_source_blocks:
                    body_parts.append(excerpt_env.untrusted_source_blocks[0]["wrapped"])
            rem_body = preserve_zwnj("\n".join(p for p in body_parts if p))
            target_id = target_id or f"rem:{request_id}:{idx}"
            payload["due_at_utc"] = due_iso
            payload["title"] = rem_title

            def _exec_create_reminder(_conn: sqlite3.Connection) -> dict[str, Any]:
                rec = self.scheduler.create_reminder(
                    conversation_id=conversation_id,
                    title=rem_title,
                    body=rem_body,
                    due_at_utc=due_iso,
                    source_ref=sanitized_source_ref,
                    operation_id=f"{op_id}:exec",
                    request_id=request_id,
                    meeting_id=str(meeting_id) if meeting_id else None,
                    recurrence=dict(recurrence) if isinstance(recurrence, dict) else None,
                )
                return rec.to_dict()

            executor_fn = _exec_create_reminder

        elif policy_action == RESCHEDULE_PRIVATE_REMINDER:
            existing = self._find_active_reminder(conversation_id, target_id)
            if existing is None:
                return ActionOutcome(status="failed", operation_id=op_id)
            target_id = existing.id
            expected_rev = existing.revision
            due_iso = str(payload.get("due_at_utc") or "").strip()
            if not due_iso:
                base_due = _parse_utc(existing.due_at_utc)
                shift_days = payload.get("shift_days")
                if isinstance(shift_days, int) and base_due is not None:
                    due_iso = (base_due + timedelta(days=shift_days)).isoformat()
                else:
                    parsed = self.nl_scheduler.parse(
                        user_instruction,
                        reference_meetings=reference_meetings,
                        base_due_utc=base_due,
                    )
                    if parsed.trigger_at_utc is not None:
                        due_iso = parsed.trigger_at_utc.isoformat()
            if not due_iso:
                return ActionOutcome(status="failed", operation_id=op_id)
            payload["reminder_id"] = existing.id
            payload["due_at_utc"] = due_iso

            def _rev_check(conn: sqlite3.Connection) -> int | None:
                row = conn.execute(
                    "SELECT revision FROM reminders WHERE id = ?",
                    (existing.id,),
                ).fetchone()
                return int(row["revision"]) if row is not None else None

            revision_check_fn = _rev_check

            def _exec_reschedule(_conn: sqlite3.Connection) -> dict[str, Any]:
                rec = self.scheduler.reschedule_reminder(
                    existing.id,
                    due_iso,
                    operation_id=f"{op_id}:exec",
                    request_id=request_id,
                    expected_revision=existing.revision,
                    reason=action.rationale or user_instruction,
                )
                return rec.to_dict()

            executor_fn = _exec_reschedule

        elif policy_action == CANCEL_PRIVATE_REMINDER:
            existing = self._find_active_reminder(conversation_id, target_id)
            if existing is None:
                return ActionOutcome(status="failed", operation_id=op_id)
            target_id = existing.id
            expected_rev = existing.revision
            payload["reminder_id"] = existing.id

            def _cancel_rev_check(conn: sqlite3.Connection) -> int | None:
                row = conn.execute(
                    "SELECT revision FROM reminders WHERE id = ?",
                    (existing.id,),
                ).fetchone()
                return int(row["revision"]) if row is not None else None

            revision_check_fn = _cancel_rev_check

            def _exec_cancel(_conn: sqlite3.Connection) -> dict[str, Any]:
                rec = self.scheduler.cancel_reminder(
                    existing.id,
                    operation_id=f"{op_id}:exec",
                    request_id=request_id,
                    expected_revision=existing.revision,
                )
                return rec.to_dict()

            executor_fn = _exec_cancel

        elif policy_action == CREATE_OBJECTIVE:
            obj_title = preserve_zwnj(
                str(payload.get("title") or subject or user_instruction[:100])
            )
            orig_instr = preserve_zwnj(
                str(payload.get("original_instruction") or user_instruction)
            )
            mon_spec = dict(payload.get("monitoring_spec") or {})
            if payload.get("meeting_id") and "meeting_id" not in mon_spec:
                mon_spec["meeting_id"] = str(payload["meeting_id"])
            target_id = target_id or f"obj:{request_id}:{idx}"

            def _exec_create_obj(_conn: sqlite3.Connection) -> dict[str, Any]:
                rec = self.objective_store.create_objective(
                    title=obj_title,
                    original_instruction=orig_instr,
                    conversation_id=conversation_id,
                    desired_outcome=str(payload.get("desired_outcome") or ""),
                    success_criteria=str(payload.get("success_criteria") or ""),
                    source_refs=[source_ref] if source_ref else (),
                    monitoring_spec=mon_spec or None,
                    deadline_utc=payload.get("deadline_utc"),
                    next_evaluation_utc=payload.get("next_evaluation_utc"),
                    operation_id=f"{op_id}:exec",
                    request_id=request_id,
                )
                return rec.to_dict()

            executor_fn = _exec_create_obj

        elif policy_action == UPDATE_OBJECTIVE:
            obj_id = target_id or str(payload.get("objective_id") or "")
            if not obj_id:
                match = _OBJECTIVE_ID_RE.search(user_instruction)
                obj_id = match.group(1) if match else ""
            existing_obj = self.objective_store.get_objective(obj_id) if obj_id else None
            if existing_obj is None:
                return ActionOutcome(status="failed", operation_id=op_id)
            target_id = existing_obj.id
            expected_rev = existing_obj.revision

            def _exec_update_obj(_conn: sqlite3.Connection) -> dict[str, Any]:
                rec = self.objective_store.update_plan_and_monitoring(
                    existing_obj.id,
                    plan=payload.get("plan"),
                    monitoring_spec=payload.get("monitoring_spec"),
                    deadline_utc=payload.get("deadline_utc"),
                    next_evaluation_utc=payload.get("next_evaluation_utc"),
                    expected_revision=existing_obj.revision,
                )
                return rec.to_dict()

            executor_fn = _exec_update_obj

        action_req = ActionRequest(
            operation_id=op_id,
            request_id=request_id,
            action_type=policy_action,
            target_id=target_id or request_id,
            payload=payload,
            conversation_id=conversation_id,
            expected_revision=expected_rev,
            actor_identity=target_identity,
            source_trust="trusted_user",
            evidence={"source_ref": source_ref, "instruction": user_instruction[:200]},
        )
        return self.policy_gateway.execute(
            action_req, executor_fn, revision_check_fn=revision_check_fn
        )

    def _compose_confirmation_text(
        self,
        *,
        user_instruction: str,
        coordinator_result: CoordinatorResult,
        action_outcomes: list[ActionOutcome],
        pending_approval_ids: list[str],
    ) -> str:
        is_fa = detect_text_direction(user_instruction) == "rtl"
        tz_name = self.config.calendar.timezone or "Asia/Tehran"
        now_local = self.clock.now_utc().astimezone(ZoneInfo(tz_name))

        if coordinator_result.kind == "clarification":
            return preserve_zwnj(coordinator_result.clarification_question or "")
        if coordinator_result.kind == "answer":
            return preserve_zwnj(coordinator_result.answer_text or "")
        if coordinator_result.kind == "failure":
            if is_fa:
                return f"خطا در پردازش درخواست ({coordinator_result.failure_code or 'ERROR'})."
            return (
                f"Could not complete request ({coordinator_result.failure_code or 'ERROR'}): "
                f"{coordinator_result.failure_message or 'Unknown error.'}"
            )

        lines: list[str] = []
        saved_memory = False
        for outcome in action_outcomes:
            if outcome.status == "awaiting_approval":
                apr = outcome.approval_id or ""
                if is_fa:
                    lines.append(
                        f"نیازمند تأیید شما است ({apr}). هیچ اقدام بیرونی انجام نشد."
                    )
                else:
                    lines.append(
                        f"Requires your explicit approval (ID: {apr}). No external action was taken."
                    )
                continue
            if outcome.status in ("denied", "failed"):
                code = outcome.error.code if outcome.error else "FAILED"
                if is_fa:
                    lines.append(f"اقدام انجام نشد ({code}).")
                else:
                    lines.append(f"Action did not complete ({code}).")
                continue

            res = outcome.result if isinstance(outcome.result, dict) else {}
            op_suffix = outcome.operation_id.rsplit(":", 1)[-1]
            if op_suffix in (CREATE_PRIVATE_MEMORY, UPDATE_PRIVATE_MEMORY):
                saved_memory = True
            elif op_suffix == CREATE_PRIVATE_REMINDER:
                due_dt = _parse_utc(res.get("due_at_utc"))
                if due_dt is not None:
                    local_due = due_dt.astimezone(ZoneInfo(tz_name))
                    is_tomorrow = local_due.date() == (now_local.date() + timedelta(days=1))
                    date_label, time_label = self._format_local_time(due_dt, is_fa)
                    if is_fa:
                        if is_tomorrow:
                            lines.append(
                                f"ذخیره شد. فردا ساعت {time_label} ({tz_name}) یادآوری خواهم کرد."
                            )
                        else:
                            lines.append(
                                f"ذخیره شد. در تاریخ {date_label} ({tz_name}) یادآوری خواهم کرد."
                            )
                    else:
                        if is_tomorrow:
                            lines.append(
                                f"Saved. I will remind you tomorrow at {time_label} ({tz_name})."
                            )
                        else:
                            lines.append(
                                f"Saved. I will remind you on {date_label} ({tz_name})."
                            )
                else:
                    lines.append("ذخیره شد." if is_fa else "Saved reminder.")
            elif op_suffix == RESCHEDULE_PRIVATE_REMINDER:
                due_dt = _parse_utc(res.get("due_at_utc"))
                if due_dt is not None:
                    date_label, _ = self._format_local_time(due_dt, is_fa)
                    if is_fa:
                        lines.append(
                            f"به‌روزرسانی شد. در تاریخ {date_label} ({tz_name}) یادآوری خواهم کرد."
                        )
                    else:
                        lines.append(
                            f"Updated. I will remind you on {date_label} ({tz_name})."
                        )
                else:
                    lines.append("به‌روزرسانی شد." if is_fa else "Updated reminder.")
            elif op_suffix == CANCEL_PRIVATE_REMINDER:
                rem_id = str(res.get("id") or "")
                if is_fa:
                    lines.append(f"یادآور {rem_id} لغو شد.")
                else:
                    lines.append(f"Cancelled reminder {rem_id}.")
            elif op_suffix in (CREATE_OBJECTIVE, UPDATE_OBJECTIVE):
                obj_title = str(res.get("title") or "")
                if is_fa:
                    lines.append(f"هدف ذخیره شد: {obj_title}")
                else:
                    lines.append(f"Objective saved: {obj_title}")

        if saved_memory and not lines:
            lines.append("در حافظه ذخیره شد." if is_fa else "Saved to memory.")
        elif saved_memory and lines:
            lines.append(
                "اطلاعات در حافظه نیز ذخیره شد." if is_fa else "Also saved to memory."
            )
        if not lines and pending_approval_ids:
            lines.append(
                "در انتظار تأیید کاربر." if is_fa else "Awaiting user approval."
            )
        return preserve_zwnj("\n".join(lines))

    def _run_pipeline(
        self,
        *,
        capture: CaptureResult,
        target_identity: str,
        subject: str,
        sender: str,
        outlook_message_id: str,
        reference_meetings: list[dict[str, Any]] | None,
        stream_callback: Callable[[str], None] | None,
        cancel_event: threading.Event | None,
    ) -> PipelineResult:
        req_id = capture.request_id
        conv_id = capture.conversation_id

        # 1. Replay short-circuit if a final AssistantMessage is already committed,
        # or crash-recovery directly from committed action_ledger rows if delivery was interrupted.
        if capture.replayed:
            existing_final = self.inbox.get_final_by_request_id(
                req_id, conversation_id=conv_id
            )
            if existing_final is not None:
                return self._reconstruct_replayed_result(capture, existing_final)
            recovered = self._recover_from_committed_ledger(
                capture, target_identity, subject
            )
            if recovered is not None:
                return recovered

        # 2. Sanitize untrusted fields, separate untrusted data, and persist injection signals.
        sanitized_subject = self.prompt_defense.sanitize_untrusted_text(subject or "")
        sanitized_sender = self.prompt_defense.sanitize_untrusted_text(sender or "")
        sanitized_quoted = self.prompt_defense.sanitize_untrusted_text(
            capture.quoted_content or ""
        )

        source_data: dict[str, Any] = {}
        if sanitized_subject:
            source_data["subject"] = sanitized_subject
        if sanitized_sender:
            source_data["sender"] = sanitized_sender
        if sanitized_quoted:
            source_data["quoted_email"] = sanitized_quoted
        if capture.attachment_verdicts:
            source_data["attachments"] = [
                {
                    "filename": self.prompt_defense.sanitize_untrusted_text(v.filename),
                    "allowed": v.allowed,
                    "reason": v.reason,
                }
                for v in capture.attachment_verdicts
            ]
        if reference_meetings:
            source_data["meetings"] = [dict(m) for m in reference_meetings]
        pi_ctx = collect_pi_planner_context(
            self.adapter_registry,
            capture.user_instruction,
            capture.jira_keys,
            prompt_defense=self.prompt_defense,
        )
        if pi_ctx:
            source_data["pi_planner"] = pi_ctx

        envelope = self.prompt_defense.separate_untrusted_content(
            capture.user_instruction, source_data
        )
        injection_signals = list(envelope.injection_signals)
        if injection_signals:
            self._persist_injection_signals(
                req_id, conv_id, target_identity, injection_signals
            )

        # 3. Load conversation context (active reminder, history, sanitized hybrid memories).
        memory_ctx, recalled_untrusted, history, active_reminder = (
            self._build_conversation_context(
                conv_id, capture.user_instruction, capture.jira_keys
            )
        )
        if recalled_untrusted:
            source_data["recalled_untrusted_excerpts"] = recalled_untrusted

        # 4. Enforce virtual-identity role scope BEFORE deterministic fast-path OR CoordinatorRouter.
        explicit_role = _extract_identity_role(target_identity)
        if explicit_role is not None:
            fast_role = explicit_role
            router_role = explicit_role
        else:
            fast_role = "coordinator"
            router_role = select_specialist_role(
                capture.user_instruction, target_identity
            )
        fast_allowed = get_role_allowed_actions(fast_role, _SAFE_COORDINATOR_ACTIONS)
        router_allowed = get_role_allowed_actions(router_role, _SAFE_COORDINATOR_ACTIONS)

        coord_res = self._try_deterministic_fast_path(
            request_id=req_id,
            conversation_id=conv_id,
            user_instruction=capture.user_instruction,
            active_reminder=active_reminder,
            reference_meetings=reference_meetings,
            role=fast_role,
            effective_allowed=fast_allowed,
        )
        if coord_res is None:
            coord_req = CoordinatorRequest(
                request_id=req_id,
                conversation_id=conv_id,
                user_instruction=capture.user_instruction,
                source_data=source_data,
                timezone=self.config.calendar.timezone or "Asia/Tehran",
                allowed_actions=router_allowed,
                objective_id=active_reminder.id if active_reminder else None,
                record_revision=active_reminder.revision if active_reminder else None,
                role=router_role,
                memory_context=memory_ctx,
                conversation_history=history,
                stream_callback=stream_callback,
                cancel_event=cancel_event,
                max_steps=int(self.config.hermes.max_steps),
                token_budget=int(self.config.litellm.token_budget_per_request),
                timeout_seconds=float(self.config.hermes.request_timeout_seconds),
            )
            coord_res = self.coordinator_router.coordinate(coord_req)

        # 5. Execute validated actions strictly through PolicyGateway + ActionLedger.
        source_ref = _build_source_ref(
            sanitized_subject, sanitized_sender, outlook_message_id, capture.jira_keys
        )
        action_outcomes: list[ActionOutcome] = []
        reminder_ids: list[str] = []
        memory_ids: list[str] = []
        objective_ids: list[str] = []
        pending_approval_ids: list[str] = []

        if coord_res.kind == "proposed_action":
            for idx, action in enumerate(coord_res.proposed_actions):
                outcome = self._execute_action(
                    action=action,
                    idx=idx,
                    request_id=req_id,
                    conversation_id=conv_id,
                    target_identity=target_identity,
                    user_instruction=capture.user_instruction,
                    subject=sanitized_subject,
                    sender=sanitized_sender,
                    quoted_content=sanitized_quoted,
                    source_ref=source_ref,
                    jira_keys=capture.jira_keys,
                    reference_meetings=reference_meetings,
                )
                action_outcomes.append(outcome)
                if outcome.status == "awaiting_approval" and outcome.approval_id:
                    pending_approval_ids.append(outcome.approval_id)
                elif outcome.status in ("committed", "replayed") and isinstance(
                    outcome.result, dict
                ):
                    rec_id = str(outcome.result.get("id") or "")
                    op_suffix = outcome.operation_id.rsplit(":", 1)[-1]
                    if (
                        op_suffix in (CREATE_PRIVATE_MEMORY, UPDATE_PRIVATE_MEMORY)
                        and rec_id
                    ):
                        memory_ids.append(rec_id)
                    elif (
                        op_suffix
                        in (
                            CREATE_PRIVATE_REMINDER,
                            RESCHEDULE_PRIVATE_REMINDER,
                            CANCEL_PRIVATE_REMINDER,
                        )
                        and rec_id
                    ):
                        reminder_ids.append(rec_id)
                    elif op_suffix in (CREATE_OBJECTIVE, UPDATE_OBJECTIVE) and rec_id:
                        objective_ids.append(rec_id)

        # 6. Compose final confirmation strictly from committed outcomes and deliver locally.
        if coord_res.kind == "clarification":
            pipeline_status = "clarification"
        elif coord_res.kind == "failure":
            pipeline_status = "failed"
        elif pending_approval_ids:
            pipeline_status = "awaiting_approval"
        elif any(o.status in ("failed", "denied") for o in action_outcomes):
            pipeline_status = "failed"
        else:
            pipeline_status = "completed"

        confirm_text = self._compose_confirmation_text(
            user_instruction=capture.user_instruction,
            coordinator_result=coord_res,
            action_outcomes=action_outcomes,
            pending_approval_ids=pending_approval_ids,
        )
        record_links: list[dict[str, Any]] = [
            *[{"kind": "memory", "id": mid} for mid in memory_ids],
            *[{"kind": "reminder", "id": rid} for rid in reminder_ids],
            *[{"kind": "objective", "id": oid} for oid in objective_ids],
            *[{"kind": "approval", "id": aid} for aid in pending_approval_ids],
        ]
        reply_subject = subject or "Jarvis"
        thread_ctx = self._lookup_thread_context(conv_id, req_id)
        assistant_msg = self.inbox.deliver_message(
            conversation_id=conv_id,
            subject=reply_subject,
            body_text=confirm_text,
            sender_address=target_identity,
            request_id=req_id,
            source_message_id=capture.message_id,
            record_links=record_links,
            provisional=False,
            thread_meta=thread_ctx,
        )
        self.capture_service.update_status(req_id, pipeline_status)

        return PipelineResult(
            request_id=req_id,
            conversation_id=conv_id,
            status=pipeline_status,
            coordinator_result=coord_res,
            action_outcomes=action_outcomes,
            assistant_message=assistant_msg,
            reminder_ids=reminder_ids,
            memory_ids=memory_ids,
            objective_ids=objective_ids,
            pending_approval_ids=pending_approval_ids,
            injection_signals=injection_signals,
            replayed=capture.replayed,
        )

    def process_forward_to_jarvis(
        self,
        user_instruction: str,
        original_email: dict[str, Any] | None = None,
        attachments: Sequence[dict[str, Any]] = (),
        request_id: str | None = None,
        target_identity: str = "jarvis@ai.invalid",
        reference_meetings: list[dict[str, Any]] | None = None,
        stream_callback: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> PipelineResult:
        capture = self.capture_service.capture_forward_to_jarvis(
            user_instruction=user_instruction,
            original_email=original_email,
            attachments=attachments,
            request_id=request_id,
            target_identity=target_identity,
        )
        orig = original_email or {}
        subject = preserve_zwnj(str(orig.get("subject") or ""))
        sender = str(orig.get("sender") or "")
        outlook_message_id = str(
            orig.get("outlook_message_id") or orig.get("message_id") or ""
        )
        return self._run_pipeline(
            capture=capture,
            target_identity=target_identity,
            subject=subject,
            sender=sender,
            outlook_message_id=outlook_message_id,
            reference_meetings=reference_meetings,
            stream_callback=stream_callback,
            cancel_event=cancel_event,
        )

    def process_reply_to_jarvis(
        self,
        conversation_id: str,
        user_instruction: str,
        parent_message_id: str | None = None,
        request_id: str | None = None,
        reference_meetings: list[dict[str, Any]] | None = None,
        stream_callback: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> PipelineResult:
        capture = self.capture_service.capture_reply_to_jarvis(
            conversation_id=conversation_id,
            user_instruction=user_instruction,
            parent_message_id=parent_message_id,
            request_id=request_id,
        )
        with self.db.transaction() as conn:
            conv_row = conn.execute(
                "SELECT subject, virtual_identity FROM conversations WHERE id = ?",
                (conversation_id,),
            ).fetchone()
        subject = str(conv_row["subject"] or "") if conv_row else ""
        target_identity = (
            str(conv_row["virtual_identity"] or "jarvis@ai.invalid")
            if conv_row
            else "jarvis@ai.invalid"
        )
        return self._run_pipeline(
            capture=capture,
            target_identity=target_identity,
            subject=subject,
            sender="",
            outlook_message_id=parent_message_id or "",
            reference_meetings=reference_meetings,
            stream_callback=stream_callback,
            cancel_event=cancel_event,
        )
