from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
import json
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig
from jarvis.core.errors import (
    APPROVAL_REQUIRED,
    APPROVAL_VOIDED,
    JarvisError,
    PERSISTENCE_FAILED,
    POLICY_DENIED,
)
from jarvis.core.text_utils import new_id
from jarvis.security.approvals import ApprovalManager
from jarvis.security.autonomy import classify_action_policy
from jarvis.security.redaction import Redactor
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.ledger import ActionLedger


@dataclass
class ActionRequest:
    operation_id: str
    request_id: str
    action_type: str
    target_id: str
    payload: dict[str, Any]
    conversation_id: str | None = None
    objective_id: str | None = None
    expected_revision: int | None = None
    actor_identity: str = "jarvis@ai.invalid"
    source_trust: str = "trusted_user"
    approval_id: str | None = None
    evidence: dict[str, Any] | None = None


@dataclass
class PolicyDecision:
    allowed: bool
    requires_approval: bool
    denied_reason: str | None
    error_code: str | None
    approval_id: str | None = None


@dataclass
class ActionOutcome:
    status: str
    operation_id: str
    result: Any = None
    replayed: bool = False
    approval_id: str | None = None
    error: JarvisError | None = None


class PolicyGateway:
    """Enforces autonomy, trust boundaries, bound approvals, and audit logging outside the LLM."""

    def __init__(
        self,
        config: AppConfig,
        db: JarvisDatabase,
        ledger: ActionLedger,
        approvals: ApprovalManager,
        clock: Clock,
        redactor: Redactor | None = None,
    ) -> None:
        self.config = config
        self.db = db
        self.ledger = ledger
        self.approvals = approvals
        self.clock = clock
        self.redactor = redactor or Redactor()

    def _write_audit(
        self,
        req: ActionRequest,
        decision: str,
        approval_id: str | None = None,
        detail: dict[str, Any] | None = None,
        conn: sqlite3.Connection | None = None,
    ) -> None:
        safe_detail = self.redactor.redact_dict(detail or {})
        detail_json = json.dumps(
            safe_detail,
            sort_keys=True,
            ensure_ascii=False,
            separators=(",", ":"),
            default=str,
        )
        params = (
            new_id("aud"),
            req.request_id,
            req.actor_identity,
            req.action_type,
            req.target_id,
            decision,
            int(self.config.security.autonomy_level),
            approval_id,
            detail_json,
            self.clock.iso_utc(),
        )
        sql = """
            INSERT INTO audit_log (
                id, correlation_id, actor, action_type, target_id,
                decision, autonomy_level, approval_id, detail_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """
        if conn is not None:
            conn.execute(sql, params)
            return
        with self.db.transaction() as tx_conn:
            tx_conn.execute(sql, params)

    def _evaluate_locked(
        self, req: ActionRequest, conn: sqlite3.Connection
    ) -> PolicyDecision:
        if req.source_trust != "trusted_user":
            return PolicyDecision(
                allowed=False,
                requires_approval=False,
                denied_reason="Actions proposed from untrusted content are forbidden",
                error_code=POLICY_DENIED,
                approval_id=None,
            )

        policy_mode, reason = classify_action_policy(
            req.action_type, self.config.security.autonomy_level
        )
        if policy_mode == "deny":
            return PolicyDecision(
                allowed=False,
                requires_approval=False,
                denied_reason=reason,
                error_code=POLICY_DENIED,
                approval_id=None,
            )

        if policy_mode == "require_approval":
            if req.approval_id:
                consumed_by = self.approvals.consumed_by_operation(
                    req.approval_id, conn=conn
                )
                if consumed_by is not None and consumed_by != req.operation_id:
                    consumed_msg = (
                        f"Approval '{req.approval_id}' was already consumed by "
                        f"operation '{consumed_by}'"
                        if consumed_by
                        else f"Approval '{req.approval_id}' was already consumed by another operation"
                    )
                    return PolicyDecision(
                        allowed=False,
                        requires_approval=False,
                        denied_reason=consumed_msg,
                        error_code=APPROVAL_VOIDED,
                        approval_id=req.approval_id,
                    )
                valid, val_reason = self.approvals.validate_approval(
                    req.approval_id,
                    req.action_type,
                    req.target_id,
                    req.payload,
                    operation_id=req.operation_id,
                )
                if valid:
                    return PolicyDecision(
                        allowed=True,
                        requires_approval=False,
                        denied_reason=None,
                        error_code=None,
                        approval_id=req.approval_id,
                    )
                return PolicyDecision(
                    allowed=False,
                    requires_approval=True,
                    denied_reason=val_reason,
                    error_code=APPROVAL_REQUIRED,
                    approval_id=req.approval_id,
                )
            return PolicyDecision(
                allowed=False,
                requires_approval=True,
                denied_reason=reason,
                error_code=APPROVAL_REQUIRED,
                approval_id=None,
            )

        if policy_mode == "allow":
            return PolicyDecision(
                allowed=True,
                requires_approval=False,
                denied_reason=None,
                error_code=None,
                approval_id=req.approval_id,
            )

        return PolicyDecision(
            allowed=False,
            requires_approval=False,
            denied_reason=f"Unhandled policy mode: {policy_mode}",
            error_code=POLICY_DENIED,
            approval_id=None,
        )

    def evaluate(self, req: ActionRequest) -> PolicyDecision:
        """Evaluate an action request strictly outside the LLM."""
        with self.db.transaction() as conn:
            return self._evaluate_locked(req, conn)

    def execute(
        self,
        req: ActionRequest,
        executor_fn: Callable[[sqlite3.Connection], Any],
        revision_check_fn: Callable[[sqlite3.Connection], int | None] | None = None,
    ) -> ActionOutcome:
        """Evaluate policy, write audit trail, manage approvals, and commit via ActionLedger."""
        decision: PolicyDecision | None = None
        try:
            with self.db.transaction() as conn:
                decision = self._evaluate_locked(req, conn)

                if decision.requires_approval:
                    rec = self.approvals.create_approval(
                        action_type=req.action_type,
                        target_id=req.target_id,
                        payload=req.payload,
                        evidence=req.evidence,
                        ttl_minutes=self.config.security.approval_ttl_minutes,
                    )
                    self._write_audit(
                        req,
                        decision="awaiting_approval",
                        approval_id=rec.id,
                        detail={
                            "operation_id": req.operation_id,
                            "source_trust": req.source_trust,
                            "reason": decision.denied_reason,
                            "prior_approval_id": req.approval_id,
                        },
                        conn=conn,
                    )
                    return ActionOutcome(
                        status="awaiting_approval",
                        operation_id=req.operation_id,
                        approval_id=rec.id,
                    )

                if not decision.allowed:
                    reason = decision.denied_reason or "Action denied by security policy"
                    err = JarvisError(
                        component="security.policy_gateway",
                        code=decision.error_code or POLICY_DENIED,
                        technical_message=reason,
                        user_message="This action was blocked by security policy.",
                        likely_causes=[reason],
                        suggested_actions=[
                            "Verify the action source, autonomy level, and required permissions."
                        ],
                    )
                    self._write_audit(
                        req,
                        decision="denied",
                        approval_id=req.approval_id,
                        detail={
                            "operation_id": req.operation_id,
                            "source_trust": req.source_trust,
                            "error_code": err.code,
                            "reason": reason,
                        },
                        conn=conn,
                    )
                    return ActionOutcome(
                        status="denied",
                        operation_id=req.operation_id,
                        approval_id=req.approval_id,
                        error=err,
                    )

                self._write_audit(
                    req,
                    decision="allowed",
                    approval_id=decision.approval_id,
                    detail={
                        "operation_id": req.operation_id,
                        "source_trust": req.source_trust,
                    },
                    conn=conn,
                )
                outcome = self.ledger.commit_operation(
                    operation_id=req.operation_id,
                    request_id=req.request_id,
                    action_type=req.action_type,
                    target_id=req.target_id,
                    payload=req.payload,
                    commit_fn=executor_fn,
                    expected_revision=req.expected_revision,
                    revision_check_fn=revision_check_fn,
                )
                self._write_audit(
                    req,
                    decision="committed",
                    approval_id=decision.approval_id,
                    detail={
                        "operation_id": req.operation_id,
                        "replayed": outcome.replayed,
                    },
                    conn=conn,
                )
                return ActionOutcome(
                    status="replayed" if outcome.replayed else "committed",
                    operation_id=req.operation_id,
                    result=outcome.outcome,
                    replayed=outcome.replayed,
                    approval_id=decision.approval_id,
                )
        except Exception as exc:
            err = (
                exc
                if isinstance(exc, JarvisError)
                else JarvisError(
                    component="security.policy_gateway",
                    code=PERSISTENCE_FAILED,
                    technical_message=self.redactor.redact_text(str(exc)),
                    user_message="The action failed while committing to local storage.",
                    likely_causes=["An unexpected error occurred during execution."],
                    suggested_actions=["Inspect audit and activity logs before retrying."],
                )
            )
            audit_approval_id = (
                decision.approval_id if decision is not None else req.approval_id
            )
            self._write_audit(
                req,
                decision="failed",
                approval_id=audit_approval_id,
                detail={
                    "operation_id": req.operation_id,
                    "error_code": err.code,
                    "reason": self.redactor.redact_text(err.technical_message),
                },
            )
            return ActionOutcome(
                status="failed",
                operation_id=req.operation_id,
                approval_id=audit_approval_id,
                error=err,
            )
