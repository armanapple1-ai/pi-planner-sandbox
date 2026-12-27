from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
import importlib.util
from typing import Any

from adapters.contracts import AdapterStatus
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig, SqlServerConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import SQL_QUERY_REJECTED, JarvisError


@dataclass(frozen=True)
class RegisteredQuerySpec:
    name: str
    view: str
    sql: str
    allowed_params: tuple[str, ...]
    filter_columns: dict[str, str]


APPROVED_REGISTERED_QUERIES: dict[str, RegisteredQuerySpec] = {
    "issues_by_sprint": RegisteredQuerySpec(
        name="issues_by_sprint",
        view="Jira_All_Issues",
        sql="SELECT TOP (?) * FROM [Jira_All_Issues] WHERE [sprint] = ?",
        allowed_params=("sprint",),
        filter_columns={"sprint": "sprint"},
    ),
    "issues_by_team": RegisteredQuerySpec(
        name="issues_by_team",
        view="Jira_All_Issues",
        sql="SELECT TOP (?) * FROM [Jira_All_Issues] WHERE [team] = ?",
        allowed_params=("team",),
        filter_columns={"team": "team"},
    ),
    "issue_history": RegisteredQuerySpec(
        name="issue_history",
        view="Jira_History",
        sql="SELECT TOP (?) * FROM [Jira_History] WHERE [issue_key] = ?",
        allowed_params=("issue_key",),
        filter_columns={"issue_key": "issue_key"},
    ),
    "issue_dependencies": RegisteredQuerySpec(
        name="issue_dependencies",
        view="Jira_Linked_Issues",
        sql="SELECT TOP (?) * FROM [Jira_Linked_Issues] WHERE [issue_key] = ?",
        allowed_params=("issue_key",),
        filter_columns={"issue_key": "issue_key"},
    ),
    "sprint_list": RegisteredQuerySpec(
        name="sprint_list",
        view="Jira_Sprints",
        sql="SELECT TOP (?) * FROM [Jira_Sprints] WHERE [state] = ?",
        allowed_params=("state",),
        filter_columns={"state": "state"},
    ),
    "team_capacity_summary": RegisteredQuerySpec(
        name="team_capacity_summary",
        view="Jira_Resource",
        sql="SELECT TOP (?) * FROM [Jira_Resource] WHERE [team] = ?",
        allowed_params=("team",),
        filter_columns={"team": "team"},
    ),
    "worklog_by_sprint": RegisteredQuerySpec(
        name="worklog_by_sprint",
        view="Jira_Worklog",
        sql="SELECT TOP (?) * FROM [Jira_Worklog] WHERE [sprint] = ?",
        allowed_params=("sprint",),
        filter_columns={"sprint": "sprint"},
    ),
    "predecessor_successors": RegisteredQuerySpec(
        name="predecessor_successors",
        view="Jira_Predecessor_Successors",
        sql="SELECT TOP (?) * FROM [Jira_Predecessor_Successors] WHERE [issue_key] = ?",
        allowed_params=("issue_key",),
        filter_columns={"issue_key": "issue_key"},
    ),
}


def validate_registered_query(
    query_name: str,
    params: dict[str, Any] | None,
    approved_views: list[str],
) -> tuple[RegisteredQuerySpec, list[Any]]:
    """Validate query registration, view approval, and parameter allowlist strictly."""
    if query_name not in APPROVED_REGISTERED_QUERIES:
        raise JarvisError(
            component="adapters.sqlserver",
            code=SQL_QUERY_REJECTED,
            technical_message=(
                f"Rejected unregistered SQL query or raw SQL input: {query_name!r}."
            ),
            user_message="Only approved predefined SQL queries may be executed.",
        )

    spec = APPROVED_REGISTERED_QUERIES[query_name]
    approved_set = {str(v).strip() for v in approved_views}
    if spec.view not in approved_set:
        raise JarvisError(
            component="adapters.sqlserver",
            code=SQL_QUERY_REJECTED,
            technical_message=(
                f"Query {query_name!r} targets unapproved SQL view {spec.view!r}."
            ),
            user_message=f"Access to SQL view '{spec.view}' is not approved.",
        )

    provided = dict(params or {})
    unknown = sorted(set(provided.keys()) - set(spec.allowed_params))
    if unknown:
        raise JarvisError(
            component="adapters.sqlserver",
            code=SQL_QUERY_REJECTED,
            technical_message=(
                f"Query {query_name!r} received disallowed parameter(s): {unknown}."
            ),
            user_message="Query parameters did not match the approved query schema.",
        )

    missing = [p for p in spec.allowed_params if p not in provided]
    if missing:
        raise JarvisError(
            component="adapters.sqlserver",
            code=SQL_QUERY_REJECTED,
            technical_message=(
                f"Query {query_name!r} missing required parameter(s): {missing}."
            ),
            user_message="Required query parameter is missing.",
        )

    ordered_values = [provided[p] for p in spec.allowed_params]
    return spec, ordered_values


class RealSqlServerAdapter:
    """Parameterized read-only SQL Server adapter restricted to approved views."""

    def __init__(
        self,
        config: AppConfig | SqlServerConfig,
        secret_store: SecretStore,
        clock: Clock,
        connector: Callable[..., Any] | None = None,
    ) -> None:
        self.sql_config: SqlServerConfig = (
            config.sql_server if isinstance(config, AppConfig) else config
        )
        self.secret_store = secret_store
        self.clock = clock
        self._connector = connector
        self._last_error: str = ""

    @staticmethod
    def _pyodbc_available() -> bool:
        return importlib.util.find_spec("pyodbc") is not None

    def _odbc_escape(self, value: str) -> str:
        return "{" + str(value).replace("}", "}}") + "}"

    def _build_connection_string(self) -> str:
        driver = str(self.sql_config.driver or "")
        if any(ch in driver for ch in ("{", "}", ";")):
            raise JarvisError(
                component="adapters.sqlserver",
                code=SQL_QUERY_REJECTED,
                technical_message="ODBC driver name contains disallowed brace or semicolon characters.",
                user_message="SQL Server ODBC driver configuration is invalid.",
            )
        parts = [
            f"DRIVER={{{driver}}}",
            f"SERVER={self._odbc_escape(self.sql_config.server)}",
            f"DATABASE={self._odbc_escape(self.sql_config.database)}",
        ]
        if self.sql_config.use_windows_auth:
            parts.append("Trusted_Connection=yes")
        else:
            username = self.secret_store.get_secret("sql_username") or ""
            password = self.secret_store.get_secret("sql_password") or ""
            parts.append(f"UID={self._odbc_escape(username)}")
            parts.append(f"PWD={self._odbc_escape(password)}")
        return ";".join(parts) + ";"

    def list_approved_views(self) -> list[str]:
        return list(self.sql_config.approved_views)

    def status(self) -> AdapterStatus:
        checked_at = self.clock.iso_utc()
        if self._connector is None and not self._pyodbc_available():
            return AdapterStatus(
                name="sqlserver",
                state="unsupported",
                message="pyodbc is not installed; SQL Server adapter is unavailable.",
                details={"approved_views": self.list_approved_views()},
                checked_at_utc=checked_at,
            )
        if not self.sql_config.enabled:
            return AdapterStatus(
                name="sqlserver",
                state="disconnected",
                message="SQL Server integration is disabled or not configured.",
                details={"approved_views": self.list_approved_views()},
                checked_at_utc=checked_at,
            )
        if not self.sql_config.server.strip() or not self.sql_config.database.strip():
            return AdapterStatus(
                name="sqlserver",
                state="disconnected",
                message="SQL Server host or database is not configured.",
                details={"approved_views": self.list_approved_views()},
                checked_at_utc=checked_at,
            )
        if self._last_error:
            return AdapterStatus(
                name="sqlserver",
                state="failed",
                message=f"Last SQL Server operation failed: {self._last_error}",
                details={"approved_views": self.list_approved_views()},
                checked_at_utc=checked_at,
            )
        return AdapterStatus(
            name="sqlserver",
            state="real",
            message="SQL Server adapter configured for approved read-only views.",
            details={
                "use_windows_auth": bool(self.sql_config.use_windows_auth),
                "max_rows": int(self.sql_config.max_rows),
                "query_timeout_seconds": int(self.sql_config.query_timeout_seconds),
                "approved_views": self.list_approved_views(),
            },
            checked_at_utc=checked_at,
        )

    def execute_registered_query(
        self, query_name: str, params: dict[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        spec, ordered_params = validate_registered_query(
            query_name, params, self.sql_config.approved_views
        )
        max_rows = max(1, int(self.sql_config.max_rows))
        timeout = max(1, int(self.sql_config.query_timeout_seconds))

        if self._connector is not None:
            connector = self._connector
        else:
            if not self._pyodbc_available():
                raise JarvisError(
                    component="adapters.sqlserver",
                    code=SQL_QUERY_REJECTED,
                    technical_message="pyodbc is not installed.",
                    user_message="SQL Server driver (pyodbc) is not installed on this machine.",
                )
            import pyodbc

            connector = pyodbc.connect

        conn_str = self._build_connection_string()
        conn = None
        cursor = None
        try:
            conn = connector(conn_str, timeout=timeout)
            try:
                conn.timeout = timeout
            except Exception:
                pass
            cursor = conn.cursor()
            bound_params = (max_rows, *ordered_params)
            cursor.execute(spec.sql, bound_params)
            columns = [str(col[0]) for col in (cursor.description or ())]
            raw_rows = cursor.fetchall()
            self._last_error = ""
            results: list[dict[str, Any]] = []
            for row in raw_rows[:max_rows]:
                results.append(dict(zip(columns, row)))
            return results
        except JarvisError:
            raise
        except Exception as exc:
            self._last_error = str(exc)
            raise JarvisError(
                component="adapters.sqlserver",
                code=SQL_QUERY_REJECTED,
                technical_message=f"SQL query execution failed for {query_name!r}: {exc}",
                user_message="Could not execute the approved SQL Server query.",
            ) from exc
        finally:
            if cursor is not None:
                try:
                    cursor.close()
                except Exception:
                    pass
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
