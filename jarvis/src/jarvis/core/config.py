from __future__ import annotations

import copy
from dataclasses import dataclass, field, fields
import json
import os
from pathlib import Path
import tempfile
from typing import Any

from jarvis.core.crypto import SecretStore, restrict_path_to_current_user

SECRET_KEY_NAMES = frozenset(
    {
        "api_key",
        "litellm_api_key",
        "token",
        "pat",
        "jira_token",
        "password",
        "jira_password",
        "sql_password",
        "secret",
        "client_secret",
        "bearer_token",
    }
)


def _strip_secret_keys(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {
            k: _strip_secret_keys(v)
            for k, v in obj.items()
            if str(k).lower() not in SECRET_KEY_NAMES
        }
    if isinstance(obj, list):
        return [_strip_secret_keys(item) for item in obj]
    return copy.deepcopy(obj)


def _default_optional_identities() -> dict[str, dict[str, str]]:
    return {
        "memory@ai.invalid": {"display_name": "Jarvis Memory", "role": "memory"},
        "scrum@ai.invalid": {"display_name": "Jarvis Scrum", "role": "scrum"},
        "secretary@ai.invalid": {
            "display_name": "Jarvis Secretary",
            "role": "secretary",
        },
        "analyst@ai.invalid": {"display_name": "Jarvis Analyst", "role": "analyst"},
        "critic@ai.invalid": {"display_name": "Jarvis Critic", "role": "critic"},
    }


def _default_custom_field_mappings() -> dict[str, str]:
    return {
        "basket": "",
        "dev_stage": "",
        "analysis_stage": "",
        "ux_stage": "",
        "test_stage": "",
        "dev_time": "",
        "analysis_time": "",
        "ux_time": "",
        "test_time": "",
        "related_teams": "",
        "candidate": "",
        "production_group": "",
    }


def _default_approved_views() -> list[str]:
    return [
        "Jira_All_Issues",
        "Jira_History",
        "Jira_Linked_Issues",
        "Jira_Sprints",
        "Jira_Resource",
        "Jira_Worklog",
        "Jira_Predecessor_Successors",
    ]


class _ConfigSection:
    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for f in fields(self):  # type: ignore[arg-type]
            result[f.name] = copy.deepcopy(getattr(self, f.name))
        return result

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None):
        if not data:
            return cls()
        cleaned = _strip_secret_keys(data)
        valid_names = {f.name for f in fields(cls)}  # type: ignore[arg-type]
        kwargs = {k: v for k, v in cleaned.items() if k in valid_names}
        return cls(**kwargs)


@dataclass
class VirtualIdentityConfig(_ConfigSection):
    display_name: str = "Jarvis"
    email: str = "jarvis@ai.invalid"
    optional_identities: dict[str, dict[str, str]] = field(
        default_factory=_default_optional_identities
    )


@dataclass
class OutlookConfig(_ConfigSection):
    default_capture_mode: str = "local_action"
    allow_itemsend_interception: bool = False
    register_outlook_contact: bool = False
    local_store_name: str = "Jarvis Local"
    opt_in_mailbox_monitoring: bool = False
    monitored_folders: list[str] = field(default_factory=list)
    delivery_target: str = "local_pst"
    use_received_email_msg_format: bool = True
    auto_reply_unanswered_emails: bool = True
    unanswered_followup_business_hours: float = 48.0

    def __post_init__(self) -> None:
        # Legacy profiles can request Exchange delivery. Never honor that setting.
        self.delivery_target = "local_pst"
        self.allow_itemsend_interception = self.allow_itemsend_interception is True


@dataclass
class LiteLLMConfig(_ConfigSection):
    base_url: str = "http://127.0.0.1:4000/v1"
    default_model: str = "gpt-4o-mini"
    fast_model: str = "gpt-4o-mini"
    reasoning_model: str = "gpt-4o"
    embedding_model: str = ""
    temperature: float = 0.2
    context_limit: int = 16000
    timeout_seconds: float = 30.0
    max_retries: int = 2
    max_concurrency: int = 4
    token_budget_per_request: int = 8000
    ca_bundle_path: str = ""
    verify_tls: bool = True
    allow_direct_fallback: bool = False


@dataclass
class HermesConfig(_ConfigSection):
    enabled: bool = True
    hermes_executable: str = ""
    hermes_repo_path: str = ""
    hermes_python_path: str = ""
    startup_timeout_seconds: float = 25.0
    request_timeout_seconds: float = 30.0
    idle_shutdown_seconds: int = 600
    max_restarts: int = 3
    max_steps: int = 4
    isolation_strict: bool = True


@dataclass
class CalendarConfig(_ConfigSection):
    timezone: str = "Asia/Tehran"
    working_days: list[int] = field(default_factory=lambda: [5, 6, 0, 1, 2])
    work_start_hour: int = 8
    work_end_hour: int = 17
    holidays: list[str] = field(default_factory=list)
    default_calendar: str = "gregorian"


@dataclass
class JiraConfig(_ConfigSection):
    enabled: bool = False
    base_url: str = ""
    api_version: str = "2"
    auth_type: str = "pat"
    ca_bundle_path: str = ""
    verify_tls: bool = True
    read_only: bool = True
    project_mappings: dict[str, str] = field(default_factory=dict)
    custom_field_mappings: dict[str, str] = field(
        default_factory=_default_custom_field_mappings
    )
    link_type_mappings: dict[str, str] = field(
        default_factory=lambda: {"predecessor": "is blocked by", "successor": "blocks"}
    )
    status_mappings: dict[str, list[str]] = field(
        default_factory=lambda: {"closed": ["Done", "Closed", "Resolved"]}
    )


@dataclass
class SqlServerConfig(_ConfigSection):
    enabled: bool = False
    server: str = ""
    database: str = ""
    use_windows_auth: bool = True
    driver: str = "ODBC Driver 17 for SQL Server"
    query_timeout_seconds: int = 15
    max_rows: int = 500
    approved_views: list[str] = field(default_factory=_default_approved_views)


@dataclass
class PIPlannerConfig(_ConfigSection):
    enabled: bool = False
    base_url: str = ""
    adapter_mode: str = "stub"


@dataclass
class SecurityConfig(_ConfigSection):
    autonomy_level: int = 3
    encrypt_sensitive_fields: bool = True
    telemetry_enabled: bool = False
    allow_external_cloud_fallback: bool = False
    retention_days: int = 365
    approval_ttl_minutes: int = 60


@dataclass
class UIConfig(_ConfigSection):
    theme: str = "light"
    language: str = "en"
    minimize_to_tray: bool = True
    start_with_windows: bool = False
    first_run_completed: bool = False
    notifications_enabled: bool = True


@dataclass
class AppConfig:
    mode: str = "simulation"
    coordinator_backend: str = "auto"
    virtual_identity: VirtualIdentityConfig = field(
        default_factory=VirtualIdentityConfig
    )
    outlook: OutlookConfig = field(default_factory=OutlookConfig)
    litellm: LiteLLMConfig = field(default_factory=LiteLLMConfig)
    hermes: HermesConfig = field(default_factory=HermesConfig)
    calendar: CalendarConfig = field(default_factory=CalendarConfig)
    jira: JiraConfig = field(default_factory=JiraConfig)
    sql_server: SqlServerConfig = field(default_factory=SqlServerConfig)
    pi_planner: PIPlannerConfig = field(default_factory=PIPlannerConfig)
    security: SecurityConfig = field(default_factory=SecurityConfig)
    ui: UIConfig = field(default_factory=UIConfig)

    def to_dict(self) -> dict[str, Any]:
        return _strip_secret_keys(
            {
                "mode": self.mode,
                "coordinator_backend": self.coordinator_backend,
                "virtual_identity": self.virtual_identity.to_dict(),
                "outlook": self.outlook.to_dict(),
                "litellm": self.litellm.to_dict(),
                "hermes": self.hermes.to_dict(),
                "calendar": self.calendar.to_dict(),
                "jira": self.jira.to_dict(),
                "sql_server": self.sql_server.to_dict(),
                "pi_planner": self.pi_planner.to_dict(),
                "security": self.security.to_dict(),
                "ui": self.ui.to_dict(),
            }
        )

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> AppConfig:
        if not data:
            return cls()
        cleaned = _strip_secret_keys(data)
        return cls(
            mode=cleaned.get("mode", "simulation"),
            coordinator_backend=cleaned.get("coordinator_backend", "auto"),
            virtual_identity=VirtualIdentityConfig.from_dict(
                cleaned.get("virtual_identity")
            ),
            outlook=OutlookConfig.from_dict(cleaned.get("outlook")),
            litellm=LiteLLMConfig.from_dict(cleaned.get("litellm")),
            hermes=HermesConfig.from_dict(cleaned.get("hermes")),
            calendar=CalendarConfig.from_dict(cleaned.get("calendar")),
            jira=JiraConfig.from_dict(cleaned.get("jira")),
            sql_server=SqlServerConfig.from_dict(cleaned.get("sql_server")),
            pi_planner=PIPlannerConfig.from_dict(cleaned.get("pi_planner")),
            security=SecurityConfig.from_dict(cleaned.get("security")),
            ui=UIConfig.from_dict(cleaned.get("ui")),
        )


class ConfigManager:
    """Persists non-secret application configuration atomically in config.json."""

    def __init__(self, data_dir: Path | str, secret_store: SecretStore) -> None:
        self.data_dir = Path(data_dir)
        self.secret_store = secret_store
        self.path = self.data_dir / "config.json"

    def load(self) -> AppConfig:
        if not self.path.exists():
            return AppConfig()
        raw = json.loads(self.path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return AppConfig()
        return AppConfig.from_dict(raw)

    def save(self, cfg: AppConfig) -> None:
        existed = self.data_dir.exists()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        if not existed:
            restrict_path_to_current_user(self.data_dir)

        sanitized = _strip_secret_keys(cfg.to_dict())
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.data_dir,
                prefix=".config.",
                suffix=".tmp",
                delete=False,
            ) as handle:
                json.dump(sanitized, handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
                tmp_path = Path(handle.name)
            os.replace(tmp_path, self.path)
            tmp_path = None
        finally:
            if tmp_path is not None and tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
        restrict_path_to_current_user(self.path)
