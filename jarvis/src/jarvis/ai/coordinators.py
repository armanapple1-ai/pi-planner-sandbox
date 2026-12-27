from __future__ import annotations

import json
import re
import time
from typing import Any, Protocol

from jarvis.ai.contracts import (
    CoordinatorRequest,
    CoordinatorResult,
    HERMES_TIMEOUT,
    TokenUsage,
    parse_and_validate_coordinator_output,
)
from jarvis.ai.hermes_worker import HermesWorkerSupervisor
from jarvis.ai.litellm_client import LiteLLMClient
from jarvis.ai.prompts import build_coordinator_messages
from jarvis.ai.specialists import get_role_allowed_actions
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import (
    HERMES_ISOLATION_FAILED,
    HERMES_UNAVAILABLE,
    JarvisError,
    PRODUCTION_MOCK_FORBIDDEN,
)
from jarvis.core.text_utils import detect_text_direction, new_id
from jarvis.scheduling.nl_parser import NaturalLanguageScheduler
from jarvis.security.prompt_defense import PromptDefense
from jarvis.security.redaction import Redactor
from jarvis.storage.database import JarvisDatabase

_REDACTOR = Redactor()


class Coordinator(Protocol):
    backend_name: str

    def coordinate(self, req: CoordinatorRequest) -> CoordinatorResult: ...

    def health(self) -> dict[str, Any]: ...


def _log_activity(
    db: JarvisDatabase | None,
    clock: Clock,
    req: CoordinatorRequest,
    result: CoordinatorResult,
    *,
    component: str,
    event_type: str = "coordinate",
    status: str = "ok",
    error_code: str = "",
) -> None:
    if db is None:
        return
    summary = _REDACTOR.redact_text(
        f"{component} {result.kind} ({req.role})"
    )
    detail = {
        "conversation_id": req.conversation_id,
        "role": req.role,
        "kind": result.kind,
        "action_count": len(result.proposed_actions),
        "phase_timings_ms": result.phase_timings_ms,
        "provisional_streamed": result.provisional_streamed,
    }
    try:
        with db.transaction() as conn:
            conn.execute(
                """
                INSERT INTO activity_log (
                    id, request_id, component, event_type, summary,
                    duration_ms, model_used, tokens_in, tokens_out,
                    status, error_code, detail_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    new_id("act"),
                    req.request_id,
                    component,
                    event_type,
                    summary,
                    round(result.latency_ms, 2),
                    result.model_used,
                    int(result.usage.input_tokens),
                    int(result.usage.output_tokens),
                    status,
                    error_code,
                    json.dumps(detail, ensure_ascii=False, separators=(",", ":")),
                    clock.iso_utc(),
                ),
            )
    except Exception:
        # Telemetry must never break coordinator execution.
        pass


class HermesCoordinator:
    """Coordinator backed by the warm isolated Hermes Agent v0.23.6 worker."""

    backend_name = "hermes"

    def __init__(
        self,
        supervisor: HermesWorkerSupervisor,
        config: AppConfig,
        db: JarvisDatabase | None,
        clock: Clock,
        *,
        prompt_defense: PromptDefense | None = None,
        secret_store: SecretStore | None = None,
    ) -> None:
        self.supervisor = supervisor
        self.config = config
        self.db = db
        self.clock = clock
        self.prompt_defense = prompt_defense or PromptDefense()
        self.secret_store = secret_store or supervisor.secret_store

    def _select_model(self, req: CoordinatorRequest) -> str:
        cfg = self.config.litellm
        tier = (req.model_tier or "auto").lower()
        if tier == "fast":
            return cfg.fast_model or cfg.default_model
        if tier == "reasoning":
            return cfg.reasoning_model or cfg.default_model
        return cfg.default_model

    def coordinate(self, req: CoordinatorRequest) -> CoordinatorResult:
        t0 = time.perf_counter()
        effective_allowed = get_role_allowed_actions(req.role, req.allowed_actions)
        system_prompt, user_prompt = build_coordinator_messages(req, self.prompt_defense)
        prompt_ms = (time.perf_counter() - t0) * 1000.0

        selected_model = self._select_model(req)
        api_key = (self.secret_store.get_secret("litellm_api_key") or "").strip()
        streamed_flag = False

        def _safe_stream(chunk: str) -> None:
            nonlocal streamed_flag
            if req.stream_callback is not None and isinstance(chunk, str) and chunk:
                streamed_flag = True
                req.stream_callback(chunk)

        t_run = time.perf_counter()
        try:
            reply = self.supervisor.run(
                system_prompt=system_prompt,
                user_message=user_prompt,
                base_url=self.config.litellm.base_url,
                api_key=api_key,
                model=selected_model,
                timeout=min(float(req.timeout_seconds), float(self.config.hermes.request_timeout_seconds)),
                cancel_event=req.cancel_event,
                stream_callback=_safe_stream if req.stream_callback is not None else None,
            )
            run_ms = (time.perf_counter() - t_run) * 1000.0
        except JarvisError as exc:
            total_ms = (time.perf_counter() - t0) * 1000.0
            res = CoordinatorResult(
                kind="failure",
                request_id=req.request_id,
                failure_code=exc.code,
                failure_message=_REDACTOR.redact_text(
                    exc.technical_message, (api_key,) if api_key else ()
                ),
                model_used=selected_model,
                coordinator_backend=self.backend_name,
                provisional_streamed=streamed_flag,
                latency_ms=round(total_ms, 2),
                phase_timings_ms={
                    "prompt_build": round(prompt_ms, 2),
                    "hermes_run": round((time.perf_counter() - t_run) * 1000.0, 2),
                },
                infra_failure=True,
            )
            _log_activity(
                self.db,
                self.clock,
                req,
                res,
                component="ai.hermes",
                status="error",
                error_code=exc.code,
            )
            return res

        t_val = time.perf_counter()
        parsed = parse_and_validate_coordinator_output(
            str(reply.get("text") or ""),
            req.request_id,
            effective_allowed,
            model_used=str(reply.get("model") or selected_model),
            backend=self.backend_name,
        )
        val_ms = (time.perf_counter() - t_val) * 1000.0
        usage_raw = reply.get("usage") or {}
        parsed.usage = TokenUsage(
            input_tokens=int(usage_raw.get("input_tokens") or 0),
            output_tokens=int(usage_raw.get("output_tokens") or 0),
            total_tokens=int(usage_raw.get("total_tokens") or 0),
        )
        parsed.provisional_streamed = bool(reply.get("streamed") or streamed_flag)
        parsed.latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        parsed.phase_timings_ms = {
            "prompt_build": round(prompt_ms, 2),
            "hermes_run": round(run_ms, 2),
            "validation": round(val_ms, 2),
        }
        _log_activity(
            self.db,
            self.clock,
            req,
            parsed,
            component="ai.hermes",
            status="ok" if parsed.kind != "failure" else "error",
            error_code=parsed.failure_code or "",
        )
        return parsed

    def health(self) -> dict[str, Any]:
        return self.supervisor.health_status()


class DirectLiteLLMCoordinator:
    """Coordinator calling LiteLLMClient directly using the shared output contract."""

    backend_name = "litellm"

    def __init__(
        self,
        litellm_client: LiteLLMClient,
        config: AppConfig,
        db: JarvisDatabase | None,
        clock: Clock,
        *,
        prompt_defense: PromptDefense | None = None,
    ) -> None:
        self.litellm_client = litellm_client
        self.config = config
        self.db = db
        self.clock = clock
        self.prompt_defense = prompt_defense or PromptDefense()

    def coordinate(self, req: CoordinatorRequest) -> CoordinatorResult:
        t0 = time.perf_counter()
        effective_allowed = get_role_allowed_actions(req.role, req.allowed_actions)
        system_prompt, user_prompt = build_coordinator_messages(req, self.prompt_defense)
        prompt_ms = (time.perf_counter() - t0) * 1000.0

        complexity = "complex" if req.role in ("analyst", "critic") else "simple"
        model = self.litellm_client.select_model(tier=req.model_tier, complexity=complexity)
        max_tokens = min(
            int(req.token_budget), int(self.config.litellm.token_budget_per_request)
        )
        streamed_flag = False

        def _safe_stream(chunk: str) -> None:
            nonlocal streamed_flag
            if req.stream_callback is not None and isinstance(chunk, str) and chunk:
                streamed_flag = True
                req.stream_callback(chunk)

        t_call = time.perf_counter()
        try:
            reply = self.litellm_client.chat_completion(
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                model=model,
                json_mode=True,
                stream=req.stream_callback is not None,
                stream_callback=_safe_stream if req.stream_callback is not None else None,
                timeout=float(req.timeout_seconds),
                cancel_event=req.cancel_event,
                max_tokens=max_tokens,
            )
            call_ms = (time.perf_counter() - t_call) * 1000.0
        except JarvisError as exc:
            total_ms = (time.perf_counter() - t0) * 1000.0
            res = CoordinatorResult(
                kind="failure",
                request_id=req.request_id,
                failure_code=exc.code,
                failure_message=exc.technical_message,
                model_used=model,
                coordinator_backend=self.backend_name,
                provisional_streamed=streamed_flag,
                latency_ms=round(total_ms, 2),
                phase_timings_ms={
                    "prompt_build": round(prompt_ms, 2),
                    "litellm_call": round((time.perf_counter() - t_call) * 1000.0, 2),
                },
                infra_failure=True,
            )
            _log_activity(
                self.db,
                self.clock,
                req,
                res,
                component="ai.litellm",
                status="error",
                error_code=exc.code,
            )
            return res

        t_val = time.perf_counter()
        parsed = parse_and_validate_coordinator_output(
            str(reply.get("content") or ""),
            req.request_id,
            effective_allowed,
            model_used=str(reply.get("model") or model),
            backend=self.backend_name,
        )
        val_ms = (time.perf_counter() - t_val) * 1000.0
        usage_raw = reply.get("usage") or {}
        parsed.usage = TokenUsage(
            input_tokens=int(usage_raw.get("input_tokens") or 0),
            output_tokens=int(usage_raw.get("output_tokens") or 0),
            total_tokens=int(usage_raw.get("total_tokens") or 0),
        )
        parsed.provisional_streamed = bool(reply.get("streamed") or streamed_flag)
        parsed.latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        parsed.phase_timings_ms = {
            "prompt_build": round(prompt_ms, 2),
            "litellm_call": round(call_ms, 2),
            "validation": round(val_ms, 2),
        }
        _log_activity(
            self.db,
            self.clock,
            req,
            parsed,
            component="ai.litellm",
            status="ok" if parsed.kind != "failure" else "error",
            error_code=parsed.failure_code or "",
        )
        return parsed

    def health(self) -> dict[str, Any]:
        return self.litellm_client.health_check()


class SimulatorCoordinator:
    """Deterministic EN/FA coordinator for explicit Simulation Mode only (zero network)."""

    backend_name = "simulator"

    def __init__(
        self,
        nl_scheduler: NaturalLanguageScheduler,
        clock: Clock,
        *,
        config: AppConfig | None = None,
        db: JarvisDatabase | None = None,
    ) -> None:
        self.nl_scheduler = nl_scheduler
        self.clock = clock
        self.config = config
        self.db = db

    def coordinate(self, req: CoordinatorRequest) -> CoordinatorResult:
        if self.config is not None and self.config.mode == "production":
            raise JarvisError(
                component="ai.simulator",
                code=PRODUCTION_MOCK_FORBIDDEN,
                technical_message="SimulatorCoordinator is strictly forbidden in production mode.",
                user_message="Simulated AI backend cannot run in production mode.",
            )

        t0 = time.perf_counter()
        raw = (req.user_instruction or "").strip()
        lower = raw.lower()
        is_fa = detect_text_direction(raw) == "rtl"
        effective_allowed = get_role_allowed_actions(req.role, req.allowed_actions)
        allowed = set(effective_allowed)

        def _wrap_action(
            action_type: str, target_id: str, payload: dict[str, Any], answer: str, rationale: str
        ) -> dict[str, Any]:
            if action_type in allowed:
                return {
                    "kind": "proposed_action",
                    "answer_text": answer,
                    "clarification_question": None,
                    "proposed_actions": [
                        {
                            "action_type": action_type,
                            "target_id": target_id,
                            "payload": payload,
                            "rationale": rationale,
                            "requires_confirmation": False,
                        }
                    ],
                }
            return {
                "kind": "answer",
                "answer_text": answer,
                "clarification_question": None,
                "proposed_actions": [],
            }

        output_obj: dict[str, Any]
        if any(tok in lower for tok in ("remember", "save note", "memorize")) or any(
            tok in raw for tok in ("یادت باشه", "یادداشت کن", "به خاطر بسپار")
        ):
            answer = "یادداشت در حافظه آماده ثبت است." if is_fa else "Ready to record this in memory."
            output_obj = _wrap_action(
                "create_memory",
                new_id("mem"),
                {"title": raw[:80], "content": raw},
                answer,
                "Deterministic simulator detected a memory instruction.",
            )
        elif any(tok in lower for tok in ("reschedule", "postpone", "move reminder")) or any(
            tok in raw for tok in ("تغییر زمان", "موکول", "عقب بنداز")
        ):
            parsed_sched = self.nl_scheduler.parse(raw)
            if parsed_sched.ambiguous or (
                parsed_sched.trigger_at_utc is None and parsed_sched.shift_days is None
            ):
                output_obj = {
                    "kind": "clarification",
                    "answer_text": "",
                    "clarification_question": parsed_sched.clarification_question
                    or ("زمان جدید را مشخص کنید." if is_fa else "Please specify the new date/time."),
                    "proposed_actions": [],
                }
            else:
                answer = (
                    "زمان جدید یادآور پیشنهاد شد."
                    if is_fa
                    else "Proposed rescheduled reminder time."
                )
                output_obj = _wrap_action(
                    "reschedule_reminder",
                    req.objective_id or "",
                    {
                        "due_at_utc": (
                            parsed_sched.trigger_at_utc.isoformat()
                            if parsed_sched.trigger_at_utc
                            else ""
                        ),
                        "shift_days": parsed_sched.shift_days,
                    },
                    answer,
                    "Deterministic simulator parsed reschedule request.",
                )
        elif any(tok in lower for tok in ("cancel", "delete reminder")) or any(
            tok in raw for tok in ("لغو", "حذف یادآور")
        ):
            id_match = re.search(r"\b(rem_[A-Za-z0-9_]+|obj_[A-Za-z0-9_]+)\b", raw)
            target_id = id_match.group(1) if id_match else (req.objective_id or "")
            answer = "درخواست لغو آماده اجراست." if is_fa else "Cancellation proposal prepared."
            output_obj = _wrap_action(
                "cancel_reminder",
                target_id,
                {"reminder_id": target_id},
                answer,
                "Deterministic simulator detected a cancel request.",
            )
        elif any(tok in lower for tok in ("remind", "reminder")) or any(
            tok in raw for tok in ("یادآور", "یادآوری")
        ):
            meetings = req.source_data.get("meetings") if isinstance(req.source_data, dict) else None
            parsed_sched = self.nl_scheduler.parse(raw, reference_meetings=meetings)
            if parsed_sched.ambiguous or (
                parsed_sched.trigger_at_utc is None and parsed_sched.condition_spec is None
            ):
                output_obj = {
                    "kind": "clarification",
                    "answer_text": "",
                    "clarification_question": parsed_sched.clarification_question
                    or (
                        "لطفاً تاریخ و ساعت دقیق یادآوری را مشخص کنید."
                        if is_fa
                        else "Please specify the exact date and time for this reminder."
                    ),
                    "proposed_actions": [],
                }
            else:
                due_iso = (
                    parsed_sched.trigger_at_utc.isoformat()
                    if parsed_sched.trigger_at_utc is not None
                    else ""
                )
                answer = (
                    "یادآور پیشنهادی آماده ثبت است."
                    if is_fa
                    else "Reminder proposal prepared."
                )
                if parsed_sched.disclosed_default:
                    answer = f"{answer} ({parsed_sched.disclosed_default})"
                output_obj = _wrap_action(
                    "create_reminder",
                    new_id("rem"),
                    {
                        "title": raw[:100],
                        "due_at_utc": due_iso,
                        "recurrence": parsed_sched.recurrence,
                        "condition_spec": parsed_sched.condition_spec,
                        "meeting_id": parsed_sched.matched_meeting_id,
                    },
                    answer,
                    "Deterministic simulator parsed reminder schedule.",
                )
        elif any(tok in lower for tok in ("objective", "track", "monitor")) or any(
            tok in raw for tok in ("هدف", "پیگیری")
        ):
            answer = "هدف پیشنهادی آماده ثبت است." if is_fa else "Objective proposal prepared."
            output_obj = _wrap_action(
                "create_objective",
                new_id("obj"),
                {"title": raw[:100], "original_instruction": raw},
                answer,
                "Deterministic simulator detected an objective instruction.",
            )
        elif "meeting prep" in lower or "آمادگی جلسه" in raw:
            output_obj = {
                "kind": "answer",
                "answer_text": (
                    "چک‌لیست آمادگی جلسه (شبیه‌ساز): مرور دستور جلسه، تصمیم‌های باز و پیگیری‌ها."
                    if is_fa
                    else "Meeting prep (simulator): review agenda, open decisions, and pending follow-ups."
                ),
                "clarification_question": None,
                "proposed_actions": [],
            }
        elif any(tok in lower for tok in ("summary", "summarize")) or "خلاصه" in raw:
            output_obj = {
                "kind": "answer",
                "answer_text": (
                    f"خلاصه (شبیه‌ساز): «{raw[:120]}»"
                    if is_fa
                    else f"Summary (simulator): {raw[:120]}"
                ),
                "clarification_question": None,
                "proposed_actions": [],
            }
        else:
            output_obj = {
                "kind": "answer",
                "answer_text": (
                    f"پاسخ شبیه‌ساز برای «{raw[:120]}»"
                    if is_fa
                    else f"Simulator response for: {raw[:120]}"
                ),
                "clarification_question": None,
                "proposed_actions": [],
            }

        raw_json = json.dumps(output_obj, ensure_ascii=False)
        res = parse_and_validate_coordinator_output(
            raw_json,
            req.request_id,
            effective_allowed,
            model_used="simulator-deterministic",
            backend=self.backend_name,
        )
        res.latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        res.phase_timings_ms = {"simulate": res.latency_ms}
        _log_activity(
            self.db,
            self.clock,
            req,
            res,
            component="ai.simulator",
            status="ok" if res.kind != "failure" else "error",
            error_code=res.failure_code or "",
        )
        return res

    def health(self) -> dict[str, Any]:
        return {
            "component": "simulator",
            "state": "forbidden" if (self.config and self.config.mode == "production") else "ready",
        }


class CoordinatorRouter:
    """Routes coordinator requests with deterministic fast-paths and strict degraded fallback rules."""

    def __init__(
        self,
        config: AppConfig,
        hermes_coord: Any,
        litellm_coord: Any,
        sim_coord: Any,
        nl_scheduler: NaturalLanguageScheduler,
        clock: Clock,
        db: JarvisDatabase | None = None,
    ) -> None:
        self.config = config
        self.hermes_coord = hermes_coord
        self.litellm_coord = litellm_coord
        self.sim_coord = sim_coord
        self.nl_scheduler = nl_scheduler
        self.clock = clock
        self.db = db

    def _handle_fast_path(self, req: CoordinatorRequest) -> CoordinatorResult | None:
        text = (req.user_instruction or "").strip()
        if not text.startswith("/"):
            return None

        parts = text.split(maxsplit=1)
        cmd = parts[0].lower()
        arg = parts[1].strip() if len(parts) > 1 else ""

        if cmd == "/status":
            hermes_state = (
                self.hermes_coord.health().get("state", "unknown")
                if self.hermes_coord is not None
                else "unavailable"
            )
            litellm_state = (
                self.litellm_coord.health().get("state", "unknown")
                if self.litellm_coord is not None
                else "unavailable"
            )
            return CoordinatorResult(
                kind="answer",
                request_id=req.request_id,
                answer_text=(
                    f"Mode: {self.config.mode} | Coordinator: {self.config.coordinator_backend} | "
                    f"Hermes: {hermes_state} | LiteLLM: {litellm_state}"
                ),
                model_used="deterministic",
                coordinator_backend="deterministic",
                latency_ms=0.0,
            )

        if cmd == "/cancel" and arg:
            effective_allowed = get_role_allowed_actions(req.role, req.allowed_actions)
            if "cancel_reminder" in effective_allowed:
                raw = json.dumps(
                    {
                        "kind": "proposed_action",
                        "answer_text": f"Proposed cancellation of {arg}.",
                        "proposed_actions": [
                            {
                                "action_type": "cancel_reminder",
                                "target_id": arg,
                                "payload": {"reminder_id": arg},
                                "rationale": "Explicit /cancel command.",
                                "requires_confirmation": False,
                            }
                        ],
                    }
                )
                return parse_and_validate_coordinator_output(
                    raw,
                    req.request_id,
                    effective_allowed,
                    model_used="deterministic",
                    backend="deterministic",
                )
            return CoordinatorResult(
                kind="answer",
                request_id=req.request_id,
                answer_text=f"Cancellation of {arg} requires the 'cancel_reminder' action.",
                model_used="deterministic",
                coordinator_backend="deterministic",
            )
        return None

    def coordinate(self, req: CoordinatorRequest) -> CoordinatorResult:
        return self.route(req, uncertain_side_effect=False)

    def route(
        self,
        req: CoordinatorRequest,
        *,
        uncertain_side_effect: bool = False,
    ) -> CoordinatorResult:
        fast = self._handle_fast_path(req)
        if fast is not None:
            _log_activity(self.db, self.clock, req, fast, component="ai.router", status="ok")
            return fast

        mode = (self.config.mode or "simulation").lower()
        backend = (self.config.coordinator_backend or "auto").lower()

        if mode == "production":
            if backend == "simulator":
                raise JarvisError(
                    component="ai.router",
                    code=PRODUCTION_MOCK_FORBIDDEN,
                    technical_message="Simulator backend is forbidden when mode='production'.",
                    user_message="Simulated AI backend cannot be used in production mode.",
                )
            if backend == "litellm":
                if self.litellm_coord is None:
                    return CoordinatorResult(
                        kind="failure",
                        request_id=req.request_id,
                        failure_code="AI_PROVIDER_UNAVAILABLE",
                        failure_message="Direct LiteLLM coordinator is not configured.",
                        coordinator_backend="litellm",
                        infra_failure=True,
                    )
                return self.litellm_coord.coordinate(req)

            # Production default: try Hermes first when configured.
            if self.hermes_coord is not None and self.config.hermes.enabled:
                try:
                    hermes_res = self.hermes_coord.coordinate(req)
                except JarvisError as exc:
                    hermes_res = CoordinatorResult(
                        kind="failure",
                        request_id=req.request_id,
                        failure_code=exc.code,
                        failure_message=exc.technical_message,
                        coordinator_backend="hermes",
                        infra_failure=True,
                    )
                if (
                    hermes_res.kind != "failure"
                    or not hermes_res.infra_failure
                    or hermes_res.failure_code
                    not in (
                        HERMES_UNAVAILABLE,
                        HERMES_ISOLATION_FAILED,
                        HERMES_TIMEOUT,
                    )
                ):
                    return hermes_res

                # Never replay an uncertain side effect on fallback.
                if (
                    self.config.litellm.allow_direct_fallback
                    and not uncertain_side_effect
                    and self.litellm_coord is not None
                    and hermes_res.failure_code != HERMES_ISOLATION_FAILED
                ):
                    fb_res = self.litellm_coord.coordinate(req)
                    fb_res.phase_timings_ms["hermes_degraded_fallback"] = 1.0
                    return fb_res

                return CoordinatorResult(
                    kind="failure",
                    request_id=req.request_id,
                    failure_code=hermes_res.failure_code or HERMES_UNAVAILABLE,
                    failure_message=(
                        hermes_res.failure_message
                        or "Hermes coordinator is unavailable; request can be queued."
                    ),
                    coordinator_backend="hermes",
                    latency_ms=hermes_res.latency_ms,
                    phase_timings_ms=dict(hermes_res.phase_timings_ms),
                    infra_failure=True,
                )

            # Hermes not configured / disabled.
            if (
                self.config.litellm.allow_direct_fallback
                and not uncertain_side_effect
                and self.litellm_coord is not None
            ):
                return self.litellm_coord.coordinate(req)
            return CoordinatorResult(
                kind="failure",
                request_id=req.request_id,
                failure_code=HERMES_UNAVAILABLE,
                failure_message="Hermes coordinator is unavailable and direct fallback is disabled.",
                coordinator_backend="hermes",
                infra_failure=True,
            )

        # Simulation mode.
        if backend == "hermes" and self.hermes_coord is not None:
            return self.hermes_coord.coordinate(req)
        if backend == "litellm" and self.litellm_coord is not None:
            return self.litellm_coord.coordinate(req)
        if self.sim_coord is None:
            raise JarvisError(
                component="ai.router",
                code="SIMULATOR_UNAVAILABLE",
                technical_message="Simulator coordinator is not configured.",
                user_message="Simulator coordinator is unavailable.",
            )
        return self.sim_coord.coordinate(req)
