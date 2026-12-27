from __future__ import annotations

from dataclasses import asdict, dataclass
import re
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import JarvisError
from jarvis.core.text_utils import extract_jira_keys, preserve_zwnj
from jarvis.memory.retrieval import HybridRetriever
from jarvis.memory.store import MemoryStore

_DISCONNECTED_STATES = frozenset({"disconnected", "unsupported", "failed"})
_CLOSED_STATUSES = frozenset({"done", "closed", "resolved"})
_GENERIC_MEETING_WORDS = frozenset(
    {
        "meeting",
        "sync",
        "review",
        "standup",
        "daily",
        "weekly",
        "planning",
        "call",
        "retro",
        "demo",
        "جلسه",
        "همگام",
        "سازی",
        "برنامه",
        "ریزی",
    }
)
_WORD_RE = re.compile(r"[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*|[\u0600-\u06FF\u200c]+")


def _extract_topic_words(title: str) -> list[str]:
    words: list[str] = []
    seen: set[str] = set()
    for tok in _WORD_RE.findall(preserve_zwnj(title)):
        low = tok.casefold()
        if len(low) < 3 or low in _GENERIC_MEETING_WORDS or low in seen:
            continue
        seen.add(low)
        words.append(tok)
    return words


def _is_adapter_available(adapter: Any) -> tuple[bool, str]:
    try:
        st = adapter.status()
    except Exception as exc:
        return False, f"status check failed ({exc})"
    if st.state in _DISCONNECTED_STATES:
        return False, f"{st.state}: {st.message}"
    return True, st.state


@dataclass
class MeetingPrepBrief:
    meeting_id: str
    title: str
    start_utc: str
    relevant_emails: list[dict[str, Any]]
    outstanding_commitments: list[dict[str, Any]]
    prior_decisions: list[dict[str, Any]]
    related_jira_issues: list[dict[str, Any]]
    blockers: list[dict[str, Any]]
    capacity_concerns: list[dict[str, Any]]
    discussion_points: list[str]
    decision_questions: list[str]
    stale_warnings: list[str]
    markdown_summary: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class MeetingPrepGenerator:
    """Compiles a grounded prep brief strictly for an explicit real or simulated meeting."""

    def __init__(
        self,
        memory_store: MemoryStore,
        retriever: HybridRetriever,
        adapter_registry: Any,
        clock: Clock,
    ) -> None:
        self.memory_store = memory_store
        self.retriever = retriever
        self.adapter_registry = adapter_registry
        self.clock = clock

    def prepare_for_meeting(self, meeting: dict[str, Any]) -> MeetingPrepBrief:
        if not isinstance(meeting, dict) or not (
            str(meeting.get("id") or "").strip()
            or str(meeting.get("title") or meeting.get("subject") or "").strip()
        ):
            raise JarvisError(
                component="intelligence.meeting_prep",
                code="INVALID_MEETING",
                technical_message="Meeting prep requires an explicit meeting dict with an id or title/subject.",
                user_message="Please select a real or simulated meeting before generating a prep brief.",
            )

        meeting_id = str(meeting.get("id") or "")
        title = preserve_zwnj(str(meeting.get("title") or meeting.get("subject") or ""))
        start_utc = str(meeting.get("start_utc") or "")
        description = str(meeting.get("description") or "")
        attendees = {
            str(a).strip().lower()
            for a in (meeting.get("attendees") or [])
            if str(a).strip()
        }
        organizer = str(meeting.get("organizer") or "").strip().lower()
        if organizer:
            attendees.add(organizer)

        jira_keys = list(
            dict.fromkeys(
                [
                    *(str(k).strip() for k in (meeting.get("related_jira_keys") or []) if str(k).strip()),
                    *extract_jira_keys(f"{title} {description}"),
                ]
            )
        )
        topic_words = _extract_topic_words(title)
        query_text = " ".join([*jira_keys, *topic_words]) or title

        stale_warnings: list[str] = []
        relevant_emails = self._gather_emails(jira_keys, topic_words, attendees, stale_warnings)
        outstanding_commitments = self._gather_commitments(query_text, jira_keys, topic_words, attendees)
        prior_decisions = self._gather_decisions(query_text, jira_keys)
        related_jira_issues, blockers, discovered_teams = self._gather_jira(jira_keys, stale_warnings)

        # Fallback team discovery from title/keys if Jira was disconnected or returned no teams
        teams = list(discovered_teams)
        for word in topic_words:
            if word.lower() in {"framework", "platform", "security", "devops"} and word not in teams:
                teams.append(word.capitalize())
        capacity_concerns = self._gather_capacity(teams, stale_warnings)

        discussion_points = self._build_discussion_points(
            relevant_emails, outstanding_commitments, blockers, capacity_concerns
        )
        decision_questions = self._build_decision_questions(
            blockers, capacity_concerns, prior_decisions
        )
        markdown_summary = self._render_markdown(
            title=title,
            start_utc=start_utc,
            relevant_emails=relevant_emails,
            outstanding_commitments=outstanding_commitments,
            prior_decisions=prior_decisions,
            related_jira_issues=related_jira_issues,
            blockers=blockers,
            capacity_concerns=capacity_concerns,
            discussion_points=discussion_points,
            decision_questions=decision_questions,
            stale_warnings=stale_warnings,
        )

        return MeetingPrepBrief(
            meeting_id=meeting_id,
            title=title,
            start_utc=start_utc,
            relevant_emails=relevant_emails,
            outstanding_commitments=outstanding_commitments,
            prior_decisions=prior_decisions,
            related_jira_issues=related_jira_issues,
            blockers=blockers,
            capacity_concerns=capacity_concerns,
            discussion_points=discussion_points,
            decision_questions=decision_questions,
            stale_warnings=stale_warnings,
            markdown_summary=markdown_summary,
        )

    def _gather_emails(
        self,
        jira_keys: list[str],
        topic_words: list[str],
        attendees: set[str],
        stale_warnings: list[str],
    ) -> list[dict[str, Any]]:
        outlook = self.adapter_registry.outlook
        ok, info = _is_adapter_available(outlook)
        if not ok:
            stale_warnings.append(f"Outlook adapter unavailable ({info}); emails omitted.")
            return []
        try:
            messages = outlook.list_messages(folder="Inbox", limit=50)
        except Exception as exc:
            stale_warnings.append(f"Outlook email lookup failed: {exc}")
            return []

        key_set = set(jira_keys)
        topic_low = [w.casefold() for w in topic_words]
        matched: list[dict[str, Any]] = []
        for msg in messages:
            msg_keys = set(str(k) for k in (msg.get("jira_keys") or [])) | set(
                extract_jira_keys(f"{msg.get('subject', '')} {msg.get('body_text', '')}")
            )
            sender_low = str(msg.get("sender") or "").strip().lower()
            haystack = f"{msg.get('subject', '')} {msg.get('body_text', '')}".casefold()
            if (
                (key_set and (msg_keys & key_set))
                or (sender_low and sender_low in attendees)
                or any(w in haystack for w in topic_low)
            ):
                matched.append(
                    {
                        "message_id": str(msg.get("message_id") or msg.get("id") or ""),
                        "sender": str(msg.get("sender") or ""),
                        "subject": preserve_zwnj(str(msg.get("subject") or "")),
                        "received_at_utc": str(msg.get("received_at_utc") or ""),
                        "jira_keys": sorted(msg_keys),
                    }
                )
        return matched

    def _gather_commitments(
        self,
        query_text: str,
        jira_keys: list[str],
        topic_words: list[str],
        attendees: set[str],
    ) -> list[dict[str, Any]]:
        hits = self.retriever.search(
            query_text,
            categories=["commitment"],
            entity_keys=jira_keys or None,
            include_invalid=False,
            limit=15,
        )
        records = [h.memory for h in hits]
        if not records:
            topic_low = [w.casefold() for w in topic_words]
            for rec in self.memory_store.list_memories(category="commitment", limit=50):
                haystack = f"{rec.title} {rec.content}".casefold()
                person_low = str(rec.metadata.get("responsible_person") or "").casefold()
                if (
                    any(k in haystack for k in jira_keys)
                    or any(w in haystack for w in topic_low)
                    or any(a.split("@", 1)[0].replace(".", " ") in person_low for a in attendees)
                ):
                    records.append(rec)

        results: list[dict[str, Any]] = []
        seen: set[str] = set()
        for rec in records:
            if rec.id in seen:
                continue
            seen.add(rec.id)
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

    def _gather_decisions(
        self, query_text: str, jira_keys: list[str]
    ) -> list[dict[str, Any]]:
        hits = self.retriever.search(
            query_text,
            categories=["decision"],
            entity_keys=jira_keys or None,
            include_invalid=False,
            limit=10,
        )
        results: list[dict[str, Any]] = []
        seen: set[str] = set()
        for hit in hits:
            rec = hit.memory
            if rec.id in seen:
                continue
            seen.add(rec.id)
            refs = rec.metadata.get("supporting_refs") or []
            results.append(
                {
                    "memory_id": rec.id,
                    "decision_text": rec.metadata.get("decision_text", rec.content),
                    "decision_date": rec.metadata.get("decision_date", ""),
                    "source_ref": rec.source_ref or (refs[0] if refs else ""),
                }
            )
        return results

    def _gather_jira(
        self, jira_keys: list[str], stale_warnings: list[str]
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str]]:
        jira = self.adapter_registry.jira
        ok, info = _is_adapter_available(jira)
        if not ok:
            stale_warnings.append(f"Jira adapter unavailable ({info}); live Jira data omitted.")
            return [], [], []

        issues: list[dict[str, Any]] = []
        blockers: list[dict[str, Any]] = []
        teams: list[str] = []
        seen_blockers: set[str] = set()

        for key in jira_keys:
            try:
                issue = jira.get_issue(key)
            except Exception as exc:
                stale_warnings.append(f"Jira lookup failed for {key}: {exc}")
                continue
            if issue is None:
                continue
            if issue.get("fresh") is False:
                stale_warnings.append(
                    f"Stale Jira data for {key} (last fetched: {issue.get('fetched_at_utc', 'unknown')})."
                )
            issues.append(issue)
            team = str(issue.get("team") or "").strip()
            if team and team not in teams:
                teams.append(team)

            if str(issue.get("status") or "").strip().lower() == "blocked" and key not in seen_blockers:
                seen_blockers.add(key)
                blockers.append(
                    {
                        "key": key,
                        "summary": str(issue.get("summary") or ""),
                        "status": str(issue.get("status") or ""),
                        "reason": "Issue status is Blocked.",
                    }
                )

            try:
                deps = jira.get_dependencies(key)
            except Exception as exc:
                stale_warnings.append(f"Jira dependency lookup failed for {key}: {exc}")
                continue
            for pred in deps.get("predecessors") or []:
                pred_key = str(pred.get("key") or "")
                pred_status = str(pred.get("status") or "")
                if pred.get("fresh") is False:
                    stale_warnings.append(
                        f"Stale Jira data for predecessor {pred_key} (last fetched: {pred.get('fetched_at_utc', 'unknown')})."
                    )
                if pred_status.strip().lower() not in _CLOSED_STATUSES and pred_key:
                    blk_id = f"{pred_key}->{key}"
                    if blk_id not in seen_blockers:
                        seen_blockers.add(blk_id)
                        blockers.append(
                            {
                                "key": pred_key,
                                "blocks": key,
                                "summary": str(pred.get("summary") or ""),
                                "status": pred_status,
                                "reason": f"Open predecessor blocking {key}.",
                            }
                        )

        return issues, blockers, teams

    def _gather_capacity(
        self, teams: list[str], stale_warnings: list[str]
    ) -> list[dict[str, Any]]:
        sql = self.adapter_registry.sqlserver
        ok, info = _is_adapter_available(sql)
        if not ok:
            stale_warnings.append(
                f"SQL Server adapter unavailable ({info}); capacity metrics omitted."
            )
            return []
        concerns: list[dict[str, Any]] = []
        for team in teams:
            try:
                rows = sql.execute_registered_query("team_capacity_summary", {"team": team})
            except Exception as exc:
                stale_warnings.append(f"SQL capacity lookup failed for team '{team}': {exc}")
                continue
            for row in rows:
                pct = float(row.get("capacity_pct") or 0.0)
                if pct > 100.0:
                    concerns.append(
                        {
                            "team": str(row.get("team") or team),
                            "sprint": str(row.get("sprint") or ""),
                            "available_hours": row.get("available_hours"),
                            "committed_hours": row.get("committed_hours"),
                            "capacity_pct": pct,
                        }
                    )
        return concerns

    @staticmethod
    def _build_discussion_points(
        emails: list[dict[str, Any]],
        commitments: list[dict[str, Any]],
        blockers: list[dict[str, Any]],
        capacity_concerns: list[dict[str, Any]],
    ) -> list[str]:
        points: list[str] = []
        for cap in capacity_concerns:
            points.append(
                f"Address {cap['team']} over-allocation ({cap['capacity_pct']:.1f}% in {cap['sprint']})."
            )
        for blk in blockers:
            points.append(f"Unblock {blk['key']}: {blk['reason']} ({blk['status']}).")
        for comm in commitments[:3]:
            points.append(
                f"Confirm ETA for {comm['responsible_person']}: {comm['deliverable']}."
            )
        if emails:
            points.append(f"Align on {len(emails)} recent related email thread(s).")
        return points

    @staticmethod
    def _build_decision_questions(
        blockers: list[dict[str, Any]],
        capacity_concerns: list[dict[str, Any]],
        prior_decisions: list[dict[str, Any]],
    ) -> list[str]:
        questions: list[str] = []
        for cap in capacity_concerns:
            questions.append(
                f"Which items should be deferred to bring {cap['team']} below 100% capacity?"
            )
        for blk in blockers[:3]:
            questions.append(
                f"What owner and target date will resolve blocker {blk['key']}?"
            )
        for dec in prior_decisions[:2]:
            questions.append(
                f"Does prior decision '{dec['decision_text'][:60]}' ({dec['source_ref']}) still hold?"
            )
        return questions

    @staticmethod
    def _render_markdown(
        *,
        title: str,
        start_utc: str,
        relevant_emails: list[dict[str, Any]],
        outstanding_commitments: list[dict[str, Any]],
        prior_decisions: list[dict[str, Any]],
        related_jira_issues: list[dict[str, Any]],
        blockers: list[dict[str, Any]],
        capacity_concerns: list[dict[str, Any]],
        discussion_points: list[str],
        decision_questions: list[str],
        stale_warnings: list[str],
    ) -> str:
        lines = [f"# Meeting Prep: {title}", f"Start (UTC): {start_utc}", ""]
        if stale_warnings:
            lines.append("## Warnings & Data Freshness")
            for w in stale_warnings:
                lines.append(f"- {w}")
            lines.append("")
        lines.append("## Related Jira Issues")
        if related_jira_issues:
            for issue in related_jira_issues:
                lines.append(f"- {issue.get('key')}: {issue.get('summary')} [{issue.get('status')}]")
        else:
            lines.append("- None available")
        lines.append("")
        lines.append("## Blockers")
        if blockers:
            for blk in blockers:
                lines.append(f"- {blk['key']}: {blk['reason']} ({blk['status']})")
        else:
            lines.append("- None identified")
        lines.append("")
        lines.append("## Capacity Concerns")
        if capacity_concerns:
            for cap in capacity_concerns:
                lines.append(
                    f"- {cap['team']} ({cap['sprint']}): {cap['capacity_pct']:.1f}% "
                    f"({cap['committed_hours']}/{cap['available_hours']}h)"
                )
        else:
            lines.append("- None identified")
        lines.append("")
        lines.append("## Relevant Emails")
        if relevant_emails:
            for em in relevant_emails:
                lines.append(f"- [{em['message_id']}] {em['subject']} ({em['sender']})")
        else:
            lines.append("- None matched")
        lines.append("")
        lines.append("## Outstanding Commitments")
        if outstanding_commitments:
            for c in outstanding_commitments:
                lines.append(
                    f"- {c['responsible_person']}: {c['deliverable']} "
                    f"(due: {c['deadline_utc'] or 'unspecified'}, source: {c['source_ref']})"
                )
        else:
            lines.append("- None open")
        lines.append("")
        lines.append("## Prior Decisions")
        if prior_decisions:
            for d in prior_decisions:
                lines.append(f"- {d['decision_text']} (source: {d['source_ref']})")
        else:
            lines.append("- None recorded")
        lines.append("")
        if discussion_points:
            lines.append("## Discussion Points")
            for p in discussion_points:
                lines.append(f"- {p}")
            lines.append("")
        if decision_questions:
            lines.append("## Decision Questions")
            for q in decision_questions:
                lines.append(f"- {q}")
        return "\n".join(lines).strip()
