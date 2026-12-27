from __future__ import annotations

from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import json
import logging
import re
from pathlib import Path
import secrets
import sys
import threading
import time
from typing import Any

from adapters.outlook.validator import OutlookValidator
from adapters.registry import AdapterRegistry
from jarvis import APP_NAME, __version__ as APP_VERSION
from jarvis.ai.contracts import REQUEST_CANCELLED
from jarvis.ai.coordinators import (
    CoordinatorRouter,
    DirectLiteLLMCoordinator,
    HermesCoordinator,
    SimulatorCoordinator,
)
from jarvis.ai.hermes_worker import HermesWorkerSupervisor
from jarvis.ai.litellm_client import LiteLLMClient
from jarvis.ai.specialists import SPECIALIST_ROLES
from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import Clock, SystemClock
from jarvis.core.config import (
    AppConfig,
    ConfigManager,
    SECRET_KEY_NAMES,
    _strip_secret_keys,
)
from jarvis.core.crypto import SecretStore, restrict_path_to_current_user
from jarvis.core.errors import (
    PRODUCTION_MOCK_FORBIDDEN,
    JarvisError,
)
from jarvis.core.models import AssistantMessage, ObjectiveRecord
from jarvis.core.text_utils import (
    detect_text_direction,
    new_id,
    normalize_conversation_topic,
    preserve_zwnj,
)
from jarvis.diagnostics.checks import DiagnosticCenter
from jarvis.diagnostics.exporter import DiagnosticExporter
from jarvis.intelligence.briefings import BriefingGenerator
from jarvis.intelligence.commitments import CommitmentDetector
from jarvis.intelligence.contradictions import ContradictionDetector
from jarvis.intelligence.followups import FollowUpMonitor
from jarvis.intelligence.knowledge_qa import PersonalKnowledgeQA
from jarvis.intelligence.meeting_prep import MeetingPrepGenerator
from jarvis.intelligence.preferences import PreferenceLearner
from jarvis.intelligence.risks import RiskAnalyzer
from jarvis.ipc.named_pipe import NamedPipeServer
from jarvis.ipc.protocol import (
    ALLOWED_IPC_ACTIONS,
    build_response,
    default_pipe_name,
    normalize_request,
)
from jarvis.memory.graph import EntityGraph
from jarvis.memory.retrieval import HybridRetriever
from jarvis.memory.store import MemoryStore
from jarvis.messaging.capture import CaptureResult, CaptureService, split_instruction_and_quoted
from jarvis.messaging.identities import VirtualIdentityRegistry
from jarvis.messaging.inbox import LocalAssistantInbox
from jarvis.messaging.notifications import NotificationDispatcher
from jarvis.messaging.pipeline import JarvisPipeline, PipelineResult
from jarvis.scheduling.nl_parser import NaturalLanguageScheduler
from jarvis.scheduling.objectives import ObjectiveStore
from jarvis.scheduling.scheduler import PersistentScheduler
from jarvis.security.approvals import ApprovalManager
from jarvis.security.policy_gateway import PolicyGateway
from jarvis.security.prompt_defense import PromptDefense
from jarvis.security.redaction import Redactor
from jarvis.storage.backup import create_backup, restore_backup
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.ledger import ActionLedger
from jarvis.ui.server import DashboardHttpServer

_SECRET_FIELD_ALIASES: dict[str, str] = {
    "litellm_api_key": "litellm_api_key",
    "api_key": "litellm_api_key",
    "jira_token": "jira_token",
    "jira_pat": "jira_token",
    "jira_password": "jira_password",
    "jira_username": "jira_username",
    "sql_password": "sql_password",
    "sql_username": "sql_username",
}
logger = logging.getLogger(__name__)


@dataclass
class RequestTask:
    request_id: str
    kind: str
    conversation_id: str = ""
    state: str = "capturing"
    step: str = "Capturing locally"
    provisional_chunks: list[str] = field(default_factory=list)
    events: list[dict[str, Any]] = field(default_factory=list)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    condition: threading.Condition = field(default_factory=threading.Condition)
    done: bool = False
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    created_at: str = ""
    updated_at: str = ""
    thread: threading.Thread | None = None

    def emit(self, event_name: str, data: dict[str, Any], timestamp: str) -> None:
        with self.condition:
            seq = len(self.events) + 1
            self.events.append(
                {
                    "seq": seq,
                    "event": event_name,
                    "data": dict(data),
                    "timestamp": timestamp,
                }
            )
            self.updated_at = timestamp
            self.condition.notify_all()

    def to_summary(self) -> dict[str, Any]:
        with self.condition:
            return {
                "ok": self.error is None,
                "request_id": self.request_id,
                "kind": self.kind,
                "conversation_id": self.conversation_id,
                "state": self.state,
                "step": self.step,
                "provisional_text": "".join(self.provisional_chunks),
                "done": self.done,
                "result": self.result,
                "error": self.error,
                "events_count": len(self.events),
                "created_at": self.created_at,
                "updated_at": self.updated_at,
            }


def _serialize_pipeline_result(res: PipelineResult) -> dict[str, Any]:
    return {
        "ok": res.status not in ("failed",),
        "request_id": res.request_id,
        "conversation_id": res.conversation_id,
        "status": res.status,
        "replayed": res.replayed,
        "assistant_message": res.assistant_message.to_dict(),
        "reminder_ids": list(res.reminder_ids),
        "memory_ids": list(res.memory_ids),
        "objective_ids": list(res.objective_ids),
        "pending_approval_ids": list(res.pending_approval_ids),
        "injection_signals": [s.to_dict() for s in res.injection_signals],
        "coordinator": {
            "kind": res.coordinator_result.kind,
            "backend": res.coordinator_result.coordinator_backend,
            "model_used": res.coordinator_result.model_used,
            "latency_ms": res.coordinator_result.latency_ms,
            "failure_code": res.coordinator_result.failure_code,
            "failure_message": res.coordinator_result.failure_message,
        },
    }


def _build_calendar_from_config(config: AppConfig) -> BusinessCalendar:
    return BusinessCalendar(
        tz_name=config.calendar.timezone or "Asia/Tehran",
        working_days=tuple(config.calendar.working_days or (5, 6, 0, 1, 2)),
        work_start_hour=int(config.calendar.work_start_hour),
        work_end_hour=int(config.calendar.work_end_hour),
        holidays=frozenset(config.calendar.holidays or ()),
    )


class JarvisHost:
    """Composition root assembling all Jarvis subsystems, IPC, HTTP Dashboard, and lifecycle."""

    def __init__(
        self,
        data_dir: Path | str,
        *,
        mode: str | None = None,
        clock: Clock | None = None,
        enable_ipc: bool = True,
        enable_http: bool = True,
        http_port: int = 0,
        pipe_name: str | None = None,
        start_scheduler: bool = True,
        start_hermes_async: bool = False,
        session_token: str | None = None,
        pi_planner_bridge: dict[str, str] | None = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        existed = self.data_dir.exists()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        if not existed:
            restrict_path_to_current_user(self.data_dir)

        self.clock: Clock = clock or SystemClock()
        self.enable_ipc = bool(enable_ipc)
        self.enable_http = bool(enable_http)
        self.start_scheduler = bool(start_scheduler)
        self.start_hermes_async = bool(start_hermes_async)

        self._lifecycle_lock = threading.RLock()
        self._started = False
        self._stopped = False
        self._tasks_lock = threading.RLock()
        self._tasks: dict[str, RequestTask] = {}
        self._desktop_notifier: Callable[[dict[str, Any]], None] | None = None
        self._last_litellm_probe: dict[str, Any] | None = None
        self._bridge_lock = threading.RLock()
        self._pi_planner_bridge: dict[str, str] | None = self._normalize_pi_planner_bridge(
            pi_planner_bridge
        )
        self._notifications_condition = threading.Condition()
        self._host_notifications: deque[dict[str, Any]] = deque(maxlen=200)
        self._host_notification_seq = 0
        self._notifications_stopped = False

        # 1. Secrets & Config
        self.secret_store = SecretStore(self.data_dir)
        self.config_manager = ConfigManager(self.data_dir, self.secret_store)
        self.config: AppConfig = self.config_manager.load()
        if mode is not None:
            clean_mode = str(mode).strip().lower()
            if clean_mode not in ("simulation", "production"):
                raise ValueError(f"Unsupported mode: {mode!r}")
            self.config.mode = clean_mode

        # 2. Storage & Ledger
        self.db_path = self.data_dir / "jarvis.db"
        self.backup_dir = self.data_dir / "backups"
        self.log_path = self.data_dir / "logs" / "jarvis.log"
        self.db = JarvisDatabase(
            self.db_path, backup_dir=self.backup_dir, clock=self.clock
        )
        self.ledger = ActionLedger(self.db, self.clock)

        # 3. Core Calendar & Security
        self.calendar = _build_calendar_from_config(self.config)
        self.redactor = Redactor()
        self.prompt_defense = PromptDefense()
        self.approvals = ApprovalManager(self.db, self.clock)
        self.policy_gateway = PolicyGateway(
            self.config,
            self.db,
            self.ledger,
            self.approvals,
            self.clock,
            redactor=self.redactor,
        )

        # 4. Memory & Retrieval
        self.entity_graph = EntityGraph(self.db, self.clock)
        self.memory_store = MemoryStore(self.db, self.clock, graph=self.entity_graph)
        self.retriever = HybridRetriever(self.db, self.clock, graph=self.entity_graph)

        # 5. Scheduling & Objectives
        self.nl_scheduler = NaturalLanguageScheduler(self.calendar, self.clock)
        self.objective_store = ObjectiveStore(self.db, self.ledger, self.clock)
        self.scheduler = PersistentScheduler(
            self.db,
            self.ledger,
            self.objective_store,
            self.clock,
            condition_context_provider=self._build_objective_condition_context,
            post_tick_hook=self._on_scheduler_post_tick,
        )

        # 6. Corporate Adapters (STRICT: simulator_bundle ONLY in simulation mode!)
        self.adapter_registry = self._create_adapter_registry()

        # 7. AI Layer (Hermes isolated worker, LiteLLM direct, Simulator, Router)
        self.litellm_client = LiteLLMClient(self.config, self.secret_store)
        self.hermes_supervisor = HermesWorkerSupervisor(
            self.config,
            self.secret_store,
            self.clock,
            isolated_root=self.data_dir / "hermes_isolated",
        )
        self.hermes_coordinator = HermesCoordinator(
            self.hermes_supervisor,
            self.config,
            self.db,
            self.clock,
            prompt_defense=self.prompt_defense,
            secret_store=self.secret_store,
        )
        self.litellm_coordinator = DirectLiteLLMCoordinator(
            self.litellm_client,
            self.config,
            self.db,
            self.clock,
            prompt_defense=self.prompt_defense,
        )
        self.sim_coordinator: SimulatorCoordinator | None = (
            SimulatorCoordinator(
                self.nl_scheduler,
                self.clock,
                config=self.config,
                db=self.db,
            )
            if self.config.mode == "simulation"
            else None
        )
        self.coordinator_router = CoordinatorRouter(
            self.config,
            self.hermes_coordinator,
            self.litellm_coordinator,
            self.sim_coordinator,
            self.nl_scheduler,
            self.clock,
            db=self.db,
        )

        # 8. Messaging & Pipeline
        self.identity_registry = VirtualIdentityRegistry(self.config)
        self.capture_service = CaptureService(
            self.db, self.identity_registry, self.prompt_defense, self.clock
        )
        self.inbox = LocalAssistantInbox(
            self.db, self.clock, delivery_hook=self._mirror_message_to_outlook
        )
        self.notifications = NotificationDispatcher(
            self.db, self.clock, desktop_notifier=self._dispatch_desktop_notification
        )
        self.pipeline = JarvisPipeline(
            capture_service=self.capture_service,
            inbox=self.inbox,
            notifications=self.notifications,
            prompt_defense=self.prompt_defense,
            policy_gateway=self.policy_gateway,
            memory_store=self.memory_store,
            retriever=self.retriever,
            nl_scheduler=self.nl_scheduler,
            objective_store=self.objective_store,
            scheduler=self.scheduler,
            coordinator_router=self.coordinator_router,
            config=self.config,
            db=self.db,
            clock=self.clock,
            adapter_registry=self.adapter_registry,
        )

        # 9. All 8 Intelligence Services
        self.commitment_detector = CommitmentDetector(
            self.memory_store, self.nl_scheduler, self.clock
        )
        self.followup_monitor = FollowUpMonitor(
            self.db, self.calendar, self.objective_store, self.clock
        )
        self.contradiction_detector = ContradictionDetector(
            self.memory_store, self.retriever, self.clock
        )
        self.meeting_prep = MeetingPrepGenerator(
            self.memory_store, self.retriever, self.adapter_registry, self.clock
        )
        self.risk_analyzer = RiskAnalyzer(
            self.adapter_registry, self.memory_store, self.clock
        )
        self.briefing_generator = BriefingGenerator(
            self.db,
            self.calendar,
            self.memory_store,
            self.objective_store,
            self.adapter_registry,
            self.inbox,
            self.risk_analyzer,
            self.followup_monitor,
            self.clock,
        )
        self.knowledge_qa = PersonalKnowledgeQA(
            self.memory_store,
            self.retriever,
            self.clock,
            adapter_registry=self.adapter_registry,
        )
        self.preference_learner = PreferenceLearner(self.db, self.clock)

        # 10. Named Pipe IPC Server
        self.pipe_name: str | None = None
        self.ipc_server: NamedPipeServer | None = None
        if self.enable_ipc and sys.platform == "win32":
            self.pipe_name = pipe_name or default_pipe_name()
            self.ipc_server = NamedPipeServer(
                self.pipe_name,
                handler=self._handle_ipc_request,
            )

        # 11. Diagnostics & Exporter
        self.diagnostic_center = DiagnosticCenter(
            self.config,
            self.secret_store,
            self.db,
            self.clock,
            data_dir=self.data_dir,
            scheduler=self.scheduler,
            ipc_server=self.ipc_server,
            hermes_supervisor=self.hermes_supervisor,
            litellm_client=self.litellm_client,
            adapter_registry=self.adapter_registry,
            redactor=self.redactor,
            extra_secrets_provider=self.known_redaction_secrets,
        )
        self.diagnostic_exporter = DiagnosticExporter(
            self.diagnostic_center,
            self.config,
            self.secret_store,
            self.db,
            redactor=self.redactor,
            log_paths=(self.log_path,),
            extra_secrets_provider=self.known_redaction_secrets,
        )

        # 12. Localhost Dashboard HTTP Server
        clean_session_token = str(session_token or "").strip()
        self.session_token = clean_session_token or secrets.token_urlsafe(32)
        self.http_server: DashboardHttpServer | None = (
            DashboardHttpServer(
                self,
                host="127.0.0.1",
                port=http_port,
                session_token=self.session_token,
            )
            if self.enable_http
            else None
        )

    @staticmethod
    def _normalize_pi_planner_bridge(
        bridge: dict[str, str] | None,
    ) -> dict[str, str] | None:
        if not isinstance(bridge, dict):
            return None
        base_url = str(bridge.get("base_url") or "").strip()
        token = str(bridge.get("token") or "").strip()
        if not base_url and not token:
            return None
        return {"base_url": base_url, "token": token}

    def known_redaction_secrets(self) -> tuple[str, ...]:
        """Return DPAPI secrets plus active in-memory session and PI Planner bridge tokens."""
        secrets_list = list(self.secret_store.known_secret_values())
        if self.session_token:
            secrets_list.append(self.session_token)
        with self._bridge_lock:
            bridge = self._pi_planner_bridge
        if bridge and bridge.get("token"):
            secrets_list.append(bridge["token"])
        return tuple(s for s in secrets_list if s)

    def update_pi_planner_bridge(self, base_url: str, token: str) -> None:
        """Update PI Planner bridge credentials strictly in memory (never persisted)."""
        from adapters.pi_planner.client import validate_loopback_base_url

        clean_url = validate_loopback_base_url(base_url)
        clean_token = str(token or "").strip()
        old_registry: AdapterRegistry | None = None
        with self._bridge_lock:
            self._pi_planner_bridge = (
                {"base_url": clean_url, "token": clean_token}
                if (clean_url or clean_token)
                else None
            )
            adapter = self.adapter_registry.pi_planner
            mode = self.config.mode

        updater = getattr(adapter, "update_connection", None)
        if callable(updater):
            updater(clean_url, clean_token)
        elif mode == "production" and clean_url and clean_token:
            old_registry = self.adapter_registry
            self._rebind_adapter_registry(self._create_adapter_registry())
            if old_registry is not None:
                old_registry.close()

    def _rebind_adapter_registry(self, registry: AdapterRegistry) -> None:
        self.adapter_registry = registry
        self.meeting_prep.adapter_registry = registry
        self.risk_analyzer.adapter_registry = registry
        self.briefing_generator.adapter_registry = registry
        self.diagnostic_center.adapter_registry = registry
        self.knowledge_qa.adapter_registry = registry
        self.pipeline.adapter_registry = registry

    def _create_adapter_registry(self) -> AdapterRegistry:
        if self.config.mode == "simulation":
            from simulation.dataset import create_simulation_bundle

            sim_bundle = create_simulation_bundle(clock=self.clock, config=self.config)
            return AdapterRegistry(
                self.config,
                self.secret_store,
                self.clock,
                simulator_bundle=sim_bundle,
            )
        with self._bridge_lock:
            bridge = dict(self._pi_planner_bridge) if self._pi_planner_bridge else None
        return AdapterRegistry(
            self.config,
            self.secret_store,
            self.clock,
            pi_planner_bridge=bridge,
        )

    def set_desktop_notifier(
        self, notifier: Callable[[dict[str, Any]], None] | None
    ) -> None:
        self._desktop_notifier = notifier

    def publish_host_notification(self, payload: dict[str, Any]) -> None:
        """Redact and enqueue a notification event for embedded host SSE subscribers."""
        safe_payload = self.redactor.redact_dict(
            dict(payload), self.known_redaction_secrets()
        )
        with self._notifications_condition:
            self._host_notification_seq += 1
            self._host_notifications.append(
                {
                    "seq": self._host_notification_seq,
                    "data": safe_payload,
                }
            )
            self._notifications_condition.notify_all()

    def iter_host_notifications(
        self,
        cursor: int,
        stop_event: threading.Event,
        timeout: float = 5.0,
    ):
        """Yield redacted notification events after cursor; yield None on keepalive timeout."""
        last_seq = max(0, int(cursor))
        keepalive_wait = max(0.05, float(timeout))
        last_emit = time.monotonic()

        while True:
            if stop_event.is_set():
                return
            with self._notifications_condition:
                while not stop_event.is_set() and not self._notifications_stopped:
                    batch = [
                        ev for ev in self._host_notifications if ev["seq"] > last_seq
                    ]
                    if batch or (time.monotonic() - last_emit) >= keepalive_wait:
                        break
                    remaining = min(
                        0.2,
                        max(0.02, keepalive_wait - (time.monotonic() - last_emit)),
                    )
                    self._notifications_condition.wait(timeout=remaining)
                batch = [ev for ev in self._host_notifications if ev["seq"] > last_seq]
                is_stopping = stop_event.is_set() or self._notifications_stopped

            if batch:
                for ev in batch:
                    last_seq = int(ev["seq"])
                    yield ev
                last_emit = time.monotonic()
            if is_stopping:
                return
            if not batch and (time.monotonic() - last_emit) >= keepalive_wait:
                last_emit = time.monotonic()
                yield None

    def _dispatch_desktop_notification(self, payload: dict[str, Any]) -> None:
        if not self.config.ui.notifications_enabled:
            return
        if self._desktop_notifier is not None:
            try:
                self._desktop_notifier(payload)
            except Exception:
                pass

    @property
    def base_url(self) -> str:
        if self.http_server is None:
            return ""
        return self.http_server.base_url

    @property
    def dashboard_url(self) -> str:
        if self.http_server is None:
            return ""
        return self.http_server.dashboard_url

    def create_launch_url(self, route_hash: str = "") -> str:
        if self.http_server is None:
            return ""
        return self.http_server.launch_url(route_hash=route_hash)

    def start(self) -> None:
        with self._lifecycle_lock:
            if self._started:
                return
            self._stopped = False
            with self._notifications_condition:
                self._notifications_stopped = False
            if self.ipc_server is not None:
                self.ipc_server.start()
            if self.http_server is not None:
                self.http_server.start()
            if self.start_scheduler:
                self.scheduler.start_background()
            if self.start_hermes_async and self.config.hermes.enabled:
                self.hermes_supervisor.start_async()
            self._started = True

    def stop(self) -> None:
        with self._lifecycle_lock:
            if self._stopped:
                return
            self._stopped = True
            self._started = False

        # Cancel in-flight request tasks and wake SSE subscribers first.
        with self._tasks_lock:
            tasks = list(self._tasks.values())
        for task in tasks:
            task.cancel_event.set()
            with task.condition:
                task.condition.notify_all()
        with self._notifications_condition:
            self._notifications_stopped = True
            self._notifications_condition.notify_all()

        # Stop HTTP server (wakes & joins active SSE handlers cleanly).
        if self.http_server is not None:
            self.http_server.stop(timeout=5.0)

        # Join background request execution worker threads.
        current = threading.current_thread()
        for task in tasks:
            th = task.thread
            if th is not None and th is not current and th.is_alive():
                th.join(timeout=3.0)

        if self.ipc_server is not None:
            self.ipc_server.stop(timeout=5.0)
        self.scheduler.stop_background(timeout=5.0)
        try:
            self.hermes_supervisor.stop()
        except Exception:
            pass
        try:
            self.litellm_client.close()
        except Exception:
            pass
        try:
            self.adapter_registry.close()
        except Exception:
            pass
        try:
            self.db.close()
        except Exception:
            pass

    def __enter__(self) -> JarvisHost:
        self.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()

    def pause_automation(self) -> None:
        self.scheduler.pause_automation()

    def resume_automation(self) -> None:
        self.scheduler.resume_automation()

    def is_automation_paused(self) -> bool:
        return bool(self.scheduler.health_status().get("paused"))

    # ---- Request Task Registry & Execution ----

    def get_request_task(self, request_id: str) -> RequestTask | None:
        with self._tasks_lock:
            return self._tasks.get(request_id)

    def notify_all_request_waiters(self) -> None:
        with self._tasks_lock:
            tasks = list(self._tasks.values())
        for task in tasks:
            with task.condition:
                task.condition.notify_all()
        with self._notifications_condition:
            self._notifications_condition.notify_all()

    def get_request_status(self, request_id: str) -> dict[str, Any] | None:
        task = self.get_request_task(request_id)
        if task is not None:
            return task.to_summary()
        captured = self.capture_service.get_captured_by_request_id(request_id)
        if captured is None:
            return None
        status = str(captured.get("status") or "queued")
        done = status in ("completed", "failed", "cancelled", "awaiting_approval", "clarification")
        return {
            "ok": status != "failed",
            "request_id": request_id,
            "kind": captured.get("direction", "forward_to_jarvis"),
            "conversation_id": captured.get("conversation_id", ""),
            "state": status,
            "step": status.replace("_", " ").title(),
            "provisional_text": "",
            "done": done,
            "result": None,
            "error": None,
            "events_count": 0,
            "created_at": captured.get("created_at", ""),
            "updated_at": captured.get("created_at", ""),
        }

    def cancel_request(self, request_id: str) -> dict[str, Any]:
        task = self.get_request_task(request_id)
        if task is None:
            return {"ok": False, "found": False, "request_id": request_id, "cancelled": False}
        task.cancel_event.set()
        now = self.clock.iso_utc()
        with task.condition:
            if not task.done:
                task.state = "cancelled"
                task.step = "Cancellation requested"
            task.condition.notify_all()
        task.emit(
            "state",
            {"request_id": request_id, "state": task.state, "step": task.step},
            now,
        )
        return {
            "ok": True,
            "found": True,
            "request_id": request_id,
            "state": task.state,
            "cancelled": True,
        }

    def _mirror_message_to_outlook(
        self, msg: AssistantMessage, thread_meta: dict[str, Any]
    ) -> None:
        """Capture workers must acquire their own COM proxy in their own apartment."""
        outlook = self.adapter_registry.outlook
        from adapters.outlook.com_adapter import RealOutlookComAdapter

        try:
            if isinstance(outlook, RealOutlookComAdapter) and sys.platform == "win32":
                import pythoncom

                pythoncom.CoInitializeEx(pythoncom.COINIT_APARTMENTTHREADED)
                try:
                    self._deliver_outlook_copy(RealOutlookComAdapter(self.config, self.clock), msg, thread_meta)
                finally:
                    pythoncom.CoUninitialize()
            else:
                self._deliver_outlook_copy(outlook, msg, thread_meta)
        except Exception as exc:
            logger.warning("Outlook mirror unavailable (%s)", type(exc).__name__)

    def _deliver_outlook_copy(self, outlook: Any, msg: AssistantMessage, thread_meta: dict[str, Any]) -> None:
        st = outlook.status()
        if st.state in ("disconnected", "unsupported", "failed"):
            return
        orig_email = (
            thread_meta.get("original_email")
            if isinstance(thread_meta.get("original_email"), dict)
            else {}
        )
        resolved_ident = self.identity_registry.resolve(msg.sender_address)
        sender_name = msg.display_name or (
            resolved_ident.display_name
            if resolved_ident is not None
            else (self.config.virtual_identity.display_name or "Jarvis")
        )
        sender_email = (
            msg.sender_address
            or self.config.virtual_identity.email
            or "jarvis@ai.invalid"
        )
        conv_topic = str(
            thread_meta.get("conversation_topic")
            or orig_email.get("conversation_topic")
            or normalize_conversation_topic(
                str(orig_email.get("subject") or msg.subject)
            )
        ).strip()
        parent_idx = thread_meta.get("parent_conversation_index") or orig_email.get(
            "conversation_index"
        )
        in_reply_to = str(
            thread_meta.get("in_reply_to")
            or orig_email.get("internet_message_id")
            or ""
        ).strip()
        references = str(
            thread_meta.get("references") or in_reply_to or ""
        ).strip()
        ext_conv_id = str(
            thread_meta.get("external_conversation_id")
            or orig_email.get("external_conversation_id")
            or msg.conversation_id
        ).strip()
        outlook.create_local_assistant_message(
            {
                "message_id": msg.id,
                "jarvis_conversation_id": msg.conversation_id,
                "internet_message_id": f"<jarvis-{msg.id}@ai.invalid>",
                "conversation_id": ext_conv_id or msg.conversation_id,
                "subject": msg.subject,
                "body_text": msg.body_text,
                "body_html": msg.body_html,
                "sender_name": sender_name,
                "sender_address": sender_email,
                "unread": msg.unread,
                "received_at_utc": msg.created_at,
                "conversation_topic": conv_topic,
                "parent_conversation_index": parent_idx,
                "in_reply_to": in_reply_to,
                "references": references,
                "delivery_target": self.config.outlook.delivery_target,
                "use_received_email_msg_format": self.config.outlook.use_received_email_msg_format,
            }
        )

    def _on_scheduler_post_tick(self) -> None:
        if self.config.outlook.auto_reply_unanswered_emails:
            self.run_unanswered_followup_nudges()

    def run_unanswered_followup_nudges(
        self,
        conversations: list[dict[str, Any]] | None = None,
        threshold_business_hours: float | None = None,
    ) -> list[dict[str, Any]]:
        """Scan unanswered emails and deliver threaded RE: nudges from Jarvis into Outlook Inbox."""
        if not self.config.outlook.auto_reply_unanswered_emails and conversations is None:
            return []

        threshold = float(
            threshold_business_hours
            if threshold_business_hours is not None
            else self.config.outlook.unanswered_followup_business_hours
        )
        outlook = self.adapter_registry.outlook
        user_email = "me@corp.invalid"
        if hasattr(outlook, "get_current_user_email"):
            try:
                resolved = str(outlook.get_current_user_email() or "").strip()
                if resolved:
                    user_email = resolved
            except Exception:
                pass

        scan_input = conversations
        if scan_input is None:
            try:
                st = outlook.status()
                if st.state in ("disconnected", "unsupported", "failed"):
                    return []
                if (
                    self.config.mode == "production"
                    and not self.config.outlook.opt_in_mailbox_monitoring
                ):
                    return []
                inbox_msgs = outlook.list_messages(folder="Inbox", limit=100)
                try:
                    sent_msgs = outlook.list_messages(folder="Sent Items", limit=100)
                except Exception:
                    sent_msgs = []
                scan_input = [*inbox_msgs, *sent_msgs]
            except Exception as exc:
                logger.warning("Unanswered follow-up scan skipped safely: %s", exc)
                return []

        candidates = self.followup_monitor.scan_unanswered_emails(
            scan_input,
            threshold_business_hours=threshold,
            user_email=user_email,
            include_inbound=True,
            include_outbound=False,
        )
        delivered: list[dict[str, Any]] = []
        now_iso = self.clock.iso_utc()
        for item in candidates:
            conv_id = str(item.get("conversation_id") or "").strip()
            last_email = dict(item.get("last_email") or {})
            last_msg_id = str(
                last_email.get("message_id") or last_email.get("id") or ""
            ).strip()
            if not conv_id or not last_msg_id:
                continue

            dedup_key = f"unanswered_nudge:{conv_id}:{last_msg_id}"
            payload = self.followup_monitor.build_unanswered_reply_payload(
                last_email,
                float(item.get("elapsed_business_hours") or threshold),
                direction=str(item.get("direction") or "inbound"),
            )
            notif_id, inserted = self.notifications.emit(
                dedup_key=dedup_key,
                title=payload["subject"],
                body=payload["nudge_text"],
                conversation_id=conv_id,
                severity="info",
            )
            if not inserted:
                continue

            with self.db.transaction() as conn:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO conversations (
                        id, subject, external_conversation_id, virtual_identity,
                        status, revision, created_at, updated_at, metadata_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        conv_id,
                        payload["conversation_topic"] or payload["subject"],
                        str(last_email.get("external_conversation_id") or conv_id),
                        payload["sender_address"],
                        "open",
                        1,
                        now_iso,
                        now_iso,
                        json.dumps({"auto_nudge": True}, ensure_ascii=False),
                    ),
                )

            thread_meta = {
                "original_email": last_email,
                "external_conversation_id": str(
                    last_email.get("external_conversation_id") or conv_id
                ),
                "conversation_topic": payload["conversation_topic"],
                "parent_conversation_index": payload["parent_conversation_index"],
                "in_reply_to": payload["in_reply_to"],
                "references": payload["references"],
            }
            msg = self.inbox.deliver_message(
                conversation_id=conv_id,
                subject=payload["subject"],
                body_text=payload["body_text"],
                display_name=payload["sender_name"],
                sender_address=payload["sender_address"],
                request_id=dedup_key,
                body_html=payload["body_html"],
                source_message_id=last_msg_id,
                record_links=[
                    {
                        "kind": "followup_nudge",
                        "conversation_id": conv_id,
                        "last_message_id": last_msg_id,
                    }
                ],
                provisional=False,
                thread_meta=thread_meta,
            )
            delivered.append(
                {
                    "conversation_id": conv_id,
                    "last_message_id": last_msg_id,
                    "notification_id": notif_id,
                    "assistant_message_id": msg.id,
                    "subject": msg.subject,
                    "sender_address": msg.sender_address,
                    "elapsed_business_hours": item.get("elapsed_business_hours"),
                }
            )
        return delivered

    def _load_upcoming_meetings_safe(self) -> list[dict[str, Any]]:
        try:
            st = self.adapter_registry.outlook.status()
            if st.state in ("disconnected", "unsupported", "failed"):
                return []
            now = self.clock.now_utc()
            return self.adapter_registry.outlook.list_calendar_events(
                now - timedelta(hours=2),
                now + timedelta(days=14),
            )
        except Exception:
            return []

    def _run_captured_task(
        self,
        task: RequestTask,
        capture: CaptureResult,
        *,
        target_identity: str,
        subject: str,
        sender: str,
        outlook_message_id: str,
    ) -> dict[str, Any]:
        req_id = capture.request_id
        now = self.clock.iso_utc()
        if task.cancel_event.is_set():
            self.capture_service.update_status(req_id, "cancelled")
            with task.condition:
                task.state = "cancelled"
                task.step = "Cancelled before execution"
                task.done = True
            task.emit(
                "done",
                {"request_id": req_id, "conversation_id": capture.conversation_id, "state": "cancelled"},
                now,
            )
            return task.to_summary()

        with task.condition:
            task.state = "running"
            task.step = "Running coordinator and policy checks"
        task.emit(
            "step",
            {
                "request_id": req_id,
                "conversation_id": capture.conversation_id,
                "state": "running",
                "step": task.step,
            },
            self.clock.iso_utc(),
        )

        def _on_delta(chunk: str) -> None:
            if not chunk:
                return
            with task.condition:
                task.provisional_chunks.append(chunk)
            task.emit(
                "delta",
                {"request_id": req_id, "text": chunk, "provisional": True},
                self.clock.iso_utc(),
            )

        try:
            ref_meetings = self._load_upcoming_meetings_safe()
            pipe_res = self.pipeline._run_pipeline(
                capture=capture,
                target_identity=target_identity,
                subject=subject,
                sender=sender,
                outlook_message_id=outlook_message_id,
                reference_meetings=ref_meetings,
                stream_callback=_on_delta,
                cancel_event=task.cancel_event,
            )
            serialized = _serialize_pipeline_result(pipe_res)
            cancelled = (
                task.cancel_event.is_set()
                or pipe_res.coordinator_result.failure_code == REQUEST_CANCELLED
            )
            final_state = (
                "cancelled"
                if cancelled
                else ("completed" if pipe_res.status == "replayed" else pipe_res.status)
            )
            if cancelled:
                self.capture_service.update_status(req_id, "cancelled")
                serialized["status"] = "cancelled"
                serialized["ok"] = False

            with task.condition:
                task.state = final_state
                task.step = final_state.replace("_", " ").title()
                task.result = serialized
                task.done = True
            task.emit(
                "done",
                {
                    "request_id": req_id,
                    "conversation_id": capture.conversation_id,
                    "state": final_state,
                    "result": serialized,
                },
                self.clock.iso_utc(),
            )
            return serialized
        except Exception as exc:
            err_dict = (
                exc.to_dict()
                if isinstance(exc, JarvisError)
                else {
                    "code": "EXECUTION_FAILED",
                    "message": self.redactor.redact_text(
                        str(exc), tuple(self.secret_store.known_secret_values())
                    ),
                }
            )
            self.capture_service.update_status(req_id, "failed")
            with task.condition:
                task.state = "failed"
                task.step = "Execution failed"
                task.error = err_dict
                task.done = True
            task.emit(
                "done",
                {
                    "request_id": req_id,
                    "conversation_id": capture.conversation_id,
                    "state": "failed",
                    "error": err_dict,
                },
                self.clock.iso_utc(),
            )
            return {
                "ok": False,
                "request_id": req_id,
                "conversation_id": capture.conversation_id,
                "status": "failed",
                "error": err_dict,
            }

    def _acquire_task_slot(
        self, req_id: str, *, kind: str, conversation_id: str, step: str
    ) -> tuple[RequestTask | None, RequestTask | None]:
        """Atomically reuse an active/completed RequestTask or register a new slot."""
        now = self.clock.iso_utc()
        with self._tasks_lock:
            existing = self._tasks.get(req_id)
            if existing is not None:
                with existing.condition:
                    is_failed = existing.done and existing.state == "failed"
                if not is_failed:
                    return existing, None
            task = RequestTask(
                request_id=req_id,
                kind=kind,
                conversation_id=conversation_id,
                state="capturing",
                step=step,
                created_at=now,
                updated_at=now,
            )
            self._tasks[req_id] = task
            return None, task

    @staticmethod
    def _reuse_existing_task_response(
        existing: RequestTask, *, async_exec: bool
    ) -> dict[str, Any]:
        with existing.condition:
            deadline = time.monotonic() + (30.0 if not async_exec else 2.0)
            while True:
                if async_exec:
                    if existing.state != "capturing" or existing.done:
                        break
                elif existing.done:
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                existing.condition.wait(timeout=min(0.2, remaining))

            if existing.done and existing.result is not None and not async_exec:
                res = dict(existing.result)
                res["replayed"] = True
                return res
            if existing.done and existing.result is not None:
                return {
                    "ok": bool(existing.result.get("ok", True)),
                    "status": existing.state,
                    "request_id": existing.request_id,
                    "conversation_id": existing.conversation_id,
                    "message_id": "",
                    "replayed": True,
                    "stream_url": f"/api/requests/{existing.request_id}/stream",
                    "result": dict(existing.result),
                }
            return {
                "ok": existing.error is None,
                "status": existing.state if existing.done else "queued",
                "request_id": existing.request_id,
                "conversation_id": existing.conversation_id,
                "message_id": "",
                "replayed": True,
                "stream_url": f"/api/requests/{existing.request_id}/stream",
            }

    def submit_forward_request(
        self,
        *,
        user_instruction: str,
        original_email: dict[str, Any] | None = None,
        attachments: Sequence[dict[str, Any]] = (),
        request_id: str | None = None,
        target_identity: str = "jarvis@ai.invalid",
        conversation_id: str | None = None,
        async_exec: bool = True,
    ) -> dict[str, Any]:
        req_id = request_id or new_id("req")
        existing, task = self._acquire_task_slot(
            req_id,
            kind="forward_to_jarvis",
            conversation_id=conversation_id or "",
            step="Capturing message locally",
        )
        if existing is not None:
            return self._reuse_existing_task_response(existing, async_exec=async_exec)
        assert task is not None
        task.emit(
            "state",
            {"request_id": req_id, "state": "capturing", "step": task.step},
            task.created_at,
        )

        try:
            capture = self.capture_service.capture_forward_to_jarvis(
                user_instruction=user_instruction,
                original_email=original_email,
                attachments=attachments,
                request_id=req_id,
                target_identity=target_identity,
                conversation_id=conversation_id,
            )
        except Exception as exc:
            with task.condition:
                task.state = "failed"
                task.step = "Capture failed"
                task.error = exc.to_dict() if isinstance(exc, JarvisError) else {"message": str(exc)}
                task.done = True
            task.emit("done", {"request_id": req_id, "state": "failed", "error": task.error}, self.clock.iso_utc())
            raise

        with task.condition:
            task.conversation_id = capture.conversation_id
            task.state = "queued"
            task.step = "Durably captured and queued"
        task.emit(
            "state",
            {
                "request_id": capture.request_id,
                "conversation_id": capture.conversation_id,
                "state": "queued",
                "step": task.step,
            },
            self.clock.iso_utc(),
        )

        orig = original_email or {}
        subject = preserve_zwnj(str(orig.get("subject") or ""))
        sender = str(orig.get("sender") or "")
        outlook_message_id = str(orig.get("outlook_message_id") or orig.get("message_id") or "")

        if async_exec:
            worker = threading.Thread(
                target=self._run_captured_task,
                args=(task, capture),
                kwargs={
                    "target_identity": target_identity,
                    "subject": subject,
                    "sender": sender,
                    "outlook_message_id": outlook_message_id,
                },
                name=f"jarvis-req-{req_id[:12]}",
                daemon=True,
            )
            task.thread = worker
            worker.start()
            return {
                "ok": True,
                "status": "queued",
                "request_id": capture.request_id,
                "conversation_id": capture.conversation_id,
                "message_id": capture.message_id,
                "replayed": capture.replayed,
                "stream_url": f"/api/requests/{capture.request_id}/stream",
            }

        return self._run_captured_task(
            task,
            capture,
            target_identity=target_identity,
            subject=subject,
            sender=sender,
            outlook_message_id=outlook_message_id,
        )

    def submit_reply_request(
        self,
        *,
        conversation_id: str,
        user_instruction: str,
        parent_message_id: str | None = None,
        request_id: str | None = None,
        target_identity: str | None = None,
        async_exec: bool = True,
    ) -> dict[str, Any]:
        req_id = request_id or new_id("req")
        existing, task = self._acquire_task_slot(
            req_id,
            kind="reply_to_jarvis",
            conversation_id=conversation_id,
            step="Capturing reply locally",
        )
        if existing is not None:
            return self._reuse_existing_task_response(existing, async_exec=async_exec)
        assert task is not None
        task.emit(
            "state",
            {"request_id": req_id, "state": "capturing", "step": task.step},
            task.created_at,
        )

        try:
            capture = self.capture_service.capture_reply_to_jarvis(
                conversation_id=conversation_id,
                user_instruction=user_instruction,
                parent_message_id=parent_message_id,
                request_id=req_id,
                target_identity=target_identity,
            )
        except Exception as exc:
            with task.condition:
                task.state = "failed"
                task.step = "Capture failed"
                task.error = exc.to_dict() if isinstance(exc, JarvisError) else {"message": str(exc)}
                task.done = True
            task.emit("done", {"request_id": req_id, "state": "failed", "error": task.error}, self.clock.iso_utc())
            raise

        with self.db.transaction() as conn:
            conv_row = conn.execute(
                "SELECT subject, virtual_identity FROM conversations WHERE id = ?",
                (capture.conversation_id,),
            ).fetchone()
        subject = str(conv_row["subject"] or "") if conv_row else ""
        resolved_identity = (
            target_identity
            or (str(conv_row["virtual_identity"] or "") if conv_row else "")
            or self.config.virtual_identity.email
        )

        with task.condition:
            task.conversation_id = capture.conversation_id
            task.state = "queued"
            task.step = "Reply durably captured and queued"
        task.emit(
            "state",
            {
                "request_id": capture.request_id,
                "conversation_id": capture.conversation_id,
                "state": "queued",
                "step": task.step,
            },
            self.clock.iso_utc(),
        )

        if async_exec:
            worker = threading.Thread(
                target=self._run_captured_task,
                args=(task, capture),
                kwargs={
                    "target_identity": resolved_identity,
                    "subject": subject,
                    "sender": "",
                    "outlook_message_id": parent_message_id or "",
                },
                name=f"jarvis-req-{req_id[:12]}",
                daemon=True,
            )
            task.thread = worker
            worker.start()
            return {
                "ok": True,
                "status": "queued",
                "request_id": capture.request_id,
                "conversation_id": capture.conversation_id,
                "message_id": capture.message_id,
                "replayed": capture.replayed,
                "stream_url": f"/api/requests/{capture.request_id}/stream",
            }

        return self._run_captured_task(
            task,
            capture,
            target_identity=resolved_identity,
            subject=subject,
            sender="",
            outlook_message_id=parent_message_id or "",
        )

    # ---- Named Pipe IPC Handler (Standard Envelope + C# PipeAck Compatibility) ----

    def _ipc_envelope(
        self,
        *,
        ok: bool,
        request_id: str,
        status: str,
        data: dict[str, Any] | None = None,
        error: dict[str, Any] | None = None,
        conversation_id: str = "",
        error_code: str = "",
        error_message: str = "",
    ) -> dict[str, Any]:
        resp = build_response(
            ok=ok,
            request_id=request_id,
            status=status,
            data=data,
            error=error,
        )
        # Populate top-level fields required by C# adapters/outlook_addin/NamedPipeClient.cs (PipeAck)
        resp["conversation_id"] = conversation_id
        resp["error_code"] = error_code
        resp["error_message"] = error_message
        return resp

    def _capture_outlook_send(self, req_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        if self.config.outlook.allow_itemsend_interception is not True:
            raise ValueError("Enable local Send capture in Jarvis Outlook settings or use the Jarvis ribbon.")
        target = str(payload.get("target_identity") or "").strip().lower()
        if not re.fullmatch(r"[a-z0-9._+-]+@ai\.invalid", target) or not self.identity_registry.resolve(target):
            raise ValueError("Choose one enabled Jarvis address.")
        subject = str(payload.get("subject") or "").strip()
        body = str(payload.get("body_text") or "")
        instruction, quote = split_instruction_and_quoted(body)
        instruction = instruction.strip()
        parent_id = str(payload.get("in_reply_to") or "").strip()
        forward = re.match(r"^(?:fw|fwd|باز[\s\u200c]*ارسال|ارسال مجدد|هدایت)\s*[:：]", subject, re.I)
        reply = re.match(r"^(?:re|پاسخ)\s*[:：]", subject, re.I)
        if not instruction or ((forward or reply or parent_id) and not quote):
            raise ValueError("Write above the original message. If headers are missing, use the Jarvis ribbon.")
        if not forward and (reply or parent_id):
            match = re.fullmatch(r"<jarvis-(amsg_[a-zA-Z0-9_-]+)@ai\.invalid>", parent_id)
            parent = self.inbox.get_message(match[1]) if match else None
            if not parent or parent.provisional or parent.sender_address.lower() != target:
                raise ValueError("Cannot verify the original Jarvis message. Select it and use Reply to Jarvis.")
            result = self.submit_reply_request(
                conversation_id=parent.conversation_id, parent_message_id=parent.id,
                user_instruction=instruction, target_identity=target, request_id=req_id,
            )
        else:
            result = self.submit_forward_request(
                user_instruction=instruction, target_identity=target, request_id=req_id,
                original_email={"subject": subject or "Message to Jarvis", "body_text": quote,
                                "conversation_id": str(payload.get("conversation_id") or "")},
            )
        stored = self.capture_service.get_captured_by_request_id(req_id)
        if not stored or not result.get("ok") or stored["conversation_id"] != result["conversation_id"]:
            raise ValueError("Local capture could not be confirmed. Keep the draft and check Jarvis.")
        return self._ipc_envelope(ok=True, request_id=req_id, status="queued", data=result,
                                  conversation_id=result["conversation_id"])

    def _handle_ipc_request(self, raw: dict[str, Any]) -> dict[str, Any]:
        norm = normalize_request(raw)
        req_id = norm["request_id"] or new_id("ipc")
        action = norm["action"].strip().lower()
        payload = norm["payload"]

        if action not in ALLOWED_IPC_ACTIONS:
            return self._ipc_envelope(
                ok=False,
                request_id=req_id,
                status="error",
                error={"code": "IPC_INVALID_ACTION", "message": f"Unsupported action: {action!r}"},
                error_code="IPC_INVALID_ACTION",
                error_message=f"Unsupported IPC action: {action}",
            )

        try:
            if action == "outlook_send":
                return self._capture_outlook_send(req_id, payload)

            if action == "ping":
                return self._ipc_envelope(
                    ok=True,
                    request_id=req_id,
                    status="ok",
                    data={
                        "pong": True,
                        "allow_itemsend_interception": self.config.outlook.allow_itemsend_interception is True,
                        "app_name": APP_NAME,
                        "app_version": APP_VERSION,
                        "mode": self.config.mode,
                        "timestamp_utc": self.clock.iso_utc(),
                    },
                )

            if action == "status":
                return self._ipc_envelope(
                    ok=True,
                    request_id=req_id,
                    status="ok",
                    data=self.get_overview_data(),
                )

            if action == "forward_to_jarvis":
                raw_conv_id = str(payload.get("conversation_id") or "").strip()
                orig_email = payload.get("original_email")
                if orig_email is None and any(
                    payload.get(k)
                    for k in (
                        "subject",
                        "sender",
                        "outlook_message_id",
                        "original_timestamp",
                        "quoted_body",
                        "body_text",
                        "conversation_id",
                    )
                ):
                    orig_email = {
                        "subject": str(payload.get("subject") or ""),
                        "sender": str(payload.get("sender") or ""),
                        "outlook_message_id": str(payload.get("outlook_message_id") or ""),
                        "original_timestamp": str(payload.get("original_timestamp") or ""),
                        "body_text": str(payload.get("quoted_body") or payload.get("body_text") or ""),
                        "conversation_id": raw_conv_id if not raw_conv_id.startswith("conv_") else "",
                    }
                elif isinstance(orig_email, dict) and raw_conv_id and not raw_conv_id.startswith("conv_"):
                    if not orig_email.get("conversation_id") and not orig_email.get("external_conversation_id"):
                        orig_email = dict(orig_email)
                        orig_email["conversation_id"] = raw_conv_id
                jarvis_conv_id = raw_conv_id if raw_conv_id.startswith("conv_") else None
                res = self.submit_forward_request(
                    user_instruction=str(payload.get("user_instruction") or ""),
                    original_email=orig_email,
                    attachments=payload.get("attachments") or (),
                    request_id=req_id,
                    target_identity=str(
                        payload.get("target_identity") or self.config.virtual_identity.email
                    ),
                    conversation_id=jarvis_conv_id,
                    async_exec=True,
                )
                return self._ipc_envelope(
                    ok=True,
                    request_id=res["request_id"],
                    status="queued",
                    data=res,
                    conversation_id=str(res.get("conversation_id") or ""),
                )

            if action == "reply_to_jarvis":
                res = self.submit_reply_request(
                    conversation_id=str(payload.get("conversation_id") or ""),
                    user_instruction=str(payload.get("user_instruction") or ""),
                    parent_message_id=payload.get("parent_message_id")
                    or payload.get("outlook_message_id"),
                    request_id=req_id,
                    target_identity=payload.get("target_identity") or None,
                    async_exec=True,
                )
                return self._ipc_envelope(
                    ok=True,
                    request_id=res["request_id"],
                    status="queued",
                    data=res,
                    conversation_id=str(res.get("conversation_id") or ""),
                )

            # mixed_recipient_check
            recipients = payload.get("recipients")
            if recipients is None:
                recipients = payload.get("to") or []
            decision = self.capture_service.evaluate_mixed_recipients(
                recipients=list(recipients),
                subject=str(payload.get("subject") or ""),
                body=str(payload.get("body") or ""),
                cc=list(payload.get("cc") or ()),
                bcc=list(payload.get("bcc") or ()),
            )
            return self._ipc_envelope(
                ok=True,
                request_id=req_id,
                status="ok",
                data={
                    "blocked": decision.blocked,
                    "virtual_recipients": decision.virtual_recipients,
                    "real_recipients": decision.real_recipients,
                    "sanitized_draft": decision.sanitized_draft,
                    "requires_explicit_confirmation": decision.requires_explicit_confirmation,
                    "message": decision.message,
                },
            )
        except JarvisError as exc:
            return self._ipc_envelope(
                ok=False,
                request_id=req_id,
                status="error",
                error=exc.to_dict(),
                error_code=exc.code,
                error_message=exc.user_message,
            )
        except Exception as exc:
            safe_msg = self.redactor.redact_text(
                str(exc), tuple(self.secret_store.known_secret_values())
            )
            return self._ipc_envelope(
                ok=False,
                request_id=req_id,
                status="error",
                error={"code": "IPC_HANDLER_ERROR", "message": safe_msg},
                error_code="IPC_HANDLER_ERROR",
                error_message=safe_msg,
            )

    # ---- Objective Evaluation & Condition Context ----

    @staticmethod
    def _parse_context_utc(raw: Any) -> datetime | None:
        if isinstance(raw, datetime):
            return raw.replace(tzinfo=timezone.utc) if raw.tzinfo is None else raw.astimezone(timezone.utc)
        if isinstance(raw, str) and raw.strip():
            text = raw.strip()
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            try:
                parsed = datetime.fromisoformat(text)
            except ValueError:
                return None
            return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)
        return None

    @staticmethod
    def _collect_spec_targets(spec: Any) -> dict[str, Any]:
        issue_keys: list[str] = []
        teams: list[str] = []
        meeting_ids: list[str] = []
        conversation_ids: list[str] = []
        sent_at_values: list[str] = []
        expected_responders: list[str] = []
        has_reply_or_unanswered = False

        def _append_unique(bucket: list[str], val: Any) -> None:
            text = str(val or "").strip()
            if text and text not in bucket:
                bucket.append(text)

        def _walk(node: Any) -> None:
            nonlocal has_reply_or_unanswered
            if isinstance(node, list):
                for item in node:
                    _walk(item)
                return
            if not isinstance(node, dict):
                return
            node_type = str(node.get("type") or "").strip().lower()
            if node_type in ("unanswered_email", "unanswered_elapsed", "reply_received"):
                has_reply_or_unanswered = True
            _append_unique(issue_keys, node.get("issue_key"))
            _append_unique(teams, node.get("team"))
            _append_unique(meeting_ids, node.get("meeting_id"))
            _append_unique(conversation_ids, node.get("conversation_id"))
            _append_unique(sent_at_values, node.get("sent_at_utc") or node.get("since_utc"))
            _append_unique(expected_responders, node.get("expected_responder"))
            if "condition" in node:
                _walk(node.get("condition"))
            if "conditions" in node:
                _walk(node.get("conditions"))

        _walk(spec)
        return {
            "issue_keys": issue_keys,
            "teams": teams,
            "meeting_ids": meeting_ids,
            "conversation_ids": conversation_ids,
            "sent_at_values": sent_at_values,
            "expected_responders": expected_responders,
            "has_reply_or_unanswered": has_reply_or_unanswered,
        }

    def _build_objective_condition_context(self, obj: ObjectiveRecord) -> dict[str, Any]:
        spec = obj.monitoring_spec or {}
        now_utc = self.clock.now_utc()
        context: dict[str, Any] = {
            "now_utc": now_utc.isoformat(),
            "objective_id": obj.id,
            "calendar": self.calendar,
        }
        targets = self._collect_spec_targets(spec)

        # 1. Jira issues & dependencies
        issue_keys = [
            k for k in targets["issue_keys"] if k not in ("current_issue", "successor")
        ]
        if issue_keys:
            try:
                jira = self.adapter_registry.jira
                if jira.status().state not in ("disconnected", "unsupported", "failed"):
                    jira_issues: dict[str, Any] = {}
                    all_preds: list[dict[str, Any]] = []
                    all_succs: list[dict[str, Any]] = []
                    seen_preds: set[str] = set()
                    seen_succs: set[str] = set()
                    for key in issue_keys:
                        issue = jira.get_issue(key)
                        if issue is not None:
                            jira_issues[key] = issue
                            context.setdefault("issue", issue)
                        deps = jira.get_dependencies(key)
                        for p in deps.get("predecessors", []) or []:
                            pk = str(p.get("key") or "")
                            if not pk or pk not in seen_preds:
                                if pk:
                                    seen_preds.add(pk)
                                all_preds.append(p)
                        for s in deps.get("successors", []) or []:
                            sk = str(s.get("key") or "")
                            if not sk or sk not in seen_succs:
                                if sk:
                                    seen_succs.add(sk)
                                all_succs.append(s)
                    if jira_issues:
                        context["jira_issues"] = jira_issues
                    context["predecessors"] = all_preds
                    context["successors"] = all_succs
            except Exception:
                pass

        # 2. Team capacity from SQL Server
        teams = targets["teams"]
        if teams:
            try:
                sql = self.adapter_registry.sqlserver
                if sql.status().state not in ("disconnected", "unsupported", "failed"):
                    capacities: dict[str, float] = {}
                    for team in teams:
                        rows = sql.execute_registered_query("team_capacity_summary", {"team": team})
                        if rows:
                            pct = float(rows[0].get("capacity_pct") or 0.0)
                            capacities[team] = pct
                    if capacities:
                        context["team_capacities"] = capacities
                        context["capacity_pct"] = max(capacities.values())
            except Exception:
                pass

        # 3. Calendar meetings for meeting_offset conditions
        meeting_ids = targets["meeting_ids"]
        if meeting_ids:
            try:
                outlook = self.adapter_registry.outlook
                if outlook.status().state not in ("disconnected", "unsupported", "failed"):
                    events = outlook.list_calendar_events(
                        now_utc - timedelta(days=1),
                        now_utc + timedelta(days=30),
                    )
                    context["meetings"] = events
                    if len(meeting_ids) == 1:
                        for ev in events:
                            if str(ev.get("id")) == meeting_ids[0]:
                                context["meeting"] = ev
                                break
            except Exception:
                pass

        # 4. Unanswered email / reply_received tracking
        conv_ids = list(targets["conversation_ids"])
        if targets["has_reply_or_unanswered"] and not conv_ids and obj.conversation_id:
            conv_ids.append(obj.conversation_id)

        sent_dt: datetime | None = None
        for raw_sent in targets["sent_at_values"]:
            parsed_sent = self._parse_context_utc(raw_sent)
            if parsed_sent is not None and (sent_dt is None or parsed_sent < sent_dt):
                sent_dt = parsed_sent
        if sent_dt is not None:
            context["sent_at_utc"] = sent_dt.isoformat()
            context["elapsed_business_hours"] = float(
                self.calendar.working_hours_between(sent_dt, now_utc)
            )
            context["elapsed_hours"] = (now_utc - sent_dt).total_seconds() / 3600.0

        if conv_ids or targets["has_reply_or_unanswered"]:
            replies: list[dict[str, Any]] = []
            expected_lower = (
                targets["expected_responders"][0].lower()
                if targets["expected_responders"]
                else ""
            )
            try:
                outlook = self.adapter_registry.outlook
                if conv_ids and outlook.status().state not in ("disconnected", "unsupported", "failed"):
                    for cid in conv_ids:
                        for msg in outlook.get_conversation(cid):
                            direction = str(msg.get("direction") or "").strip().lower()
                            if direction == "outbound":
                                continue
                            folder = str(
                                msg.get("folder") or msg.get("folder_name") or ""
                            ).strip().lower()
                            if folder in {
                                "sent",
                                "sent items",
                                "sent mail",
                                "jarvis inbox",
                                "drafts",
                                "deleted items",
                            } or msg.get("is_local_pst") or msg.get("is_jarvis_assistant"):
                                continue
                            sender = str(msg.get("sender") or "").strip().lower()
                            if sender.endswith("@ai.invalid"):
                                continue
                            if expected_lower and sender and (
                                expected_lower not in sender and sender not in expected_lower
                            ):
                                continue
                            if sent_dt is not None:
                                msg_dt = self._parse_context_utc(
                                    msg.get("received_at_utc")
                                    or msg.get("sent_at_utc")
                                    or msg.get("created_at")
                                )
                                if msg_dt is not None and msg_dt <= sent_dt:
                                    continue
                            replies.append(msg)
            except Exception:
                pass
            context["replies"] = replies
            context["reply_received"] = bool(replies)

        return context

    def evaluate_objective_now(self, objective_id: str) -> dict[str, Any]:
        obj = self.objective_store.get_objective(objective_id)
        if obj is None:
            raise JarvisError(
                component="app",
                code="MEMORY_NOT_FOUND",
                technical_message=f"Objective not found: {objective_id}",
                user_message="The requested objective was not found.",
            )
        spec = obj.monitoring_spec or {}
        matched = False
        summary = "Manual evaluation completed."
        if spec:
            context = self._build_objective_condition_context(obj)
            ev = self.scheduler.evaluator.evaluate(spec, context, self.clock)
            matched = bool(ev.matched)
            summary = ev.summary
        updated = self.objective_store.record_evaluation(
            obj.id,
            outcome_summary=summary,
            next_evaluation_utc="" if matched else None,
            failed=False,
            expected_revision=obj.revision,
        )
        if matched and updated.state != "failed":
            self.notifications.emit(
                dedup_key=f"objective:{obj.id}:manual_match:{updated.revision}",
                title=f"Condition met: {obj.title}",
                body=summary,
                conversation_id=obj.conversation_id or None,
                objective_id=obj.id,
            )
        return {
            "ok": True,
            "matched": matched,
            "summary": summary,
            "objective": updated.to_dict(),
        }

    # ---- Dashboard / UI Data Queries ----

    def _litellm_non_blocking_status(self) -> dict[str, Any]:
        api_key_set = bool((self.secret_store.get_secret("litellm_api_key") or "").strip())
        base = {
            "component": "litellm",
            "state": (
                str(self._last_litellm_probe.get("state"))
                if self._last_litellm_probe
                else ("configured" if api_key_set else "untested")
            ),
            "base_url": self.config.litellm.base_url,
            "default_model": self.config.litellm.default_model,
            "fast_model": self.config.litellm.fast_model,
            "reasoning_model": self.config.litellm.reasoning_model,
            "api_key_configured": api_key_set,
            "verify_tls": bool(self.config.litellm.verify_tls),
            "models_count": int(self._last_litellm_probe.get("models_count", 0))
            if self._last_litellm_probe
            else 0,
            "error_code": str(self._last_litellm_probe.get("error_code") or "")
            if self._last_litellm_probe
            else "",
        }
        return base

    def get_overview_data(self) -> dict[str, Any]:
        adapter_statuses = {
            name: st.to_dict() for name, st in self.adapter_registry.all_statuses().items()
        }
        hermes_health = self.hermes_supervisor.health_status()
        litellm_health = self._litellm_non_blocking_status()
        scheduler_health = self.scheduler.health_status()
        ipc_health = (
            self.ipc_server.health_status()
            if self.ipc_server is not None
            else {"running": False, "pipe_name": "", "owner_sid_restricted": True}
        )
        active_objs = self.objective_store.list_objectives(
            states=(
                "new",
                "planning",
                "active",
                "waiting_for_event",
                "waiting_for_information",
                "waiting_for_approval",
                "at_risk",
                "blocked",
                "paused",
            ),
            limit=50,
        )
        upcoming_reminders = self.scheduler.list_reminders(status="scheduled")[:25]
        pending_approvals = self.approvals.list_approvals(status="pending")
        unread_inbox = self.inbox.list_messages(unread_only=True, limit=50)
        recent_notifications = self.notifications.list_notifications(limit=20)
        activity_data = self.get_activity_data(limit=20)

        with self._tasks_lock:
            bg_ops = [t.to_summary() for t in list(self._tasks.values())[-20:]]

        warnings: list[str] = []
        if self.config.mode == "simulation":
            warnings.append("Simulation Mode active: synthetic corporate data is in use.")
        if scheduler_health.get("paused"):
            warnings.append("Background automation is currently paused.")
        if pending_approvals:
            warnings.append(
                f"{len(pending_approvals)} pending approval(s) require your explicit review."
            )
        if hermes_health.get("state") in ("degraded", "isolation_failed", "unavailable"):
            warnings.append(f"Hermes worker status: {hermes_health.get('state')}.")
        if adapter_statuses.get("outlook", {}).get("state") in ("disconnected", "failed"):
            warnings.append("Outlook adapter is disconnected.")
        pi_status = adapter_statuses.get("pi_planner", {})
        if pi_status.get("state") == "real" and (pi_status.get("details") or {}).get("fresh") is False:
            warnings.append("PI Planner snapshot data is stale.")

        with self.db.transaction() as conn:
            conv_count = int(conn.execute("SELECT COUNT(*) FROM conversations").fetchone()[0])
            mem_count = int(
                conn.execute("SELECT COUNT(*) FROM memories WHERE valid = 1").fetchone()[0]
            )

        return {
            "ok": True,
            "app_name": APP_NAME,
            "app_version": APP_VERSION,
            "mode": self.config.mode,
            "coordinator_backend": self.config.coordinator_backend,
            "first_run_completed": bool(self.config.ui.first_run_completed),
            "automation_paused": bool(scheduler_health.get("paused")),
            "outlook": adapter_statuses.get("outlook", {}),
            "pi_planner": adapter_statuses.get("pi_planner", {}),
            "adapters": adapter_statuses,
            "hermes": hermes_health,
            "litellm": litellm_health,
            "ipc": ipc_health,
            "scheduler": scheduler_health,
            "active_objectives": [o.to_dict() for o in active_objs],
            "upcoming_reminders": [r.to_dict() for r in upcoming_reminders],
            "pending_approvals": [a.to_dict() for a in pending_approvals],
            "unread_inbox_count": len(unread_inbox),
            "recent_notifications": recent_notifications,
            "recent_activity": activity_data["activity"],
            "warnings": warnings,
            "background_operations": bg_ops,
            "counts": {
                "conversations": conv_count,
                "memories": mem_count,
                "active_objectives": len(active_objs),
                "upcoming_reminders": len(upcoming_reminders),
                "pending_approvals": len(pending_approvals),
                "unread_inbox": len(unread_inbox),
            },
        }

    def list_conversations(self, *, query: str = "", limit: int = 100) -> list[dict[str, Any]]:
        q = preserve_zwnj(query or "").strip()
        matched_ids: set[str] | None = None
        if q:
            matched_ids = set()
            for msg in self.inbox.search_messages(q, limit=max(20, limit)):
                matched_ids.add(msg.conversation_id)
            like = f"%{q}%"
            with self.db.transaction() as conn:
                for row in conn.execute(
                    "SELECT id FROM conversations WHERE subject LIKE ? LIMIT ?",
                    (like, int(limit)),
                ).fetchall():
                    matched_ids.add(str(row["id"]))
                for row in conn.execute(
                    "SELECT DISTINCT conversation_id FROM captured_messages WHERE subject LIKE ? OR user_instruction LIKE ? LIMIT ?",
                    (like, like, int(limit)),
                ).fetchall():
                    matched_ids.add(str(row["conversation_id"]))

        with self.db.transaction() as conn:
            if matched_ids is not None:
                if not matched_ids:
                    return []
                placeholders = ",".join("?" for _ in matched_ids)
                rows = conn.execute(
                    f"""
                    SELECT * FROM conversations
                    WHERE id IN ({placeholders})
                    ORDER BY updated_at DESC
                    LIMIT ?
                    """,
                    (*sorted(matched_ids), int(limit)),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?",
                    (int(limit),),
                ).fetchall()

            results: list[dict[str, Any]] = []
            for row in rows:
                cid = str(row["id"])
                cap_count = int(
                    conn.execute(
                        "SELECT COUNT(*) FROM captured_messages WHERE conversation_id = ?",
                        (cid,),
                    ).fetchone()[0]
                )
                reply_count = int(
                    conn.execute(
                        "SELECT COUNT(*) FROM assistant_messages WHERE conversation_id = ?",
                        (cid,),
                    ).fetchone()[0]
                )
                last_reply = conn.execute(
                    """
                    SELECT body_text FROM assistant_messages
                    WHERE conversation_id = ?
                    ORDER BY created_at DESC, rowid DESC
                    LIMIT 1
                    """,
                    (cid,),
                ).fetchone()
                preview = str(last_reply["body_text"])[:180] if last_reply else ""
                subject = str(row["subject"] or "")
                results.append(
                    {
                        "id": cid,
                        "subject": subject,
                        "virtual_identity": str(row["virtual_identity"] or "jarvis@ai.invalid"),
                        "status": str(row["status"] or "open"),
                        "captured_count": cap_count,
                        "reply_count": reply_count,
                        "preview": preview,
                        "direction": detect_text_direction(f"{subject} {preview}"),
                        "created_at": str(row["created_at"] or ""),
                        "updated_at": str(row["updated_at"] or ""),
                    }
                )
            return results

    def get_conversation_detail(self, conversation_id: str) -> dict[str, Any] | None:
        with self.db.transaction() as conn:
            conv_row = conn.execute(
                "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
            if conv_row is None:
                return None
            cap_rows = conn.execute(
                """
                SELECT * FROM captured_messages
                WHERE conversation_id = ?
                ORDER BY created_at ASC, rowid ASC
                """,
                (conversation_id,),
            ).fetchall()
            obj_rows = conn.execute(
                """
                SELECT * FROM objectives
                WHERE conversation_id = ?
                ORDER BY created_at DESC
                """,
                (conversation_id,),
            ).fetchall()

        captured = []
        for r in cap_rows:
            captured.append(
                {
                    "id": str(r["id"]),
                    "request_id": str(r["request_id"] or ""),
                    "conversation_id": str(r["conversation_id"]),
                    "direction": str(r["direction"]),
                    "sender": str(r["sender"] or ""),
                    "subject": str(r["subject"] or ""),
                    "user_instruction": str(r["user_instruction"] or ""),
                    "quoted_content": str(r["quoted_content"] or ""),
                    "original_timestamp": str(r["original_timestamp"] or ""),
                    "outlook_message_id": str(r["outlook_message_id"] or ""),
                    "jira_keys": json.loads(r["jira_keys_json"] or "[]"),
                    "attachments": json.loads(r["attachments_json"] or "[]"),
                    "status": str(r["status"]),
                    "created_at": str(r["created_at"]),
                    "text_direction": detect_text_direction(str(r["user_instruction"] or "")),
                }
            )

        assistant_msgs = [
            {
                **m.to_dict(),
                "text_direction": detect_text_direction(m.body_text),
            }
            for m in self.inbox.list_messages(conversation_id=conversation_id, limit=200)
        ]
        reminders = [
            r.to_dict()
            for r in self.scheduler.list_reminders(conversation_id=conversation_id)
        ]
        objectives = []
        for r in obj_rows:
            obj_rec = self.objective_store.get_objective(str(r["id"]))
            if obj_rec is not None:
                objectives.append(obj_rec.to_dict())
        linked_mem_ids: set[str] = set()
        for m in assistant_msgs:
            for link in m.get("record_links") or []:
                if isinstance(link, dict) and link.get("kind") == "memory" and link.get("id"):
                    linked_mem_ids.add(str(link["id"]))
        memories = []
        seen_mem_ids: set[str] = set()
        for mem in self.memory_store.list_memories(limit=200):
            if mem.id in linked_mem_ids or mem.metadata.get("conversation_id") == conversation_id:
                memories.append(mem.to_dict())
                seen_mem_ids.add(mem.id)
        for mid in sorted(linked_mem_ids - seen_mem_ids):
            mem = self.memory_store.get_memory(mid)
            if mem is not None:
                memories.append(mem.to_dict())
                seen_mem_ids.add(mem.id)

        return {
            "ok": True,
            "conversation": {
                "id": str(conv_row["id"]),
                "subject": str(conv_row["subject"] or ""),
                "external_conversation_id": str(conv_row["external_conversation_id"] or ""),
                "virtual_identity": str(conv_row["virtual_identity"] or "jarvis@ai.invalid"),
                "status": str(conv_row["status"] or "open"),
                "revision": int(conv_row["revision"]),
                "created_at": str(conv_row["created_at"] or ""),
                "updated_at": str(conv_row["updated_at"] or ""),
            },
            "captured_messages": captured,
            "assistant_messages": assistant_msgs,
            "reminders": reminders,
            "objectives": objectives,
            "memories": memories,
        }

    def get_agents_info(self) -> dict[str, Any]:
        stats: dict[str, dict[str, Any]] = {}
        with self.db.transaction() as conn:
            rows = conn.execute(
                """
                SELECT status, duration_ms, tokens_in, tokens_out, detail_json
                FROM activity_log
                ORDER BY created_at DESC
                LIMIT 500
                """
            ).fetchall()
        for row in rows:
            role = "coordinator"
            try:
                detail = json.loads(row["detail_json"]) if row["detail_json"] else {}
                if isinstance(detail, dict) and detail.get("role"):
                    role = str(detail["role"])
            except Exception:
                pass
            bucket = stats.setdefault(
                role, {"runs": 0, "errors": 0, "total_duration_ms": 0.0, "tokens_in": 0, "tokens_out": 0}
            )
            bucket["runs"] += 1
            if str(row["status"]) != "ok":
                bucket["errors"] += 1
            bucket["total_duration_ms"] += float(row["duration_ms"] or 0.0)
            bucket["tokens_in"] += int(row["tokens_in"] or 0)
            bucket["tokens_out"] += int(row["tokens_out"] or 0)

        roles = []
        for role_name, spec in SPECIALIST_ROLES.items():
            st = stats.get(role_name, {"runs": 0, "errors": 0, "total_duration_ms": 0.0, "tokens_in": 0, "tokens_out": 0})
            avg_ms = round(st["total_duration_ms"] / st["runs"], 2) if st["runs"] else 0.0
            roles.append(
                {
                    "role": role_name,
                    "description": spec["description"],
                    "allowed_actions": list(spec["allowed_actions"]),
                    "read_only": len(spec["allowed_actions"]) == 0,
                    "stats": {
                        "runs": st["runs"],
                        "errors": st["errors"],
                        "avg_duration_ms": avg_ms,
                        "tokens_in": st["tokens_in"],
                        "tokens_out": st["tokens_out"],
                    },
                }
            )

        identities = [
            {
                "email": ident.email,
                "display_name": ident.display_name,
                "role": ident.role,
                "enabled": ident.enabled,
                "allowed_actions": list(ident.allowed_actions),
                "primary": ident.email == self.config.virtual_identity.email.strip().lower(),
            }
            for ident in self.identity_registry.list_identities()
        ]
        return {
            "ok": True,
            "coordinator_backend": self.config.coordinator_backend,
            "autonomy_level": int(self.config.security.autonomy_level),
            "roles": roles,
            "virtual_identities": identities,
        }

    def update_agents_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        if "coordinator_backend" in payload:
            backend = str(payload["coordinator_backend"]).strip().lower()
            if backend not in ("auto", "hermes", "litellm", "simulator"):
                raise ValueError(f"Invalid coordinator_backend: {backend!r}")
            if self.config.mode == "production" and backend == "simulator":
                raise JarvisError(
                    component="app",
                    code=PRODUCTION_MOCK_FORBIDDEN,
                    technical_message="Simulator coordinator backend is forbidden in production mode.",
                    user_message="Simulator backend cannot be enabled while in production mode.",
                )
            self.config.coordinator_backend = backend

        if isinstance(payload.get("virtual_identities"), list):
            for entry in payload["virtual_identities"]:
                if not isinstance(entry, dict):
                    continue
                email = str(entry.get("email") or "").strip().lower()
                if not email or email == self.config.virtual_identity.email.strip().lower():
                    continue
                opt = self.config.virtual_identity.optional_identities.setdefault(
                    email,
                    {
                        "display_name": str(entry.get("display_name") or email),
                        "role": str(entry.get("role") or "coordinator"),
                    },
                )
                if "display_name" in entry:
                    opt["display_name"] = str(entry["display_name"])
                if "role" in entry and str(entry["role"]) in SPECIALIST_ROLES:
                    opt["role"] = str(entry["role"])
                if "enabled" in entry:
                    opt["enabled"] = bool(entry["enabled"])

        self.config_manager.save(self.config)
        self.identity_registry = VirtualIdentityRegistry(self.config)
        self.capture_service.identity_registry = self.identity_registry
        if hasattr(self.adapter_registry.outlook, "_identity_registry"):
            self.adapter_registry.outlook._identity_registry = self.identity_registry
        return self.get_agents_info()

    def get_activity_data(
        self,
        *,
        limit: int = 100,
        component: str | None = None,
        status: str | None = None,
    ) -> dict[str, Any]:
        known_secrets = tuple(self.secret_store.known_secret_values())
        clauses: list[str] = []
        params: list[Any] = []
        if component:
            clauses.append("component = ?")
            params.append(component)
        if status:
            clauses.append("status = ?")
            params.append(status)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""

        with self.db.transaction() as conn:
            act_rows = conn.execute(
                f"""
                SELECT * FROM activity_log
                {where_sql}
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
                """,
                (*params, max(1, int(limit))),
            ).fetchall()
            aud_rows = conn.execute(
                """
                SELECT * FROM audit_log
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
                """,
                (max(1, int(limit)),),
            ).fetchall()

        activity = []
        total_in = 0
        total_out = 0
        error_count = 0
        for r in act_rows:
            t_in = int(r["tokens_in"] or 0)
            t_out = int(r["tokens_out"] or 0)
            total_in += t_in
            total_out += t_out
            if str(r["status"]) != "ok":
                error_count += 1
            try:
                detail = json.loads(r["detail_json"]) if r["detail_json"] else {}
            except Exception:
                detail = {}
            activity.append(
                {
                    "id": str(r["id"]),
                    "request_id": str(r["request_id"] or ""),
                    "component": str(r["component"]),
                    "event_type": str(r["event_type"]),
                    "summary": self.redactor.redact_text(str(r["summary"] or ""), known_secrets),
                    "duration_ms": float(r["duration_ms"] or 0.0),
                    "model_used": str(r["model_used"] or ""),
                    "tokens_in": t_in,
                    "tokens_out": t_out,
                    "status": str(r["status"]),
                    "error_code": str(r["error_code"] or ""),
                    "detail": self.redactor.redact_dict(detail, known_secrets),
                    "created_at": str(r["created_at"]),
                }
            )

        audit = []
        for r in aud_rows:
            try:
                detail = json.loads(r["detail_json"]) if r["detail_json"] else {}
            except Exception:
                detail = {}
            audit.append(
                {
                    "id": str(r["id"]),
                    "correlation_id": str(r["correlation_id"] or ""),
                    "actor": str(r["actor"] or ""),
                    "action_type": str(r["action_type"]),
                    "target_id": str(r["target_id"] or ""),
                    "decision": str(r["decision"]),
                    "autonomy_level": r["autonomy_level"],
                    "approval_id": str(r["approval_id"] or ""),
                    "detail": self.redactor.redact_dict(detail, known_secrets),
                    "created_at": str(r["created_at"]),
                }
            )

        return {
            "ok": True,
            "activity": activity,
            "audit": audit,
            "totals": {
                "events": len(activity),
                "total_tokens_in": total_in,
                "total_tokens_out": total_out,
                "error_count": error_count,
            },
        }

    # ---- Settings & Secret Management ----

    def get_sanitized_settings(self) -> dict[str, Any]:
        """Return non-secret config + boolean secret presence flags (NEVER plaintext secrets)."""
        stored_keys = set(self.secret_store.list_keys())
        secrets_status = {
            "litellm_api_key": "litellm_api_key" in stored_keys,
            "jira_token": ("jira_token" in stored_keys) or ("jira_pat" in stored_keys),
            "jira_password": "jira_password" in stored_keys,
            "sql_password": "sql_password" in stored_keys,
        }
        return {
            "ok": True,
            "config": _strip_secret_keys(self.config.to_dict()),
            "secrets_status": secrets_status,
            "configured_secret_keys": sorted(stored_keys),
            "preferences": self.preference_learner.list_preferences(),
        }

    def update_settings(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("Settings payload must be a JSON object.")

        # 1. Validate & build sanitized non-secret configuration FIRST (before touching DPAPI secrets).
        clean = _strip_secret_keys(payload)
        cfg_dict = self.config.to_dict()
        prev_mode = self.config.mode
        prev_adapter_snapshot = (
            prev_mode,
            self.config.outlook.to_dict(),
            self.config.jira.to_dict(),
            self.config.sql_server.to_dict(),
            self.config.pi_planner.to_dict(),
            self.config.virtual_identity.to_dict(),
        )

        if "mode" in clean:
            new_mode = str(clean["mode"]).strip().lower()
            if new_mode not in ("simulation", "production"):
                raise ValueError(f"Unsupported mode: {new_mode!r}")
            cfg_dict["mode"] = new_mode

        if "coordinator_backend" in clean:
            new_backend = str(clean["coordinator_backend"]).strip().lower()
            if new_backend not in ("auto", "hermes", "litellm", "simulator"):
                raise ValueError(f"Unsupported coordinator_backend: {new_backend!r}")
            cfg_dict["coordinator_backend"] = new_backend

        if cfg_dict["mode"] == "production" and cfg_dict["coordinator_backend"] == "simulator":
            raise JarvisError(
                component="app",
                code=PRODUCTION_MOCK_FORBIDDEN,
                technical_message="Simulator coordinator backend is forbidden in production mode.",
                user_message="Cannot use Simulator backend in production mode.",
            )

        for section_key in (
            "virtual_identity",
            "outlook",
            "litellm",
            "hermes",
            "calendar",
            "jira",
            "sql_server",
            "pi_planner",
            "security",
            "ui",
        ):
            incoming = clean.get(section_key)
            if isinstance(incoming, dict) and isinstance(cfg_dict.get(section_key), dict):
                merged = dict(cfg_dict[section_key])
                for k, v in incoming.items():
                    if str(k).lower() not in SECRET_KEY_NAMES:
                        merged[k] = v
                cfg_dict[section_key] = merged

        # Validate security autonomy level (strictly int 1..5 matching AutonomyLevel, reject bool)
        raw_autonomy = cfg_dict["security"].get("autonomy_level", 3)
        if isinstance(raw_autonomy, bool):
            raise ValueError("security.autonomy_level must be an integer between 1 and 5.")
        if isinstance(raw_autonomy, float):
            if not raw_autonomy.is_integer():
                raise ValueError("security.autonomy_level must be an integer between 1 and 5.")
            autonomy = int(raw_autonomy)
        elif isinstance(raw_autonomy, (int, str)):
            try:
                autonomy = int(raw_autonomy)
            except ValueError as exc:
                raise ValueError("security.autonomy_level must be an integer between 1 and 5.") from exc
        else:
            raise ValueError("security.autonomy_level must be an integer between 1 and 5.")
        if not 1 <= autonomy <= 5:
            raise ValueError("security.autonomy_level must be between 1 and 5.")
        cfg_dict["security"]["autonomy_level"] = autonomy

        # Validate outlook delivery target & unanswered follow-up hours
        if cfg_dict["outlook"].get("delivery_target") != "local_pst":
            raise ValueError("Outlook delivery requires local_pst.")
        if not isinstance(cfg_dict["outlook"].get("allow_itemsend_interception"), bool):
            raise ValueError("Outlook Send capture requires a boolean setting.")
        raw_hours = cfg_dict["outlook"].get("unanswered_followup_business_hours", 48.0)
        if isinstance(raw_hours, bool):
            raise ValueError("outlook.unanswered_followup_business_hours must be a positive number.")
        try:
            hours_val = float(raw_hours)
        except (TypeError, ValueError) as exc:
            raise ValueError("outlook.unanswered_followup_business_hours must be a positive number.") from exc
        if hours_val <= 0:
            raise ValueError("outlook.unanswered_followup_business_hours must be greater than 0.")
        cfg_dict["outlook"]["unanswered_followup_business_hours"] = hours_val

        new_cfg = AppConfig.from_dict(cfg_dict)

        # 2. Extract and store secrets strictly in Windows DPAPI SecretStore (only after validation succeeds).
        secrets_to_store: dict[str, str] = {}
        raw_secrets = payload.get("secrets")
        if isinstance(raw_secrets, dict):
            for k, v in raw_secrets.items():
                mapped = _SECRET_FIELD_ALIASES.get(str(k).lower(), str(k))
                if isinstance(v, str) and v.strip():
                    secrets_to_store[mapped] = v.strip()

        for k, v in payload.items():
            kl = str(k).lower()
            if kl in _SECRET_FIELD_ALIASES and isinstance(v, str) and v.strip():
                secrets_to_store[_SECRET_FIELD_ALIASES[kl]] = v.strip()

        # Also catch secrets passed inside nested section objects (e.g., litellm.api_key)
        section_secret_map = (
            ("litellm", ("api_key", "litellm_api_key"), "litellm_api_key"),
            ("jira", ("token", "pat", "jira_token"), "jira_token"),
            ("jira", ("password", "jira_password"), "jira_password"),
            ("sql_server", ("password", "sql_password"), "sql_password"),
        )
        for sec_name, field_names, store_key in section_secret_map:
            sec_val = payload.get(sec_name)
            if isinstance(sec_val, dict):
                for fname in field_names:
                    val = sec_val.get(fname)
                    if isinstance(val, str) and val.strip():
                        secrets_to_store[store_key] = val.strip()

        for skey, sval in secrets_to_store.items():
            self.secret_store.set_secret(skey, sval)

        for del_key in payload.get("delete_secrets") or ():
            mapped = _SECRET_FIELD_ALIASES.get(str(del_key).lower(), str(del_key))
            self.secret_store.delete_secret(mapped)

        # 3. Update self.config in place so every subsystem holding self.config sees changes immediately.
        self.config.mode = new_cfg.mode
        self.config.coordinator_backend = new_cfg.coordinator_backend
        self.config.virtual_identity = new_cfg.virtual_identity
        self.config.outlook = new_cfg.outlook
        self.config.litellm = new_cfg.litellm
        self.config.hermes = new_cfg.hermes
        self.config.calendar = new_cfg.calendar
        self.config.jira = new_cfg.jira
        self.config.sql_server = new_cfg.sql_server
        self.config.pi_planner = new_cfg.pi_planner
        self.config.security = new_cfg.security
        self.config.ui = new_cfg.ui

        self.config_manager.save(self.config)

        # 4. Refresh live derived services
        self.calendar = _build_calendar_from_config(self.config)
        self.nl_scheduler.calendar = self.calendar
        self.followup_monitor.calendar = self.calendar
        self.briefing_generator.calendar = self.calendar
        self.identity_registry = VirtualIdentityRegistry(self.config)
        self.capture_service.identity_registry = self.identity_registry

        new_adapter_snapshot = (
            self.config.mode,
            self.config.outlook.to_dict(),
            self.config.jira.to_dict(),
            self.config.sql_server.to_dict(),
            self.config.pi_planner.to_dict(),
            self.config.virtual_identity.to_dict(),
        )
        deleted_secret_keys = {
            _SECRET_FIELD_ALIASES.get(str(k).lower(), str(k))
            for k in (payload.get("delete_secrets") or ())
        }
        adapter_secret_keys = {
            "jira_token",
            "jira_password",
            "jira_username",
            "sql_password",
            "sql_username",
        }
        adapter_secrets_changed = bool(
            (set(secrets_to_store.keys()) | deleted_secret_keys) & adapter_secret_keys
        )
        if new_adapter_snapshot != prev_adapter_snapshot or adapter_secrets_changed:
            old_registry = self.adapter_registry
            self._rebind_adapter_registry(self._create_adapter_registry())
            old_registry.close()

        if self.config.mode != prev_mode:
            if self.config.mode == "production":
                self.sim_coordinator = None
            else:
                self.sim_coordinator = SimulatorCoordinator(
                    self.nl_scheduler,
                    self.clock,
                    config=self.config,
                    db=self.db,
                )
            self.coordinator_router.sim_coord = self.sim_coordinator

        return self.get_sanitized_settings()

    def complete_first_run_wizard(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        updates = dict(payload or {})
        ui_updates = dict(updates.get("ui") or {})
        ui_updates["first_run_completed"] = True
        updates["ui"] = ui_updates
        return self.update_settings(updates)

    def test_ai_connection(self, *, probe_capabilities: bool = False) -> dict[str, Any]:
        health = self.litellm_client.health_check()
        self._last_litellm_probe = dict(health)
        result: dict[str, Any] = {"ok": health.get("state") == "ready", "litellm": health}
        if probe_capabilities and health.get("state") == "ready":
            try:
                caps = self.litellm_client.detect_capabilities()
                result["capabilities"] = {
                    "chat_completions": caps.chat_completions,
                    "native_tool_calling": caps.native_tool_calling,
                    "structured_outputs": caps.structured_outputs,
                    "json_mode": caps.json_mode,
                    "embeddings": caps.embeddings,
                    "streaming": caps.streaming,
                    "models": caps.models,
                }
            except JarvisError as exc:
                result["capabilities_error"] = exc.to_dict()
        return self.redactor.redact_dict(
            result, tuple(self.secret_store.known_secret_values())
        )

    def test_hermes_connection(self, *, start_worker: bool = False) -> dict[str, Any]:
        if start_worker:
            try:
                health = self.hermes_supervisor.ensure_started()
                return {"ok": health.get("state") == "ready", "hermes": health}
            except JarvisError as exc:
                return {
                    "ok": False,
                    "hermes": self.hermes_supervisor.health_status(),
                    "error": exc.to_dict(),
                }
        health = self.hermes_supervisor.health_status()
        return {"ok": health.get("state") in ("ready", "stopped"), "hermes": health}

    def test_outlook_connection(self) -> dict[str, Any]:
        validation = OutlookValidator().validate()
        adapter_status = self.adapter_registry.outlook.status().to_dict()
        return {
            "ok": adapter_status.get("state") in ("real", "ready", "connected", "simulated"),
            "outlook_validation": validation,
            "adapter": adapter_status,
        }

    # ---- Diagnostics, Backup & Restore ----

    def export_diagnostics_bundle(
        self,
        dest_zip_path: Path | str | None = None,
        *,
        probe_ai_network: bool = False,
    ) -> Path:
        if dest_zip_path is None:
            diag_dir = self.data_dir / "diagnostics"
            diag_dir.mkdir(parents=True, exist_ok=True)
            stamp = self.clock.now_utc().strftime("%Y%m%dT%H%M%SZ")
            dest = diag_dir / f"jarvis-diagnostics-{stamp}.zip"
        else:
            dest = Path(dest_zip_path)
        return self.diagnostic_exporter.export_zip(dest, probe_ai_network=probe_ai_network)

    def create_database_backup(
        self, dest_dir: Path | str | None = None, *, label: str = "manual"
    ) -> Path:
        target_dir = Path(dest_dir) if dest_dir is not None else self.backup_dir
        return create_backup(self.db_path, target_dir, label=label)

    def restore_database_backup(self, backup_file: Path | str) -> None:
        was_running = self.scheduler.is_running()
        if was_running:
            self.scheduler.stop_background(timeout=5.0)
        try:
            with self.db._lock:
                self.db.close()
                try:
                    restore_backup(backup_file, self.db_path)
                except BaseException:
                    # Reopen existing DB cleanly if restore verification failed.
                    self.db.connect()
                    raise
                self.db.connect()
                self.db._apply_migrations()
        finally:
            if was_running and not self._stopped:
                self.scheduler.start_background()
