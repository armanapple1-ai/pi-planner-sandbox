from __future__ import annotations

from datetime import datetime, time, timedelta, timezone
import json
from typing import Any

from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import Clock
from jarvis.core.text_utils import new_id, preserve_zwnj, to_persian_digits
from jarvis.intelligence.followups import FollowUpMonitor
from jarvis.intelligence.risks import RiskAnalyzer
from jarvis.memory.store import MemoryStore
from jarvis.messaging.inbox import LocalAssistantInbox
from jarvis.scheduling.objectives import ObjectiveStore
from jarvis.storage.database import JarvisDatabase

_DISCONNECTED_STATES = frozenset({"disconnected", "unsupported", "failed"})
_CLOSED_STATUSES = frozenset({"done", "closed", "resolved"})
_BRIEFINGS_CONVERSATION_ID = "conv_briefings"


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


def _adapter_available(adapter: Any) -> bool:
    try:
        return adapter.status().state not in _DISCONNECTED_STATES
    except Exception:
        return False


class BriefingGenerator:
    """Generates idempotent daily and weekly briefings delivered locally to LocalAssistantInbox."""

    def __init__(
        self,
        db: JarvisDatabase,
        calendar: BusinessCalendar,
        memory_store: MemoryStore,
        objective_store: ObjectiveStore,
        adapter_registry: Any,
        inbox: LocalAssistantInbox,
        risk_analyzer: RiskAnalyzer,
        followup_monitor: FollowUpMonitor,
        clock: Clock,
    ) -> None:
        self.db = db
        self.calendar = calendar
        self.memory_store = memory_store
        self.objective_store = objective_store
        self.adapter_registry = adapter_registry
        self.inbox = inbox
        self.risk_analyzer = risk_analyzer
        self.followup_monitor = followup_monitor
        self.clock = clock

    def _get_existing(self, period_key: str) -> dict[str, Any] | None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM briefings WHERE period_key = ?", (period_key,)
            ).fetchone()
            if row is None:
                return None
            summary = json.loads(row["summary_json"]) if row["summary_json"] else {}
            return {
                "id": str(row["id"]),
                "kind": str(row["kind"]),
                "period_key": str(row["period_key"]),
                "assistant_message_id": str(row["assistant_message_id"] or ""),
                "summary": summary,
                "created_at": str(row["created_at"]),
                "already_existed": True,
            }

    def _persist_and_deliver(
        self,
        *,
        kind: str,
        period_key: str,
        subject: str,
        body_text: str,
        summary: dict[str, Any],
        deliver_to_inbox: bool,
    ) -> dict[str, Any]:
        briefing_id = new_id("brf")
        created_at = self.clock.iso_utc()
        with self.db.transaction() as conn:
            existing = conn.execute(
                "SELECT * FROM briefings WHERE period_key = ?", (period_key,)
            ).fetchone()
            if existing is not None:
                return {
                    "id": str(existing["id"]),
                    "kind": str(existing["kind"]),
                    "period_key": str(existing["period_key"]),
                    "assistant_message_id": str(existing["assistant_message_id"] or ""),
                    "summary": json.loads(existing["summary_json"])
                    if existing["summary_json"]
                    else {},
                    "created_at": str(existing["created_at"]),
                    "already_existed": True,
                }

            assistant_message_id = ""
            if deliver_to_inbox:
                msg = self.inbox.deliver_message(
                    conversation_id=_BRIEFINGS_CONVERSATION_ID,
                    subject=subject,
                    body_text=body_text,
                    request_id=f"briefing:{period_key}",
                    record_links=[{"kind": "briefing", "id": briefing_id, "period_key": period_key}],
                )
                assistant_message_id = msg.id

            conn.execute(
                """
                INSERT INTO briefings (id, kind, period_key, assistant_message_id, summary_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    briefing_id,
                    kind,
                    period_key,
                    assistant_message_id,
                    json.dumps(summary, ensure_ascii=False, sort_keys=True),
                    created_at,
                ),
            )

        return {
            "id": briefing_id,
            "kind": kind,
            "period_key": period_key,
            "assistant_message_id": assistant_message_id,
            "summary": summary,
            "created_at": created_at,
            "already_existed": False,
        }

    def generate_daily_briefing(
        self, deliver_to_inbox: bool = True, language: str = "en"
    ) -> dict[str, Any]:
        tz = self.calendar.tzinfo()
        now_utc = self.clock.now_utc()
        local_date = now_utc.astimezone(tz).date()
        period_key = f"daily:{local_date.isoformat()}"

        existing = self._get_existing(period_key)
        if existing is not None:
            return existing

        day_start_utc = datetime.combine(local_date, time(0, 0), tzinfo=tz).astimezone(timezone.utc)
        day_end_utc = datetime.combine(local_date, time(23, 59, 59), tzinfo=tz).astimezone(timezone.utc)
        warnings: list[str] = []

        meetings = self._safe_meetings(day_start_utc, day_end_utc, warnings)
        outstanding_commitments = self._open_commitments()
        deadlines = self._upcoming_deadlines(now_utc, horizon_hours=48.0, commitments=outstanding_commitments)
        unanswered = self._safe_followups(warnings)
        jira_blockers = self._safe_jira_issues(blockers_only=True, warnings=warnings)
        pi_snapshot = self._safe_pi_planner_snapshot(warnings)
        recent_changes = self._recent_changes(now_utc)
        priorities = self._build_daily_priorities(
            jira_blockers, outstanding_commitments, unanswered, meetings
        )

        lang = "fa" if language.strip().lower() == "fa" else "en"
        summary: dict[str, Any] = {
            "date": local_date.isoformat(),
            "language": lang,
            "meetings": meetings,
            "deadlines": deadlines,
            "outstanding_commitments": outstanding_commitments,
            "unanswered_conversations": unanswered,
            "jira_blockers": jira_blockers,
            "recent_changes": recent_changes,
            "recommended_priorities": priorities,
            "warnings": warnings,
        }
        if pi_snapshot is not None:
            summary["pi_planner"] = pi_snapshot
        subject, body_text = self._format_daily(period_key, summary, lang)
        return self._persist_and_deliver(
            kind="daily",
            period_key=period_key,
            subject=subject,
            body_text=body_text,
            summary=summary,
            deliver_to_inbox=deliver_to_inbox,
        )

    def generate_weekly_briefing(
        self, deliver_to_inbox: bool = True, language: str = "en"
    ) -> dict[str, Any]:
        tz = self.calendar.tzinfo()
        now_utc = self.clock.now_utc()
        local_date = now_utc.astimezone(tz).date()
        iso_year, iso_week, _ = local_date.isocalendar()
        period_key = f"weekly:{iso_year}-W{iso_week}"

        existing = self._get_existing(period_key)
        if existing is not None:
            return existing

        warnings: list[str] = []
        completed_objectives = [
            {"id": o.id, "title": o.title, "updated_at": o.updated_at}
            for o in self.objective_store.list_objectives(states=("completed",), limit=100)
        ]
        unresolved_issues = self._safe_jira_issues(blockers_only=False, warnings=warnings)
        aging_commitments = sorted(
            self._open_commitments(), key=lambda c: c.get("deadline_utc") or "9999"
        )
        delivery_risks = [r.to_dict() for r in self.risk_analyzer.analyze_delivery_risks()]
        upcoming_decisions = self._upcoming_decisions()
        next_week_meetings = self._safe_meetings(
            now_utc, now_utc + timedelta(days=7), warnings
        )
        pi_snapshot = self._safe_pi_planner_snapshot(warnings)

        lang = "fa" if language.strip().lower() == "fa" else "en"
        summary: dict[str, Any] = {
            "period_key": period_key,
            "language": lang,
            "completed_objectives": completed_objectives,
            "unresolved_issues": unresolved_issues,
            "aging_commitments": aging_commitments,
            "delivery_risks": delivery_risks,
            "upcoming_decisions": upcoming_decisions,
            "next_week_meetings": next_week_meetings,
            "warnings": warnings,
        }
        if pi_snapshot is not None:
            summary["pi_planner"] = pi_snapshot
        subject, body_text = self._format_weekly(period_key, summary, lang)
        return self._persist_and_deliver(
            kind="weekly",
            period_key=period_key,
            subject=subject,
            body_text=body_text,
            summary=summary,
            deliver_to_inbox=deliver_to_inbox,
        )

    def _safe_meetings(
        self, start_utc: datetime, end_utc: datetime, warnings: list[str]
    ) -> list[dict[str, Any]]:
        outlook = self.adapter_registry.outlook
        if not _adapter_available(outlook):
            warnings.append("Outlook adapter unavailable; meetings omitted.")
            return []
        try:
            events = outlook.list_calendar_events(start_utc, end_utc)
        except Exception as exc:
            warnings.append(f"Calendar lookup failed: {exc}")
            return []
        return [
            {
                "id": str(ev.get("id") or ""),
                "title": preserve_zwnj(str(ev.get("title") or ev.get("subject") or "")),
                "start_utc": str(ev.get("start_utc") or ""),
                "related_jira_keys": list(ev.get("related_jira_keys") or []),
            }
            for ev in events
            if not ev.get("cancelled", False)
        ]

    def _open_commitments(self) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []
        for rec in self.memory_store.list_memories(category="commitment", limit=200):
            if str(rec.metadata.get("status") or "open").lower() == "completed":
                continue
            results.append(
                {
                    "memory_id": rec.id,
                    "responsible_person": rec.metadata.get("responsible_person", ""),
                    "deliverable": rec.metadata.get("deliverable", rec.title),
                    "deadline_utc": rec.metadata.get("deadline_utc", ""),
                    "source_ref": rec.source_ref or "",
                }
            )
        return results

    def _upcoming_deadlines(
        self,
        now_utc: datetime,
        horizon_hours: float,
        commitments: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        cutoff = now_utc + timedelta(hours=horizon_hours)
        deadlines: list[dict[str, Any]] = []
        for comm in commitments:
            dt = _parse_utc(comm.get("deadline_utc"))
            if dt is not None and dt <= cutoff:
                deadlines.append(
                    {
                        "kind": "commitment",
                        "id": comm["memory_id"],
                        "title": f"{comm['responsible_person']}: {comm['deliverable']}",
                        "deadline_utc": dt.isoformat(),
                    }
                )
        for obj in self.objective_store.list_objectives(
            states=("active", "waiting_for_event", "waiting_for_information", "waiting_for_approval", "at_risk"),
            limit=100,
        ):
            dt = _parse_utc(obj.deadline_utc)
            if dt is not None and dt <= cutoff:
                deadlines.append(
                    {
                        "kind": "objective",
                        "id": obj.id,
                        "title": obj.title,
                        "deadline_utc": dt.isoformat(),
                    }
                )
        deadlines.sort(key=lambda d: d["deadline_utc"])
        return deadlines

    def _safe_followups(self, warnings: list[str]) -> list[dict[str, Any]]:
        outlook = self.adapter_registry.outlook
        if not _adapter_available(outlook):
            return []
        try:
            inbox_msgs = outlook.list_messages(folder="Inbox", limit=50)
            sent_msgs = outlook.list_messages(folder="Sent Items", limit=50)
        except Exception as exc:
            warnings.append(f"Follow-up scan skipped: {exc}")
            return []
        candidates = self.followup_monitor.scan_forgotten_followups([*inbox_msgs, *sent_msgs])
        return [c.to_dict() for c in candidates]

    def _safe_jira_issues(
        self, blockers_only: bool, warnings: list[str]
    ) -> list[dict[str, Any]]:
        jira = self.adapter_registry.jira
        if not _adapter_available(jira):
            warnings.append("Jira adapter unavailable; issue status omitted.")
            return []
        try:
            issues = jira.search_jql("", max_results=100)
        except Exception as exc:
            warnings.append(f"Jira search failed: {exc}")
            return []
        results: list[dict[str, Any]] = []
        for issue in issues:
            status_low = str(issue.get("status") or "").lower()
            if blockers_only and status_low != "blocked":
                continue
            if not blockers_only and status_low in _CLOSED_STATUSES:
                continue
            results.append(
                {
                    "key": str(issue.get("key") or ""),
                    "summary": str(issue.get("summary") or ""),
                    "status": str(issue.get("status") or ""),
                    "sprint": str(issue.get("sprint") or ""),
                }
            )
        return results

    def _safe_pi_planner_snapshot(self, warnings: list[str]) -> dict[str, Any] | None:
        pi_planner = getattr(self.adapter_registry, "pi_planner", None)
        if pi_planner is None or not _adapter_available(pi_planner):
            return None
        try:
            cap = pi_planner.get_pi_capacity()
        except Exception as exc:
            warnings.append(f"PI Planner capacity lookup failed: {exc}")
            return None
        if not isinstance(cap, dict) or cap.get("supported", True) is False:
            return None
        teams = cap.get("teams") if isinstance(cap.get("teams"), dict) else {}
        overloaded: list[dict[str, Any]] = []
        for team_name, info in teams.items():
            if not isinstance(info, dict):
                continue
            raw_pct = info.get("capacity_pct")
            if raw_pct is None:
                continue
            try:
                pct = float(raw_pct)
            except (TypeError, ValueError):
                continue
            if pct > 100.0:
                overloaded.append(
                    {
                        "team": str(team_name),
                        "capacity_pct": round(pct, 1),
                    }
                )
        overloaded.sort(key=lambda item: -item["capacity_pct"])
        fresh = bool(cap.get("fresh", True))
        stale_reason = str(cap.get("stale_reason") or "").strip()
        if not fresh:
            warnings.append(
                f"PI Planner snapshot data is stale ({stale_reason})."
                if stale_reason
                else "PI Planner snapshot data is stale."
            )
        return {
            "basket": str(cap.get("basket") or cap.get("pi_name") or ""),
            "team_count": len(teams),
            "overloaded_teams": overloaded,
            "fetched_at_utc": cap.get("fetched_at_utc"),
            "fresh": fresh,
            "stale_reason": stale_reason or None,
        }

    def _recent_changes(self, now_utc: datetime) -> list[dict[str, Any]]:
        cutoff = now_utc - timedelta(hours=24)
        changes: list[dict[str, Any]] = []
        for mem in self.memory_store.list_memories(limit=50):
            updated = _parse_utc(mem.updated_at)
            if updated is not None and updated >= cutoff:
                changes.append(
                    {
                        "id": mem.id,
                        "category": mem.category,
                        "title": mem.title,
                        "updated_at": mem.updated_at,
                    }
                )
        return changes

    def _upcoming_decisions(self) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        for obj in self.objective_store.list_objectives(
            states=("waiting_for_approval", "waiting_for_information"), limit=50
        ):
            items.append({"kind": "objective", "id": obj.id, "title": obj.title, "state": obj.state})
        for dec in self.memory_store.list_memories(category="decision", limit=10):
            items.append(
                {
                    "kind": "decision",
                    "id": dec.id,
                    "title": dec.title,
                    "source_ref": dec.source_ref or "",
                }
            )
        return items

    @staticmethod
    def _build_daily_priorities(
        blockers: list[dict[str, Any]],
        commitments: list[dict[str, Any]],
        unanswered: list[dict[str, Any]],
        meetings: list[dict[str, Any]],
    ) -> list[str]:
        priorities: list[str] = []
        for blk in blockers[:3]:
            priorities.append(f"Resolve blocker {blk['key']}: {blk['summary']}")
        for fu in unanswered[:2]:
            priorities.append(
                f"Follow up on '{fu['subject']}' awaiting {fu['expected_responder']}"
            )
        for comm in commitments[:2]:
            priorities.append(f"Track commitment: {comm['responsible_person']} - {comm['deliverable']}")
        for mtg in meetings[:2]:
            priorities.append(f"Prepare for meeting: {mtg['title']}")
        return priorities

    @staticmethod
    def _format_pi_planner_line(snapshot: dict[str, Any] | None, lang: str) -> str | None:
        if not isinstance(snapshot, dict):
            return None
        basket = str(snapshot.get("basket") or "-")
        team_count = int(snapshot.get("team_count") or 0)
        overloaded = snapshot.get("overloaded_teams") or []
        fresh = bool(snapshot.get("fresh", True))
        if lang == "fa":
            status_fa = "به‌روز" if fresh else "داده قدیمی"
            if overloaded:
                names = "، ".join(f"{o['team']} {o['capacity_pct']}%" for o in overloaded[:3])
                return f"PI Planner (سبد {basket}): {team_count} تیم، {len(overloaded)} تیم با اضافه‌بار ({names}) [{status_fa}]"
            return f"PI Planner (سبد {basket}): {team_count} تیم، بدون اضافه‌بار [{status_fa}]"
        status_en = "fresh" if fresh else "stale"
        if overloaded:
            names = ", ".join(f"{o['team']} {o['capacity_pct']}%" for o in overloaded[:3])
            return f"PI Planner (basket {basket}): {team_count} teams, {len(overloaded)} overloaded ({names}) [{status_en}]"
        return f"PI Planner (basket {basket}): {team_count} teams, none overloaded [{status_en}]"

    @staticmethod
    def _format_daily(period_key: str, summary: dict[str, Any], lang: str) -> tuple[str, str]:
        pi_line = BriefingGenerator._format_pi_planner_line(summary.get("pi_planner"), lang)
        if lang == "fa":
            subject = f"گزارش روزانه جرویس ({period_key})"
            lines = [
                f"گزارش روزانه تاریخ {summary['date']}",
                f"جلسات امروز: {len(summary['meetings'])}",
                f"مهلت‌های نزدیک: {len(summary['deadlines'])}",
                f"تعهدات باز: {len(summary['outstanding_commitments'])}",
                f"مکالمات بی‌پاسخ: {len(summary['unanswered_conversations'])}",
                f"موارد مسدود Jira: {len(summary['jira_blockers'])}",
            ]
            if pi_line:
                lines.append(pi_line)
            lines.append("اولویت‌های پیشنهادی:")
            for p in summary["recommended_priorities"]:
                lines.append(f"- {p}")
            return subject, to_persian_digits("\n".join(lines), preserve_codes=True)

        subject = f"Daily Briefing ({period_key})"
        lines = [
            f"Daily Briefing for {summary['date']}",
            f"Meetings today: {len(summary['meetings'])}",
            f"Upcoming deadlines: {len(summary['deadlines'])}",
            f"Outstanding commitments: {len(summary['outstanding_commitments'])}",
            f"Unanswered conversations: {len(summary['unanswered_conversations'])}",
            f"Jira blockers: {len(summary['jira_blockers'])}",
            f"Recent changes: {len(summary['recent_changes'])}",
        ]
        if pi_line:
            lines.append(pi_line)
        lines.extend(["", "Recommended priorities:"])
        for p in summary["recommended_priorities"]:
            lines.append(f"- {p}")
        return subject, "\n".join(lines)

    @staticmethod
    def _format_weekly(period_key: str, summary: dict[str, Any], lang: str) -> tuple[str, str]:
        pi_line = BriefingGenerator._format_pi_planner_line(summary.get("pi_planner"), lang)
        if lang == "fa":
            subject = f"گزارش هفتگی جرویس ({period_key})"
            lines = [
                f"گزارش هفتگی ({period_key})",
                f"اهداف تکمیل‌شده: {len(summary['completed_objectives'])}",
                f"موارد باز Jira: {len(summary['unresolved_issues'])}",
                f"تعهدات باز: {len(summary['aging_commitments'])}",
                f"ریسک‌های تحویل: {len(summary['delivery_risks'])}",
                f"جلسات هفته آینده: {len(summary['next_week_meetings'])}",
            ]
            if pi_line:
                lines.append(pi_line)
            return subject, to_persian_digits("\n".join(lines), preserve_codes=True)

        subject = f"Weekly Briefing ({period_key})"
        lines = [
            f"Weekly Briefing ({period_key})",
            f"Completed objectives: {len(summary['completed_objectives'])}",
            f"Unresolved Jira issues: {len(summary['unresolved_issues'])}",
            f"Aging commitments: {len(summary['aging_commitments'])}",
            f"Delivery risks: {len(summary['delivery_risks'])}",
            f"Upcoming decisions: {len(summary['upcoming_decisions'])}",
            f"Next week's meetings: {len(summary['next_week_meetings'])}",
        ]
        if pi_line:
            lines.append(pi_line)
        return subject, "\n".join(lines)
