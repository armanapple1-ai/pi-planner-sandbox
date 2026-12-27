from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
import hashlib
import json
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import JarvisError, PERSISTENCE_FAILED, REVISION_CONFLICT
from jarvis.storage.database import JarvisDatabase


def _canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
        default=str,
    )


def _hash_payload(payload: Any) -> str:
    return hashlib.sha256(_canonical_json(payload).encode("utf-8")).hexdigest()


@dataclass
class LedgerOutcome:
    operation_id: str
    status: str
    outcome: Any
    replayed: bool = False
    error_code: str = ""


class ActionLedger:
    """Atomic, idempotent action ledger with optimistic revision checking."""

    def __init__(self, db: JarvisDatabase, clock: Clock) -> None:
        self.db = db
        self.clock = clock

    def commit_operation(
        self,
        operation_id: str,
        request_id: str,
        action_type: str,
        target_id: str | None,
        payload: Any,
        commit_fn: Callable[[sqlite3.Connection], Any],
        expected_revision: int | None = None,
        revision_check_fn: Callable[[sqlite3.Connection], int | None] | None = None,
    ) -> LedgerOutcome:
        payload_hash = _hash_payload(payload)
        with self.db.transaction() as conn:
            existing = conn.execute(
                """
                SELECT status, outcome_json, error_code, payload_hash
                FROM action_ledger
                WHERE operation_id = ?
                """,
                (operation_id,),
            ).fetchone()
            if existing is not None:
                status = str(existing["status"])
                if status == "committed":
                    existing_hash = str(existing["payload_hash"])
                    if existing_hash != payload_hash:
                        raise JarvisError(
                            component="storage.ledger",
                            code=REVISION_CONFLICT,
                            technical_message=(
                                f"Operation {operation_id} already committed with a different payload hash."
                            ),
                            user_message="This operation ID was already used for a different change.",
                            likely_causes=["An idempotency key was reused with modified parameters."],
                            suggested_actions=["Use a new operation ID for the new change."],
                        )
                    cached = (
                        json.loads(existing["outcome_json"])
                        if existing["outcome_json"] is not None
                        else None
                    )
                    return LedgerOutcome(
                        operation_id=operation_id,
                        status="committed",
                        outcome=cached,
                        replayed=True,
                        error_code=str(existing["error_code"] or ""),
                    )
                raise JarvisError(
                    component="storage.ledger",
                    code=REVISION_CONFLICT,
                    technical_message=(
                        f"Operation {operation_id} already exists with status '{status}' and cannot be re-executed."
                    ),
                    user_message="A previous attempt for this action has not cleanly completed.",
                    likely_causes=[
                        f"Existing ledger entry is in '{status}' state.",
                    ],
                    suggested_actions=[
                        "Reconcile the existing operation or use a new operation ID before retrying."
                    ],
                )

            if revision_check_fn is not None and expected_revision is not None:
                current_revision = revision_check_fn(conn)
                if current_revision != expected_revision:
                    raise JarvisError(
                        component="ledger",
                        code=REVISION_CONFLICT,
                        technical_message=(
                            f"Expected revision {expected_revision} for {target_id}, "
                            f"found {current_revision}."
                        ),
                        user_message="This item changed before your update could be applied.",
                        likely_causes=["Another action updated the item concurrently."],
                        suggested_actions=["Reload the latest item state and retry."],
                    )

            now = self.clock.iso_utc()
            conn.execute(
                """
                INSERT INTO action_ledger (
                    operation_id, request_id, action_type, target_id,
                    expected_revision, payload_hash, status, outcome_json,
                    error_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    operation_id,
                    request_id,
                    action_type,
                    target_id,
                    expected_revision,
                    payload_hash,
                    "in_flight",
                    None,
                    "",
                    now,
                    now,
                ),
            )

            result = commit_fn(conn)
            outcome_json = _canonical_json(result)
            done_at = self.clock.iso_utc()
            conn.execute(
                """
                UPDATE action_ledger
                SET status = ?, outcome_json = ?, updated_at = ?
                WHERE operation_id = ?
                """,
                ("committed", outcome_json, done_at, operation_id),
            )
            return LedgerOutcome(
                operation_id=operation_id,
                status="committed",
                outcome=result,
                replayed=False,
            )

    def record_uncertain(
        self,
        operation_id: str,
        request_id: str,
        action_type: str,
        target_id: str | None,
        payload: Any,
        detail: dict[str, Any] | str,
    ) -> LedgerOutcome:
        payload_hash = _hash_payload(payload)
        outcome_payload = {"detail": detail}
        outcome_json = _canonical_json(outcome_payload)
        now = self.clock.iso_utc()
        with self.db.transaction() as conn:
            existing = conn.execute(
                "SELECT status FROM action_ledger WHERE operation_id = ?",
                (operation_id,),
            ).fetchone()
            if existing is not None and str(existing["status"]) == "committed":
                raise JarvisError(
                    component="storage.ledger",
                    code=REVISION_CONFLICT,
                    technical_message=(
                        f"Operation {operation_id} is already committed and cannot be marked uncertain."
                    ),
                    user_message="This action was already confirmed and cannot be reverted to uncertain.",
                    likely_causes=["A delayed error arrived after the action had already committed."],
                    suggested_actions=["Keep the committed record and inspect logs if needed."],
                )
            conn.execute(
                """
                INSERT INTO action_ledger (
                    operation_id, request_id, action_type, target_id,
                    expected_revision, payload_hash, status, outcome_json,
                    error_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(operation_id) DO UPDATE SET
                    status = excluded.status,
                    outcome_json = excluded.outcome_json,
                    updated_at = excluded.updated_at
                WHERE action_ledger.status != 'committed'
                """,
                (
                    operation_id,
                    request_id,
                    action_type,
                    target_id,
                    None,
                    payload_hash,
                    "uncertain",
                    outcome_json,
                    "",
                    now,
                    now,
                ),
            )
        return LedgerOutcome(
            operation_id=operation_id,
            status="uncertain",
            outcome=outcome_payload,
            replayed=False,
        )

    def reconcile(
        self,
        operation_id: str,
        status: str,
        outcome: Any = None,
        error_code: str = "",
    ) -> LedgerOutcome:
        outcome_json = _canonical_json(outcome)
        now = self.clock.iso_utc()
        with self.db.transaction() as conn:
            cursor = conn.execute(
                """
                UPDATE action_ledger
                SET status = ?, outcome_json = ?, error_code = ?, updated_at = ?
                WHERE operation_id = ?
                """,
                (status, outcome_json, error_code, now, operation_id),
            )
            if cursor.rowcount == 0:
                raise JarvisError(
                    component="ledger",
                    code=PERSISTENCE_FAILED,
                    technical_message=f"Cannot reconcile unknown operation_id: {operation_id}",
                    user_message="The requested operation record could not be found.",
                    likely_causes=["The operation ID was never recorded."],
                    suggested_actions=["Verify the operation ID and retry."],
                )
        return LedgerOutcome(
            operation_id=operation_id,
            status=status,
            outcome=outcome,
            replayed=False,
            error_code=error_code,
        )

    def get_operation(self, operation_id: str) -> LedgerOutcome | None:
        row = self.db.connect().execute(
            """
            SELECT operation_id, status, outcome_json, error_code
            FROM action_ledger
            WHERE operation_id = ?
            """,
            (operation_id,),
        ).fetchone()
        if row is None:
            return None
        parsed = (
            json.loads(row["outcome_json"]) if row["outcome_json"] is not None else None
        )
        return LedgerOutcome(
            operation_id=str(row["operation_id"]),
            status=str(row["status"]),
            outcome=parsed,
            replayed=False,
            error_code=str(row["error_code"] or ""),
        )
