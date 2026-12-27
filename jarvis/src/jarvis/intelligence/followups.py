from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
from typing import Any

from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import Clock
from jarvis.core.models import ObjectiveRecord
from jarvis.core.text_utils import (
    detect_text_direction,
    extract_jira_keys,
    normalize_conversation_topic,
    preserve_zwnj,
    to_persian_digits,
)
from jarvis.messaging.inbox import format_threaded_reply_body
from jarvis.scheduling.objectives import ObjectiveStore
from jarvis.security.prompt_defense import PromptDefense
from jarvis.storage.database import JarvisDatabase

_PROMPT_DEFENSE = PromptDefense()

_IMPORTANCE_RANK = {"critical": 0, "high": 1, "normal": 2, "low": 3}
_URGENT_KEYWORDS = (
    "urgent",
    "blocker",
    "blocked",
    "critical",
    "deadline",
    "approval",
    "فوری",
    "مسدود",
    "تأیید",
    "تایید",
)


def _parse_utc(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return (
            value.replace(tzinfo=timezone.utc)
            if value.tzinfo is None
            else value.astimezone(timezone.utc)
        )
    if isinstance(value, str) and value.strip():
        raw = value.strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(raw)
        except ValueError:
            return None
        return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
    return None


def _message_timestamp(msg: dict[str, Any]) -> datetime | None:
    for field in ("sent_at_utc", "received_at_utc", "original_timestamp", "created_at"):
        dt = _parse_utc(msg.get(field))
        if dt is not None:
            return dt
    return None


def _is_jarvis_virtual_message(msg: dict[str, Any]) -> bool:
    if msg.get("is_jarvis_assistant") or msg.get("is_local_pst"):
        return True
    msg_class = str(msg.get("message_class") or "").strip().lower()
    if msg_class.startswith("ipm.post.jarvis"):
        return True
    folder = str(msg.get("folder") or msg.get("folder_name") or "").strip().lower()
    if folder == "jarvis inbox":
        return True
    sender = str(msg.get("sender") or msg.get("sender_address") or "").strip().lower()
    return sender.endswith("@ai.invalid")


def _is_outbound(msg: dict[str, Any], user_email: str) -> bool:
    sender = str(msg.get("sender") or "").strip().lower()
    user_cf = (user_email or "").strip().lower()
    if sender and user_cf and sender == user_cf:
        return True
    direction = str(msg.get("direction") or "").strip().lower()
    if direction == "outbound":
        return True
    folder = str(msg.get("folder") or "").strip().lower()
    return folder in {"sent", "sent items", "sent mail"}


def _first_responder(msg: dict[str, Any], explicit: str, user_email: str) -> str:
    if explicit.strip():
        return explicit.strip()
    recipients = msg.get("to") or []
    if isinstance(recipients, str):
        recipients = [recipients]
    user_cf = (user_email or "").strip().lower()
    for recipient in recipients:
        clean = str(recipient or "").strip()
        if clean and clean.lower() != user_cf:
            return clean
    return "recipient"


def _infer_importance(conv: dict[str, Any], msg: dict[str, Any]) -> str:
    explicit = str(conv.get("importance") or msg.get("importance") or "").strip().lower()
    if explicit in _IMPORTANCE_RANK:
        return explicit
    tags = {str(t).strip().lower() for t in (msg.get("tags") or [])}
    if tags & {"critical", "p0"}:
        return "critical"
    if tags & {"blocker", "urgent", "high", "unanswered_followup"}:
        return "high"
    haystack = f"{msg.get('subject', '')} {msg.get('body_text', '')}".lower()
    if any(kw in haystack for kw in _URGENT_KEYWORDS):
        return "high"
    return "normal"


def _group_conversations(conversations: list[dict[str, Any]]) -> list[dict[str, Any]]:
    grouped: list[dict[str, Any]] = []
    flat_buckets: dict[str, list[dict[str, Any]]] = {}
    for item in conversations:
        if isinstance(item.get("messages"), list):
            grouped.append(item)
        else:
            conv_id = str(item.get("conversation_id") or item.get("message_id") or item.get("id") or "")
            if not conv_id:
                continue
            flat_buckets.setdefault(conv_id, []).append(item)
    for conv_id, msgs in flat_buckets.items():
        first = msgs[0]
        grouped.append(
            {
                "conversation_id": conv_id,
                "subject": first.get("subject", ""),
                "expected_responder": first.get("expected_responder", ""),
                "importance": first.get("importance", ""),
                "messages": msgs,
            }
        )
    return grouped


@dataclass
class FollowUpCandidate:
    conversation_id: str
    subject: str
    sender: str
    expected_responder: str
    sent_at_utc: str
    elapsed_business_hours: float
    importance: str
    reason: str
    related_jira_keys: list[str]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class FollowUpMonitor:
    """Monitors unanswered conversations using business hours and auto-closes on reply."""

    def __init__(
        self,
        db: JarvisDatabase,
        calendar: BusinessCalendar,
        objective_store: ObjectiveStore,
        clock: Clock,
    ) -> None:
        self.db = db
        self.calendar = calendar
        self.objective_store = objective_store
        self.clock = clock

    def track_conversation(
        self,
        conversation_id: str,
        subject: str,
        sent_at_utc: str | datetime,
        expected_responder: str,
        threshold_business_hours: float = 48.0,
        source_ref: str = "",
        importance: str = "normal",
    ) -> ObjectiveRecord:
        sent_dt = _parse_utc(sent_at_utc)
        sent_iso = sent_dt.isoformat() if sent_dt is not None else str(sent_at_utc)
        clean_subject = preserve_zwnj(subject or "")
        clean_responder = (expected_responder or "").strip()
        refs = [source_ref] if source_ref else [conversation_id]
        obj = self.objective_store.create_objective(
            title=f"Follow-up: {clean_subject}",
            original_instruction=(
                f"Monitor unanswered conversation '{conversation_id}' awaiting reply from {clean_responder}."
            ),
            conversation_id=conversation_id,
            desired_outcome=f"Receive response from {clean_responder} on '{clean_subject}'",
            success_criteria="Reply arrives from expected responder or thread is resolved.",
            source_refs=refs,
            monitoring_spec={
                "type": "unanswered_email",
                "conversation_id": conversation_id,
                "sent_at_utc": sent_iso,
                "expected_responder": clean_responder,
                "threshold_business_hours": float(threshold_business_hours),
                "importance": importance.strip().lower() or "normal",
            },
            next_evaluation_utc=self.clock.iso_utc(),
        )
        return self.objective_store.transition(
            obj.id,
            "waiting_for_event",
            f"Monitoring unanswered conversation awaiting {clean_responder}",
        )

    def scan_forgotten_followups(
        self,
        conversations: list[dict[str, Any]],
        threshold_business_hours: float = 48.0,
        user_email: str = "me@corp.invalid",
    ) -> list[FollowUpCandidate]:
        now_utc = self.clock.now_utc()
        candidates: list[FollowUpCandidate] = []

        for conv in _group_conversations(conversations):
            conv_id = str(conv.get("conversation_id") or "")
            messages = list(conv.get("messages") or [])
            if not messages:
                continue

            dated_msgs: list[tuple[datetime, dict[str, Any]]] = []
            for msg in messages:
                if _is_jarvis_virtual_message(msg):
                    continue
                ts = _message_timestamp(msg)
                if ts is not None:
                    dated_msgs.append((ts, msg))
            if not dated_msgs:
                continue
            dated_msgs.sort(key=lambda pair: pair[0])

            latest_dt, latest_msg = dated_msgs[-1]
            # If the latest message is not outbound (someone already replied), skip.
            if not _is_outbound(latest_msg, user_email):
                continue

            expected_responder = _first_responder(
                latest_msg, str(conv.get("expected_responder") or ""), user_email
            )

            eff_threshold = float(conv.get("threshold_business_hours", threshold_business_hours))
            elapsed = self.calendar.working_hours_between(latest_dt, now_utc)
            if elapsed < eff_threshold:
                continue

            subject = preserve_zwnj(
                str(conv.get("subject") or latest_msg.get("subject") or "")
            )
            importance = _infer_importance(conv, latest_msg)
            jira_keys: list[str] = []
            seen_keys: set[str] = set()
            for _, msg in dated_msgs:
                for key in list(msg.get("jira_keys") or []) + extract_jira_keys(
                    f"{msg.get('subject', '')} {msg.get('body_text', '')}"
                ):
                    clean_key = str(key).strip()
                    if clean_key and clean_key not in seen_keys:
                        seen_keys.add(clean_key)
                        jira_keys.append(clean_key)

            reason = (
                f"No reply from {expected_responder} after {elapsed:.1f} business hours "
                f"(threshold: {eff_threshold:.1f}h)."
            )
            candidates.append(
                FollowUpCandidate(
                    conversation_id=conv_id,
                    subject=subject,
                    sender=str(latest_msg.get("sender") or user_email),
                    expected_responder=expected_responder,
                    sent_at_utc=latest_dt.isoformat(),
                    elapsed_business_hours=round(elapsed, 2),
                    importance=importance,
                    reason=reason,
                    related_jira_keys=jira_keys,
                )
            )

        candidates.sort(
            key=lambda c: (_IMPORTANCE_RANK.get(c.importance, 9), -c.elapsed_business_hours)
        )
        return candidates

    def scan_unanswered_emails(
        self,
        conversations: list[dict[str, Any]],
        threshold_business_hours: float = 48.0,
        user_email: str = "me@corp.invalid",
        *,
        include_inbound: bool = True,
        include_outbound: bool = True,
    ) -> list[dict[str, Any]]:
        """Scan conversations for unanswered inbound or outbound emails with last_email context."""
        now_utc = self.clock.now_utc()
        results: list[dict[str, Any]] = []

        for conv in _group_conversations(conversations):
            conv_id = str(conv.get("conversation_id") or "")
            messages = list(conv.get("messages") or [])
            if not messages:
                continue

            dated_msgs: list[tuple[datetime, dict[str, Any]]] = []
            for msg in messages:
                if _is_jarvis_virtual_message(msg):
                    continue
                folder = str(msg.get("folder") or msg.get("folder_name") or "").strip().lower()
                if folder in {"drafts", "deleted items", "jarvis inbox"}:
                    continue
                ts = _message_timestamp(msg)
                if ts is not None:
                    dated_msgs.append((ts, msg))
            if not dated_msgs:
                continue
            dated_msgs.sort(key=lambda pair: pair[0])

            latest_dt, latest_msg = dated_msgs[-1]
            is_out = _is_outbound(latest_msg, user_email)
            if is_out and not include_outbound:
                continue
            if not is_out and not include_inbound:
                continue

            eff_threshold = float(conv.get("threshold_business_hours", threshold_business_hours))
            elapsed = self.calendar.working_hours_between(latest_dt, now_utc)
            if elapsed < eff_threshold:
                continue

            subject = preserve_zwnj(
                str(conv.get("subject") or latest_msg.get("subject") or "")
            )
            importance = _infer_importance(conv, latest_msg)
            expected_responder = (
                _first_responder(latest_msg, str(conv.get("expected_responder") or ""), user_email)
                if is_out
                else str(latest_msg.get("sender_name") or latest_msg.get("sender") or "sender")
            )
            results.append(
                {
                    "conversation_id": conv_id,
                    "subject": subject,
                    "direction": "outbound" if is_out else "inbound",
                    "sender": str(latest_msg.get("sender") or ""),
                    "expected_responder": expected_responder,
                    "elapsed_business_hours": round(elapsed, 2),
                    "importance": importance,
                    "last_email": dict(latest_msg),
                }
            )

        results.sort(
            key=lambda item: (
                _IMPORTANCE_RANK.get(str(item["importance"]), 9),
                -float(item["elapsed_business_hours"]),
            )
        )
        return results

    def build_unanswered_reply_payload(
        self,
        last_email: dict[str, Any],
        elapsed_business_hours: float,
        language: str | None = None,
        *,
        direction: str = "inbound",
    ) -> dict[str, Any]:
        """Build a threaded RE: payload replying onto last_email from Jarvis <jarvis@ai.invalid>."""
        orig_subject = preserve_zwnj(str(last_email.get("subject") or ""))
        orig_body = preserve_zwnj(
            str(last_email.get("body_text") or last_email.get("body") or "")
        )
        if language is None:
            detected = detect_text_direction(f"{orig_subject}\n{orig_body}")
            lang = "fa" if detected == "rtl" else "en"
        else:
            lang = "fa" if str(language).strip().lower() == "fa" else "en"

        topic = str(
            last_email.get("conversation_topic")
            or normalize_conversation_topic(orig_subject)
            or ""
        ).strip()
        topic = preserve_zwnj(topic)
        reply_subject = f"RE: {topic}" if topic else "RE: Follow-up reminder"

        sender_name = preserve_zwnj(
            _PROMPT_DEFENSE.sanitize_untrusted_text(str(last_email.get("sender_name") or ""))
        ).strip()
        sender_addr = _PROMPT_DEFENSE.sanitize_untrusted_text(
            str(last_email.get("sender") or "")
        ).strip()
        sender_label = sender_name or sender_addr or ("فرستنده" if lang == "fa" else "sender")

        elapsed_val = round(float(elapsed_business_hours), 1)
        if lang == "fa":
            elapsed_fa = to_persian_digits(f"{elapsed_val:.1f}", preserve_codes=False)
            if direction == "outbound":
                nudge_text = (
                    f"یادآوری پیگیری جرویس: پس از {elapsed_fa} ساعت کاری "
                    f"هنوز پاسخی در این رشته دریافت نشده است. لطفاً پیگیری کنید."
                )
            else:
                nudge_text = (
                    f"یادآوری جرویس: این ایمیل از {sender_label} "
                    f"به مدت {elapsed_fa} ساعت کاری بدون پاسخ مانده است. لطفاً پاسخ یا اقدام لازم را بررسی کنید."
                )
        else:
            if direction == "outbound":
                nudge_text = (
                    f"Jarvis Follow-Up Reminder: No reply has been received on this thread "
                    f"after {elapsed_val:.1f} business hours."
                )
            else:
                nudge_text = (
                    f"Jarvis Follow-Up Reminder: You have not answered this email from {sender_label} "
                    f"after {elapsed_val:.1f} business hours."
                )

        body_text, body_html = format_threaded_reply_body(
            nudge_text, last_email, language=lang
        )
        parent_msg_id = str(last_email.get("internet_message_id") or "").strip()
        existing_refs = str(last_email.get("references") or "").strip()
        if existing_refs and parent_msg_id and parent_msg_id not in existing_refs:
            references = f"{existing_refs} {parent_msg_id}"
        else:
            references = existing_refs or parent_msg_id

        return {
            "subject": reply_subject,
            "nudge_text": nudge_text,
            "body_text": body_text,
            "body_html": body_html,
            "conversation_topic": topic,
            "parent_conversation_index": str(last_email.get("conversation_index") or ""),
            "in_reply_to": parent_msg_id,
            "references": references,
            "sender_name": "Jarvis",
            "sender_address": "jarvis@ai.invalid",
            "language": lang,
        }

    def record_reply_arrival(
        self,
        conversation_id: str,
        reply_from: str,
        reply_subject: str = "",
    ) -> list[ObjectiveRecord]:
        target_conv = (conversation_id or "").strip()
        if not target_conv:
            return []

        targets: list[tuple[str, str]] = []
        with self.db.transaction() as conn:
            rows = conn.execute(
                """
                SELECT id, conversation_id, state, monitoring_spec_json
                FROM objectives
                WHERE state IN ('new', 'active', 'waiting_for_event', 'at_risk')
                ORDER BY created_at ASC
                """
            ).fetchall()
            for row in rows:
                spec_raw = row["monitoring_spec_json"]
                try:
                    spec = json.loads(spec_raw) if spec_raw else {}
                except (TypeError, ValueError):
                    spec = {}
                if not isinstance(spec, dict):
                    continue
                if spec.get("type") != "unanswered_email":
                    continue
                row_conv = str(row["conversation_id"] or "")
                spec_conv = str(spec.get("conversation_id") or "")
                if row_conv == target_conv or spec_conv == target_conv:
                    targets.append((str(row["id"]), str(row["state"])))

        updated: list[ObjectiveRecord] = []
        reason = f"Reply received from {reply_from}"
        if reply_subject.strip():
            reason = f"{reason} ({preserve_zwnj(reply_subject.strip())})"
        for obj_id, state in targets:
            new_state = "cancelled" if state == "new" else "completed"
            updated.append(self.objective_store.transition(obj_id, new_state, reason))
        return updated
