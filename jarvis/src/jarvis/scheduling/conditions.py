from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from jarvis.core.clock import Clock

_DEFAULT_CLOSED_STATUSES = ("Done", "Closed", "Resolved")


def _parse_utc(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)
    if isinstance(value, str) and value.strip():
        raw = value.strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        parsed = datetime.fromisoformat(raw)
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    return None


@dataclass
class ConditionEvaluation:
    matched: bool
    summary: str
    evidence: dict[str, Any]
    stale_warning: str | None = None


class ConditionEvaluator:
    """Deterministic Python evaluator for scheduling and objective conditions (no LLM calls)."""

    def evaluate(
        self, spec: dict[str, Any] | None, context: dict[str, Any], clock: Clock
    ) -> ConditionEvaluation:
        if not isinstance(spec, dict) or not spec.get("type"):
            return ConditionEvaluation(
                matched=False,
                summary="No valid condition specification provided.",
                evidence={"spec": spec},
            )

        cond_type = str(spec["type"])
        if cond_type == "and":
            return self._eval_and(spec, context, clock)
        if cond_type == "or":
            return self._eval_or(spec, context, clock)
        if cond_type == "not":
            return self._eval_not(spec, context, clock)
        if cond_type == "time_due":
            return self._eval_time_due(spec, clock)
        if cond_type == "jira_status":
            return self._eval_jira_status(spec, context)
        if cond_type == "all_predecessors_closed":
            return self._eval_all_predecessors_closed(spec, context)
        if cond_type in ("unanswered_elapsed", "unanswered_email"):
            return self._eval_unanswered_elapsed(spec, context, clock)
        if cond_type == "reply_received":
            return self._eval_reply_received(spec, context)
        if cond_type == "capacity_exceeds":
            return self._eval_capacity_exceeds(spec, context)
        if cond_type == "meeting_offset":
            return self._eval_meeting_offset(spec, context, clock)
        if cond_type == "sprint_monitor":
            return self._eval_sprint_monitor(spec, context, clock)

        return ConditionEvaluation(
            matched=False,
            summary=f"Unsupported condition type: {cond_type}",
            evidence={"type": cond_type},
        )

    def _eval_and(
        self, spec: dict[str, Any], context: dict[str, Any], clock: Clock
    ) -> ConditionEvaluation:
        sub_specs = spec.get("conditions") or []
        if not sub_specs:
            return ConditionEvaluation(
                matched=False,
                summary="Empty AND condition.",
                evidence={"type": "and", "results": []},
            )
        results = [self.evaluate(sub, context, clock) for sub in sub_specs]
        warnings = [r.stale_warning for r in results if r.stale_warning]
        stale_warning = "; ".join(warnings) if warnings else None
        matched = all(r.matched for r in results) and not warnings
        summary = (
            "All conditions matched."
            if matched
            else "; ".join(r.summary for r in results if not r.matched or r.stale_warning)
        )
        return ConditionEvaluation(
            matched=matched,
            summary=summary or "AND condition not satisfied.",
            evidence={"type": "and", "results": [r.evidence for r in results]},
            stale_warning=stale_warning,
        )

    def _eval_or(
        self, spec: dict[str, Any], context: dict[str, Any], clock: Clock
    ) -> ConditionEvaluation:
        sub_specs = spec.get("conditions") or []
        if not sub_specs:
            return ConditionEvaluation(
                matched=False,
                summary="Empty OR condition.",
                evidence={"type": "or", "results": []},
            )
        results = [self.evaluate(sub, context, clock) for sub in sub_specs]
        warnings = [r.stale_warning for r in results if r.stale_warning]
        stale_warning = "; ".join(warnings) if warnings else None
        matched = any(r.matched for r in results)
        summary = (
            "At least one condition matched."
            if matched
            else "; ".join(r.summary for r in results)
        )
        return ConditionEvaluation(
            matched=matched,
            summary=summary or "OR condition not satisfied.",
            evidence={"type": "or", "results": [r.evidence for r in results]},
            stale_warning=stale_warning,
        )

    def _eval_not(
        self, spec: dict[str, Any], context: dict[str, Any], clock: Clock
    ) -> ConditionEvaluation:
        inner = spec.get("condition")
        result = self.evaluate(inner, context, clock)
        # Never treat stale or missing data as a verified negation match.
        if result.stale_warning:
            return ConditionEvaluation(
                matched=False,
                summary=f"Cannot verify negation due to stale data: {result.stale_warning}",
                evidence={"type": "not", "inner": result.evidence},
                stale_warning=result.stale_warning,
            )
        if result.evidence.get("found") is False:
            return ConditionEvaluation(
                matched=False,
                summary=f"Cannot verify negation because required data is missing: {result.summary}",
                evidence={"type": "not", "inner": result.evidence},
            )
        matched = not result.matched
        summary = (
            f"Negated condition matched ({result.summary})."
            if matched
            else f"Negated condition did not match ({result.summary})."
        )
        return ConditionEvaluation(
            matched=matched,
            summary=summary,
            evidence={"type": "not", "inner": result.evidence},
            stale_warning=None,
        )

    @staticmethod
    def _eval_time_due(spec: dict[str, Any], clock: Clock) -> ConditionEvaluation:
        trigger = _parse_utc(spec.get("trigger_at_utc") or spec.get("due_at_utc"))
        if trigger is None:
            return ConditionEvaluation(
                matched=False,
                summary="time_due condition is missing trigger_at_utc.",
                evidence={"type": "time_due", "found": False},
            )
        now = clock.now_utc()
        matched = now >= trigger
        return ConditionEvaluation(
            matched=matched,
            summary=f"Current time {'reached' if matched else 'is before'} {trigger.isoformat()}.",
            evidence={
                "type": "time_due",
                "now_utc": now.isoformat(),
                "trigger_at_utc": trigger.isoformat(),
            },
        )

    @staticmethod
    def _eval_jira_status(
        spec: dict[str, Any], context: dict[str, Any]
    ) -> ConditionEvaluation:
        issue_key = str(spec.get("issue_key") or "current_issue")
        jira_issues = context.get("jira_issues") or {}
        issue = jira_issues.get(issue_key)
        if issue is None and issue_key == "successor" and isinstance(context.get("successor"), dict):
            issue = context["successor"]
        if not isinstance(issue, dict):
            return ConditionEvaluation(
                matched=False,
                summary=f"No Jira status available for {issue_key}.",
                evidence={"type": "jira_status", "issue_key": issue_key, "found": False},
            )
        status = str(issue.get("status") or "")
        fresh = issue.get("fresh", True) is not False
        targets = [str(s) for s in (spec.get("target_statuses") or _DEFAULT_CLOSED_STATUSES)]
        target_set = {s.lower() for s in targets}
        evidence = {
            "type": "jira_status",
            "issue_key": issue_key,
            "status": status,
            "fresh": fresh,
            "target_statuses": targets,
            "found": True,
        }
        if not fresh:
            warning = (
                f"Jira data for {issue_key} is stale; cannot confirm fresh status '{status}'."
            )
            return ConditionEvaluation(
                matched=False,
                summary=warning,
                evidence=evidence,
                stale_warning=warning,
            )
        matched = status.lower() in target_set
        return ConditionEvaluation(
            matched=matched,
            summary=f"Jira issue {issue_key} status is '{status}' ({'matched' if matched else 'not matched'}).",
            evidence=evidence,
        )

    @staticmethod
    def _eval_all_predecessors_closed(
        spec: dict[str, Any], context: dict[str, Any]
    ) -> ConditionEvaluation:
        predecessors = context.get("predecessors") or []
        if not predecessors:
            return ConditionEvaluation(
                matched=False,
                summary="No predecessors found to evaluate.",
                evidence={"type": "all_predecessors_closed", "predecessors": [], "found": False},
            )
        targets = [str(s) for s in (spec.get("target_statuses") or _DEFAULT_CLOSED_STATUSES)]
        target_set = {s.lower() for s in targets}
        stale_keys: list[str] = []
        open_keys: list[str] = []
        snapshot: list[dict[str, Any]] = []
        for pred in predecessors:
            key = str(pred.get("key") or "unknown")
            status = str(pred.get("status") or "")
            fresh = pred.get("fresh", True) is not False
            snapshot.append({"key": key, "status": status, "fresh": fresh})
            if not fresh:
                stale_keys.append(key)
            if status.lower() not in target_set:
                open_keys.append(key)

        evidence = {
            "type": "all_predecessors_closed",
            "predecessors": snapshot,
            "stale_keys": stale_keys,
            "open_keys": open_keys,
            "found": True,
        }
        if stale_keys:
            warning = (
                f"Stale Jira predecessor data for: {', '.join(stale_keys)}. "
                "Cannot confirm fresh completion."
            )
            return ConditionEvaluation(
                matched=False,
                summary=warning,
                evidence=evidence,
                stale_warning=warning,
            )
        if open_keys:
            return ConditionEvaluation(
                matched=False,
                summary=f"Predecessors still open: {', '.join(open_keys)}.",
                evidence=evidence,
            )
        return ConditionEvaluation(
            matched=True,
            summary="All predecessors are closed and fresh.",
            evidence=evidence,
        )

    @staticmethod
    def _eval_unanswered_elapsed(
        spec: dict[str, Any], context: dict[str, Any], clock: Clock
    ) -> ConditionEvaluation:
        cond_type = str(spec.get("type") or "unanswered_elapsed")
        reply_received = bool(context.get("reply_received", False))
        if not reply_received and context.get("replies"):
            expected_responder = str(spec.get("expected_responder") or "").strip().lower()
            for item in context.get("replies") or []:
                if isinstance(item, dict):
                    sender = str(
                        item.get("sender") or item.get("from") or item.get("name") or ""
                    ).lower()
                else:
                    sender = str(item).lower()
                if not expected_responder or (sender and (expected_responder in sender or sender in expected_responder)):
                    reply_received = True
                    break

        if reply_received:
            return ConditionEvaluation(
                matched=False,
                summary="Reply already received.",
                evidence={"type": cond_type, "reply_received": True},
            )

        use_business_hours = spec.get("threshold_business_hours") is not None
        if use_business_hours:
            required_hours = float(spec["threshold_business_hours"])
        else:
            required_hours = float(spec.get("hours", 0))

        elapsed: float | None = None
        sent_at = _parse_utc(
            context.get("sent_at_utc") or spec.get("sent_at_utc") or spec.get("since_utc")
        )
        calendar = context.get("calendar") or context.get("business_calendar")

        if use_business_hours or spec.get("business_hours"):
            if context.get("elapsed_business_hours") is not None:
                elapsed = float(context["elapsed_business_hours"])
            elif sent_at is not None and calendar is not None and hasattr(calendar, "working_hours_between"):
                elapsed = float(calendar.working_hours_between(sent_at, clock.now_utc()))
            elif context.get("elapsed_hours") is not None:
                elapsed = float(context["elapsed_hours"])
            elif sent_at is not None:
                elapsed = (clock.now_utc() - sent_at).total_seconds() / 3600.0
        else:
            if context.get("elapsed_hours") is not None:
                elapsed = float(context["elapsed_hours"])
            elif context.get("elapsed_business_hours") is not None:
                elapsed = float(context["elapsed_business_hours"])
            elif sent_at is not None:
                elapsed = (clock.now_utc() - sent_at).total_seconds() / 3600.0

        if elapsed is None:
            return ConditionEvaluation(
                matched=False,
                summary="Elapsed unanswered duration is unavailable.",
                evidence={"type": cond_type, "found": False},
            )
        matched = elapsed >= required_hours
        unit_label = "business hours" if use_business_hours else "h"
        return ConditionEvaluation(
            matched=matched,
            summary=f"Unanswered for {elapsed:.1f} {unit_label} (threshold {required_hours:.1f} {unit_label}).",
            evidence={
                "type": cond_type,
                "reply_received": False,
                "elapsed_hours": elapsed,
                "required_hours": required_hours,
                "business_hours": bool(use_business_hours),
            },
        )

    @staticmethod
    def _eval_reply_received(
        spec: dict[str, Any], context: dict[str, Any]
    ) -> ConditionEvaluation:
        replies = context.get("replies") or []
        from_person = spec.get("from_person")
        needle = str(from_person).strip().lower() if from_person else None
        matched_senders: list[str] = []
        for item in replies:
            if isinstance(item, dict):
                sender = str(
                    item.get("sender") or item.get("from") or item.get("name") or ""
                )
            else:
                sender = str(item)
            if not needle or needle in sender.lower():
                matched_senders.append(sender)
        matched = bool(matched_senders)
        return ConditionEvaluation(
            matched=matched,
            summary=(
                f"Reply received from {', '.join(matched_senders)}."
                if matched
                else f"No matching reply received{' from ' + str(from_person) if from_person else ''}."
            ),
            evidence={
                "type": "reply_received",
                "from_person": from_person,
                "matched_senders": matched_senders,
            },
        )

    @staticmethod
    def _eval_capacity_exceeds(
        spec: dict[str, Any], context: dict[str, Any]
    ) -> ConditionEvaluation:
        capacity_pct = float(context.get("capacity_pct", 0.0))
        threshold_pct = float(spec.get("threshold_pct", 100.0))
        matched = capacity_pct > threshold_pct
        return ConditionEvaluation(
            matched=matched,
            summary=f"Capacity is {capacity_pct:.1f}% (threshold {threshold_pct:.1f}%).",
            evidence={
                "type": "capacity_exceeds",
                "capacity_pct": capacity_pct,
                "threshold_pct": threshold_pct,
            },
        )

    @staticmethod
    def _eval_meeting_offset(
        spec: dict[str, Any], context: dict[str, Any], clock: Clock
    ) -> ConditionEvaluation:
        meeting = context.get("meeting")
        if meeting is None and spec.get("meeting_id"):
            for candidate in context.get("meetings") or []:
                if str(candidate.get("id")) == str(spec["meeting_id"]):
                    meeting = candidate
                    break
        if not isinstance(meeting, dict):
            return ConditionEvaluation(
                matched=False,
                summary="Linked meeting not found in context.",
                evidence={"type": "meeting_offset", "found": False},
            )
        if meeting.get("cancelled", False):
            return ConditionEvaluation(
                matched=False,
                summary="Linked meeting is cancelled.",
                evidence={
                    "type": "meeting_offset",
                    "meeting_id": meeting.get("id"),
                    "cancelled": True,
                },
            )
        start_utc = _parse_utc(meeting.get("start_utc"))
        if start_utc is None:
            return ConditionEvaluation(
                matched=False,
                summary="Linked meeting has no valid start time.",
                evidence={"type": "meeting_offset", "meeting_id": meeting.get("id"), "found": False},
            )
        offset_minutes = int(spec.get("offset_minutes", 0))
        trigger = start_utc + timedelta(minutes=offset_minutes)
        now = clock.now_utc()
        matched = now >= trigger
        return ConditionEvaluation(
            matched=matched,
            summary=f"Meeting offset trigger {'reached' if matched else 'pending'} ({trigger.isoformat()}).",
            evidence={
                "type": "meeting_offset",
                "meeting_id": meeting.get("id"),
                "start_utc": start_utc.isoformat(),
                "offset_minutes": offset_minutes,
                "trigger_at_utc": trigger.isoformat(),
                "cancelled": False,
            },
        )

    @staticmethod
    def _eval_sprint_monitor(
        spec: dict[str, Any], context: dict[str, Any], clock: Clock
    ) -> ConditionEvaluation:
        if context.get("sprint_ended", False):
            return ConditionEvaluation(
                matched=True,
                summary="Sprint has ended.",
                evidence={"type": "sprint_monitor", "sprint_ended": True},
            )
        sprint_end = _parse_utc(context.get("sprint_end_utc") or spec.get("sprint_end_utc"))
        if sprint_end is not None and clock.now_utc() >= sprint_end:
            return ConditionEvaluation(
                matched=True,
                summary=f"Sprint end reached ({sprint_end.isoformat()}).",
                evidence={
                    "type": "sprint_monitor",
                    "sprint_ended": True,
                    "sprint_end_utc": sprint_end.isoformat(),
                },
            )
        return ConditionEvaluation(
            matched=False,
            summary="Sprint still active; continuing to monitor.",
            evidence={"type": "sprint_monitor", "sprint_ended": False},
        )
