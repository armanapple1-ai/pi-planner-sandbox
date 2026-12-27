from __future__ import annotations

import copy
from datetime import datetime
from typing import Any

from jarvis.core.clock import SimulatedClock
from jarvis.core.text_utils import new_id, preserve_zwnj
from simulation.dataset import SimulationBundle


class ScenarioSimulator:
    """Deterministic event injector for exercising Jarvis workflows in simulation mode."""

    def __init__(self, bundle: SimulationBundle, clock: SimulatedClock) -> None:
        self.bundle = bundle
        self.clock = clock

    def _record_event(self, event_type: str, payload: dict[str, Any]) -> None:
        self.bundle.events_log.append(
            {
                "event_type": event_type,
                "timestamp_utc": self.clock.iso_utc(),
                "payload": copy.deepcopy(payload),
            }
        )

    def inject_email_arrival(self, email: dict[str, Any]) -> dict[str, Any]:
        msg = self.bundle.outlook.inject_message(email)
        self._record_event("email_arrival", {"message_id": msg["message_id"], "subject": msg.get("subject", "")})
        return msg

    def update_jira_issue_status(self, issue_key: str, status: str) -> dict[str, Any]:
        updated = self.bundle.jira.set_issue_status(issue_key, status)
        self._record_event("jira_status_updated", {"issue_key": issue_key, "status": status})
        return updated

    def close_predecessors(self, issue_key: str, closed_status: str = "Done") -> list[dict[str, Any]]:
        closed = self.bundle.jira.close_predecessors(issue_key, closed_status=closed_status)
        self._record_event(
            "predecessors_closed",
            {"issue_key": issue_key, "closed_keys": [c["key"] for c in closed], "status": closed_status},
        )
        return closed

    def reschedule_meeting(
        self, meeting_id: str, new_start_utc: str, new_end_utc: str | None = None
    ) -> dict[str, Any]:
        updated = self.bundle.outlook.reschedule_meeting(meeting_id, new_start_utc, new_end_utc)
        self._record_event(
            "meeting_rescheduled",
            {"meeting_id": meeting_id, "new_start_utc": updated["start_utc"]},
        )
        return updated

    def cancel_meeting(self, meeting_id: str) -> dict[str, Any]:
        cancelled = self.bundle.outlook.cancel_meeting(meeting_id)
        self._record_event("meeting_cancelled", {"meeting_id": meeting_id})
        return cancelled

    def advance_time(
        self,
        seconds: float = 0,
        minutes: float = 0,
        hours: float = 0,
        days: float = 0,
    ) -> datetime:
        new_now = self.clock.advance(seconds=seconds, minutes=minutes, hours=hours, days=days)
        self._record_event(
            "time_advanced",
            {"seconds": seconds, "minutes": minutes, "hours": hours, "days": days, "now_utc": new_now.isoformat()},
        )
        return new_now

    def inject_reply(
        self,
        conversation_id: str,
        sender: str,
        body_text: str,
        subject: str | None = None,
    ) -> dict[str, Any]:
        existing = self.bundle.outlook.get_conversation(conversation_id)
        resolved_subject = subject
        if resolved_subject is None:
            base = str(existing[0].get("subject") or "Thread") if existing else "Thread"
            resolved_subject = base if base.lower().startswith("re:") else f"Re: {base}"
        msg = self.bundle.outlook.inject_message(
            {
                "conversation_id": conversation_id,
                "sender": sender,
                "subject": resolved_subject,
                "body_text": preserve_zwnj(body_text),
            }
        )
        self._record_event(
            "reply_injected",
            {"conversation_id": conversation_id, "message_id": msg["message_id"], "sender": sender},
        )
        return msg

    def simulate_outlook_crash(self) -> None:
        self.bundle.outlook.simulate_crash()
        self._record_event("outlook_crash", {})

    def simulate_outlook_restart(self) -> bool:
        ok = self.bundle.outlook.reconnect()
        self._record_event("outlook_restart", {"reconnected": ok})
        return ok

    def simulate_ai_outage(self, active: bool = True) -> None:
        self.bundle.ai_outage_active = bool(active)
        self._record_event("ai_outage", {"active": bool(active)})

    def inject_duplicate_event(self, event: dict[str, Any]) -> dict[str, Any]:
        event_id = str(event.get("event_id") or event.get("dedup_key") or new_id("evt"))
        is_duplicate = event_id in self.bundle.seen_event_ids
        self.bundle.seen_event_ids.add(event_id)
        result = {"event_id": event_id, "event": copy.deepcopy(event), "duplicate": is_duplicate}
        self._record_event("duplicate_event_injected", {"event_id": event_id, "duplicate": is_duplicate})
        return result
