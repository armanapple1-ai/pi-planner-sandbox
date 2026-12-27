from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any


@dataclass
class AttachmentMeta:
    filename: str
    size_bytes: int = 0
    content_type: str = "application/octet-stream"
    local_path: str = ""
    sha256: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class CapturedEmail:
    id: str
    request_id: str
    conversation_id: str
    direction: str
    sender: str
    recipients: list[str]
    subject: str
    user_instruction: str
    quoted_content: str
    body_text: str
    body_html: str = ""
    original_timestamp: str = ""
    outlook_message_id: str = ""
    jira_keys: list[str] = field(default_factory=list)
    attachments: list[AttachmentMeta] = field(default_factory=list)
    status: str = "captured"
    created_at: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ConversationRecord:
    id: str
    subject: str
    external_conversation_id: str = ""
    virtual_identity: str = "jarvis@ai.invalid"
    status: str = "open"
    revision: int = 1
    created_at: str = ""
    updated_at: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class AssistantMessage:
    id: str
    conversation_id: str
    display_name: str
    sender_address: str
    subject: str
    body_text: str
    request_id: str = ""
    body_html: str = ""
    unread: bool = True
    provisional: bool = False
    source_message_id: str = ""
    record_links: list[dict[str, Any]] = field(default_factory=list)
    attachments: list[AttachmentMeta] = field(default_factory=list)
    created_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ReminderRecord:
    id: str
    conversation_id: str
    title: str
    body: str
    due_at_utc: str
    objective_id: str = ""
    superseded_due_at_utc: str = ""
    status: str = "scheduled"
    source_ref: str = ""
    meeting_id: str = ""
    dedup_key: str = ""
    recurrence: dict[str, Any] = field(default_factory=dict)
    revision: int = 1
    fired_at_utc: str = ""
    created_at: str = ""
    updated_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ObjectiveRecord:
    id: str
    title: str
    original_instruction: str
    conversation_id: str = ""
    desired_outcome: str = ""
    success_criteria: str = ""
    state: str = "active"
    entities: list[dict[str, Any]] = field(default_factory=list)
    source_refs: list[str] = field(default_factory=list)
    plan: list[dict[str, Any]] = field(default_factory=list)
    dependencies: list[str] = field(default_factory=list)
    deadline_utc: str = ""
    monitoring_spec: dict[str, Any] = field(default_factory=dict)
    next_evaluation_utc: str = ""
    last_evaluation_outcome: str = ""
    confidence: float = 0.0
    permissions: dict[str, Any] = field(default_factory=dict)
    budget: dict[str, Any] = field(default_factory=dict)
    retry_count: int = 0
    revision: int = 1
    created_at: str = ""
    updated_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ActivityEvent:
    id: str
    component: str
    event_type: str
    summary: str
    request_id: str = ""
    duration_ms: float = 0.0
    model_used: str = ""
    tokens_in: int = 0
    tokens_out: int = 0
    status: str = "ok"
    error_code: str = ""
    detail: dict[str, Any] = field(default_factory=dict)
    created_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)
