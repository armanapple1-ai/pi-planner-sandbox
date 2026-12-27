from __future__ import annotations

import re
import threading
import time
from typing import Any
from urllib.parse import quote, urlsplit

import requests

from adapters.contracts import AdapterStatus
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig, PIPlannerConfig
from jarvis.core.errors import POLICY_DENIED, JarvisError

PI_PLANNER_UNAVAILABLE = "PI_PLANNER_UNAVAILABLE"

_ALLOWED_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost"})
_BEARER_TOKEN_RE = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*")
_MAX_STORY_LIMIT = 50


def _scrub_secret(text: str, token: str) -> str:
    cleaned = str(text or "")
    if token and token in cleaned:
        cleaned = cleaned.replace(token, "[REDACTED]")
    cleaned = _BEARER_TOKEN_RE.sub("Bearer [REDACTED]", cleaned)
    return cleaned


def validate_loopback_base_url(base_url: str) -> str:
    """Validate that a PI Planner local bridge URL strictly targets loopback HTTP with explicit port."""
    raw = str(base_url or "").strip()
    if not raw:
        return ""
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError as exc:
        raise JarvisError(
            component="adapters.pi_planner",
            code=POLICY_DENIED,
            technical_message="Invalid PI Planner local bridge URL format.",
            user_message="PI Planner bridge must use a valid loopback URL (http://127.0.0.1:<port>).",
        ) from exc

    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme != "http" or host not in _ALLOWED_LOOPBACK_HOSTS:
        raise JarvisError(
            component="adapters.pi_planner",
            code=POLICY_DENIED,
            technical_message=(
                f"Refused non-loopback PI Planner bridge URL (scheme={scheme!r}, host={host!r})."
            ),
            user_message="PI Planner bridge is restricted to loopback HTTP (127.0.0.1 or localhost).",
        )
    if parsed.username is not None or parsed.password is not None:
        raise JarvisError(
            component="adapters.pi_planner",
            code=POLICY_DENIED,
            technical_message="Refused PI Planner bridge URL containing userinfo credentials.",
            user_message="PI Planner bridge URL must not include embedded credentials.",
        )
    if parsed.query or parsed.fragment or parsed.path not in ("", "/"):
        raise JarvisError(
            component="adapters.pi_planner",
            code=POLICY_DENIED,
            technical_message="Refused PI Planner bridge URL with unexpected path, query, or fragment.",
            user_message="PI Planner bridge base URL must only specify scheme, loopback host, and port.",
        )
    if port is None or not (1 <= port <= 65535):
        raise JarvisError(
            component="adapters.pi_planner",
            code=POLICY_DENIED,
            technical_message="PI Planner bridge URL must include an explicit valid TCP port.",
            user_message="PI Planner bridge URL must specify a port between 1 and 65535.",
        )
    return f"http://{host}:{port}"


def _with_freshness(
    item: dict[str, Any],
    *,
    fetched_at_utc: Any,
    fresh: bool,
    stale_reason: Any,
) -> dict[str, Any]:
    out = dict(item)
    if "fetched_at_utc" not in out:
        out["fetched_at_utc"] = fetched_at_utc
    if "fresh" not in out:
        out["fresh"] = fresh
    if not out["fresh"] and stale_reason and "stale_reason" not in out:
        out["stale_reason"] = str(stale_reason)
    return out


class RealPIPlannerAdapter:
    """Read-only loopback HTTP adapter consuming PI Planner's /api/local-bridge/* endpoints."""

    def __init__(
        self,
        config: AppConfig | PIPlannerConfig,
        clock: Clock,
        *,
        base_url: str = "",
        token: str = "",
        timeout_seconds: float = 5.0,
    ) -> None:
        self.pi_config: PIPlannerConfig = (
            config.pi_planner if isinstance(config, AppConfig) else config
        )
        self.clock = clock
        self._timeout_seconds = max(0.5, float(timeout_seconds))
        self._lock = threading.Lock()
        self._base_url = validate_loopback_base_url(base_url)
        self._token = str(token or "").strip()
        self._last_error = ""
        self._closed = False
        self._session: requests.Session | None = self._new_session()

    @staticmethod
    def _new_session() -> requests.Session:
        session = requests.Session()
        session.trust_env = False
        session.headers.update({"Accept": "application/json"})
        return session

    def update_connection(self, base_url: str, token: str) -> None:
        """Hot-update bridge endpoint and ephemeral bearer token strictly in memory."""
        clean_url = validate_loopback_base_url(base_url)
        clean_token = str(token or "").strip()
        old_session: requests.Session | None = None
        with self._lock:
            self._base_url = clean_url
            self._token = clean_token
            self._last_error = ""
            old_session = self._session
            self._session = None if self._closed else self._new_session()
        if old_session is not None:
            try:
                old_session.close()
            except Exception:
                pass

    def close(self) -> None:
        """Close the underlying HTTP session and release pooled loopback sockets."""
        with self._lock:
            self._closed = True
            session = self._session
            self._session = None
        if session is not None:
            try:
                session.close()
            except Exception:
                pass

    def __enter__(self) -> RealPIPlannerAdapter:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def _get_json(self, path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        with self._lock:
            base_url = self._base_url
            token = self._token
            session = self._session
            closed = self._closed

        if closed or session is None:
            raise JarvisError(
                component="adapters.pi_planner",
                code=PI_PLANNER_UNAVAILABLE,
                technical_message="PI Planner local bridge adapter is closed.",
                user_message="PI Planner local bridge connection is closed.",
            )
        if not base_url or not token:
            raise JarvisError(
                component="adapters.pi_planner",
                code=PI_PLANNER_UNAVAILABLE,
                technical_message="PI Planner local bridge is not connected.",
                user_message="PI Planner local bridge is not connected.",
            )

        url = f"{base_url}{path}"
        headers = {"Authorization": f"Bearer {token}"}
        try:
            with session.get(
                url,
                headers=headers,
                params=params,
                timeout=self._timeout_seconds,
                allow_redirects=False,
            ) as resp:
                status_code = int(resp.status_code)
                if 300 <= status_code < 400:
                    msg = f"Unexpected redirect from PI Planner local bridge (HTTP {status_code})."
                    with self._lock:
                        self._last_error = msg
                    raise JarvisError(
                        component="adapters.pi_planner",
                        code=PI_PLANNER_UNAVAILABLE,
                        technical_message=msg,
                        user_message="PI Planner local bridge returned an unexpected redirect.",
                    )
                if status_code in (401, 403):
                    msg = f"PI Planner local bridge rejected request (HTTP {status_code})."
                    with self._lock:
                        self._last_error = msg
                    raise JarvisError(
                        component="adapters.pi_planner",
                        code=PI_PLANNER_UNAVAILABLE,
                        technical_message=msg,
                        user_message="PI Planner local bridge authorization failed.",
                    )
                if status_code >= 400:
                    detail = ""
                    try:
                        err_body = resp.json()
                        if isinstance(err_body, dict) and err_body.get("error"):
                            detail = f": {_scrub_secret(str(err_body['error']), token)}"
                    except ValueError:
                        detail = ""
                    msg = f"PI Planner local bridge returned HTTP {status_code}{detail}."
                    with self._lock:
                        self._last_error = msg
                    raise JarvisError(
                        component="adapters.pi_planner",
                        code=PI_PLANNER_UNAVAILABLE,
                        technical_message=msg,
                        user_message="PI Planner local bridge returned an error response.",
                    )
                try:
                    payload = resp.json()
                except ValueError as exc:
                    msg = "PI Planner local bridge returned invalid JSON."
                    with self._lock:
                        self._last_error = msg
                    raise JarvisError(
                        component="adapters.pi_planner",
                        code=PI_PLANNER_UNAVAILABLE,
                        technical_message=msg,
                        user_message="PI Planner local bridge returned an unreadable response.",
                    ) from exc
        except JarvisError:
            raise
        except requests.RequestException as exc:
            safe_err = _scrub_secret(str(exc), token)
            msg = f"PI Planner local bridge unreachable: {safe_err}"
            with self._lock:
                self._last_error = msg
            raise JarvisError(
                component="adapters.pi_planner",
                code=PI_PLANNER_UNAVAILABLE,
                technical_message=msg,
                user_message="Could not reach the PI Planner local bridge.",
            ) from exc

        if not isinstance(payload, dict):
            msg = "PI Planner local bridge returned a non-object JSON payload."
            with self._lock:
                self._last_error = msg
            raise JarvisError(
                component="adapters.pi_planner",
                code=PI_PLANNER_UNAVAILABLE,
                technical_message=msg,
                user_message="PI Planner local bridge returned an unexpected response format.",
            )

        with self._lock:
            self._last_error = ""
        return payload

    def status(self) -> AdapterStatus:
        checked_at = self.clock.iso_utc()
        with self._lock:
            base_url = self._base_url
            token = self._token

        if not base_url or not token:
            return AdapterStatus(
                name="pi_planner",
                state="disconnected",
                message="PI Planner local bridge is not connected.",
                details={"adapter_mode": self.pi_config.adapter_mode},
                checked_at_utc=checked_at,
            )

        t0 = time.perf_counter()
        try:
            payload = self._get_json("/api/local-bridge/status")
        except JarvisError as exc:
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return AdapterStatus(
                name="pi_planner",
                state="disconnected",
                message=_scrub_secret(exc.technical_message, token),
                details={
                    "adapter_mode": self.pi_config.adapter_mode,
                    "error_code": exc.code,
                    "latency_ms": latency_ms,
                },
                checked_at_utc=checked_at,
            )

        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        if not payload.get("ok", True):
            return AdapterStatus(
                name="pi_planner",
                state="disconnected",
                message="PI Planner local bridge reported unhealthy status.",
                details={
                    "adapter_mode": self.pi_config.adapter_mode,
                    "latency_ms": latency_ms,
                },
                checked_at_utc=checked_at,
            )

        fresh = bool(payload.get("fresh", False))
        details: dict[str, Any] = {
            "adapter_mode": self.pi_config.adapter_mode,
            "version": payload.get("version"),
            "databaseId": payload.get("databaseId"),
            "baskets": list(payload.get("baskets") or []),
            "activeBasket": payload.get("activeBasket"),
            "teamCount": payload.get("teamCount"),
            "storyCount": payload.get("storyCount"),
            "dependencyCount": payload.get("dependencyCount"),
            "latency_ms": latency_ms,
            "fetched_at_utc": payload.get("fetched_at_utc"),
            "fresh": fresh,
        }
        if not fresh and payload.get("stale_reason"):
            details["stale_reason"] = _scrub_secret(str(payload["stale_reason"]), token)

        message = (
            "PI Planner local bridge connected."
            if fresh
            else "PI Planner local bridge connected (stale snapshot data)."
        )
        return AdapterStatus(
            name="pi_planner",
            state="real",
            message=message,
            details=details,
            checked_at_utc=checked_at,
        )

    def list_teams(self) -> list[dict[str, Any]]:
        payload = self._get_json("/api/local-bridge/teams")
        fetched_at = payload.get("fetched_at_utc")
        fresh = bool(payload.get("fresh", False))
        stale_reason = payload.get("stale_reason")
        teams = payload.get("teams")
        if not isinstance(teams, list):
            return []
        return [
            _with_freshness(
                item,
                fetched_at_utc=fetched_at,
                fresh=fresh,
                stale_reason=stale_reason,
            )
            for item in teams
            if isinstance(item, dict)
        ]

    def get_pi_capacity(self, pi_name: str | None = None) -> dict[str, Any]:
        params: dict[str, Any] | None = None
        if pi_name is not None and str(pi_name).strip():
            params = {"basket": str(pi_name).strip()}
        payload = self._get_json("/api/local-bridge/capacity", params=params)
        fetched_at = payload.get("fetched_at_utc")
        fresh = bool(payload.get("fresh", False))
        stale_reason = payload.get("stale_reason")
        raw_teams = payload.get("teams")
        teams: dict[str, Any] = {}
        if isinstance(raw_teams, dict):
            for name, info in raw_teams.items():
                if isinstance(info, dict):
                    teams[str(name)] = _with_freshness(
                        info,
                        fetched_at_utc=fetched_at,
                        fresh=fresh,
                        stale_reason=stale_reason,
                    )
        basket = payload.get("basket") or payload.get("pi_name") or (
            str(pi_name).strip() if pi_name else ""
        )
        result: dict[str, Any] = {
            "supported": bool(payload.get("supported", True)),
            "pi_name": payload.get("pi_name") or basket,
            "basket": basket,
            "teams": teams,
            "fetched_at_utc": fetched_at,
            "fresh": fresh,
        }
        if not fresh and stale_reason:
            result["stale_reason"] = str(stale_reason)
        return result

    def get_story_dependencies(self, story_key: str) -> list[dict[str, Any]]:
        clean_key = str(story_key or "").strip()
        if not clean_key:
            return []
        safe_key = quote(clean_key, safe="")
        payload = self._get_json(f"/api/local-bridge/stories/{safe_key}/dependencies")
        fetched_at = payload.get("fetched_at_utc")
        fresh = bool(payload.get("fresh", False))
        stale_reason = payload.get("stale_reason")
        deps = payload.get("dependencies")
        if not isinstance(deps, list):
            return []
        return [
            _with_freshness(
                item,
                fetched_at_utc=fetched_at,
                fresh=fresh,
                stale_reason=stale_reason,
            )
            for item in deps
            if isinstance(item, dict)
        ]

    def search_stories(
        self,
        query: str,
        *,
        team: str | None = None,
        basket: str | None = None,
        limit: int = 10,
    ) -> list[dict[str, Any]]:
        clamped_limit = max(1, min(_MAX_STORY_LIMIT, int(limit)))
        params: dict[str, Any] = {
            "q": str(query or "").strip(),
            "limit": clamped_limit,
        }
        if team and str(team).strip():
            params["team"] = str(team).strip()
        if basket and str(basket).strip():
            params["basket"] = str(basket).strip()
        payload = self._get_json("/api/local-bridge/stories", params=params)
        fetched_at = payload.get("fetched_at_utc")
        fresh = bool(payload.get("fresh", False))
        stale_reason = payload.get("stale_reason")
        stories = payload.get("stories")
        if not isinstance(stories, list):
            return []
        return [
            _with_freshness(
                item,
                fetched_at_utc=fetched_at,
                fresh=fresh,
                stale_reason=stale_reason,
            )
            for item in stories
            if isinstance(item, dict)
        ]
