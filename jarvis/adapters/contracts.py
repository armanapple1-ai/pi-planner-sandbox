from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime
from typing import Any, Protocol, runtime_checkable

ADAPTER_STATES: frozenset[str] = frozenset(
    {"real", "simulated", "disconnected", "unsupported", "failed"}
)


@dataclass
class AdapterStatus:
    name: str
    state: str
    message: str
    details: dict[str, Any] = field(default_factory=dict)
    checked_at_utc: str = ""

    def __post_init__(self) -> None:
        if self.state not in ADAPTER_STATES:
            raise ValueError(
                f"Invalid adapter state {self.state!r}; expected one of {sorted(ADAPTER_STATES)}"
            )
        self.details = dict(self.details)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@runtime_checkable
class OutlookAdapter(Protocol):
    def status(self) -> AdapterStatus: ...

    def list_messages(self, folder: str = "Inbox", limit: int = 50) -> list[dict[str, Any]]: ...

    def get_message(self, message_id: str) -> dict[str, Any] | None: ...

    def get_conversation(self, conversation_id: str) -> list[dict[str, Any]]: ...

    def list_calendar_events(
        self, start_utc: str | datetime, end_utc: str | datetime
    ) -> list[dict[str, Any]]: ...

    def create_local_assistant_message(self, msg: dict[str, Any]) -> dict[str, Any]: ...

    def create_draft(self, to: list[str], subject: str, body: str) -> dict[str, Any]: ...

    def capture_selected_message(self) -> dict[str, Any] | None: ...

    def reconnect(self) -> bool: ...


@runtime_checkable
class JiraAdapter(Protocol):
    def status(self) -> AdapterStatus: ...

    def get_issue(self, issue_key: str) -> dict[str, Any] | None: ...

    def search_jql(self, jql: str, max_results: int = 50) -> list[dict[str, Any]]: ...

    def get_dependencies(self, issue_key: str) -> dict[str, list[dict[str, Any]]]: ...

    def get_sprint_info(self, board_id: str | None = None) -> dict[str, Any]: ...


@runtime_checkable
class SqlServerAdapter(Protocol):
    def status(self) -> AdapterStatus: ...

    def list_approved_views(self) -> list[str]: ...

    def execute_registered_query(
        self, query_name: str, params: dict[str, Any] | None = None
    ) -> list[dict[str, Any]]: ...


@runtime_checkable
class PIPlannerAdapter(Protocol):
    def status(self) -> AdapterStatus: ...

    def list_teams(self) -> list[dict[str, Any]]: ...

    def get_pi_capacity(self, pi_name: str | None = None) -> dict[str, Any]: ...

    def get_story_dependencies(self, story_key: str) -> list[dict[str, Any]]: ...
