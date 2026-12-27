from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass, field
import json
import re
import threading
from typing import Any

from jarvis.core.errors import AI_RESPONSE_INVALID

RESULT_KINDS: frozenset[str] = frozenset(
    {"answer", "clarification", "proposed_action", "failure"}
)

REQUEST_CANCELLED = "REQUEST_CANCELLED"
HERMES_TIMEOUT = "HERMES_TIMEOUT"
MODEL_REPORTED_FAILURE = "MODEL_REPORTED_FAILURE"

_FENCED_JSON_RE = re.compile(
    r"^\s*```(?:json)?\s*\r?\n(.*?)\r?\n```\s*$",
    re.DOTALL | re.IGNORECASE,
)


@dataclass
class ProposedAction:
    action_type: str
    target_id: str
    payload: dict[str, Any]
    rationale: str = ""
    requires_confirmation: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class TokenUsage:
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0

    def to_dict(self) -> dict[str, int]:
        return asdict(self)


@dataclass
class CoordinatorRequest:
    request_id: str
    conversation_id: str
    user_instruction: str
    source_data: dict[str, Any] = field(default_factory=dict)
    timezone: str = "Asia/Tehran"
    allowed_actions: tuple[str, ...] = ()
    objective_id: str | None = None
    record_revision: int | None = None
    role: str = "coordinator"
    memory_context: list[dict[str, Any]] = field(default_factory=list)
    conversation_history: list[dict[str, Any]] = field(default_factory=list)
    stream_callback: Callable[[str], None] | None = None
    cancel_event: threading.Event | None = None
    max_steps: int = 4
    token_budget: int = 4000
    timeout_seconds: float = 30.0
    model_tier: str = "auto"


@dataclass
class CoordinatorResult:
    kind: str
    request_id: str
    answer_text: str = ""
    clarification_question: str | None = None
    proposed_actions: list[ProposedAction] = field(default_factory=list)
    failure_code: str | None = None
    failure_message: str | None = None
    model_used: str = ""
    coordinator_backend: str = ""
    usage: TokenUsage = field(default_factory=TokenUsage)
    provisional_streamed: bool = False
    latency_ms: float = 0.0
    phase_timings_ms: dict[str, float] = field(default_factory=dict)
    infra_failure: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "request_id": self.request_id,
            "answer_text": self.answer_text,
            "clarification_question": self.clarification_question,
            "proposed_actions": [a.to_dict() for a in self.proposed_actions],
            "failure_code": self.failure_code,
            "failure_message": self.failure_message,
            "model_used": self.model_used,
            "coordinator_backend": self.coordinator_backend,
            "usage": self.usage.to_dict(),
            "provisional_streamed": self.provisional_streamed,
            "latency_ms": self.latency_ms,
            "phase_timings_ms": dict(self.phase_timings_ms),
            "infra_failure": self.infra_failure,
        }


def _invalid_result(
    request_id: str,
    message: str,
    *,
    model_used: str = "",
    backend: str = "",
) -> CoordinatorResult:
    return CoordinatorResult(
        kind="failure",
        request_id=request_id,
        failure_code=AI_RESPONSE_INVALID,
        failure_message=message,
        model_used=model_used,
        coordinator_backend=backend,
    )


def _extract_json_object(raw_text: str) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(raw_text, str):
        return None, "Model output was not a string."
    stripped = raw_text.strip()
    if not stripped:
        return None, "Model output was empty."

    match = _FENCED_JSON_RE.match(stripped)
    candidate = match.group(1).strip() if match else stripped
    try:
        parsed = json.loads(candidate)
    except json.JSONDecodeError as exc:
        return None, f"Model output was not valid JSON: {exc.msg}"

    if not isinstance(parsed, dict):
        return None, "Model JSON output must be an object."
    return parsed, None


def parse_and_validate_coordinator_output(
    raw_text: str,
    request_id: str,
    allowed_actions: Iterable[str],
    model_used: str = "",
    backend: str = "",
) -> CoordinatorResult:
    """Strictly parse and validate a coordinator's JSON output contract."""
    data, error = _extract_json_object(raw_text)
    if error is not None or data is None:
        return _invalid_result(
            request_id, error or "Invalid JSON output.", model_used=model_used, backend=backend
        )

    kind = data.get("kind")
    if not isinstance(kind, str) or kind not in RESULT_KINDS:
        return _invalid_result(
            request_id,
            f"Unknown or missing coordinator result kind: {kind!r}",
            model_used=model_used,
            backend=backend,
        )

    raw_answer = data.get("answer_text")
    if raw_answer is None:
        answer_text = ""
    elif isinstance(raw_answer, str):
        answer_text = raw_answer
    else:
        return _invalid_result(
            request_id,
            "Field 'answer_text' must be a string.",
            model_used=model_used,
            backend=backend,
        )

    raw_question = data.get("clarification_question")
    if raw_question is None:
        clarification_question: str | None = None
    elif isinstance(raw_question, str):
        clarification_question = raw_question.strip() or None
    else:
        return _invalid_result(
            request_id,
            "Field 'clarification_question' must be a string or null.",
            model_used=model_used,
            backend=backend,
        )

    if kind == "clarification":
        if not clarification_question:
            return _invalid_result(
                request_id,
                "Clarification result requires a non-empty 'clarification_question'.",
                model_used=model_used,
                backend=backend,
            )
        return CoordinatorResult(
            kind="clarification",
            request_id=request_id,
            answer_text=answer_text,
            clarification_question=clarification_question,
            model_used=model_used,
            coordinator_backend=backend,
        )

    if kind == "answer":
        return CoordinatorResult(
            kind="answer",
            request_id=request_id,
            answer_text=answer_text,
            clarification_question=clarification_question,
            model_used=model_used,
            coordinator_backend=backend,
        )

    if kind == "failure":
        # Never allow model-emitted JSON to spoof infrastructure error codes
        # (such as HERMES_UNAVAILABLE) and trigger router fallbacks.
        raw_code = data.get("failure_code")
        failure_message = data.get("failure_message")
        msg = (
            str(failure_message)
            if isinstance(failure_message, str)
            else answer_text or "Coordinator reported failure."
        )
        if isinstance(raw_code, str) and raw_code.strip() and raw_code.strip() != MODEL_REPORTED_FAILURE:
            msg = f"[{raw_code.strip()}] {msg}"
        return CoordinatorResult(
            kind="failure",
            request_id=request_id,
            answer_text=answer_text,
            failure_code=MODEL_REPORTED_FAILURE,
            failure_message=msg,
            model_used=model_used,
            coordinator_backend=backend,
            infra_failure=False,
        )

    # kind == "proposed_action"
    allowed_set = {str(action) for action in allowed_actions}
    raw_actions = data.get("proposed_actions")
    if not isinstance(raw_actions, list) or not raw_actions:
        return _invalid_result(
            request_id,
            "Result kind 'proposed_action' requires a non-empty 'proposed_actions' list.",
            model_used=model_used,
            backend=backend,
        )

    validated_actions: list[ProposedAction] = []
    for idx, entry in enumerate(raw_actions):
        if not isinstance(entry, dict):
            return _invalid_result(
                request_id,
                f"Proposed action at index {idx} must be an object.",
                model_used=model_used,
                backend=backend,
            )
        action_type = entry.get("action_type")
        if not isinstance(action_type, str) or not action_type.strip():
            return _invalid_result(
                request_id,
                f"Proposed action at index {idx} is missing a valid 'action_type'.",
                model_used=model_used,
                backend=backend,
            )
        if action_type not in allowed_set:
            return _invalid_result(
                request_id,
                f"Disallowed or unknown action_type: {action_type!r}.",
                model_used=model_used,
                backend=backend,
            )
        payload = entry.get("payload")
        if not isinstance(payload, dict):
            return _invalid_result(
                request_id,
                f"Proposed action {action_type!r} payload must be an object.",
                model_used=model_used,
                backend=backend,
            )
        target_id = entry.get("target_id", "")
        if not isinstance(target_id, str):
            return _invalid_result(
                request_id,
                f"Proposed action {action_type!r} target_id must be a string.",
                model_used=model_used,
                backend=backend,
            )
        rationale = entry.get("rationale", "")
        if not isinstance(rationale, str):
            return _invalid_result(
                request_id,
                f"Proposed action {action_type!r} rationale must be a string.",
                model_used=model_used,
                backend=backend,
            )
        requires_confirmation = entry.get("requires_confirmation", False)
        if not isinstance(requires_confirmation, bool):
            return _invalid_result(
                request_id,
                f"Proposed action {action_type!r} requires_confirmation must be a boolean.",
                model_used=model_used,
                backend=backend,
            )
        validated_actions.append(
            ProposedAction(
                action_type=action_type,
                target_id=target_id,
                payload=dict(payload),
                rationale=rationale,
                requires_confirmation=requires_confirmation,
            )
        )

    return CoordinatorResult(
        kind="proposed_action",
        request_id=request_id,
        answer_text=answer_text,
        clarification_question=clarification_question,
        proposed_actions=validated_actions,
        model_used=model_used,
        coordinator_backend=backend,
    )
