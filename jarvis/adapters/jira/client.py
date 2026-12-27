from __future__ import annotations

import json
from typing import Any
from urllib.parse import quote

import requests

from adapters.contracts import AdapterStatus
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig, JiraConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import JIRA_AUTHENTICATION_FAILED, POLICY_DENIED, JarvisError

JIRA_UNAVAILABLE = "JIRA_UNAVAILABLE"


def _extract_field_value(raw: Any) -> Any:
    """Normalize Jira REST field values (option dicts, user dicts, lists, scalars)."""
    if raw is None:
        return None
    if isinstance(raw, dict):
        for key in ("value", "name", "displayName"):
            if key in raw and raw[key] is not None:
                return raw[key]
        return raw
    if isinstance(raw, list):
        return [_extract_field_value(entry) for entry in raw]
    return raw


class RealJiraAdapter:
    """Read-only Jira Server / Data Center REST adapter with dynamic custom field mapping.

    Contains ZERO hardcoded Jira custom field IDs; all business fields are resolved
    exclusively from ``config.jira.custom_field_mappings``.
    """

    def __init__(
        self,
        config: AppConfig | JiraConfig,
        secret_store: SecretStore,
        clock: Clock,
        session: Any = None,
        *,
        timeout_seconds: float = 15.0,
    ) -> None:
        self.jira_config: JiraConfig = config.jira if isinstance(config, AppConfig) else config
        self.secret_store = secret_store
        self.clock = clock
        self._session = session
        self._timeout_seconds = timeout_seconds
        self._last_error: str = ""

    def _get_auth(self) -> tuple[dict[str, str], tuple[str, str] | None]:
        headers = {"Accept": "application/json"}
        auth_type = (self.jira_config.auth_type or "pat").strip().lower()
        if auth_type == "basic":
            username = self.secret_store.get_secret("jira_username") or ""
            password = self.secret_store.get_secret("jira_password") or ""
            return headers, (username, password) if username and password else None
        token = (
            self.secret_store.get_secret("jira_token")
            or self.secret_store.get_secret("jira_pat")
            or self.secret_store.get_secret("pat")
            or ""
        )
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers, None

    def _verify_setting(self) -> bool | str:
        ca_bundle = (self.jira_config.ca_bundle_path or "").strip()
        if ca_bundle:
            return ca_bundle
        return bool(self.jira_config.verify_tls)

    def _get_json(self, path: str, params: dict[str, Any] | None = None) -> dict[str, Any] | None:
        base_url = (self.jira_config.base_url or "").strip().rstrip("/")
        if not base_url:
            raise JarvisError(
                component="adapters.jira",
                code=JIRA_UNAVAILABLE,
                technical_message="Jira base_url is not configured.",
                user_message="Jira Server URL is not configured.",
            )
        url = f"{base_url}{path}"
        headers, basic_auth = self._get_auth()
        verify = self._verify_setting()

        try:
            if self._session is not None:
                resp = self._session.get(
                    url,
                    headers=headers,
                    auth=basic_auth,
                    params=params,
                    timeout=self._timeout_seconds,
                    verify=verify,
                )
            else:
                # Per-request Session guarantees sockets are closed promptly (zero ResourceWarning).
                with requests.Session() as sess:
                    resp = sess.get(
                        url,
                        headers=headers,
                        auth=basic_auth,
                        params=params,
                        timeout=self._timeout_seconds,
                        verify=verify,
                    )
        except Exception as exc:
            self._last_error = str(exc)
            raise JarvisError(
                component="adapters.jira",
                code=JIRA_UNAVAILABLE,
                technical_message=f"Jira request failed: {exc}",
                user_message="Could not reach Jira Server. Cached data will not be treated as fresh.",
            ) from exc

        status_code = int(getattr(resp, "status_code", 0))
        if status_code in (401, 403):
            self._last_error = f"HTTP {status_code} authentication failure"
            raise JarvisError(
                component="adapters.jira",
                code=JIRA_AUTHENTICATION_FAILED,
                technical_message=f"Jira authentication failed with HTTP {status_code}.",
                user_message="Jira credentials were rejected. Check your token in Settings.",
            )
        if status_code == 404:
            self._last_error = ""
            return None
        if status_code >= 400:
            self._last_error = f"HTTP {status_code}"
            raise JarvisError(
                component="adapters.jira",
                code=JIRA_UNAVAILABLE,
                technical_message=f"Jira returned unexpected HTTP {status_code} for {path}.",
                user_message=f"Jira Server returned an error (HTTP {status_code}).",
            )
        self._last_error = ""
        try:
            return resp.json()
        except (ValueError, json.JSONDecodeError) as exc:
            self._last_error = f"Invalid JSON response from Jira for {path}: {exc}"
            raise JarvisError(
                component="adapters.jira",
                code=JIRA_UNAVAILABLE,
                technical_message=self._last_error,
                user_message=(
                    "Jira returned a non-JSON response (for example a corporate SSO login page)."
                ),
            ) from exc

    def _map_issue(self, raw: dict[str, Any]) -> dict[str, Any]:
        fields = raw.get("fields") or {}
        fetched_at = self.clock.iso_utc()
        mapped: dict[str, Any] = {
            "key": str(raw.get("key") or ""),
            "summary": str(fields.get("summary") or ""),
            "status": str(_extract_field_value(fields.get("status")) or ""),
            "issue_type": str(_extract_field_value(fields.get("issuetype")) or ""),
            "priority": str(_extract_field_value(fields.get("priority")) or ""),
            "assignee": str(_extract_field_value(fields.get("assignee")) or ""),
            "fetched_at_utc": fetched_at,
            "fresh": True,
            "source": "jira_rest",
        }
        # Dynamically map ONLY configured custom field IDs; zero hardcoded IDs.
        for logical_name, field_id in (self.jira_config.custom_field_mappings or {}).items():
            clean_id = str(field_id or "").strip()
            if not clean_id:
                mapped[logical_name] = None
            else:
                mapped[logical_name] = _extract_field_value(fields.get(clean_id))
        return mapped

    def _resolve_links(self, raw_issue: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
        fields = raw_issue.get("fields") or {}
        issuelinks = fields.get("issuelinks") or []
        fetched_at = self.clock.iso_utc()
        link_map = {
            k.lower(): str(v).strip().lower()
            for k, v in (self.jira_config.link_type_mappings or {}).items()
        }
        pred_label = link_map.get("predecessor", "is blocked by")
        succ_label = link_map.get("successor", "blocks")

        predecessors: list[dict[str, Any]] = []
        successors: list[dict[str, Any]] = []

        for link in issuelinks:
            link_type = link.get("type") or {}
            inward_desc = str(link_type.get("inward") or "").strip().lower()
            outward_desc = str(link_type.get("outward") or "").strip().lower()

            if "inwardIssue" in link and inward_desc == pred_label:
                inward = link["inwardIssue"] or {}
                inward_fields = inward.get("fields") or {}
                predecessors.append(
                    {
                        "key": str(inward.get("key") or ""),
                        "summary": str(inward_fields.get("summary") or ""),
                        "status": str(_extract_field_value(inward_fields.get("status")) or ""),
                        "link_type": str(link_type.get("name") or ""),
                        "relation": inward_desc,
                        "fetched_at_utc": fetched_at,
                        "fresh": True,
                    }
                )
            elif "outwardIssue" in link and outward_desc == succ_label:
                outward = link["outwardIssue"] or {}
                outward_fields = outward.get("fields") or {}
                successors.append(
                    {
                        "key": str(outward.get("key") or ""),
                        "summary": str(outward_fields.get("summary") or ""),
                        "status": str(_extract_field_value(outward_fields.get("status")) or ""),
                        "link_type": str(link_type.get("name") or ""),
                        "relation": outward_desc,
                        "fetched_at_utc": fetched_at,
                        "fresh": True,
                    }
                )
        return {"predecessors": predecessors, "successors": successors}

    def status(self) -> AdapterStatus:
        checked_at = self.clock.iso_utc()
        if not self.jira_config.enabled:
            return AdapterStatus(
                name="jira",
                state="disconnected",
                message="Jira integration is disabled or not configured.",
                details={"read_only": self.jira_config.read_only},
                checked_at_utc=checked_at,
            )
        if not (self.jira_config.base_url or "").strip():
            return AdapterStatus(
                name="jira",
                state="disconnected",
                message="Jira base_url is not configured.",
                details={"read_only": self.jira_config.read_only},
                checked_at_utc=checked_at,
            )
        if self._last_error:
            return AdapterStatus(
                name="jira",
                state="failed",
                message=f"Last Jira operation failed: {self._last_error}",
                details={"read_only": self.jira_config.read_only},
                checked_at_utc=checked_at,
            )
        return AdapterStatus(
            name="jira",
            state="real",
            message="Jira Server/DC adapter configured and ready (read-only).",
            details={
                "api_version": self.jira_config.api_version,
                "auth_type": self.jira_config.auth_type,
                "read_only": self.jira_config.read_only,
                "verify_tls": bool(self.jira_config.verify_tls),
            },
            checked_at_utc=checked_at,
        )

    def get_issue(self, issue_key: str) -> dict[str, Any] | None:
        api_ver = (self.jira_config.api_version or "2").strip()
        safe_key = quote(str(issue_key), safe="")
        raw = self._get_json(f"/rest/api/{api_ver}/issue/{safe_key}")
        if raw is None:
            return None
        return self._map_issue(raw)

    def search_jql(self, jql: str, max_results: int = 50) -> list[dict[str, Any]]:
        api_ver = (self.jira_config.api_version or "2").strip()
        payload = self._get_json(
            f"/rest/api/{api_ver}/search",
            params={"jql": jql, "maxResults": max(1, int(max_results))},
        )
        if not payload:
            return []
        return [self._map_issue(item) for item in (payload.get("issues") or [])]

    def get_dependencies(self, issue_key: str) -> dict[str, list[dict[str, Any]]]:
        api_ver = (self.jira_config.api_version or "2").strip()
        safe_key = quote(str(issue_key), safe="")
        raw = self._get_json(
            f"/rest/api/{api_ver}/issue/{safe_key}",
            params={"fields": "issuelinks,summary,status"},
        )
        if raw is None:
            return {"predecessors": [], "successors": []}
        return self._resolve_links(raw)

    def get_sprint_info(self, board_id: str | None = None) -> dict[str, Any]:
        resolved_board_id = str(board_id).strip() if board_id is not None else ""
        if not resolved_board_id:
            boards_payload = self._get_json("/rest/agile/1.0/board")
            boards = (boards_payload or {}).get("values") or []
            if not boards or boards[0].get("id") is None:
                return {"fetched_at_utc": self.clock.iso_utc(), "fresh": True, "sprints": []}
            resolved_board_id = str(boards[0]["id"])

        safe_board_id = quote(resolved_board_id, safe="")
        payload = self._get_json(f"/rest/agile/1.0/board/{safe_board_id}/sprint")
        values = (payload or {}).get("values") or []
        if not values:
            return {
                "board_id": resolved_board_id,
                "fetched_at_utc": self.clock.iso_utc(),
                "fresh": True,
                "sprints": [],
            }
        active = next((v for v in values if str(v.get("state", "")).lower() == "active"), values[0])
        return {
            "id": active.get("id"),
            "board_id": resolved_board_id,
            "name": str(active.get("name") or ""),
            "state": str(active.get("state") or ""),
            "start_utc": str(active.get("startDate") or ""),
            "end_utc": str(active.get("endDate") or ""),
            "sprints": list(values),
            "fetched_at_utc": self.clock.iso_utc(),
            "fresh": True,
        }

    def _deny_write(self, action: str) -> None:
        raise JarvisError(
            component="adapters.jira",
            code=POLICY_DENIED,
            technical_message=f"Jira adapter refused write action '{action}' (read-only mode enforced).",
            user_message="Jira modifications are blocked while Jira is in read-only mode.",
            likely_causes=["read_only mode is enabled in Jira settings."],
            suggested_actions=["Keep Jira read-only or use an explicitly approved draft/workflow."],
        )

    def modify_issue(self, issue_key: str, fields: dict[str, Any]) -> dict[str, Any]:
        # Write operations are strictly disallowed in read-only Jira adapter mode.
        self._deny_write("modify_issue")

    def create_issue(self, fields: dict[str, Any]) -> dict[str, Any]:
        self._deny_write("create_issue")

    def transition_issue(self, issue_key: str, transition_id: str) -> dict[str, Any]:
        self._deny_write("transition_issue")

    def add_comment(self, issue_key: str, body: str) -> dict[str, Any]:
        self._deny_write("add_comment")
