from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.text_utils import extract_jira_keys
from jarvis.memory.store import MemoryStore

_DISCONNECTED_STATES = frozenset({"disconnected", "unsupported", "failed"})
_CLOSED_STATUSES = frozenset({"done", "closed", "resolved"})
_SEVERITY_RANK = {"critical": 0, "high": 1, "medium": 2, "low": 3}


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


@dataclass
class RiskFinding:
    title: str
    severity: str
    category: str
    explanation: str
    evidence_refs: list[str]
    provenance: str = "ai_interpretation"
    confidence: float = 0.75

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class RiskAnalyzer:
    """Proactive delivery risk analyzer outputting strictly evidence-backed AI interpretations."""

    def __init__(
        self,
        adapter_registry: Any,
        memory_store: MemoryStore,
        clock: Clock,
    ) -> None:
        self.adapter_registry = adapter_registry
        self.memory_store = memory_store
        self.clock = clock

    def analyze_delivery_risks(
        self,
        sprint_name: str | None = None,
        capacity_threshold_pct: float = 100.0,
    ) -> list[RiskFinding]:
        findings: list[RiskFinding] = []
        now_utc = self.clock.now_utc()

        teams, known_keys, reported_dep_keys = self._analyze_jira_risks_with_keys(
            sprint_name, now_utc, findings
        )
        commitment_keys = self._analyze_commitment_risks(now_utc, findings)
        all_keys = list(dict.fromkeys([*known_keys, *commitment_keys]))
        self._analyze_pi_planner_dependencies(all_keys, reported_dep_keys, findings)
        self._analyze_capacity_risks(sprint_name, capacity_threshold_pct, teams, findings)

        findings.sort(
            key=lambda f: (_SEVERITY_RANK.get(f.severity, 9), -f.confidence, f.title)
        )
        return findings

    def _analyze_jira_risks(
        self,
        sprint_name: str | None,
        now_utc: datetime,
        findings: list[RiskFinding],
    ) -> list[str]:
        teams, _, _ = self._analyze_jira_risks_with_keys(sprint_name, now_utc, findings)
        return teams

    def _analyze_jira_risks_with_keys(
        self,
        sprint_name: str | None,
        now_utc: datetime,
        findings: list[RiskFinding],
    ) -> tuple[list[str], list[str], set[str]]:
        jira = self.adapter_registry.jira
        if not _adapter_available(jira):
            return [], [], set()

        target_sprint = (sprint_name or "").strip()
        sprint_end_dt: datetime | None = None
        try:
            sprint_info = jira.get_sprint_info()
            if not target_sprint:
                target_sprint = str(sprint_info.get("name") or "")
            for sp in sprint_info.get("sprints") or [sprint_info]:
                if str(sp.get("name") or "") == target_sprint:
                    sprint_end_dt = _parse_utc(sp.get("end_utc"))
                    break
        except Exception:
            pass

        if target_sprint:
            safe_sprint = target_sprint.replace("\\", "\\\\").replace('"', '\\"')
            jql = f'sprint = "{safe_sprint}"'
        else:
            jql = ""
        try:
            issues = jira.search_jql(jql, max_results=100)
        except Exception:
            return [], [], set()

        near_deadline = False
        if sprint_end_dt is not None:
            days_left = (sprint_end_dt - now_utc).total_seconds() / 86400.0
            near_deadline = days_left <= 14.0

        teams: list[str] = []
        known_keys: list[str] = []
        reported_dep_keys: set[str] = set()
        for issue in issues:
            key = str(issue.get("key") or "")
            if not key:
                continue
            status = str(issue.get("status") or "")
            summary = str(issue.get("summary") or "")
            priority = str(issue.get("priority") or "").lower()
            team = str(issue.get("team") or "").strip()
            stale_note = " (source data marked stale)" if issue.get("fresh") is False else ""
            if team and team not in teams:
                teams.append(team)
            if status.lower() not in _CLOSED_STATUSES and key not in known_keys:
                known_keys.append(key)

            if status.lower() == "blocked":
                findings.append(
                    RiskFinding(
                        title=f"Blocked issue {key}: {summary}",
                        severity="high",
                        category="blocker",
                        explanation=(
                            f"Issue {key} in sprint {issue.get('sprint') or target_sprint} is currently "
                            f"Blocked and may slip delivery.{stale_note}"
                        ),
                        evidence_refs=[f"jira:{key}"],
                        provenance="ai_interpretation",
                        confidence=0.8 if stale_note else 0.88,
                    )
                )

            if status.lower() not in _CLOSED_STATUSES and (issue.get("predecessors") or []):
                try:
                    deps = jira.get_dependencies(key)
                except Exception:
                    continue
                open_preds = [
                    p
                    for p in (deps.get("predecessors") or [])
                    if str(p.get("status") or "").lower() not in _CLOSED_STATUSES
                ]
                if open_preds:
                    pred_keys = [str(p.get("key") or "") for p in open_preds if p.get("key")]
                    severity = "high" if (near_deadline or priority in {"high", "highest", "critical"}) else "medium"
                    reported_dep_keys.add(key.upper())
                    findings.append(
                        RiskFinding(
                            title=f"Open predecessors on {key}",
                            severity=severity,
                            category="dependency",
                            explanation=(
                                f"Open issue {key} depends on unresolved predecessor(s) "
                                f"{', '.join(pred_keys)}.{stale_note}"
                            ),
                            evidence_refs=[f"jira:{key}", *(f"jira:{pk}" for pk in pred_keys)],
                            provenance="ai_interpretation",
                            confidence=0.74 if stale_note else 0.81,
                        )
                    )
        return teams, known_keys, reported_dep_keys

    def _analyze_commitment_risks(
        self, now_utc: datetime, findings: list[RiskFinding]
    ) -> list[str]:
        known_keys: list[str] = []
        commitments = self.memory_store.list_memories(category="commitment", limit=200)
        for rec in commitments:
            if str(rec.metadata.get("status") or "open").lower() == "completed":
                continue
            for key in extract_jira_keys(f"{rec.title} {rec.metadata.get('deliverable') or ''}"):
                if key not in known_keys:
                    known_keys.append(key)
            deadline_dt = _parse_utc(rec.metadata.get("deadline_utc"))
            if deadline_dt is None or deadline_dt >= now_utc:
                continue
            overdue_hours = (now_utc - deadline_dt).total_seconds() / 3600.0
            severity = "high" if overdue_hours >= 24.0 else "medium"
            person = str(rec.metadata.get("responsible_person") or "owner")
            deliverable = str(rec.metadata.get("deliverable") or rec.title)
            refs = [f"memory:{rec.id}"]
            if rec.source_ref:
                refs.append(str(rec.source_ref))
            findings.append(
                RiskFinding(
                    title=f"Overdue commitment: {person}",
                    severity=severity,
                    category="commitment_overdue",
                    explanation=(
                        f"Commitment '{deliverable}' owned by {person} is overdue by "
                        f"{overdue_hours:.1f} hours (due {deadline_dt.isoformat()})."
                    ),
                    evidence_refs=refs,
                    provenance="ai_interpretation",
                    confidence=0.84,
                )
            )
        return known_keys

    def _analyze_pi_planner_dependencies(
        self,
        known_keys: list[str],
        reported_dep_keys: set[str],
        findings: list[RiskFinding],
    ) -> None:
        pi_planner = getattr(self.adapter_registry, "pi_planner", None)
        if pi_planner is None or not _adapter_available(pi_planner) or not known_keys:
            return
        for key in known_keys[:20]:
            norm_key = key.strip().upper()
            if not norm_key or norm_key in reported_dep_keys:
                continue
            try:
                deps = pi_planner.get_story_dependencies(norm_key)
            except Exception:
                continue
            open_preds = [
                d
                for d in deps
                if isinstance(d, dict)
                and str(d.get("relation") or "").lower() in {"predecessor", "depends_on"}
                and str(d.get("status") or "").lower() not in _CLOSED_STATUSES
                and d.get("key")
            ]
            if not open_preds:
                continue
            pred_keys = [str(d["key"]) for d in open_preds]
            is_stale = any(d.get("fresh") is False for d in open_preds)
            stale_note = " (stale data)" if is_stale else ""
            reported_dep_keys.add(norm_key)
            findings.append(
                RiskFinding(
                    title=f"Open PI Planner dependencies on {norm_key}",
                    severity="medium",
                    category="dependency",
                    explanation=(
                        f"Story {norm_key} has unresolved PI Planner predecessor(s) "
                        f"{', '.join(pred_keys)}.{stale_note}"
                    ),
                    evidence_refs=[
                        f"pi_planner:story:{norm_key}",
                        *(f"pi_planner:story:{pk}" for pk in pred_keys),
                    ],
                    provenance="ai_interpretation",
                    confidence=0.72 if is_stale else 0.79,
                )
            )

    def _analyze_capacity_risks(
        self,
        sprint_name: str | None,
        capacity_threshold_pct: float,
        teams: list[str],
        findings: list[RiskFinding],
    ) -> None:
        reported_teams: set[str] = set()
        sql = self.adapter_registry.sqlserver
        if _adapter_available(sql):
            check_teams = teams or ["Framework", "Platform"]
            target_sprint = (sprint_name or "").strip()
            for team in check_teams:
                try:
                    rows = sql.execute_registered_query("team_capacity_summary", {"team": team})
                except Exception:
                    continue
                for row in rows:
                    row_sprint = str(row.get("sprint") or "")
                    if target_sprint and row_sprint and row_sprint != target_sprint:
                        continue
                    pct = float(row.get("capacity_pct") or 0.0)
                    if pct <= capacity_threshold_pct:
                        continue
                    severity = "high" if pct >= capacity_threshold_pct + 15.0 else "medium"
                    reported_teams.add(team.casefold())
                    findings.append(
                        RiskFinding(
                            title=f"Capacity overload: {team} ({pct:.1f}%)",
                            severity=severity,
                            category="capacity",
                            explanation=(
                                f"Team {team} is allocated at {pct:.1f}% capacity "
                                f"({row.get('committed_hours')}/{row.get('available_hours')}h) "
                                f"in sprint {row_sprint or 'current'}, exceeding threshold "
                                f"{capacity_threshold_pct:.1f}%."
                            ),
                            evidence_refs=[f"sql:Jira_Resource:{team}:{row_sprint or 'current'}"],
                            provenance="ai_interpretation",
                            confidence=0.88,
                        )
                    )

        pi_planner = getattr(self.adapter_registry, "pi_planner", None)
        if pi_planner is None or not _adapter_available(pi_planner):
            return
        try:
            cap = pi_planner.get_pi_capacity()
        except Exception:
            return
        if not isinstance(cap, dict) or cap.get("supported", True) is False:
            return
        basket = str(cap.get("basket") or cap.get("pi_name") or "current").strip() or "current"
        overall_fresh = cap.get("fresh", True)
        overall_reason = str(cap.get("stale_reason") or "").strip()
        for team_name, info in (cap.get("teams") or {}).items():
            team = str(team_name).strip()
            if not team or team.casefold() in reported_teams or not isinstance(info, dict):
                continue
            raw_pct = info.get("capacity_pct")
            if raw_pct is None:
                continue
            try:
                pct = float(raw_pct)
            except (TypeError, ValueError):
                continue
            if pct <= capacity_threshold_pct:
                continue
            is_stale = (info.get("fresh", overall_fresh) is False) or (overall_fresh is False)
            reason = str(info.get("stale_reason") or overall_reason).strip()
            stale_note = (
                f" (stale data: {reason})" if (is_stale and reason) else (" (stale data)" if is_stale else "")
            )
            severity = "high" if pct >= capacity_threshold_pct + 15.0 else "medium"
            reported_teams.add(team.casefold())
            findings.append(
                RiskFinding(
                    title=f"Capacity overload: {team} ({pct:.1f}%)",
                    severity=severity,
                    category="capacity",
                    explanation=(
                        f"Team {team} is allocated at {pct:.1f}% capacity "
                        f"({info.get('committed')}/{info.get('available')}h) "
                        f"in PI basket {basket}, exceeding threshold "
                        f"{capacity_threshold_pct:.1f}%.{stale_note}"
                    ),
                    evidence_refs=[f"pi_planner:capacity:{team}:{basket}"],
                    provenance="ai_interpretation",
                    confidence=0.72 if is_stale else 0.85,
                )
            )
