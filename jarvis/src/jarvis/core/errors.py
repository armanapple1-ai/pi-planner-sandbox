from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
import uuid

OUTLOOK_COM_UNAVAILABLE = "OUTLOOK_COM_UNAVAILABLE"
OUTLOOK_ADDIN_DISABLED = "OUTLOOK_ADDIN_DISABLED"
OUTLOOK_ARCHITECTURE_MISMATCH = "OUTLOOK_ARCHITECTURE_MISMATCH"
LOCAL_STORE_UNAVAILABLE = "LOCAL_STORE_UNAVAILABLE"
VIRTUAL_RECIPIENT_UNRESOLVED = "VIRTUAL_RECIPIENT_UNRESOLVED"
AI_AUTHENTICATION_FAILED = "AI_AUTHENTICATION_FAILED"
AI_MODEL_UNAVAILABLE = "AI_MODEL_UNAVAILABLE"
AI_TOOL_CALL_UNSUPPORTED = "AI_TOOL_CALL_UNSUPPORTED"
AI_RESPONSE_INVALID = "AI_RESPONSE_INVALID"
DATABASE_LOCKED = "DATABASE_LOCKED"
SCHEDULER_UNAVAILABLE = "SCHEDULER_UNAVAILABLE"
JIRA_AUTHENTICATION_FAILED = "JIRA_AUTHENTICATION_FAILED"
HERMES_UNAVAILABLE = "HERMES_UNAVAILABLE"
HERMES_ISOLATION_FAILED = "HERMES_ISOLATION_FAILED"
POLICY_DENIED = "POLICY_DENIED"
APPROVAL_REQUIRED = "APPROVAL_REQUIRED"
APPROVAL_VOIDED = "APPROVAL_VOIDED"
REVISION_CONFLICT = "REVISION_CONFLICT"
PRODUCTION_MOCK_FORBIDDEN = "PRODUCTION_MOCK_FORBIDDEN"
PERSISTENCE_FAILED = "PERSISTENCE_FAILED"
SQL_QUERY_REJECTED = "SQL_QUERY_REJECTED"


def _utc_iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class JarvisError(Exception):
    component: str
    code: str
    technical_message: str
    user_message: str
    likely_causes: list[str] = field(default_factory=list)
    suggested_actions: list[str] = field(default_factory=list)
    correlation_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    timestamp: str = field(default_factory=_utc_iso_now)

    def __post_init__(self) -> None:
        if not self.correlation_id:
            self.correlation_id = str(uuid.uuid4())
        if not self.timestamp:
            self.timestamp = _utc_iso_now()
        self.likely_causes = list(self.likely_causes)
        self.suggested_actions = list(self.suggested_actions)
        super().__init__(f"[{self.component}:{self.code}] {self.technical_message}")

    def to_dict(self) -> dict[str, Any]:
        return {
            "component": self.component,
            "code": self.code,
            "technical_message": self.technical_message,
            "user_message": self.user_message,
            "likely_causes": list(self.likely_causes),
            "suggested_actions": list(self.suggested_actions),
            "correlation_id": self.correlation_id,
            "timestamp": self.timestamp,
        }
