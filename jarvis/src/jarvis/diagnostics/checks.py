from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass, field
from datetime import date
import importlib.util
from pathlib import Path
import platform
import sqlite3
import struct
import sys
import threading
from typing import Any
from urllib.parse import urlparse
import uuid
from zoneinfo import ZoneInfo

from adapters.outlook.validator import OutlookValidator, get_current_session_id
from jarvis import APP_NAME, __version__ as APP_VERSION
from jarvis.ai.hermes_worker import _discover_hermes_paths
from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import (
    AI_AUTHENTICATION_FAILED,
    AI_MODEL_UNAVAILABLE,
    AI_TOOL_CALL_UNSUPPORTED,
    HERMES_ISOLATION_FAILED,
    HERMES_UNAVAILABLE,
    JIRA_AUTHENTICATION_FAILED,
    LOCAL_STORE_UNAVAILABLE,
    OUTLOOK_ADDIN_DISABLED,
    OUTLOOK_ARCHITECTURE_MISMATCH,
    OUTLOOK_COM_UNAVAILABLE,
    SCHEDULER_UNAVAILABLE,
    JarvisError,
)
from jarvis.ipc.protocol import current_user_sid, default_pipe_name
from jarvis.security.redaction import Redactor
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.migrations import SCHEMA_VERSION

VALID_CHECK_STATUSES: frozenset[str] = frozenset(
    {"ok", "warning", "degraded", "error", "unsupported", "skipped"}
)

DIAGNOSTIC_CHECK_NAMES: tuple[str, ...] = (
    "windows_version",
    "app_version",
    "installed_dependencies",
    "outlook_installation",
    "outlook_version",
    "outlook_bitness",
    "outlook_process",
    "outlook_addin_registration",
    "outlook_addin_loading",
    "outlook_com_connectivity",
    "local_message_store",
    "local_ipc_connectivity",
    "hermes_worker_health",
    "ai_endpoint_connectivity",
    "ai_authentication",
    "ai_model_availability",
    "ai_tool_calling_support",
    "ai_structured_output_support",
    "ai_embedding_availability",
    "database_integrity",
    "database_migration_status",
    "scheduler_health",
    "background_process_health",
    "jira_connectivity",
    "sql_connectivity",
    "file_permissions",
    "corporate_ca_tls",
    "timezone_and_calendar",
    "pi_planner_connectivity",
)

_BROAD_ACCESS_SIDS: frozenset[str] = frozenset(
    {
        "S-1-1-0",       # Everyone
        "S-1-5-7",       # Anonymous Logon
        "S-1-5-11",      # Authenticated Users
        "S-1-5-32-545",  # BUILTIN\Users
    }
)
_SYSTEM_ADMIN_SIDS: frozenset[str] = frozenset(
    {
        "S-1-5-18",      # LOCAL SYSTEM
        "S-1-5-32-544",  # BUILTIN\Administrators
        "S-1-3-4",       # Owner Rights
    }
)


@dataclass
class DiagnosticCheckResult:
    name: str
    category: str
    status: str
    summary: str
    error_code: str | None = None
    details: dict[str, Any] = field(default_factory=dict)
    likely_causes: list[str] = field(default_factory=list)
    suggested_actions: list[str] = field(default_factory=list)
    correlation_id: str = ""
    timestamp: str = ""

    def __post_init__(self) -> None:
        if self.status not in VALID_CHECK_STATUSES:
            raise ValueError(
                f"Invalid diagnostic check status {self.status!r}; "
                f"expected one of {sorted(VALID_CHECK_STATUSES)}"
            )
        self.details = dict(self.details)
        self.likely_causes = list(self.likely_causes)
        self.suggested_actions = list(self.suggested_actions)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class DiagnosticReport:
    generated_at_utc: str
    correlation_id: str
    overall_status: str
    mode: str
    app_version: str
    checks: list[DiagnosticCheckResult]
    environment_summary: dict[str, Any]
    integration_capabilities: dict[str, Any]

    def to_dict(self) -> dict[str, Any]:
        return {
            "generated_at_utc": self.generated_at_utc,
            "correlation_id": self.correlation_id,
            "overall_status": self.overall_status,
            "mode": self.mode,
            "app_version": self.app_version,
            "checks": [chk.to_dict() for chk in self.checks],
            "environment_summary": dict(self.environment_summary),
            "integration_capabilities": dict(self.integration_capabilities),
        }


def _check_sqlite_fts5() -> bool:
    conn = sqlite3.connect(":memory:")
    try:
        conn.execute("CREATE VIRTUAL TABLE _fts5_probe USING fts5(content)")
        return True
    except sqlite3.Error:
        return False
    finally:
        conn.close()


def _module_available(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


def _inspect_windows_acl(path: Path, owner_sid: str) -> dict[str, Any]:
    if not path.exists():
        return {
            "exists": False,
            "owner_present": False,
            "strict_owner_only": False,
            "broad_access_sids": [],
            "unexpected_sids": [],
            "ace_count": 0,
        }
    if sys.platform != "win32":
        return {
            "exists": True,
            "owner_present": True,
            "strict_owner_only": False,
            "broad_access_sids": [],
            "unexpected_sids": [],
            "ace_count": 0,
        }
    try:
        import win32security

        sec_info = win32security.GetNamedSecurityInfo(
            str(path),
            win32security.SE_FILE_OBJECT,
            win32security.DACL_SECURITY_INFORMATION,
        )
        dacl = sec_info.GetSecurityDescriptorDacl()
        if dacl is None:
            return {
                "exists": True,
                "owner_present": False,
                "strict_owner_only": False,
                "broad_access_sids": ["NULL_DACL"],
                "unexpected_sids": ["NULL_DACL"],
                "ace_count": 0,
            }
        ace_count = int(dacl.GetAceCount())
        sids: list[str] = []
        for idx in range(ace_count):
            _, _, sid_obj = dacl.GetAce(idx)
            sids.append(str(win32security.ConvertSidToStringSid(sid_obj)))
        broad = sorted({s for s in sids if s in _BROAD_ACCESS_SIDS})
        unexpected = sorted(
            {
                s
                for s in sids
                if s != owner_sid and s not in _SYSTEM_ADMIN_SIDS and s not in _BROAD_ACCESS_SIDS
            }
        )
        owner_present = owner_sid in sids or "S-1-3-4" in sids
        strict_owner_only = ace_count > 0 and all(s == owner_sid for s in sids)
        return {
            "exists": True,
            "owner_present": owner_present,
            "strict_owner_only": strict_owner_only,
            "broad_access_sids": broad,
            "unexpected_sids": unexpected,
            "ace_count": ace_count,
        }
    except Exception as exc:
        return {
            "exists": True,
            "owner_present": False,
            "strict_owner_only": False,
            "broad_access_sids": [],
            "unexpected_sids": [],
            "ace_count": 0,
            "inspection_error": str(exc),
        }


def _compute_overall_status(checks: list[DiagnosticCheckResult]) -> str:
    statuses = {c.status for c in checks}
    if "error" in statuses:
        return "error"
    if "degraded" in statuses:
        return "degraded"
    if "warning" in statuses:
        return "warning"
    return "ok"


class DiagnosticCenter:
    """Runs all 29 structured Jarvis environment, security, IPC, AI, Hermes, and adapter checks."""

    def __init__(
        self,
        config: AppConfig,
        secret_store: SecretStore,
        db: JarvisDatabase,
        clock: Clock,
        *,
        data_dir: Path | None = None,
        scheduler: Any = None,
        ipc_server: Any = None,
        hermes_supervisor: Any = None,
        litellm_client: Any = None,
        adapter_registry: Any = None,
        outlook_validator: OutlookValidator | None = None,
        redactor: Redactor | None = None,
        extra_secrets_provider: Callable[[], Iterable[str]] | None = None,
    ) -> None:
        self.config = config
        self.secret_store = secret_store
        self.db = db
        self.clock = clock
        self.data_dir = Path(data_dir) if data_dir is not None else Path(secret_store.data_dir)
        self.scheduler = scheduler
        self.ipc_server = ipc_server
        self.hermes_supervisor = hermes_supervisor
        self.litellm_client = litellm_client
        self.adapter_registry = adapter_registry
        self.outlook_validator = outlook_validator
        self.redactor = redactor or Redactor()
        self.extra_secrets_provider = extra_secrets_provider

    def _collect_known_secrets(self) -> tuple[str, ...]:
        values = list(self.secret_store.known_secret_values())
        if callable(self.extra_secrets_provider):
            try:
                values.extend(self.extra_secrets_provider())
            except Exception:
                pass
        return tuple(dict.fromkeys(str(v) for v in values if v))

    def _sanitize_check(
        self,
        check: DiagnosticCheckResult,
        known_secrets: tuple[str, ...],
        correlation_id: str,
        timestamp: str,
    ) -> DiagnosticCheckResult:
        return DiagnosticCheckResult(
            name=check.name,
            category=check.category,
            status=check.status,
            summary=self.redactor.redact_text(check.summary, known_secrets),
            error_code=check.error_code,
            details=self.redactor.redact_dict(check.details, known_secrets),
            likely_causes=[
                self.redactor.redact_text(item, known_secrets)
                for item in check.likely_causes
            ],
            suggested_actions=[
                self.redactor.redact_text(item, known_secrets)
                for item in check.suggested_actions
            ],
            correlation_id=check.correlation_id or correlation_id,
            timestamp=check.timestamp or timestamp,
        )

    def _safe_adapter_status(self, adapter_name: str) -> Any | None:
        if self.adapter_registry is None:
            return None
        adapter = getattr(self.adapter_registry, adapter_name, None)
        if adapter is None:
            return None
        try:
            return adapter.status()
        except Exception:
            return None

    def run_all(
        self,
        probe_ai_network: bool = False,
        *,
        correlation_id: str | None = None,
    ) -> DiagnosticReport:
        corr_id = correlation_id or str(uuid.uuid4())
        now_iso = self.clock.iso_utc()
        known_secrets = self._collect_known_secrets()

        validator = self.outlook_validator or OutlookValidator()
        outlook_val = validator.validate()
        outlook_adapter_status = self._safe_adapter_status("outlook")
        jira_adapter_status = self._safe_adapter_status("jira")
        sql_adapter_status = self._safe_adapter_status("sqlserver")
        pi_adapter_status = self._safe_adapter_status("pi_planner")

        ipc_health = None
        if self.ipc_server is not None:
            try:
                ipc_health = dict(self.ipc_server.health_status())
            except Exception as exc:
                ipc_health = {"running": False, "last_error": str(exc)}

        hermes_health = None
        if self.hermes_supervisor is not None:
            try:
                hermes_health = dict(self.hermes_supervisor.health_status())
            except Exception as exc:
                hermes_health = {"component": "hermes", "state": "unavailable", "last_error": str(exc)}

        scheduler_health = None
        if self.scheduler is not None:
            try:
                scheduler_health = dict(self.scheduler.health_status())
            except Exception as exc:
                scheduler_health = {"running": False, "last_error": str(exc)}

        # Optional network probe of LiteLLM (STRICTLY separate from Hermes)
        ai_health: dict[str, Any] | None = None
        ai_caps: Any = None
        if probe_ai_network and self.litellm_client is not None:
            try:
                ai_health = dict(self.litellm_client.health_check())
            except Exception as exc:
                ai_health = {
                    "component": "litellm",
                    "state": "unavailable",
                    "base_url": self.config.litellm.base_url,
                    "models_count": 0,
                    "models": [],
                    "error_code": "AI_PROVIDER_UNAVAILABLE",
                    "error": str(exc),
                }
            if ai_health.get("state") == "ready":
                try:
                    ai_caps = self.litellm_client.detect_capabilities()
                except JarvisError as exc:
                    ai_caps = {"error_code": exc.code, "error": exc.technical_message}
                except Exception as exc:
                    ai_caps = {"error_code": "AI_CAPABILITY_PROBE_FAILED", "error": str(exc)}

        checks: list[DiagnosticCheckResult] = [
            self._check_windows_version(),
            self._check_app_version(),
            self._check_installed_dependencies(),
            self._check_outlook_installation(outlook_val),
            self._check_outlook_version(outlook_val, outlook_adapter_status),
            self._check_outlook_bitness(outlook_val),
            self._check_outlook_process(outlook_val),
            self._check_outlook_addin_registration(outlook_val),
            self._check_outlook_addin_loading(outlook_val),
            self._check_outlook_com_connectivity(outlook_val, outlook_adapter_status),
            self._check_local_message_store(outlook_val, outlook_adapter_status),
            self._check_local_ipc_connectivity(ipc_health),
            self._check_hermes_worker_health(hermes_health),
            self._check_ai_endpoint_connectivity(probe_ai_network, ai_health),
            self._check_ai_authentication(probe_ai_network, ai_health),
            self._check_ai_model_availability(probe_ai_network, ai_health),
            self._check_ai_tool_calling_support(probe_ai_network, ai_health, ai_caps),
            self._check_ai_structured_output_support(probe_ai_network, ai_health, ai_caps),
            self._check_ai_embedding_availability(probe_ai_network, ai_health, ai_caps),
            self._check_database_integrity(),
            self._check_database_migration_status(),
            self._check_scheduler_health(scheduler_health),
            self._check_background_process_health(ipc_health, scheduler_health, hermes_health),
            self._check_jira_connectivity(jira_adapter_status),
            self._check_sql_connectivity(sql_adapter_status),
            self._check_file_permissions(),
            self._check_corporate_ca_tls(),
            self._check_timezone_and_calendar(),
            self._check_pi_planner_connectivity(pi_adapter_status),
        ]

        sanitized_checks = [
            self._sanitize_check(chk, known_secrets, corr_id, now_iso)
            for chk in checks
        ]

        env_summary = self.redactor.redact_dict(
            {
                "app_name": APP_NAME,
                "app_version": APP_VERSION,
                "mode": self.config.mode,
                "coordinator_backend": self.config.coordinator_backend,
                "platform": sys.platform,
                "os_version": platform.platform(),
                "architecture": platform.machine(),
                "python_version": platform.python_version(),
                "python_bitness": "x64" if struct.calcsize("P") * 8 == 64 else "x86",
                "sqlite_version": sqlite3.sqlite_version,
                "sqlite_fts5": _check_sqlite_fts5(),
                "schema_version": self.db.schema_version(),
                "expected_schema_version": SCHEMA_VERSION,
                "timezone": self.config.calendar.timezone,
                "default_calendar": self.config.calendar.default_calendar,
                "working_days": list(self.config.calendar.working_days),
                "interactive_session": bool(outlook_val.get("interactive_session")),
                "session_id": outlook_val.get("session_id"),
            },
            known_secrets,
        )

        # Keep Hermes and LiteLLM capabilities under strictly separate top-level keys.
        litellm_caps_summary: dict[str, Any] = {
            "base_url": self.config.litellm.base_url,
            "default_model": self.config.litellm.default_model,
            "fast_model": self.config.litellm.fast_model,
            "reasoning_model": self.config.litellm.reasoning_model,
            "embedding_model": self.config.litellm.embedding_model,
            "verify_tls": bool(self.config.litellm.verify_tls),
            "ca_bundle_configured": bool((self.config.litellm.ca_bundle_path or "").strip()),
            "api_key_configured": bool((self.secret_store.get_secret("litellm_api_key") or "").strip()),
            "network_probed": bool(probe_ai_network),
        }
        if ai_health is not None:
            litellm_caps_summary["state"] = ai_health.get("state")
            litellm_caps_summary["models_count"] = ai_health.get("models_count", 0)
        if ai_caps is not None and not isinstance(ai_caps, dict):
            litellm_caps_summary.update(
                {
                    "chat_completions": bool(ai_caps.chat_completions),
                    "native_tool_calling": bool(ai_caps.native_tool_calling),
                    "structured_outputs": bool(ai_caps.structured_outputs),
                    "json_mode": bool(ai_caps.json_mode),
                    "embeddings": bool(ai_caps.embeddings),
                    "streaming": bool(ai_caps.streaming),
                }
            )

        hermes_caps_summary: dict[str, Any] = {
            "enabled": bool(self.config.hermes.enabled),
            "isolation_strict": bool(self.config.hermes.isolation_strict),
            "state": hermes_health.get("state") if hermes_health else "not_initialized",
            "hermes_version": hermes_health.get("hermes_version", "unknown") if hermes_health else "unknown",
            "isolation_verified": bool(hermes_health.get("isolation_verified", False)) if hermes_health else False,
            "attached_tools_count": int(hermes_health.get("attached_tools_count", 0)) if hermes_health else 0,
        }

        integration_caps = self.redactor.redact_dict(
            {
                "outlook": {
                    "installed": bool(outlook_val.get("outlook_installed")),
                    "version": outlook_val.get("outlook_version"),
                    "bitness": outlook_val.get("outlook_bitness"),
                    "bitness_compatible": bool(outlook_val.get("bitness_compatible")),
                    "running": bool(outlook_val.get("outlook_running")),
                    "addin_registered": bool(outlook_val.get("addin_registered")),
                    "addin_disabled": bool(outlook_val.get("addin_disabled")),
                    "can_automate_com": bool(outlook_val.get("can_automate_com")),
                    "adapter_state": outlook_adapter_status.state if outlook_adapter_status else "unattached",
                    "local_store_name": self.config.outlook.local_store_name,
                },
                "ipc": {
                    "running": bool(ipc_health.get("running")) if ipc_health else False,
                    "owner_sid_restricted": bool(ipc_health.get("owner_sid_restricted", True)) if ipc_health else True,
                },
                "hermes": hermes_caps_summary,
                "litellm": litellm_caps_summary,
                "jira": {
                    "enabled": bool(self.config.jira.enabled),
                    "read_only": bool(self.config.jira.read_only),
                    "api_version": self.config.jira.api_version,
                    "adapter_state": jira_adapter_status.state if jira_adapter_status else "unattached",
                },
                "sql_server": {
                    "enabled": bool(self.config.sql_server.enabled),
                    "approved_views_count": len(self.config.sql_server.approved_views),
                    "use_windows_auth": bool(self.config.sql_server.use_windows_auth),
                    "adapter_state": sql_adapter_status.state if sql_adapter_status else "unattached",
                },
                "pi_planner": {
                    "enabled": bool(self.config.pi_planner.enabled),
                    "adapter_mode": self.config.pi_planner.adapter_mode,
                    "adapter_state": pi_adapter_status.state if pi_adapter_status else "unattached",
                    "fresh": (
                        pi_adapter_status.details.get("fresh")
                        if pi_adapter_status is not None
                        else None
                    ),
                    "active_basket": (
                        pi_adapter_status.details.get("activeBasket")
                        if pi_adapter_status is not None
                        else None
                    ),
                },
            },
            known_secrets,
        )

        return DiagnosticReport(
            generated_at_utc=now_iso,
            correlation_id=corr_id,
            overall_status=_compute_overall_status(sanitized_checks),
            mode=self.config.mode,
            app_version=APP_VERSION,
            checks=sanitized_checks,
            environment_summary=env_summary,
            integration_capabilities=integration_caps,
        )

    # ---- Individual check implementations (29 total) ----

    def _check_windows_version(self) -> DiagnosticCheckResult:
        details: dict[str, Any] = {
            "platform": sys.platform,
            "release": platform.release(),
            "version": platform.version(),
            "machine": platform.machine(),
        }
        if sys.platform == "win32":
            winver = sys.getwindowsversion()
            details["build"] = int(winver.build)
            details["major"] = int(winver.major)
            details["minor"] = int(winver.minor)
            return DiagnosticCheckResult(
                name="windows_version",
                category="environment",
                status="ok",
                summary=f"Windows {platform.release()} (build {winver.build}, {platform.machine()}).",
                details=details,
            )
        return DiagnosticCheckResult(
            name="windows_version",
            category="environment",
            status="warning",
            summary=f"Non-Windows platform detected ({sys.platform}); Outlook COM and Named Pipes unavailable.",
            details=details,
            suggested_actions=["Run Jarvis on Windows 10/11 for full Outlook and IPC support."],
        )

    def _check_app_version(self) -> DiagnosticCheckResult:
        return DiagnosticCheckResult(
            name="app_version",
            category="environment",
            status="ok",
            summary=f"{APP_NAME} v{APP_VERSION} running in {self.config.mode} mode.",
            details={
                "app_name": APP_NAME,
                "app_version": APP_VERSION,
                "mode": self.config.mode,
                "coordinator_backend": self.config.coordinator_backend,
            },
        )

    def _check_installed_dependencies(self) -> DiagnosticCheckResult:
        fts5_ok = _check_sqlite_fts5()
        deps = {
            "python_version": platform.python_version(),
            "sqlite_version": sqlite3.sqlite_version,
            "sqlite_fts5": fts5_ok,
            "pywin32": _module_available("win32pipe") and _module_available("win32security"),
            "jdatetime": _module_available("jdatetime"),
            "tzdata": _module_available("tzdata"),
            "requests": _module_available("requests"),
            "pyodbc": _module_available("pyodbc"),
        }
        required_missing = [
            k for k in ("sqlite_fts5", "pywin32", "jdatetime", "tzdata", "requests") if not deps[k]
        ]
        if required_missing:
            return DiagnosticCheckResult(
                name="installed_dependencies",
                category="environment",
                status="error",
                summary=f"Missing required runtime dependencies: {', '.join(required_missing)}.",
                error_code="DEPENDENCY_MISSING",
                details=deps,
                likely_causes=["Incomplete Python environment or missing packages."],
                suggested_actions=["Install missing dependencies before running Jarvis."],
            )
        if self.config.sql_server.enabled and not deps["pyodbc"]:
            return DiagnosticCheckResult(
                name="installed_dependencies",
                category="environment",
                status="warning",
                summary="Core dependencies available; optional pyodbc missing while SQL Server is enabled.",
                details=deps,
                suggested_actions=["Install pyodbc and ODBC Driver 17/18 for SQL Server."],
            )
        return DiagnosticCheckResult(
            name="installed_dependencies",
            category="environment",
            status="ok",
            summary=(
                f"Python {deps['python_version']}, SQLite {deps['sqlite_version']} (FTS5), "
                f"pywin32, jdatetime, tzdata, requests available (pyodbc={'yes' if deps['pyodbc'] else 'optional/absent'})."
            ),
            details=deps,
        )

    def _check_outlook_installation(self, val: dict[str, Any]) -> DiagnosticCheckResult:
        installed = bool(val.get("outlook_installed"))
        details = {
            "outlook_installed": installed,
            "outlook_path_detected": bool(val.get("outlook_path")),
        }
        if installed:
            return DiagnosticCheckResult(
                name="outlook_installation",
                category="outlook",
                status="ok",
                summary="Classic Microsoft Outlook installation detected.",
                details=details,
            )
        status = "unsupported" if self.config.mode == "simulation" else "warning"
        return DiagnosticCheckResult(
            name="outlook_installation",
            category="outlook",
            status=status,
            summary="Classic Microsoft Outlook (OUTLOOK.EXE) is not installed on this machine.",
            error_code="OUTLOOK_NOT_INSTALLED" if self.config.mode == "production" else None,
            details=details,
            likely_causes=["Classic Microsoft Outlook is not installed on this host."],
            suggested_actions=[
                "Use Simulation Mode on non-Outlook hosts or install Classic Outlook for production."
            ],
        )

    def _check_outlook_version(
        self, val: dict[str, Any], adapter_status: Any | None
    ) -> DiagnosticCheckResult:
        installed = bool(val.get("outlook_installed"))
        version = val.get("outlook_version")
        if not version and adapter_status is not None:
            version = adapter_status.details.get("outlook_version")
        if not installed and not version:
            return DiagnosticCheckResult(
                name="outlook_version",
                category="outlook",
                status="skipped",
                summary="Outlook version check skipped because Classic Outlook is not installed.",
                details={"outlook_version": None},
            )
        if version:
            return DiagnosticCheckResult(
                name="outlook_version",
                category="outlook",
                status="ok",
                summary=f"Classic Outlook version {version} detected.",
                details={"outlook_version": str(version)},
            )
        return DiagnosticCheckResult(
            name="outlook_version",
            category="outlook",
            status="warning",
            summary="Classic Outlook is installed, but its exact version string could not be read.",
            details={"outlook_version": None},
        )

    def _check_outlook_bitness(self, val: dict[str, Any]) -> DiagnosticCheckResult:
        installed = bool(val.get("outlook_installed"))
        outlook_bitness = val.get("outlook_bitness")
        python_bitness = val.get("python_bitness")
        compatible = bool(val.get("bitness_compatible", True))
        details = {
            "outlook_bitness": outlook_bitness,
            "python_bitness": python_bitness,
            "bitness_compatible": compatible,
        }
        if not installed:
            return DiagnosticCheckResult(
                name="outlook_bitness",
                category="outlook",
                status="skipped",
                summary=f"Outlook bitness check skipped (not installed; host Python is {python_bitness}).",
                details=details,
            )
        if not compatible:
            return DiagnosticCheckResult(
                name="outlook_bitness",
                category="outlook",
                status="error",
                summary=(
                    f"Architecture mismatch: Outlook is {outlook_bitness} while Jarvis Python runtime is {python_bitness}."
                ),
                error_code=OUTLOOK_ARCHITECTURE_MISMATCH,
                details=details,
                likely_causes=[
                    "32-bit Office/Outlook installed on 64-bit Windows alongside 64-bit Jarvis runtime."
                ],
                suggested_actions=[
                    "Match Outlook and Jarvis bitness or use out-of-proc Named Pipe IPC via the Outlook add-in."
                ],
            )
        return DiagnosticCheckResult(
            name="outlook_bitness",
            category="outlook",
            status="ok",
            summary=f"Outlook ({outlook_bitness or 'unknown'}) and Python ({python_bitness}) bitness compatible.",
            details=details,
        )

    def _check_outlook_process(self, val: dict[str, Any]) -> DiagnosticCheckResult:
        installed = bool(val.get("outlook_installed"))
        running = bool(val.get("outlook_running"))
        details = {"outlook_installed": installed, "outlook_running": running}
        if not installed:
            return DiagnosticCheckResult(
                name="outlook_process",
                category="outlook",
                status="skipped",
                summary="Outlook process check skipped (Classic Outlook is not installed).",
                details=details,
            )
        if running:
            return DiagnosticCheckResult(
                name="outlook_process",
                category="outlook",
                status="ok",
                summary="Classic Outlook (OUTLOOK.EXE) process is running.",
                details=details,
            )
        return DiagnosticCheckResult(
            name="outlook_process",
            category="outlook",
            status="warning",
            summary="Classic Outlook (OUTLOOK.EXE) is installed but not currently running.",
            details=details,
            suggested_actions=["Launch Classic Outlook in an interactive desktop session."],
        )

    def _check_outlook_addin_registration(self, val: dict[str, Any]) -> DiagnosticCheckResult:
        registered = bool(val.get("addin_registered"))
        details = {
            "addin_prog_id": val.get("addin_prog_id"),
            "addin_registered": registered,
            "addin_load_behavior": val.get("addin_load_behavior"),
        }
        if registered:
            return DiagnosticCheckResult(
                name="outlook_addin_registration",
                category="outlook",
                status="ok",
                summary=f"Outlook add-in '{val.get('addin_prog_id')}' is registered in HKCU.",
                details=details,
            )
        if not val.get("outlook_installed"):
            return DiagnosticCheckResult(
                name="outlook_addin_registration",
                category="outlook",
                status="skipped",
                summary="Outlook add-in is not registered (Outlook not installed on this host).",
                details=details,
            )
        return DiagnosticCheckResult(
            name="outlook_addin_registration",
            category="outlook",
            status="warning",
            summary=f"Outlook add-in '{val.get('addin_prog_id')}' is not registered.",
            details=details,
            suggested_actions=["Run adapters/outlook_addin/register-addin.ps1 after building the VSTO add-in."],
        )

    def _check_outlook_addin_loading(self, val: dict[str, Any]) -> DiagnosticCheckResult:
        registered = bool(val.get("addin_registered"))
        disabled = bool(val.get("addin_disabled"))
        load_behavior = val.get("addin_load_behavior")
        details = {
            "addin_registered": registered,
            "addin_disabled": disabled,
            "addin_load_behavior": load_behavior,
        }
        if disabled:
            return DiagnosticCheckResult(
                name="outlook_addin_loading",
                category="outlook",
                status="error",
                summary="Jarvis Outlook add-in is disabled (LoadBehavior=0 or in DisabledItems).",
                error_code=OUTLOOK_ADDIN_DISABLED,
                details=details,
                likely_causes=[
                    "Outlook disabled the add-in after a slow startup or LoadBehavior was set to 0."
                ],
                suggested_actions=[
                    "Re-enable Jarvis.OutlookAddIn in Outlook File > Options > Add-ins > Disabled Items and set LoadBehavior=3."
                ],
            )
        if not registered:
            return DiagnosticCheckResult(
                name="outlook_addin_loading",
                category="outlook",
                status="skipped",
                summary="Outlook add-in loading check skipped (add-in not registered).",
                details=details,
            )
        if load_behavior == 3:
            return DiagnosticCheckResult(
                name="outlook_addin_loading",
                category="outlook",
                status="ok",
                summary="Jarvis Outlook add-in is enabled to load at Outlook startup (LoadBehavior=3).",
                details=details,
            )
        return DiagnosticCheckResult(
            name="outlook_addin_loading",
            category="outlook",
            status="warning",
            summary=f"Jarvis Outlook add-in registered with non-standard LoadBehavior={load_behavior}.",
            details=details,
        )

    def _check_outlook_com_connectivity(
        self, val: dict[str, Any], adapter_status: Any | None
    ) -> DiagnosticCheckResult:
        details: dict[str, Any] = {
            "interactive_session": bool(val.get("interactive_session")),
            "session_id": val.get("session_id"),
            "can_automate_com": bool(val.get("can_automate_com")),
        }
        if adapter_status is not None:
            details["adapter_state"] = adapter_status.state
            details["adapter_message"] = adapter_status.message
            if adapter_status.state == "real":
                return DiagnosticCheckResult(
                    name="outlook_com_connectivity",
                    category="outlook",
                    status="ok",
                    summary="Connected to Classic Outlook via COM.",
                    details=details,
                )
            if adapter_status.state == "simulated":
                return DiagnosticCheckResult(
                    name="outlook_com_connectivity",
                    category="outlook",
                    status="ok",
                    summary="Using simulated Outlook adapter (Simulation Mode).",
                    details=details,
                )
            status = "unsupported" if adapter_status.state == "unsupported" else "error"
            return DiagnosticCheckResult(
                name="outlook_com_connectivity",
                category="outlook",
                status=status,
                summary=f"Outlook COM connectivity unavailable ({adapter_status.state}): {adapter_status.message}",
                error_code=OUTLOOK_COM_UNAVAILABLE,
                details=details,
                likely_causes=[
                    "Classic Outlook is not running in the current interactive user session.",
                    "COM session was invalidated after an Outlook restart.",
                ],
                suggested_actions=["Start Classic Outlook and trigger COM reconnect."],
            )

        if val.get("can_automate_com"):
            return DiagnosticCheckResult(
                name="outlook_com_connectivity",
                category="outlook",
                status="ok",
                summary="Interactive session with running Classic Outlook ready for COM automation.",
                details=details,
            )
        status = "unsupported" if self.config.mode == "simulation" else "error"
        return DiagnosticCheckResult(
            name="outlook_com_connectivity",
            category="outlook",
            status=status,
            summary="Outlook COM automation is currently unavailable.",
            error_code=OUTLOOK_COM_UNAVAILABLE,
            details=details,
            likely_causes=["Classic Outlook is not installed/running or session is non-interactive."],
            suggested_actions=["Start Classic Outlook in an interactive Windows desktop session."],
        )

    def _check_local_message_store(
        self, val: dict[str, Any], adapter_status: Any | None
    ) -> DiagnosticCheckResult:
        store_name = (self.config.outlook.local_store_name or "").strip()
        sqlite_inbox_ok = False
        try:
            with self.db.transaction() as conn:
                row = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_messages'"
                ).fetchone()
                sqlite_inbox_ok = row is not None
        except Exception:
            sqlite_inbox_ok = False

        details: dict[str, Any] = {
            "local_store_name": store_name,
            "sqlite_assistant_inbox_ready": sqlite_inbox_ok,
        }
        if not store_name or not sqlite_inbox_ok:
            return DiagnosticCheckResult(
                name="local_message_store",
                category="outlook",
                status="error",
                summary="Local assistant message store is misconfigured or unavailable.",
                error_code=LOCAL_STORE_UNAVAILABLE,
                details=details,
                likely_causes=["Configured local_store_name is empty or local DB table is missing."],
                suggested_actions=["Configure a dedicated local PST store name and verify DB integrity."],
            )
        if adapter_status is not None:
            details["adapter_state"] = adapter_status.state
            adapter_details = getattr(adapter_status, "details", {}) or {}
            if (
                adapter_details.get("local_store_available") is False
                or adapter_details.get("error_code") == LOCAL_STORE_UNAVAILABLE
                or adapter_status.state in ("disconnected", "failed", "unsupported")
            ):
                return DiagnosticCheckResult(
                    name="local_message_store",
                    category="outlook",
                    status="error",
                    summary=f"Dedicated local Outlook PST store '{store_name}' is unavailable.",
                    error_code=LOCAL_STORE_UNAVAILABLE,
                    details=details,
                    likely_causes=[
                        f"Standalone PST store '{store_name}' is not mounted or Outlook COM is disconnected."
                    ],
                    suggested_actions=[
                        f"Mount a local-only PST store named '{store_name}' in Classic Outlook (never Exchange)."
                    ],
                )
            return DiagnosticCheckResult(
                name="local_message_store",
                category="outlook",
                status="ok",
                summary=f"Local message store '{store_name}' and SQLite assistant inbox are ready.",
                details=details,
            )

        if self.config.mode == "production" and not val.get("can_automate_com"):
            return DiagnosticCheckResult(
                name="local_message_store",
                category="outlook",
                status="degraded",
                summary=f"SQLite local inbox is ready, but Outlook PST store '{store_name}' cannot be verified while COM is offline.",
                error_code=LOCAL_STORE_UNAVAILABLE,
                details=details,
                suggested_actions=["Start Classic Outlook and mount the local PST store."],
            )
        return DiagnosticCheckResult(
            name="local_message_store",
            category="outlook",
            status="ok",
            summary=f"Local SQLite assistant inbox ready (configured PST store: '{store_name}').",
            details=details,
        )

    def _check_local_ipc_connectivity(
        self, ipc_health: dict[str, Any] | None
    ) -> DiagnosticCheckResult:
        if ipc_health is None:
            details: dict[str, Any] = {}
            if sys.platform == "win32":
                try:
                    details["default_pipe_name"] = default_pipe_name()
                except Exception:
                    pass
            return DiagnosticCheckResult(
                name="local_ipc_connectivity",
                category="ipc",
                status="skipped",
                summary="Local IPC Named Pipe server is not attached to this diagnostic session.",
                details=details,
            )
        running = bool(ipc_health.get("running"))
        sid_restricted = bool(ipc_health.get("owner_sid_restricted"))
        details = {
            "running": running,
            "pipe_name": ipc_health.get("pipe_name", ""),
            "owner_sid_restricted": sid_restricted,
            "requests_handled": int(ipc_health.get("requests_handled", 0)),
            "last_error": str(ipc_health.get("last_error") or ""),
        }
        if not sid_restricted:
            return DiagnosticCheckResult(
                name="local_ipc_connectivity",
                category="ipc",
                status="error",
                summary="Local Named Pipe IPC is NOT restricted to the current Windows user SID.",
                error_code="IPC_INSECURE_ACL",
                details=details,
                suggested_actions=["Rebuild Named Pipe server with current-user SID DACL."],
            )
        if not running:
            return DiagnosticCheckResult(
                name="local_ipc_connectivity",
                category="ipc",
                status="degraded",
                summary="Local Named Pipe IPC server is not running.",
                error_code="IPC_UNAVAILABLE",
                details=details,
                likely_causes=["Jarvis NamedPipeServer has not been started or stopped unexpectedly."],
                suggested_actions=["Start NamedPipeServer so the Outlook add-in can deliver local captures."],
            )
        return DiagnosticCheckResult(
            name="local_ipc_connectivity",
            category="ipc",
            status="ok",
            summary="Local Named Pipe IPC server is running with current-user SID ACL restriction.",
            details=details,
        )

    def _check_hermes_worker_health(
        self, hermes_health: dict[str, Any] | None
    ) -> DiagnosticCheckResult:
        if hermes_health is not None:
            state = str(hermes_health.get("state") or "unknown")
            iso_ok = bool(hermes_health.get("isolation_verified", False))
            attached_count = int(hermes_health.get("attached_tools_count", 0))
            details = {
                "enabled": bool(self.config.hermes.enabled),
                "state": state,
                "hermes_version": hermes_health.get("hermes_version", "unknown"),
                "isolation_verified": iso_ok,
                "attached_tools_count": attached_count,
                "restart_count": int(hermes_health.get("restart_count", 0)),
                "last_error": str(hermes_health.get("last_error") or ""),
            }
            if state == "isolation_failed" or (state == "ready" and (not iso_ok or attached_count > 0)):
                return DiagnosticCheckResult(
                    name="hermes_worker_health",
                    category="hermes",
                    status="error",
                    summary="Hermes worker isolation verification failed; worker is blocked from processing data.",
                    error_code=HERMES_ISOLATION_FAILED,
                    details=details,
                    likely_causes=[
                        "Hermes worker reported non-empty attached_tools or a HERMES_HOME outside Jarvis isolated_root."
                    ],
                    suggested_actions=[
                        "Inspect Hermes worker isolation environment and verify safe-mode toolset disabling."
                    ],
                )
            if state == "ready":
                return DiagnosticCheckResult(
                    name="hermes_worker_health",
                    category="hermes",
                    status="ok",
                    summary=f"Isolated Hermes worker v{details['hermes_version']} is ready with zero attached tools.",
                    details=details,
                )
            if state == "starting":
                return DiagnosticCheckResult(
                    name="hermes_worker_health",
                    category="hermes",
                    status="warning",
                    summary="Isolated Hermes worker is currently starting.",
                    details=details,
                )
            return DiagnosticCheckResult(
                name="hermes_worker_health",
                category="hermes",
                status="degraded" if state != "unavailable" else "error",
                summary=f"Hermes coordinator worker is unavailable (state={state}).",
                error_code=HERMES_UNAVAILABLE,
                details=details,
                likely_causes=["Hermes worker is stopped, crashed, or exceeded max_restarts."],
                suggested_actions=[
                    "Restart the isolated Hermes worker or verify Hermes v0.23.6 installation paths."
                ],
            )

        if not self.config.hermes.enabled:
            return DiagnosticCheckResult(
                name="hermes_worker_health",
                category="hermes",
                status="skipped",
                summary="Hermes coordinator worker is disabled in configuration.",
                details={"enabled": False},
            )

        repo_path, python_path, exe_path = _discover_hermes_paths(self.config.hermes)
        details = {
            "enabled": True,
            "supervisor_attached": False,
            "repo_discovered": repo_path is not None,
            "venv_python_discovered": python_path is not None,
            "cli_executable_discovered": exe_path is not None,
        }
        if repo_path is not None and python_path is not None:
            return DiagnosticCheckResult(
                name="hermes_worker_health",
                category="hermes",
                status="warning",
                summary="Hermes runtime discovered on disk, but worker supervisor is not started.",
                error_code=HERMES_UNAVAILABLE,
                details=details,
            )
        return DiagnosticCheckResult(
            name="hermes_worker_health",
            category="hermes",
            status="degraded",
            summary="Installed Hermes runtime was not found and no worker supervisor is running.",
            error_code=HERMES_UNAVAILABLE,
            details=details,
            likely_causes=["Hermes Agent v0.23.6 is not installed or paths are not configured."],
            suggested_actions=["Configure hermes_repo_path and hermes_python_path in Settings."],
        )

    def _check_ai_endpoint_connectivity(
        self, probe_ai_network: bool, ai_health: dict[str, Any] | None
    ) -> DiagnosticCheckResult:
        base_url = (self.config.litellm.base_url or "").strip()
        parsed = urlparse(base_url) if base_url else None
        url_valid = bool(parsed and parsed.scheme in ("http", "https") and parsed.netloc)
        details: dict[str, Any] = {
            "base_url": base_url,
            "url_valid": url_valid,
            "network_probed": bool(probe_ai_network),
        }
        if not url_valid:
            return DiagnosticCheckResult(
                name="ai_endpoint_connectivity",
                category="ai",
                status="error",
                summary="LiteLLM base_url is missing or not a valid http/https URL.",
                error_code="AI_PROVIDER_UNAVAILABLE",
                details=details,
                suggested_actions=["Configure a valid corporate LiteLLM endpoint URL in Settings."],
            )
        if probe_ai_network and ai_health is not None:
            state = str(ai_health.get("state") or "unavailable")
            details["state"] = state
            details["models_count"] = int(ai_health.get("models_count", 0))
            if state == "ready":
                return DiagnosticCheckResult(
                    name="ai_endpoint_connectivity",
                    category="ai",
                    status="ok",
                    summary=f"LiteLLM endpoint reachable ({details['models_count']} model(s) discovered).",
                    details=details,
                )
            if state == "auth_failed":
                return DiagnosticCheckResult(
                    name="ai_endpoint_connectivity",
                    category="ai",
                    status="warning",
                    summary="LiteLLM endpoint is reachable, but authentication was rejected.",
                    details=details,
                )
            return DiagnosticCheckResult(
                name="ai_endpoint_connectivity",
                category="ai",
                status="error",
                summary="Could not reach configured LiteLLM endpoint.",
                error_code=str(ai_health.get("error_code") or "AI_PROVIDER_UNAVAILABLE"),
                details=details,
                likely_causes=["Corporate LiteLLM gateway is unreachable or TLS trust failed."],
                suggested_actions=["Verify base_url, VPN/corporate network, and CA bundle configuration."],
            )
        return DiagnosticCheckResult(
            name="ai_endpoint_connectivity",
            category="ai",
            status="ok",
            summary="LiteLLM endpoint URL is configured (live network probe skipped).",
            details=details,
        )

    def _check_ai_authentication(
        self, probe_ai_network: bool, ai_health: dict[str, Any] | None
    ) -> DiagnosticCheckResult:
        has_key = bool((self.secret_store.get_secret("litellm_api_key") or "").strip())
        details: dict[str, Any] = {
            "api_key_configured": has_key,
            "network_probed": bool(probe_ai_network),
        }
        if probe_ai_network and ai_health is not None:
            if (
                ai_health.get("state") == "auth_failed"
                or ai_health.get("error_code") == AI_AUTHENTICATION_FAILED
            ):
                return DiagnosticCheckResult(
                    name="ai_authentication",
                    category="ai",
                    status="error",
                    summary="LiteLLM authentication failed (HTTP 401/403).",
                    error_code=AI_AUTHENTICATION_FAILED,
                    details=details,
                    likely_causes=["LiteLLM API key is missing, expired, or revoked."],
                    suggested_actions=["Update litellm_api_key in Settings (stored via Windows DPAPI)."],
                )
            if ai_health.get("state") == "ready":
                return DiagnosticCheckResult(
                    name="ai_authentication",
                    category="ai",
                    status="ok",
                    summary="LiteLLM authentication succeeded against live endpoint.",
                    details=details,
                )
            return DiagnosticCheckResult(
                name="ai_authentication",
                category="ai",
                status="warning",
                summary="Could not verify LiteLLM authentication because the endpoint was unreachable.",
                details=details,
            )
        if has_key:
            return DiagnosticCheckResult(
                name="ai_authentication",
                category="ai",
                status="ok",
                summary="LiteLLM API key is present in DPAPI secret store (live probe skipped).",
                details=details,
            )
        return DiagnosticCheckResult(
            name="ai_authentication",
            category="ai",
            status="warning" if self.config.mode == "simulation" else "error",
            summary="No LiteLLM API key is configured in DPAPI secret store.",
            error_code=AI_AUTHENTICATION_FAILED,
            details=details,
            likely_causes=["litellm_api_key has not been saved yet."],
            suggested_actions=["Configure litellm_api_key in Settings before connecting to LiteLLM."],
        )

    def _check_ai_model_availability(
        self, probe_ai_network: bool, ai_health: dict[str, Any] | None
    ) -> DiagnosticCheckResult:
        default_model = (self.config.litellm.default_model or "").strip()
        details: dict[str, Any] = {
            "default_model": default_model,
            "fast_model": self.config.litellm.fast_model,
            "reasoning_model": self.config.litellm.reasoning_model,
            "network_probed": bool(probe_ai_network),
        }
        if not default_model:
            return DiagnosticCheckResult(
                name="ai_model_availability",
                category="ai",
                status="error",
                summary="No default LiteLLM model is configured.",
                error_code=AI_MODEL_UNAVAILABLE,
                details=details,
                suggested_actions=["Select a default model from discovered LiteLLM models."],
            )
        if probe_ai_network and ai_health is not None:
            models = list(ai_health.get("models") or [])
            details["discovered_models_count"] = len(models)
            if ai_health.get("state") != "ready":
                return DiagnosticCheckResult(
                    name="ai_model_availability",
                    category="ai",
                    status="degraded",
                    summary=f"Unable to verify model '{default_model}' while LiteLLM state is '{ai_health.get('state')}'.",
                    error_code=AI_MODEL_UNAVAILABLE,
                    details=details,
                    suggested_actions=["Resolve LiteLLM connectivity/authentication and refresh models."],
                )
            if default_model not in models:
                return DiagnosticCheckResult(
                    name="ai_model_availability",
                    category="ai",
                    status="error",
                    summary=f"Configured default model '{default_model}' was not found on the LiteLLM proxy.",
                    error_code=AI_MODEL_UNAVAILABLE,
                    details=details,
                    likely_causes=["Model alias renamed or removed on corporate LiteLLM gateway."],
                    suggested_actions=["Refresh discovered models and pick an available model."],
                )
            return DiagnosticCheckResult(
                name="ai_model_availability",
                category="ai",
                status="ok",
                summary=f"Configured default model '{default_model}' is available on LiteLLM.",
                details=details,
            )
        return DiagnosticCheckResult(
            name="ai_model_availability",
            category="ai",
            status="ok",
            summary=f"Default model '{default_model}' configured (live discovery skipped).",
            details=details,
        )

    def _check_ai_tool_calling_support(
        self, probe_ai_network: bool, ai_health: dict[str, Any] | None, ai_caps: Any
    ) -> DiagnosticCheckResult:
        if not probe_ai_network:
            return DiagnosticCheckResult(
                name="ai_tool_calling_support",
                category="ai",
                status="skipped",
                summary="Tool-calling capability probe skipped (structured JSON fallback remains available).",
                details={"fallback_mode": "structured_json", "network_probed": False},
            )
        if ai_caps is None or isinstance(ai_caps, dict):
            return DiagnosticCheckResult(
                name="ai_tool_calling_support",
                category="ai",
                status="skipped",
                summary="Tool-calling probe skipped because LiteLLM endpoint/capabilities were unavailable.",
                details={"fallback_mode": "structured_json", "ai_state": (ai_health or {}).get("state")},
            )
        if ai_caps.native_tool_calling:
            return DiagnosticCheckResult(
                name="ai_tool_calling_support",
                category="ai",
                status="ok",
                summary="Configured AI model supports native tool/function calling.",
                details={"native_tool_calling": True, "fallback_mode": "structured_json"},
            )
        return DiagnosticCheckResult(
            name="ai_tool_calling_support",
            category="ai",
            status="degraded",
            summary=(
                "Configured AI model does not support native tool calling; "
                "using validated structured JSON fallback."
            ),
            error_code=AI_TOOL_CALL_UNSUPPORTED,
            details={
                "native_tool_calling": False,
                "json_mode": bool(ai_caps.json_mode),
                "structured_outputs": bool(ai_caps.structured_outputs),
                "fallback_mode": "structured_json",
            },
            likely_causes=["Selected model/proxy route does not implement OpenAI tool calling."],
            suggested_actions=[
                "Continue with validated structured JSON fallback or switch to a tool-capable model."
            ],
        )

    def _check_ai_structured_output_support(
        self, probe_ai_network: bool, ai_health: dict[str, Any] | None, ai_caps: Any
    ) -> DiagnosticCheckResult:
        if not probe_ai_network:
            return DiagnosticCheckResult(
                name="ai_structured_output_support",
                category="ai",
                status="skipped",
                summary="Structured output capability probe skipped (offline check).",
                details={"network_probed": False},
            )
        if ai_caps is None or isinstance(ai_caps, dict):
            return DiagnosticCheckResult(
                name="ai_structured_output_support",
                category="ai",
                status="skipped",
                summary="Structured output probe skipped because LiteLLM endpoint was unavailable.",
                details={"ai_state": (ai_health or {}).get("state")},
            )
        details = {
            "structured_outputs": bool(ai_caps.structured_outputs),
            "json_mode": bool(ai_caps.json_mode),
        }
        if ai_caps.structured_outputs or ai_caps.json_mode:
            return DiagnosticCheckResult(
                name="ai_structured_output_support",
                category="ai",
                status="ok",
                summary="LiteLLM model supports JSON mode / structured outputs.",
                details=details,
            )
        return DiagnosticCheckResult(
            name="ai_structured_output_support",
            category="ai",
            status="warning",
            summary="Model lacks native json_schema/json_object support; prompt-guided JSON validation will be used.",
            details=details,
        )

    def _check_ai_embedding_availability(
        self, probe_ai_network: bool, ai_health: dict[str, Any] | None, ai_caps: Any
    ) -> DiagnosticCheckResult:
        embed_model = (self.config.litellm.embedding_model or "").strip()
        if not embed_model:
            return DiagnosticCheckResult(
                name="ai_embedding_availability",
                category="ai",
                status="skipped",
                summary="No embedding model configured; hybrid memory operates cleanly using SQLite FTS5.",
                details={"configured": False, "fallback": "sqlite_fts5_lexical"},
            )
        details: dict[str, Any] = {
            "configured": True,
            "embedding_model": embed_model,
            "fallback": "sqlite_fts5_lexical",
        }
        if not probe_ai_network:
            return DiagnosticCheckResult(
                name="ai_embedding_availability",
                category="ai",
                status="ok",
                summary=f"Embedding model '{embed_model}' configured (live probe skipped).",
                details=details,
            )
        if ai_caps is None or isinstance(ai_caps, dict):
            return DiagnosticCheckResult(
                name="ai_embedding_availability",
                category="ai",
                status="warning",
                summary="Embedding probe skipped while LiteLLM endpoint is unavailable; FTS5 fallback remains active.",
                details=details,
            )
        if ai_caps.embeddings:
            return DiagnosticCheckResult(
                name="ai_embedding_availability",
                category="ai",
                status="ok",
                summary=f"Embedding model '{embed_model}' responded successfully.",
                details={**details, "embeddings_supported": True},
            )
        return DiagnosticCheckResult(
            name="ai_embedding_availability",
            category="ai",
            status="warning",
            summary=f"Embedding model '{embed_model}' unavailable; memory search falls back to SQLite FTS5.",
            details={**details, "embeddings_supported": False},
        )

    def _check_database_integrity(self) -> DiagnosticCheckResult:
        try:
            ok, msg = self.db.integrity_check()
            with self.db.transaction() as conn:
                fk_row = conn.execute("PRAGMA foreign_keys;").fetchone()
                jm_row = conn.execute("PRAGMA journal_mode;").fetchone()
            details = {
                "integrity": msg,
                "foreign_keys": bool(fk_row[0]) if fk_row else False,
                "journal_mode": str(jm_row[0]) if jm_row else "",
            }
            if ok:
                return DiagnosticCheckResult(
                    name="database_integrity",
                    category="storage",
                    status="ok",
                    summary=f"SQLite PRAGMA integrity_check passed (journal_mode={details['journal_mode']}).",
                    details=details,
                )
            return DiagnosticCheckResult(
                name="database_integrity",
                category="storage",
                status="error",
                summary=f"SQLite integrity check failed: {msg}",
                error_code="DATABASE_CORRUPT",
                details=details,
                suggested_actions=["Restore the latest pre-migration backup from the backups folder."],
            )
        except JarvisError as exc:
            return DiagnosticCheckResult(
                name="database_integrity",
                category="storage",
                status="error",
                summary=f"Database integrity check failed: {exc.technical_message}",
                error_code=exc.code,
                details={"error_code": exc.code},
            )
        except Exception as exc:
            return DiagnosticCheckResult(
                name="database_integrity",
                category="storage",
                status="error",
                summary=f"Database integrity check error: {exc}",
                error_code="DATABASE_CORRUPT",
                details={},
            )

    def _check_database_migration_status(self) -> DiagnosticCheckResult:
        try:
            current = self.db.schema_version()
            details = {
                "schema_version": current,
                "expected_schema_version": SCHEMA_VERSION,
                "up_to_date": current == SCHEMA_VERSION,
            }
            if current == SCHEMA_VERSION:
                return DiagnosticCheckResult(
                    name="database_migration_status",
                    category="storage",
                    status="ok",
                    summary=f"Database schema is up to date at version {current}.",
                    details=details,
                )
            return DiagnosticCheckResult(
                name="database_migration_status",
                category="storage",
                status="error",
                summary=f"Database schema version {current} does not match expected version {SCHEMA_VERSION}.",
                error_code="DATABASE_MIGRATION_MISMATCH",
                details=details,
                suggested_actions=["Restart Jarvis to apply pending migrations or restore a matching backup."],
            )
        except Exception as exc:
            return DiagnosticCheckResult(
                name="database_migration_status",
                category="storage",
                status="error",
                summary=f"Could not read database migration status: {exc}",
                error_code="DATABASE_MIGRATION_MISMATCH",
                details={},
            )

    def _check_scheduler_health(
        self, scheduler_health: dict[str, Any] | None
    ) -> DiagnosticCheckResult:
        if scheduler_health is None:
            return DiagnosticCheckResult(
                name="scheduler_health",
                category="scheduling",
                status="degraded",
                summary="Persistent scheduler is not attached or unavailable.",
                error_code=SCHEDULER_UNAVAILABLE,
                details={"attached": False},
                suggested_actions=["Ensure PersistentScheduler is initialized and started."],
            )
        running = bool(scheduler_health.get("running"))
        paused = bool(scheduler_health.get("paused"))
        last_error = str(scheduler_health.get("last_error") or "")
        details = {
            "running": running,
            "paused": paused,
            "last_tick_utc": str(scheduler_health.get("last_tick_utc") or ""),
            "last_error": last_error,
            "scheduled_reminders": int(scheduler_health.get("scheduled_reminders", 0)),
            "active_objectives": int(scheduler_health.get("active_objectives", 0)),
        }
        if last_error:
            return DiagnosticCheckResult(
                name="scheduler_health",
                category="scheduling",
                status="degraded",
                summary=f"Scheduler reported an error: {last_error}",
                error_code=SCHEDULER_UNAVAILABLE,
                details=details,
            )
        if not running:
            return DiagnosticCheckResult(
                name="scheduler_health",
                category="scheduling",
                status="degraded",
                summary="Persistent scheduler background loop is not running.",
                error_code=SCHEDULER_UNAVAILABLE,
                details=details,
                likely_causes=["Scheduler background thread was stopped or never started."],
                suggested_actions=["Start the persistent scheduler background loop."],
            )
        if paused:
            return DiagnosticCheckResult(
                name="scheduler_health",
                category="scheduling",
                status="warning",
                summary="Persistent scheduler is running but automation is currently paused.",
                details=details,
            )
        return DiagnosticCheckResult(
            name="scheduler_health",
            category="scheduling",
            status="ok",
            summary=(
                f"Persistent scheduler running ({details['scheduled_reminders']} scheduled reminder(s), "
                f"{details['active_objectives']} active objective(s))."
            ),
            details=details,
        )

    def _check_background_process_health(
        self,
        ipc_health: dict[str, Any] | None,
        scheduler_health: dict[str, Any] | None,
        hermes_health: dict[str, Any] | None,
    ) -> DiagnosticCheckResult:
        details = {
            "session_id": get_current_session_id(),
            "active_threads": threading.active_count(),
            "ipc_running": bool(ipc_health.get("running")) if ipc_health else False,
            "scheduler_running": bool(scheduler_health.get("running")) if scheduler_health else False,
            "hermes_state": str(hermes_health.get("state")) if hermes_health else "not_initialized",
        }
        degraded_parts: list[str] = []
        if ipc_health is not None and not ipc_health.get("running"):
            degraded_parts.append("ipc")
        if scheduler_health is not None and not scheduler_health.get("running"):
            degraded_parts.append("scheduler")
        if hermes_health is not None and hermes_health.get("state") in (
            "degraded",
            "unavailable",
            "isolation_failed",
        ):
            degraded_parts.append("hermes")
        if degraded_parts:
            return DiagnosticCheckResult(
                name="background_process_health",
                category="runtime",
                status="degraded",
                summary=f"Background subsystem(s) degraded or stopped: {', '.join(degraded_parts)}.",
                details=details,
            )
        return DiagnosticCheckResult(
            name="background_process_health",
            category="runtime",
            status="ok",
            summary="Jarvis host process and attached background subsystems are healthy.",
            details=details,
        )

    def _check_jira_connectivity(
        self, adapter_status: Any | None
    ) -> DiagnosticCheckResult:
        if adapter_status is not None:
            state = str(adapter_status.state)
            msg = str(adapter_status.message or "")
            details = {
                "enabled": bool(self.config.jira.enabled),
                "read_only": bool(self.config.jira.read_only),
                "adapter_state": state,
                "message": msg,
            }
            if state in ("real", "simulated"):
                return DiagnosticCheckResult(
                    name="jira_connectivity",
                    category="integrations",
                    status="ok",
                    summary=f"Jira adapter active ({state}, read_only={self.config.jira.read_only}).",
                    details=details,
                )
            if state == "failed":
                lower_msg = msg.lower()
                is_auth = (
                    "401" in lower_msg
                    or "403" in lower_msg
                    or "auth" in lower_msg
                    or JIRA_AUTHENTICATION_FAILED.lower() in lower_msg
                )
                return DiagnosticCheckResult(
                    name="jira_connectivity",
                    category="integrations",
                    status="error",
                    summary=f"Jira connectivity failed: {msg}",
                    error_code=JIRA_AUTHENTICATION_FAILED if is_auth else "JIRA_UNAVAILABLE",
                    details=details,
                    likely_causes=(
                        ["Jira PAT or credentials were rejected (HTTP 401/403)."]
                        if is_auth
                        else ["Jira Server URL is unreachable or returned an HTTP error."]
                    ),
                    suggested_actions=(
                        ["Update Jira PAT/credentials in Settings (stored via DPAPI)."]
                        if is_auth
                        else ["Verify Jira base_url, corporate CA bundle, and network access."]
                    ),
                )
            if state == "unsupported":
                return DiagnosticCheckResult(
                    name="jira_connectivity",
                    category="integrations",
                    status="unsupported",
                    summary=f"Jira adapter unsupported: {msg}",
                    details=details,
                )
            return DiagnosticCheckResult(
                name="jira_connectivity",
                category="integrations",
                status="skipped" if not self.config.jira.enabled else "warning",
                summary=msg or "Jira integration is disconnected.",
                error_code="JIRA_UNAVAILABLE" if self.config.jira.enabled else None,
                details=details,
            )

        if not self.config.jira.enabled:
            return DiagnosticCheckResult(
                name="jira_connectivity",
                category="integrations",
                status="skipped",
                summary="Jira integration is disabled in configuration.",
                details={"enabled": False},
            )
        if not (self.config.jira.base_url or "").strip():
            return DiagnosticCheckResult(
                name="jira_connectivity",
                category="integrations",
                status="warning",
                summary="Jira is enabled, but base_url is empty.",
                error_code="JIRA_UNAVAILABLE",
                details={"enabled": True, "base_url_configured": False},
            )
        auth_type = (self.config.jira.auth_type or "pat").strip().lower()
        if auth_type == "basic":
            creds_ok = bool(
                (self.secret_store.get_secret("jira_username") or "").strip()
                and (self.secret_store.get_secret("jira_password") or "").strip()
            )
        else:
            creds_ok = bool(
                (self.secret_store.get_secret("jira_token") or "").strip()
                or (self.secret_store.get_secret("jira_pat") or "").strip()
                or (self.secret_store.get_secret("pat") or "").strip()
            )
        if not creds_ok:
            return DiagnosticCheckResult(
                name="jira_connectivity",
                category="integrations",
                status="error",
                summary="Jira is enabled, but authentication credentials are missing in DPAPI secret store.",
                error_code=JIRA_AUTHENTICATION_FAILED,
                details={"enabled": True, "auth_type": auth_type, "credentials_configured": False},
                suggested_actions=["Save a Jira Personal Access Token (PAT) in Settings."],
            )
        return DiagnosticCheckResult(
            name="jira_connectivity",
            category="integrations",
            status="ok",
            summary="Jira configuration and DPAPI credentials are present (read-only).",
            details={"enabled": True, "auth_type": auth_type, "credentials_configured": True},
        )

    def _check_sql_connectivity(
        self, adapter_status: Any | None
    ) -> DiagnosticCheckResult:
        if adapter_status is not None:
            state = str(adapter_status.state)
            msg = str(adapter_status.message or "")
            details = {
                "enabled": bool(self.config.sql_server.enabled),
                "adapter_state": state,
                "approved_views_count": len(self.config.sql_server.approved_views),
                "message": msg,
            }
            if state in ("real", "simulated"):
                return DiagnosticCheckResult(
                    name="sql_connectivity",
                    category="integrations",
                    status="ok",
                    summary=f"SQL Server adapter active ({state}, approved views only).",
                    details=details,
                )
            if state == "unsupported":
                return DiagnosticCheckResult(
                    name="sql_connectivity",
                    category="integrations",
                    status="unsupported",
                    summary=msg or "SQL Server adapter unsupported (pyodbc missing).",
                    details=details,
                )
            if state == "failed":
                return DiagnosticCheckResult(
                    name="sql_connectivity",
                    category="integrations",
                    status="error",
                    summary=f"SQL Server connectivity failed: {msg}",
                    error_code="SQL_UNAVAILABLE",
                    details=details,
                )
            return DiagnosticCheckResult(
                name="sql_connectivity",
                category="integrations",
                status="skipped" if not self.config.sql_server.enabled else "warning",
                summary=msg or "SQL Server integration is disconnected.",
                details=details,
            )

        if not self.config.sql_server.enabled:
            return DiagnosticCheckResult(
                name="sql_connectivity",
                category="integrations",
                status="skipped",
                summary="SQL Server integration is disabled in configuration.",
                details={"enabled": False},
            )
        pyodbc_ok = _module_available("pyodbc")
        if not pyodbc_ok:
            return DiagnosticCheckResult(
                name="sql_connectivity",
                category="integrations",
                status="unsupported",
                summary="SQL Server is enabled, but pyodbc is not installed.",
                details={"enabled": True, "pyodbc_installed": False},
            )
        if not self.config.sql_server.server.strip() or not self.config.sql_server.database.strip():
            return DiagnosticCheckResult(
                name="sql_connectivity",
                category="integrations",
                status="warning",
                summary="SQL Server host or database name is not configured.",
                details={"enabled": True, "pyodbc_installed": True},
            )
        return DiagnosticCheckResult(
            name="sql_connectivity",
            category="integrations",
            status="ok",
            summary="SQL Server configuration and pyodbc driver are ready (approved views only).",
            details={
                "enabled": True,
                "pyodbc_installed": True,
                "use_windows_auth": bool(self.config.sql_server.use_windows_auth),
                "approved_views_count": len(self.config.sql_server.approved_views),
            },
        )

    def _check_file_permissions(self) -> DiagnosticCheckResult:
        owner_sid = current_user_sid() if sys.platform == "win32" else ""
        data_acl = _inspect_windows_acl(self.data_dir, owner_sid)
        secrets_acl = _inspect_windows_acl(self.secret_store.path, owner_sid)
        db_acl = (
            _inspect_windows_acl(self.db.db_path, owner_sid)
            if str(self.db.db_path) != ":memory:"
            else {"exists": False, "in_memory": True}
        )
        details = {
            "data_dir_exists": data_acl["exists"],
            "data_dir_strict_owner_only": data_acl["strict_owner_only"],
            "data_dir_broad_sids": data_acl["broad_access_sids"],
            "secrets_file_exists": secrets_acl["exists"],
            "secrets_file_strict_owner_only": secrets_acl["strict_owner_only"],
            "secrets_file_broad_sids": secrets_acl["broad_access_sids"],
            "db_file_exists": db_acl.get("exists", False),
        }
        if not data_acl["exists"]:
            return DiagnosticCheckResult(
                name="file_permissions",
                category="security",
                status="warning",
                summary="Jarvis data directory does not exist yet.",
                details=details,
            )
        if secrets_acl["exists"] and secrets_acl["broad_access_sids"]:
            return DiagnosticCheckResult(
                name="file_permissions",
                category="security",
                status="error",
                summary="DPAPI secrets file has overly broad Windows ACL permissions.",
                error_code="INSECURE_FILE_PERMISSIONS",
                details=details,
                suggested_actions=["Re-apply current-user DACL restriction to secrets.dpapi.json."],
            )
        if data_acl["broad_access_sids"] or (
            secrets_acl["exists"] and secrets_acl["unexpected_sids"]
        ):
            return DiagnosticCheckResult(
                name="file_permissions",
                category="security",
                status="warning",
                summary="Jarvis data directory or secrets file grants access beyond the current Windows user.",
                details=details,
                suggested_actions=["Restrict the Jarvis data directory ACL to the current Windows user."],
            )
        return DiagnosticCheckResult(
            name="file_permissions",
            category="security",
            status="ok",
            summary="Jarvis data directory and DPAPI secrets file permissions are restricted to the current user.",
            details=details,
        )

    def _check_corporate_ca_tls(self) -> DiagnosticCheckResult:
        litellm_verify = bool(self.config.litellm.verify_tls)
        jira_verify = bool(self.config.jira.verify_tls)
        litellm_ca = (self.config.litellm.ca_bundle_path or "").strip()
        jira_ca = (self.config.jira.ca_bundle_path or "").strip()

        missing_bundles: list[str] = []
        if litellm_ca and not Path(litellm_ca).is_file():
            missing_bundles.append("litellm.ca_bundle_path")
        if jira_ca and not Path(jira_ca).is_file():
            missing_bundles.append("jira.ca_bundle_path")

        details = {
            "litellm_verify_tls": litellm_verify,
            "jira_verify_tls": jira_verify,
            "litellm_ca_bundle_configured": bool(litellm_ca),
            "jira_ca_bundle_configured": bool(jira_ca),
            "missing_ca_bundles": missing_bundles,
        }
        if missing_bundles:
            return DiagnosticCheckResult(
                name="corporate_ca_tls",
                category="security",
                status="error",
                summary=f"Configured corporate CA bundle file not found: {', '.join(missing_bundles)}.",
                error_code="CA_BUNDLE_NOT_FOUND",
                details=details,
                suggested_actions=["Verify the corporate root CA PEM file path in Settings."],
            )
        if not litellm_verify or (self.config.jira.enabled and not jira_verify):
            return DiagnosticCheckResult(
                name="corporate_ca_tls",
                category="security",
                status="warning",
                summary="TLS certificate verification is disabled on one or more integrations.",
                error_code="TLS_VERIFICATION_DISABLED",
                details=details,
                suggested_actions=["Enable verify_tls=True and configure your corporate CA bundle instead."],
            )
        return DiagnosticCheckResult(
            name="corporate_ca_tls",
            category="security",
            status="ok",
            summary="TLS verification is enabled and configured corporate CA bundles (if any) are valid.",
            details=details,
        )

    def _check_timezone_and_calendar(self) -> DiagnosticCheckResult:
        tz_name = (self.config.calendar.timezone or "").strip() or "Asia/Tehran"
        working_days = list(self.config.calendar.working_days)
        start_hr = int(self.config.calendar.work_start_hour)
        end_hr = int(self.config.calendar.work_end_hour)
        try:
            tz = ZoneInfo(tz_name)
            local_now = self.clock.now_utc().astimezone(tz)
            cal = BusinessCalendar(
                tz_name=tz_name,
                working_days=tuple(working_days),
                work_start_hour=start_hr,
                work_end_hour=end_hr,
                holidays=frozenset(self.config.calendar.holidays),
            )
            sample_greg = date(2026, 3, 21)
            j_tuple = cal.gregorian_to_jalali(sample_greg)
            roundtrip = cal.jalali_to_gregorian(*j_tuple)
            jalali_ok = roundtrip == sample_greg and j_tuple == (1405, 1, 1)
            days_valid = bool(working_days) and all(isinstance(d, int) and 0 <= d <= 6 for d in working_days)
            hours_valid = 0 <= start_hr < end_hr <= 24
            details = {
                "timezone": tz_name,
                "local_offset": local_now.strftime("%z"),
                "working_days": working_days,
                "work_hours": f"{start_hr:02d}:00-{end_hr:02d}:00",
                "default_calendar": self.config.calendar.default_calendar,
                "jalali_roundtrip_ok": jalali_ok,
                "sample_jalali": f"{j_tuple[0]:04d}/{j_tuple[1]:02d}/{j_tuple[2]:02d}",
            }
            if not (jalali_ok and days_valid and hours_valid):
                return DiagnosticCheckResult(
                    name="timezone_and_calendar",
                    category="calendar",
                    status="error",
                    summary="Calendar working days, hours, or Jalali conversion validation failed.",
                    error_code="CALENDAR_CONFIG_INVALID",
                    details=details,
                )
            return DiagnosticCheckResult(
                name="timezone_and_calendar",
                category="calendar",
                status="ok",
                summary=f"Timezone '{tz_name}', working week {working_days}, and Jalali calendar conversion verified.",
                details=details,
            )
        except Exception as exc:
            return DiagnosticCheckResult(
                name="timezone_and_calendar",
                category="calendar",
                status="error",
                summary=f"Timezone or Jalali calendar verification failed: {exc}",
                error_code="CALENDAR_CONFIG_INVALID",
                details={"timezone": tz_name},
                suggested_actions=["Ensure tzdata and jdatetime are installed and timezone is valid (e.g. Asia/Tehran)."],
            )

    def _check_pi_planner_connectivity(
        self, adapter_status: Any | None
    ) -> DiagnosticCheckResult:
        if adapter_status is None:
            return DiagnosticCheckResult(
                name="pi_planner_connectivity",
                category="integrations",
                status="skipped",
                summary="PI Planner adapter is not attached.",
                details={
                    "enabled": bool(self.config.pi_planner.enabled),
                    "adapter_mode": self.config.pi_planner.adapter_mode,
                    "adapter_state": "unattached",
                },
            )

        state = str(adapter_status.state)
        msg = str(adapter_status.message or "")
        raw_details = dict(getattr(adapter_status, "details", None) or {})
        fresh = raw_details.get("fresh")
        details: dict[str, Any] = {
            "enabled": bool(self.config.pi_planner.enabled),
            "adapter_mode": self.config.pi_planner.adapter_mode,
            "adapter_state": state,
            "message": msg,
        }
        for src_key, dst_key in (
            ("fresh", "fresh"),
            ("fetched_at_utc", "fetched_at_utc"),
            ("stale_reason", "stale_reason"),
            ("activeBasket", "active_basket"),
            ("latency_ms", "latency_ms"),
            ("teamCount", "team_count"),
            ("storyCount", "story_count"),
        ):
            if src_key in raw_details and raw_details[src_key] is not None:
                details[dst_key] = raw_details[src_key]

        if state == "real":
            if fresh is False:
                return DiagnosticCheckResult(
                    name="pi_planner_connectivity",
                    category="integrations",
                    status="warning",
                    summary="PI Planner local bridge connected, but snapshot data is stale.",
                    details=details,
                    suggested_actions=[
                        "Refresh Jira data inside PI Planner desktop to update the local snapshot."
                    ],
                )
            return DiagnosticCheckResult(
                name="pi_planner_connectivity",
                category="integrations",
                status="ok",
                summary="PI Planner local bridge connected and snapshot data is fresh.",
                details=details,
            )
        if state == "simulated":
            return DiagnosticCheckResult(
                name="pi_planner_connectivity",
                category="integrations",
                status="ok",
                summary="Simulated PI Planner adapter active (simulation mode).",
                details=details,
            )
        if state == "unsupported":
            return DiagnosticCheckResult(
                name="pi_planner_connectivity",
                category="integrations",
                status="skipped",
                summary="PI Planner standalone stub active (not bridged to PI Planner desktop).",
                details=details,
            )
        return DiagnosticCheckResult(
            name="pi_planner_connectivity",
            category="integrations",
            status="warning",
            summary=msg or "PI Planner local bridge is disconnected or unreachable.",
            details=details,
            suggested_actions=[
                "Launch PI Planner desktop with the local bridge enabled, or run Jarvis standalone."
            ],
        )
