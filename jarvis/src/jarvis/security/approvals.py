from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import APPROVAL_VOIDED, JarvisError
from jarvis.core.text_utils import new_id
from jarvis.storage.database import JarvisDatabase


def _canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
        default=str,
    )


def _parse_utc(iso_text: str) -> datetime:
    dt = datetime.fromisoformat(iso_text)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def compute_payload_hash(
    action_type: str, target_id: str, payload: dict[str, Any]
) -> str:
    """Return deterministic SHA-256 hex digest bound to action, target, and payload."""
    canonical = _canonical_json(
        {
            "action_type": action_type,
            "target_id": target_id,
            "payload": payload,
        }
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass
class ApprovalRecord:
    id: str
    action_type: str
    target_id: str
    payload: dict[str, Any]
    payload_hash: str
    evidence: dict[str, Any] | None
    status: str
    expires_at_utc: str
    reviewer: str | None
    decision_reason: str | None
    superseded_by: str | None
    created_at: str
    updated_at: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "action_type": self.action_type,
            "target_id": self.target_id,
            "payload": self.payload,
            "payload_hash": self.payload_hash,
            "evidence": self.evidence,
            "status": self.status,
            "expires_at_utc": self.expires_at_utc,
            "reviewer": self.reviewer,
            "decision_reason": self.decision_reason,
            "superseded_by": self.superseded_by,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


def _row_to_record(row: sqlite3.Row) -> ApprovalRecord:
    payload = json.loads(row["payload_json"])
    evidence = (
        json.loads(row["evidence_json"]) if row["evidence_json"] is not None else None
    )
    return ApprovalRecord(
        id=str(row["id"]),
        action_type=str(row["action_type"]),
        target_id=str(row["target_id"]),
        payload=payload,
        payload_hash=str(row["payload_hash"]),
        evidence=evidence,
        status=str(row["status"]),
        expires_at_utc=str(row["expires_at_utc"]),
        reviewer=str(row["reviewer"]) if row["reviewer"] is not None else None,
        decision_reason=(
            str(row["decision_reason"])
            if row["decision_reason"] is not None
            else None
        ),
        superseded_by=(
            str(row["superseded_by"]) if row["superseded_by"] is not None else None
        ),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


class ApprovalManager:
    """Manages cryptographically bound, expiring user approvals stored in SQLite."""

    def __init__(self, db: JarvisDatabase, clock: Clock) -> None:
        self.db = db
        self.clock = clock

    def _is_expired(self, expires_at_utc: str) -> bool:
        return _parse_utc(expires_at_utc) <= self.clock.now_utc()

    def create_approval(
        self,
        action_type: str,
        target_id: str,
        payload: dict[str, Any],
        evidence: dict[str, Any] | None = None,
        ttl_minutes: int = 60,
    ) -> ApprovalRecord:
        if ttl_minutes <= 0:
            raise ValueError("ttl_minutes must be positive")
        approval_id = new_id("apr")
        payload_hash = compute_payload_hash(action_type, target_id, payload)
        payload_json = _canonical_json(payload)
        evidence_json = _canonical_json(evidence) if evidence is not None else None
        now = self.clock.now_utc()
        now_iso = now.isoformat()
        expires_iso = (now + timedelta(minutes=ttl_minutes)).isoformat()

        with self.db.transaction() as conn:
            conn.execute(
                """
                INSERT INTO approvals (
                    id, action_type, target_id, payload_json, payload_hash,
                    evidence_json, status, expires_at_utc, reviewer,
                    decision_reason, superseded_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    approval_id,
                    action_type,
                    target_id,
                    payload_json,
                    payload_hash,
                    evidence_json,
                    "pending",
                    expires_iso,
                    None,
                    None,
                    None,
                    now_iso,
                    now_iso,
                ),
            )
            row = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
        assert row is not None
        return _row_to_record(row)

    def get_approval(self, approval_id: str) -> ApprovalRecord | None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
        if row is None:
            return None
        return _row_to_record(row)

    def list_approvals(self, status: str | None = None) -> list[ApprovalRecord]:
        with self.db.transaction() as conn:
            if status is None:
                rows = conn.execute(
                    "SELECT * FROM approvals ORDER BY created_at DESC, id DESC"
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM approvals
                    WHERE status = ?
                    ORDER BY created_at DESC, id DESC
                    """,
                    (status,),
                ).fetchall()
        return [_row_to_record(row) for row in rows]

    def approve(
        self, approval_id: str, reviewer: str = "user", reason: str = ""
    ) -> ApprovalRecord:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
            if row is None:
                raise JarvisError(
                    component="security.approvals",
                    code=APPROVAL_VOIDED,
                    technical_message=f"Approval '{approval_id}' does not exist.",
                    user_message="The requested approval record could not be found.",
                    likely_causes=["The approval ID is invalid or was removed."],
                    suggested_actions=["Review pending approvals and request a fresh approval."],
                )
            status = str(row["status"])
            if status != "pending":
                raise JarvisError(
                    component="security.approvals",
                    code=APPROVAL_VOIDED,
                    technical_message=(
                        f"Approval '{approval_id}' is in status '{status}' and cannot be approved."
                    ),
                    user_message="This approval is no longer pending and cannot be approved.",
                    likely_causes=[f"Approval was already marked '{status}'."],
                    suggested_actions=["Create a new approval request if this action is still needed."],
                )
            if self._is_expired(str(row["expires_at_utc"])):
                raise JarvisError(
                    component="security.approvals",
                    code=APPROVAL_VOIDED,
                    technical_message=f"Approval '{approval_id}' has expired.",
                    user_message="This approval request has expired.",
                    likely_causes=["The approval time-to-live elapsed before review."],
                    suggested_actions=["Request a fresh approval and review it before expiry."],
                )
            now_iso = self.clock.iso_utc()
            conn.execute(
                """
                UPDATE approvals
                SET status = ?, reviewer = ?, decision_reason = ?, updated_at = ?
                WHERE id = ?
                """,
                ("approved", reviewer, reason, now_iso, approval_id),
            )
            updated = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
        assert updated is not None
        return _row_to_record(updated)

    def reject(
        self, approval_id: str, reviewer: str = "user", reason: str = ""
    ) -> ApprovalRecord:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
            if row is None:
                raise JarvisError(
                    component="security.approvals",
                    code=APPROVAL_VOIDED,
                    technical_message=f"Approval '{approval_id}' does not exist.",
                    user_message="The requested approval record could not be found.",
                    likely_causes=["The approval ID is invalid or was removed."],
                    suggested_actions=["Refresh the Approval Center list."],
                )
            status = str(row["status"])
            if status not in ("pending", "approved"):
                raise JarvisError(
                    component="security.approvals",
                    code=APPROVAL_VOIDED,
                    technical_message=(
                        f"Approval '{approval_id}' is in status '{status}' and cannot be rejected."
                    ),
                    user_message="This approval has already been finalized.",
                    likely_causes=[f"Approval was already marked '{status}'."],
                    suggested_actions=["No further action is required."],
                )
            now_iso = self.clock.iso_utc()
            conn.execute(
                """
                UPDATE approvals
                SET status = ?, reviewer = ?, decision_reason = ?, updated_at = ?
                WHERE id = ?
                """,
                ("rejected", reviewer, reason, now_iso, approval_id),
            )
            updated = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
        assert updated is not None
        return _row_to_record(updated)

    def edit_and_void(
        self,
        approval_id: str,
        new_payload: dict[str, Any],
        new_target_id: str | None = None,
        ttl_minutes: int = 60,
    ) -> ApprovalRecord:
        """Void an existing approval (even if approved) and create a new pending one."""
        if ttl_minutes <= 0:
            raise ValueError("ttl_minutes must be positive")
        with self.db.transaction() as conn:
            old_row = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
            if old_row is None:
                raise JarvisError(
                    component="security.approvals",
                    code=APPROVAL_VOIDED,
                    technical_message=f"Approval '{approval_id}' does not exist.",
                    user_message="The approval to edit could not be found.",
                    likely_causes=["The approval ID is invalid or was removed."],
                    suggested_actions=["Create a new approval request instead."],
                )
            old_status = str(old_row["status"])
            if old_status not in ("pending", "approved"):
                raise JarvisError(
                    component="security.approvals",
                    code=APPROVAL_VOIDED,
                    technical_message=(
                        f"Approval '{approval_id}' is '{old_status}' and cannot be edited."
                    ),
                    user_message="This approval is already voided or rejected.",
                    likely_causes=[f"Approval was already marked '{old_status}'."],
                    suggested_actions=["Create a new approval request if needed."],
                )

            action_type = str(old_row["action_type"])
            target_id = str(old_row["target_id"]) if new_target_id is None else new_target_id
            new_apr_id = new_id("apr")
            payload_hash = compute_payload_hash(action_type, target_id, new_payload)
            payload_json = _canonical_json(new_payload)
            evidence_json = old_row["evidence_json"]
            now = self.clock.now_utc()
            now_iso = now.isoformat()
            expires_iso = (now + timedelta(minutes=ttl_minutes)).isoformat()

            conn.execute(
                """
                UPDATE approvals
                SET status = ?, superseded_by = ?, updated_at = ?
                WHERE id = ?
                """,
                ("voided", new_apr_id, now_iso, approval_id),
            )
            conn.execute(
                """
                INSERT INTO approvals (
                    id, action_type, target_id, payload_json, payload_hash,
                    evidence_json, status, expires_at_utc, reviewer,
                    decision_reason, superseded_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    new_apr_id,
                    action_type,
                    target_id,
                    payload_json,
                    payload_hash,
                    evidence_json,
                    "pending",
                    expires_iso,
                    None,
                    None,
                    None,
                    now_iso,
                    now_iso,
                ),
            )
            new_row = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (new_apr_id,),
            ).fetchone()
        assert new_row is not None
        return _row_to_record(new_row)

    def consumed_by_operation(
        self,
        approval_id: str,
        conn: sqlite3.Connection | None = None,
    ) -> str | None:
        """Return the operation_id that already committed with this approval, or None.

        Returns empty string if a committed audit_log entry references the approval
        without a parseable operation_id (fail closed).
        """
        if not approval_id:
            return None
        query = """
            SELECT detail_json
            FROM audit_log
            WHERE decision = 'committed' AND approval_id = ?
            ORDER BY rowid ASC
            LIMIT 1
        """
        if conn is not None:
            row = conn.execute(query, (approval_id,)).fetchone()
        else:
            with self.db.transaction() as tx_conn:
                row = tx_conn.execute(query, (approval_id,)).fetchone()
        if row is None:
            return None
        raw_detail = row["detail_json"]
        if not raw_detail:
            return ""
        try:
            detail = json.loads(raw_detail)
        except (TypeError, ValueError):
            return ""
        if not isinstance(detail, dict):
            return ""
        op_id = detail.get("operation_id")
        return str(op_id) if op_id is not None and str(op_id) else ""

    def validate_approval(
        self,
        approval_id: str,
        action_type: str,
        target_id: str,
        payload: dict[str, Any],
        operation_id: str | None = None,
    ) -> tuple[bool, str]:
        """Validate exact approval binding (exists, approved, non-expired, hash match, single-use)."""
        if not approval_id:
            return (False, "Missing approval ID")
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM approvals WHERE id = ?",
                (approval_id,),
            ).fetchone()
            if row is None:
                return (False, "Approval not found")
            record = _row_to_record(row)
            if record.status != "approved":
                return (False, f"Approval status is '{record.status}', not 'approved'")
            if self._is_expired(record.expires_at_utc):
                return (False, "Approval has expired")
            if record.action_type != action_type:
                return (False, "Approval action_type does not match")
            if record.target_id != target_id:
                return (False, "Approval target_id does not match")
            expected_hash = compute_payload_hash(action_type, target_id, payload)
            if not hmac.compare_digest(record.payload_hash, expected_hash):
                return (False, "Approval payload hash mismatch")
            consumed_by = self.consumed_by_operation(approval_id, conn=conn)
            if consumed_by is not None and (
                operation_id is None or consumed_by != operation_id
            ):
                if consumed_by:
                    return (
                        False,
                        f"Approval was already consumed by operation '{consumed_by}'",
                    )
                return (False, "Approval was already consumed by another operation")
        return (True, "valid")
