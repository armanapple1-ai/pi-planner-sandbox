from __future__ import annotations

import copy
from datetime import datetime, timezone
from typing import Any

from adapters.contracts import AdapterStatus
from adapters.outlook.com_adapter import partition_draft_recipients
from adapters.outlook.msg_builder import (
    build_child_conversation_index,
    normalize_conversation_topic,
)
from adapters.sqlserver.client import validate_registered_query
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig
from jarvis.core.errors import OUTLOOK_COM_UNAVAILABLE, POLICY_DENIED, JarvisError
from jarvis.core.text_utils import new_id, preserve_zwnj
from jarvis.messaging.identities import VirtualIdentityRegistry


def _parse_utc(value: str | datetime) -> datetime:
    if isinstance(value, datetime):
        return (
            value.replace(tzinfo=timezone.utc)
            if value.tzinfo is None
            else value.astimezone(timezone.utc)
        )
    raw = str(value).strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    parsed = datetime.fromisoformat(raw)
    return (
        parsed.replace(tzinfo=timezone.utc)
        if parsed.tzinfo is None
        else parsed.astimezone(timezone.utc)
    )


class SimulatedOutlookAdapter:
    """In-memory stateful Outlook simulator supporting crash/restart recovery."""

    def __init__(
        self,
        messages: list[dict[str, Any]],
        meetings: list[dict[str, Any]],
        clock: Clock,
        config: AppConfig | None = None,
    ) -> None:
        self.config = config or AppConfig(mode="simulation")
        self.clock = clock
        self._identity_registry = VirtualIdentityRegistry(self.config)
        self._messages: list[dict[str, Any]] = [copy.deepcopy(m) for m in messages]
        self._meetings: list[dict[str, Any]] = [copy.deepcopy(m) for m in meetings]
        self._local_assistant_messages: list[dict[str, Any]] = []
        self._drafts: list[dict[str, Any]] = []
        self._selected_message_id: str | None = (
            str(self._messages[0]["message_id"]) if self._messages else None
        )
        self._connected: bool = True

    def _require_connected(self) -> None:
        if not self._connected:
            raise JarvisError(
                component="simulation.outlook",
                code=OUTLOOK_COM_UNAVAILABLE,
                technical_message="Simulated Outlook instance is crashed/disconnected.",
                user_message="Outlook is temporarily disconnected. Restart Outlook to recover.",
            )

    def simulate_crash(self) -> None:
        self._connected = False

    def reconnect(self) -> bool:
        self._connected = True
        return True

    def status(self) -> AdapterStatus:
        checked_at = self.clock.iso_utc()
        if not self._connected:
            return AdapterStatus(
                name="outlook",
                state="disconnected",
                message="Simulated Outlook is disconnected (crash simulation active).",
                details={"simulated": True},
                checked_at_utc=checked_at,
            )
        return AdapterStatus(
            name="outlook",
            state="simulated",
            message="Simulated Outlook adapter active with synthetic EN/FA dataset.",
            details={
                "message_count": len(self._messages),
                "meeting_count": len(self._meetings),
                "local_assistant_count": len(self._local_assistant_messages)
                + sum(1 for m in self._messages if m.get("is_jarvis_assistant")),
            },
            checked_at_utc=checked_at,
        )

    def list_messages(self, folder: str = "Inbox", limit: int = 50) -> list[dict[str, Any]]:
        self._require_connected()
        target = folder.strip().lower()
        if target == "jarvis inbox":
            return [copy.deepcopy(m) for m in self._local_assistant_messages[: max(0, int(limit))]]
        matched = [
            copy.deepcopy(m)
            for m in (*self._messages, *self._local_assistant_messages)
            if not target or str(m.get("folder") or m.get("folder_name") or "Inbox").strip().lower() == target
        ]
        return matched[: max(0, int(limit))]

    def get_message(self, message_id: str) -> dict[str, Any] | None:
        self._require_connected()
        for msg in (*self._messages, *self._local_assistant_messages):
            if str(msg.get("message_id") or msg.get("id") or "") == message_id:
                return copy.deepcopy(msg)
        return None

    def get_conversation(self, conversation_id: str) -> list[dict[str, Any]]:
        self._require_connected()
        items = [
            copy.deepcopy(m)
            for m in (*self._messages, *self._local_assistant_messages)
            if str(m.get("conversation_id") or "") == conversation_id
        ]
        return items

    def list_calendar_events(
        self, start_utc: str | datetime, end_utc: str | datetime
    ) -> list[dict[str, Any]]:
        self._require_connected()
        start_dt = _parse_utc(start_utc)
        end_dt = _parse_utc(end_utc)
        results: list[dict[str, Any]] = []
        for mtg in self._meetings:
            m_start = _parse_utc(mtg["start_utc"])
            m_end = _parse_utc(mtg.get("end_utc") or mtg["start_utc"])
            if m_end < start_dt or m_start > end_dt:
                continue
            results.append(copy.deepcopy(mtg))
        return results

    def create_local_assistant_message(self, msg: dict[str, Any]) -> dict[str, Any]:
        self._require_connected()
        entry_id = str(msg.get("message_id") or msg.get("id") or new_id("sim_msg"))
        delivery_target = "local_pst"
        use_msg_format = bool(
            msg.get("use_received_email_msg_format", self.config.outlook.use_received_email_msg_format)
        )
        subject = preserve_zwnj(str(msg.get("subject") or "Jarvis Reply"))
        body_text = preserve_zwnj(str(msg.get("body_text") or msg.get("body") or ""))
        conv_id = str(msg.get("conversation_id") or new_id("conv"))
        conv_topic = preserve_zwnj(
            str(msg.get("conversation_topic") or normalize_conversation_topic(subject))
        )
        now_utc = self.clock.now_utc()
        parent_idx = msg.get("parent_conversation_index") or msg.get("conversation_index")
        conv_index = build_child_conversation_index(parent_idx, now_utc).hex()
        sender_name = preserve_zwnj(
            str(
                msg.get("sender_name")
                or msg.get("display_name")
                or self.config.virtual_identity.display_name
                or "Jarvis"
            )
        )
        sender_address = str(
            msg.get("sender_address")
            or msg.get("sender_email")
            or self.config.virtual_identity.email
            or "jarvis@ai.invalid"
        ).strip()
        inet_msg_id = str(msg.get("internet_message_id") or f"<jarvis-{entry_id}@ai.invalid>")
        in_reply_to = str(msg.get("in_reply_to") or "").strip()
        references = str(msg.get("references") or "").strip()
        received_at = str(msg.get("received_at_utc") or self.clock.iso_utc())

        is_local = delivery_target == "local_pst"
        folder_name = "Jarvis Inbox" if is_local else "Inbox"
        store_name = "Jarvis Local (Simulated)" if is_local else "Main Mailbox (Simulated)"
        delivery_format = "ipm_note_msg" if use_msg_format else "post_item_fallback"
        message_class = "IPM.Note" if use_msg_format else "IPM.Post.Jarvis"

        record = {
            "id": entry_id,
            "entry_id": entry_id,
            "message_id": entry_id,
            "internet_message_id": inet_msg_id,
            "in_reply_to": in_reply_to,
            "references": references,
            "conversation_id": conv_id,
            "conversation_topic": conv_topic,
            "conversation_index": conv_index,
            "folder": folder_name,
            "folder_name": folder_name,
            "store_name": store_name,
            "delivery_target": delivery_target,
            "delivery_format": delivery_format,
            "item_type": "MailItem" if use_msg_format else "PostItem",
            "message_class": message_class,
            "sender": sender_address,
            "sender_name": sender_name,
            "sender_address": sender_address,
            "subject": subject,
            "body_text": body_text,
            "body_html": str(msg.get("body_html") or ""),
            "received_at_utc": received_at,
            "unread": bool(msg.get("unread", True)),
            "is_local_pst": is_local,
            "synced_to_exchange": not is_local,
            "synced_to_exchange_possible": not is_local,
            "sent": False,
            "is_jarvis_assistant": True,
            "delivered_at_utc": self.clock.iso_utc(),
        }
        if is_local:
            self._local_assistant_messages.append(record)
        else:
            self._messages.append(record)
        return copy.deepcopy(record)

    def create_draft(self, to: list[str], subject: str, body: str) -> dict[str, Any]:
        self._require_connected()
        stripped, real_recipients = partition_draft_recipients(
            to, self.config, self._identity_registry
        )
        if not real_recipients:
            raise JarvisError(
                component="simulation.outlook",
                code=POLICY_DENIED,
                technical_message="Refused draft with only virtual Jarvis recipients.",
                user_message="Virtual Jarvis addresses cannot be drafted for SMTP send.",
            )
        draft = {
            "draft_id": new_id("sim_draft"),
            "to": real_recipients,
            "stripped_virtual_recipients": stripped,
            "subject": preserve_zwnj(subject),
            "body": preserve_zwnj(body),
            "saved_as_draft": True,
            "sent": False,
            "created_at_utc": self.clock.iso_utc(),
        }
        self._drafts.append(draft)
        return copy.deepcopy(draft)

    def capture_selected_message(self) -> dict[str, Any] | None:
        self._require_connected()
        if not self._selected_message_id:
            return None
        return self.get_message(self._selected_message_id)

    def inject_message(self, email: dict[str, Any]) -> dict[str, Any]:
        self._require_connected()
        msg_id = str(email.get("message_id") or email.get("id") or new_id("sim_msg"))
        record = copy.deepcopy(email)
        record.setdefault("id", msg_id)
        record.setdefault("message_id", msg_id)
        record.setdefault("conversation_id", new_id("conv"))
        record.setdefault("folder", "Inbox")
        record.setdefault("received_at_utc", self.clock.iso_utc())
        record.setdefault("unread", True)
        if "body_text" in record:
            record["body_text"] = preserve_zwnj(str(record["body_text"]))
        if "subject" in record:
            record["subject"] = preserve_zwnj(str(record["subject"]))
        self._messages.append(record)
        self._selected_message_id = msg_id
        return copy.deepcopy(record)

    def reschedule_meeting(
        self, meeting_id: str, new_start_utc: str, new_end_utc: str | None = None
    ) -> dict[str, Any]:
        for mtg in self._meetings:
            if str(mtg.get("id")) == meeting_id:
                mtg["start_utc"] = _parse_utc(new_start_utc).isoformat()
                if new_end_utc is not None:
                    mtg["end_utc"] = _parse_utc(new_end_utc).isoformat()
                return copy.deepcopy(mtg)
        raise KeyError(f"Unknown simulated meeting_id: {meeting_id}")

    def cancel_meeting(self, meeting_id: str) -> dict[str, Any]:
        for mtg in self._meetings:
            if str(mtg.get("id")) == meeting_id:
                mtg["cancelled"] = True
                return copy.deepcopy(mtg)
        raise KeyError(f"Unknown simulated meeting_id: {meeting_id}")


class SimulatedJiraAdapter:
    """In-memory Jira simulator supporting live status transitions and staleness flags."""

    def __init__(
        self,
        issues: list[dict[str, Any]],
        sprints: list[dict[str, Any]],
        clock: Clock,
        config: AppConfig | None = None,
    ) -> None:
        self.config = config or AppConfig(mode="simulation")
        self.clock = clock
        self._issues: dict[str, dict[str, Any]] = {
            str(item["key"]): copy.deepcopy(item) for item in issues
        }
        self._sprints: list[dict[str, Any]] = [copy.deepcopy(s) for s in sprints]

    def status(self) -> AdapterStatus:
        return AdapterStatus(
            name="jira",
            state="simulated",
            message="Simulated Jira adapter active with synthetic issues & links.",
            details={
                "issue_count": len(self._issues),
                "sprint_count": len(self._sprints),
                "read_only": self.config.jira.read_only,
            },
            checked_at_utc=self.clock.iso_utc(),
        )

    def _stamp(self, issue: dict[str, Any]) -> dict[str, Any]:
        copied = copy.deepcopy(issue)
        copied["fetched_at_utc"] = copied.get("fetched_at_utc") or self.clock.iso_utc()
        copied.setdefault("fresh", True)
        copied.setdefault("source", "jira_simulated")
        return copied

    def get_issue(self, issue_key: str) -> dict[str, Any] | None:
        issue = self._issues.get(issue_key)
        return self._stamp(issue) if issue is not None else None

    def search_jql(self, jql: str, max_results: int = 50) -> list[dict[str, Any]]:
        query = (jql or "").strip().lower()
        results: list[dict[str, Any]] = []
        for issue in self._issues.values():
            if not query:
                results.append(self._stamp(issue))
                continue
            haystack = " ".join(
                str(issue.get(k) or "") for k in ("key", "summary", "status", "team", "sprint", "basket")
            ).lower()
            matched = False
            if "project" in query and "=" in query:
                proj = query.split("=", 1)[1].strip().strip("'\"")
                matched = issue["key"].lower().startswith(proj + "-")
            elif "status" in query and "=" in query:
                st = query.split("=", 1)[1].strip().strip("'\"")
                matched = str(issue.get("status") or "").lower() == st
            elif "sprint" in query and "=" in query:
                sp = query.split("=", 1)[1].strip().strip("'\"")
                matched = str(issue.get("sprint") or "").lower() == sp
            else:
                matched = query in haystack
            if matched:
                results.append(self._stamp(issue))
        return results[: max(0, int(max_results))]

    def get_dependencies(self, issue_key: str) -> dict[str, list[dict[str, Any]]]:
        issue = self._issues.get(issue_key)
        if issue is None:
            return {"predecessors": [], "successors": []}
        predecessors = [
            self._stamp(self._issues[k])
            for k in (issue.get("predecessors") or [])
            if k in self._issues
        ]
        successors = [
            self._stamp(self._issues[k])
            for k in (issue.get("successors") or [])
            if k in self._issues
        ]
        return {"predecessors": predecessors, "successors": successors}

    def get_sprint_info(self, board_id: str | None = None) -> dict[str, Any]:
        if not self._sprints:
            return {"sprints": [], "fetched_at_utc": self.clock.iso_utc(), "fresh": True}
        active = next(
            (s for s in self._sprints if str(s.get("state", "")).lower() == "active"),
            self._sprints[0],
        )
        result = copy.deepcopy(active)
        result["board_id"] = board_id
        result["sprints"] = copy.deepcopy(self._sprints)
        result["fetched_at_utc"] = self.clock.iso_utc()
        result["fresh"] = True
        return result

    def set_issue_status(self, issue_key: str, status: str) -> dict[str, Any]:
        if issue_key not in self._issues:
            raise KeyError(f"Unknown simulated Jira issue: {issue_key}")
        self._issues[issue_key]["status"] = status
        self._issues[issue_key]["fetched_at_utc"] = self.clock.iso_utc()
        self._issues[issue_key]["fresh"] = True
        return self._stamp(self._issues[issue_key])

    def set_issue_fresh(self, issue_key: str, fresh: bool) -> dict[str, Any]:
        if issue_key not in self._issues:
            raise KeyError(f"Unknown simulated Jira issue: {issue_key}")
        self._issues[issue_key]["fresh"] = bool(fresh)
        return self._stamp(self._issues[issue_key])

    def close_predecessors(self, issue_key: str, closed_status: str = "Done") -> list[dict[str, Any]]:
        if issue_key not in self._issues:
            raise KeyError(f"Unknown simulated Jira issue: {issue_key}")
        closed: list[dict[str, Any]] = []
        for pred_key in self._issues[issue_key].get("predecessors") or []:
            if pred_key in self._issues:
                closed.append(self.set_issue_status(pred_key, closed_status))
        return closed

    def modify_issue(self, issue_key: str, fields: dict[str, Any]) -> dict[str, Any]:
        raise JarvisError(
            component="simulation.jira",
            code=POLICY_DENIED,
            technical_message="Simulated Jira adapter enforces read-only mode.",
            user_message="Jira modifications are blocked while read-only mode is active.",
        )

    def create_issue(self, fields: dict[str, Any]) -> dict[str, Any]:
        raise JarvisError(
            component="simulation.jira",
            code=POLICY_DENIED,
            technical_message="Simulated Jira adapter enforces read-only mode.",
            user_message="Jira issue creation is blocked while read-only mode is active.",
        )


class SimulatedSqlServerAdapter:
    """In-memory SQL Server simulator enforcing identical registered-query guardrails."""

    def __init__(
        self,
        datasets: dict[str, list[dict[str, Any]]],
        clock: Clock,
        config: AppConfig | None = None,
    ) -> None:
        self.config = config or AppConfig(mode="simulation")
        self.clock = clock
        self._datasets: dict[str, list[dict[str, Any]]] = copy.deepcopy(datasets)

    def status(self) -> AdapterStatus:
        return AdapterStatus(
            name="sqlserver",
            state="simulated",
            message="Simulated SQL Server adapter active with 7 approved views.",
            details={"approved_views": self.list_approved_views()},
            checked_at_utc=self.clock.iso_utc(),
        )

    def list_approved_views(self) -> list[str]:
        return list(self.config.sql_server.approved_views)

    def execute_registered_query(
        self, query_name: str, params: dict[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        spec, ordered_params = validate_registered_query(
            query_name, params, self.config.sql_server.approved_views
        )
        rows = self._datasets.get(spec.view) or []
        param_map = dict(zip(spec.allowed_params, ordered_params))
        max_rows = max(1, int(self.config.sql_server.max_rows))
        matched: list[dict[str, Any]] = []
        for row in rows:
            ok = True
            for param_name, expected in param_map.items():
                col = spec.filter_columns[param_name]
                if str(row.get(col, "")) != str(expected):
                    ok = False
                    break
            if ok:
                matched.append(copy.deepcopy(row))
                if len(matched) >= max_rows:
                    break
        return matched


class SimulatedPIPlannerAdapter:
    """Synthetic PI Planner adapter strictly for simulation mode."""

    def __init__(
        self,
        clock: Clock,
        teams: list[dict[str, Any]] | None = None,
        capacity: dict[str, Any] | None = None,
        dependencies: dict[str, list[dict[str, Any]]] | None = None,
    ) -> None:
        self.clock = clock
        self._teams = copy.deepcopy(
            teams
            or [
                {"id": "team_fwk", "name": "Framework", "capacity_hours": 160},
                {"id": "team_plt", "name": "Platform", "capacity_hours": 120},
            ]
        )
        self._capacity = copy.deepcopy(
            capacity
            or {
                "pi_name": "PI-2026-Q4",
                "teams": {
                    "Framework": {"available": 160, "committed": 189, "capacity_pct": 118.1},
                    "Platform": {"available": 120, "committed": 102, "capacity_pct": 85.0},
                },
            }
        )
        self._dependencies = copy.deepcopy(
            dependencies
            or {
                "DEV-1004": [
                    {"key": "DEV-1001", "relation": "depends_on", "team": "Platform"},
                    {"key": "DEV-1002", "relation": "depends_on", "team": "Security"},
                ]
            }
        )

    def status(self) -> AdapterStatus:
        return AdapterStatus(
            name="pi_planner",
            state="simulated",
            message="Simulated PI Planner adapter active (simulation mode only).",
            details={"team_count": len(self._teams)},
            checked_at_utc=self.clock.iso_utc(),
        )

    def list_teams(self) -> list[dict[str, Any]]:
        return copy.deepcopy(self._teams)

    def get_pi_capacity(self, pi_name: str | None = None) -> dict[str, Any]:
        result = copy.deepcopy(self._capacity)
        if pi_name:
            result["pi_name"] = pi_name
        result["fetched_at_utc"] = self.clock.iso_utc()
        result["fresh"] = True
        return result

    def get_story_dependencies(self, story_key: str) -> list[dict[str, Any]]:
        return copy.deepcopy(self._dependencies.get(story_key, []))
