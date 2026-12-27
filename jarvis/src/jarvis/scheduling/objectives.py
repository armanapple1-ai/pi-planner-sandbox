from __future__ import annotations

from collections.abc import Iterable, Sequence
from datetime import datetime, timedelta, timezone
import json
import sqlite3
from typing import Any

from jarvis.core.clock import Clock
from jarvis.core.errors import JarvisError, PERSISTENCE_FAILED, REVISION_CONFLICT
from jarvis.core.models import ObjectiveRecord
from jarvis.core.text_utils import new_id
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.ledger import ActionLedger

OBJECTIVE_STATES: tuple[str, ...] = (
    "new",
    "planning",
    "active",
    "waiting_for_event",
    "waiting_for_information",
    "waiting_for_approval",
    "at_risk",
    "blocked",
    "completed",
    "failed",
    "cancelled",
    "paused",
)

TERMINAL_STATES: frozenset[str] = frozenset({"completed", "failed", "cancelled"})

VALID_TRANSITIONS: dict[str, frozenset[str]] = {
    "new": frozenset(
        {
            "planning",
            "active",
            "waiting_for_event",
            "waiting_for_information",
            "waiting_for_approval",
            "paused",
            "cancelled",
        }
    ),
    "planning": frozenset(
        {
            "active",
            "waiting_for_information",
            "waiting_for_approval",
            "blocked",
            "paused",
            "failed",
            "cancelled",
        }
    ),
    "active": frozenset(
        {
            "planning",
            "waiting_for_event",
            "waiting_for_information",
            "waiting_for_approval",
            "at_risk",
            "blocked",
            "completed",
            "failed",
            "cancelled",
            "paused",
        }
    ),
    "waiting_for_event": frozenset(
        {
            "active",
            "waiting_for_information",
            "waiting_for_approval",
            "at_risk",
            "blocked",
            "completed",
            "failed",
            "cancelled",
            "paused",
        }
    ),
    "waiting_for_information": frozenset(
        {
            "planning",
            "active",
            "waiting_for_event",
            "waiting_for_approval",
            "at_risk",
            "blocked",
            "completed",
            "failed",
            "cancelled",
            "paused",
        }
    ),
    "waiting_for_approval": frozenset(
        {
            "active",
            "waiting_for_event",
            "waiting_for_information",
            "at_risk",
            "blocked",
            "completed",
            "failed",
            "cancelled",
            "paused",
        }
    ),
    "at_risk": frozenset(
        {
            "active",
            "waiting_for_event",
            "waiting_for_information",
            "waiting_for_approval",
            "blocked",
            "completed",
            "failed",
            "cancelled",
            "paused",
        }
    ),
    "blocked": frozenset(
        {
            "planning",
            "active",
            "waiting_for_event",
            "waiting_for_information",
            "waiting_for_approval",
            "at_risk",
            "completed",
            "failed",
            "cancelled",
            "paused",
        }
    ),
    "paused": frozenset(
        {
            "active",
            "waiting_for_event",
            "waiting_for_information",
            "waiting_for_approval",
            "cancelled",
        }
    ),
    "completed": frozenset(),
    "failed": frozenset(),
    "cancelled": frozenset(),
}

DEFAULT_OBJECTIVE_BUDGET: dict[str, int] = {
    "max_iterations": 10,
    "max_tokens": 20000,
    "max_retries": 3,
    "used_iterations": 0,
    "used_tokens": 0,
}


def _to_utc_iso(value: datetime | str | None) -> str:
    if value is None:
        return ""
    if isinstance(value, datetime):
        dt = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
        return dt.isoformat()
    raw = str(value).strip()
    if not raw:
        return ""
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    dt = datetime.fromisoformat(raw)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat()


def _dump_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _load_json_list(raw: str | None) -> list[Any]:
    if not raw:
        return []
    parsed = json.loads(raw)
    return list(parsed) if isinstance(parsed, list) else []


def _load_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    parsed = json.loads(raw)
    return dict(parsed) if isinstance(parsed, dict) else {}


def _row_to_objective(row: sqlite3.Row) -> ObjectiveRecord:
    return ObjectiveRecord(
        id=str(row["id"]),
        conversation_id=str(row["conversation_id"] or ""),
        title=str(row["title"]),
        original_instruction=str(row["original_instruction"]),
        desired_outcome=str(row["desired_outcome"] or ""),
        success_criteria=str(row["success_criteria"] or ""),
        state=str(row["state"]),
        entities=_load_json_list(row["entities_json"]),
        source_refs=_load_json_list(row["source_refs_json"]),
        plan=_load_json_list(row["plan_json"]),
        dependencies=_load_json_list(row["dependencies_json"]),
        deadline_utc=str(row["deadline_utc"] or ""),
        monitoring_spec=_load_json_dict(row["monitoring_spec_json"]),
        next_evaluation_utc=str(row["next_evaluation_utc"] or ""),
        last_evaluation_outcome=str(row["last_evaluation_outcome"] or ""),
        confidence=float(row["confidence"] or 0.0),
        permissions=_load_json_dict(row["permissions_json"]),
        budget=_load_json_dict(row["budget_json"]),
        retry_count=int(row["retry_count"] or 0),
        revision=int(row["revision"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def _objective_from_dict(data: dict[str, Any]) -> ObjectiveRecord:
    return ObjectiveRecord(**data)


class ObjectiveStore:
    """Persistent autonomous objective store with state-machine validation, budgets, and backoff."""

    def __init__(self, db: JarvisDatabase, ledger: ActionLedger, clock: Clock) -> None:
        self.db = db
        self.ledger = ledger
        self.clock = clock

    def _revision_check(self, objective_id: str):
        def _check(conn: sqlite3.Connection) -> int | None:
            row = conn.execute(
                "SELECT revision FROM objectives WHERE id = ?", (objective_id,)
            ).fetchone()
            return int(row["revision"]) if row is not None else None

        return _check

    def _fetch_row_or_raise(
        self, conn: sqlite3.Connection, objective_id: str
    ) -> sqlite3.Row:
        row = conn.execute(
            "SELECT * FROM objectives WHERE id = ?", (objective_id,)
        ).fetchone()
        if row is None:
            raise JarvisError(
                component="scheduling.objectives",
                code=PERSISTENCE_FAILED,
                technical_message=f"Objective not found: {objective_id}",
                user_message="The requested objective could not be found.",
                likely_causes=["The objective ID does not exist in local storage."],
                suggested_actions=["Refresh objectives and verify the objective ID."],
            )
        return row

    def create_objective(
        self,
        title: str,
        original_instruction: str,
        conversation_id: str | None = None,
        desired_outcome: str = "",
        success_criteria: str = "",
        entities: Sequence[dict[str, Any]] = (),
        source_refs: Sequence[str] = (),
        plan: Sequence[dict[str, Any]] | None = None,
        dependencies: Sequence[str] = (),
        deadline_utc: datetime | str | None = None,
        monitoring_spec: dict[str, Any] | None = None,
        next_evaluation_utc: datetime | str | None = None,
        permissions: dict[str, Any] | None = None,
        budget: dict[str, Any] | None = None,
        operation_id: str | None = None,
        request_id: str | None = None,
    ) -> ObjectiveRecord:
        op_id = operation_id or new_id("op")
        req_id = request_id or new_id("req")
        obj_id = new_id("obj")
        merged_budget = dict(DEFAULT_OBJECTIVE_BUDGET)
        if budget:
            merged_budget.update(budget)
        deadline_iso = _to_utc_iso(deadline_utc)
        next_eval_iso = _to_utc_iso(next_evaluation_utc)
        entities_list = [dict(item) for item in entities]
        source_refs_list = [str(item) for item in source_refs]
        plan_list = [dict(item) for item in (plan or ())]
        deps_list = [str(item) for item in dependencies]
        mon_spec = dict(monitoring_spec or {})
        perms = dict(permissions or {})

        payload = {
            "title": title,
            "original_instruction": original_instruction,
            "conversation_id": conversation_id or "",
            "desired_outcome": desired_outcome,
            "success_criteria": success_criteria,
            "entities": entities_list,
            "source_refs": source_refs_list,
            "plan": plan_list,
            "dependencies": deps_list,
            "deadline_utc": deadline_iso,
            "monitoring_spec": mon_spec,
            "next_evaluation_utc": next_eval_iso,
            "permissions": perms,
            "budget": merged_budget,
        }

        def _commit(conn: sqlite3.Connection) -> dict[str, Any]:
            now_iso = self.clock.iso_utc()
            conn.execute(
                """
                INSERT INTO objectives (
                    id, conversation_id, title, original_instruction,
                    desired_outcome, success_criteria, state,
                    entities_json, source_refs_json, plan_json, dependencies_json,
                    deadline_utc, monitoring_spec_json, next_evaluation_utc,
                    last_evaluation_outcome, confidence, permissions_json,
                    budget_json, retry_count, revision, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    obj_id,
                    conversation_id or "",
                    title,
                    original_instruction,
                    desired_outcome,
                    success_criteria,
                    "new",
                    _dump_json(entities_list),
                    _dump_json(source_refs_list),
                    _dump_json(plan_list),
                    _dump_json(deps_list),
                    deadline_iso,
                    _dump_json(mon_spec),
                    next_eval_iso,
                    "",
                    0.0,
                    _dump_json(perms),
                    _dump_json(merged_budget),
                    0,
                    1,
                    now_iso,
                    now_iso,
                ),
            )
            return _row_to_objective(self._fetch_row_or_raise(conn, obj_id)).to_dict()

        outcome = self.ledger.commit_operation(
            operation_id=op_id,
            request_id=req_id,
            action_type="objective.create",
            target_id=obj_id,
            payload=payload,
            commit_fn=_commit,
        )
        return _objective_from_dict(outcome.outcome)

    def get_objective(self, objective_id: str) -> ObjectiveRecord | None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM objectives WHERE id = ?", (objective_id,)
            ).fetchone()
            return _row_to_objective(row) if row is not None else None

    def list_objectives(
        self, states: Iterable[str] | None = None, limit: int = 100
    ) -> list[ObjectiveRecord]:
        with self.db.transaction() as conn:
            if states is not None:
                state_list = [str(s) for s in states]
                if not state_list:
                    return []
                placeholders = ",".join("?" for _ in state_list)
                rows = conn.execute(
                    f"""
                    SELECT * FROM objectives
                    WHERE state IN ({placeholders})
                    ORDER BY created_at DESC
                    LIMIT ?
                    """,
                    (*state_list, int(limit)),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM objectives ORDER BY created_at DESC LIMIT ?",
                    (int(limit),),
                ).fetchall()
            return [_row_to_objective(row) for row in rows]

    def transition(
        self,
        objective_id: str,
        new_state: str,
        reason: str,
        expected_revision: int | None = None,
        last_evaluation_outcome: str | None = None,
    ) -> ObjectiveRecord:
        if new_state not in OBJECTIVE_STATES:
            raise JarvisError(
                component="scheduling.objectives",
                code=REVISION_CONFLICT,
                technical_message=f"Unknown objective state: {new_state!r}",
                user_message="The requested objective state is invalid.",
                likely_causes=[f"State {new_state!r} is not in OBJECTIVE_STATES."],
                suggested_actions=[f"Use one of: {', '.join(OBJECTIVE_STATES)}."],
            )
        op_id = new_id("op")
        req_id = new_id("req")
        payload = {
            "objective_id": objective_id,
            "new_state": new_state,
            "reason": reason,
            "last_evaluation_outcome": last_evaluation_outcome,
        }

        def _commit(conn: sqlite3.Connection) -> dict[str, Any]:
            row = self._fetch_row_or_raise(conn, objective_id)
            current_state = str(row["state"])
            allowed = VALID_TRANSITIONS.get(current_state, frozenset())
            if new_state not in allowed:
                raise JarvisError(
                    component="scheduling.objectives",
                    code=REVISION_CONFLICT,
                    technical_message=(
                        f"Invalid objective state transition for {objective_id}: "
                        f"{current_state!r} -> {new_state!r} (reason={reason!r})."
                    ),
                    user_message="This objective cannot move to the requested state.",
                    likely_causes=[
                        f"Transition from '{current_state}' to '{new_state}' is not permitted."
                    ],
                    suggested_actions=[
                        "Inspect the current objective state before applying the change."
                    ],
                )
            new_rev = int(row["revision"]) + 1
            now_iso = self.clock.iso_utc()
            outcome_text = (
                str(last_evaluation_outcome)
                if last_evaluation_outcome is not None
                else f"[{current_state}->{new_state}] {reason}"
            )
            conn.execute(
                """
                UPDATE objectives
                SET state = ?, last_evaluation_outcome = ?, revision = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_state, outcome_text, new_rev, now_iso, objective_id),
            )
            return _row_to_objective(
                self._fetch_row_or_raise(conn, objective_id)
            ).to_dict()

        outcome = self.ledger.commit_operation(
            operation_id=op_id,
            request_id=req_id,
            action_type="objective.transition",
            target_id=objective_id,
            payload=payload,
            commit_fn=_commit,
            expected_revision=expected_revision,
            revision_check_fn=self._revision_check(objective_id),
        )
        return _objective_from_dict(outcome.outcome)

    def pause(self, objective_id: str, reason: str = "Paused by user") -> ObjectiveRecord:
        return self.transition(objective_id, "paused", reason)

    def resume(
        self, objective_id: str, target_state: str = "active"
    ) -> ObjectiveRecord:
        return self.transition(objective_id, target_state, "Resumed by user")

    def cancel(
        self, objective_id: str, reason: str = "Cancelled by user"
    ) -> ObjectiveRecord:
        return self.transition(objective_id, "cancelled", reason)

    def record_evaluation(
        self,
        objective_id: str,
        outcome_summary: str,
        next_evaluation_utc: datetime | str | None = None,
        increment_iteration: bool = True,
        tokens_used: int = 0,
        failed: bool = False,
        backoff_base_seconds: int = 60,
        expected_revision: int | None = None,
    ) -> ObjectiveRecord:
        op_id = new_id("op")
        req_id = new_id("req")
        payload = {
            "objective_id": objective_id,
            "outcome_summary": outcome_summary,
            "next_evaluation_utc": _to_utc_iso(next_evaluation_utc)
            if next_evaluation_utc is not None
            else None,
            "increment_iteration": increment_iteration,
            "tokens_used": int(tokens_used),
            "failed": bool(failed),
            "backoff_base_seconds": int(backoff_base_seconds),
        }

        def _commit(conn: sqlite3.Connection) -> dict[str, Any]:
            row = self._fetch_row_or_raise(conn, objective_id)
            current_state = str(row["state"])
            if current_state in TERMINAL_STATES or current_state == "paused":
                raise JarvisError(
                    component="scheduling.objectives",
                    code=REVISION_CONFLICT,
                    technical_message=(
                        f"Cannot evaluate objective {objective_id} in state {current_state!r}."
                    ),
                    user_message="This objective cannot be evaluated in its current state.",
                    likely_causes=[f"Objective is in state '{current_state}'."],
                    suggested_actions=[
                        "Resume the objective if paused, or create a new objective if finished."
                    ],
                )

            budget = dict(DEFAULT_OBJECTIVE_BUDGET)
            budget.update(_load_json_dict(row["budget_json"]))
            if increment_iteration:
                budget["used_iterations"] = int(budget.get("used_iterations", 0)) + 1
            budget["used_tokens"] = int(budget.get("used_tokens", 0)) + max(
                0, int(tokens_used)
            )
            max_iterations = int(budget.get("max_iterations", 10))
            max_tokens = int(budget.get("max_tokens", 20000))
            max_retries = int(budget.get("max_retries", 3))

            retry_count = int(row["retry_count"] or 0)
            new_state = current_state
            summary = outcome_summary
            now_utc = self.clock.now_utc()
            new_next_eval = str(row["next_evaluation_utc"] or "")

            if int(budget["used_iterations"]) > max_iterations:
                new_state = "failed"
                new_next_eval = ""
                summary = f"{outcome_summary} [Budget exhausted: iterations {budget['used_iterations']}/{max_iterations}]"
            elif int(budget["used_tokens"]) > max_tokens:
                new_state = "failed"
                new_next_eval = ""
                summary = f"{outcome_summary} [Budget exhausted: tokens {budget['used_tokens']}/{max_tokens}]"
            elif failed:
                retry_count += 1
                if retry_count > max_retries:
                    new_state = "failed"
                    new_next_eval = ""
                    summary = f"{outcome_summary} [Retry budget exceeded: {retry_count}/{max_retries}]"
                else:
                    delay_seconds = max(1, int(backoff_base_seconds)) * (
                        2 ** (retry_count - 1)
                    )
                    new_next_eval = (now_utc + timedelta(seconds=delay_seconds)).isoformat()
            else:
                retry_count = 0
                if next_evaluation_utc is not None:
                    new_next_eval = _to_utc_iso(next_evaluation_utc)

            new_rev = int(row["revision"]) + 1
            now_iso = now_utc.isoformat()
            conn.execute(
                """
                UPDATE objectives
                SET state = ?,
                    budget_json = ?,
                    retry_count = ?,
                    next_evaluation_utc = ?,
                    last_evaluation_outcome = ?,
                    revision = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    new_state,
                    _dump_json(budget),
                    retry_count,
                    new_next_eval,
                    summary,
                    new_rev,
                    now_iso,
                    objective_id,
                ),
            )
            return _row_to_objective(
                self._fetch_row_or_raise(conn, objective_id)
            ).to_dict()

        outcome = self.ledger.commit_operation(
            operation_id=op_id,
            request_id=req_id,
            action_type="objective.evaluate",
            target_id=objective_id,
            payload=payload,
            commit_fn=_commit,
            expected_revision=expected_revision,
            revision_check_fn=self._revision_check(objective_id),
        )
        return _objective_from_dict(outcome.outcome)

    def update_plan_and_monitoring(
        self,
        objective_id: str,
        plan: Sequence[dict[str, Any]] | None = None,
        monitoring_spec: dict[str, Any] | None = None,
        deadline_utc: datetime | str | None = None,
        next_evaluation_utc: datetime | str | None = None,
        expected_revision: int | None = None,
    ) -> ObjectiveRecord:
        op_id = new_id("op")
        req_id = new_id("req")
        payload = {
            "objective_id": objective_id,
            "plan": [dict(item) for item in plan] if plan is not None else None,
            "monitoring_spec": dict(monitoring_spec)
            if monitoring_spec is not None
            else None,
            "deadline_utc": _to_utc_iso(deadline_utc)
            if deadline_utc is not None
            else None,
            "next_evaluation_utc": _to_utc_iso(next_evaluation_utc)
            if next_evaluation_utc is not None
            else None,
        }

        def _commit(conn: sqlite3.Connection) -> dict[str, Any]:
            row = self._fetch_row_or_raise(conn, objective_id)
            new_plan = (
                _dump_json(payload["plan"])
                if plan is not None
                else str(row["plan_json"] or "[]")
            )
            new_mon = (
                _dump_json(payload["monitoring_spec"])
                if monitoring_spec is not None
                else str(row["monitoring_spec_json"] or "{}")
            )
            new_deadline = (
                payload["deadline_utc"]
                if deadline_utc is not None
                else str(row["deadline_utc"] or "")
            )
            new_next_eval = (
                payload["next_evaluation_utc"]
                if next_evaluation_utc is not None
                else str(row["next_evaluation_utc"] or "")
            )
            new_rev = int(row["revision"]) + 1
            now_iso = self.clock.iso_utc()
            conn.execute(
                """
                UPDATE objectives
                SET plan_json = ?,
                    monitoring_spec_json = ?,
                    deadline_utc = ?,
                    next_evaluation_utc = ?,
                    revision = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    new_plan,
                    new_mon,
                    new_deadline,
                    new_next_eval,
                    new_rev,
                    now_iso,
                    objective_id,
                ),
            )
            return _row_to_objective(
                self._fetch_row_or_raise(conn, objective_id)
            ).to_dict()

        outcome = self.ledger.commit_operation(
            operation_id=op_id,
            request_id=req_id,
            action_type="objective.update_plan",
            target_id=objective_id,
            payload=payload,
            commit_fn=_commit,
            expected_revision=expected_revision,
            revision_check_fn=self._revision_check(objective_id),
        )
        return _objective_from_dict(outcome.outcome)
