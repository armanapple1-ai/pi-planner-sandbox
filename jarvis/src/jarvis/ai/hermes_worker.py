from __future__ import annotations

from collections import deque
from collections.abc import Callable
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Any
import uuid

from jarvis.ai.contracts import HERMES_TIMEOUT, REQUEST_CANCELLED
from jarvis.ai.persian_writing import apply_writing_skill, load_writing_skill
from jarvis.core.clock import Clock
from jarvis.core.config import AppConfig, HermesConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import (
    HERMES_ISOLATION_FAILED,
    HERMES_UNAVAILABLE,
    JarvisError,
)
from jarvis.security.redaction import Redactor

_ENTRY_SCRIPT = Path(__file__).resolve().with_name("hermes_worker_entry.py")
_WIN_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_WIN_NEW_GROUP = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)


def _is_within(child: Path, parent: Path) -> bool:
    child_norm = Path(os.path.normcase(str(child.resolve(strict=False))))
    parent_norm = Path(os.path.normcase(str(parent.resolve(strict=False))))
    try:
        child_norm.relative_to(parent_norm)
        return True
    except ValueError:
        return False


def _discover_hermes_paths(
    cfg: HermesConfig,
) -> tuple[Path | None, Path | None, Path | None]:
    """Auto-discover installed Hermes repo, venv Python, and CLI executable.

    Never reads personal Hermes config, secrets, auth, or session files.
    """
    local_app_data = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    hermes_root = Path(local_app_data) / "hermes"

    repo_path: Path | None = None
    if cfg.hermes_repo_path:
        candidate = Path(cfg.hermes_repo_path)
        if candidate.is_dir():
            repo_path = candidate
    else:
        candidate = hermes_root / "hermes-agent"
        if (candidate / "run_agent.py").is_file():
            repo_path = candidate

    exe_path: Path | None = None
    if cfg.hermes_executable:
        candidate = Path(cfg.hermes_executable)
        if candidate.is_file():
            exe_path = candidate
    else:
        candidate = hermes_root / "bin" / "hermes.exe"
        if candidate.is_file():
            exe_path = candidate

    python_path: Path | None = None
    if cfg.hermes_python_path:
        candidate = Path(cfg.hermes_python_path)
        if candidate.is_file():
            python_path = candidate
    else:
        installs_dir = hermes_root / "installs"
        if installs_dir.is_dir():
            matches = sorted(
                installs_dir.glob("*/environments/*/venv/Scripts/python.exe")
            )
            if matches:
                python_path = matches[0]

    return repo_path, python_path, exe_path


_ISOLATED_SUBDIRS: tuple[str, ...] = (
    "hermes_home",
    "localappdata",
    "appdata",
    "userprofile",
    "xdg_config",
    "xdg_data",
    "xdg_cache",
)

_SCRUBBED_PROVIDER_ENV_KEYS: frozenset[str] = frozenset(
    {
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "LITELLM_API_KEY",
        "OPENROUTER_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "XAI_API_KEY",
        "GROQ_API_KEY",
    }
)


def _validate_ca_bundle_path(ca_bundle_path: str) -> str:
    raw = (ca_bundle_path or "").strip()
    if not raw:
        return ""
    ca_path = Path(raw)
    if not ca_path.is_file() or not os.access(ca_path, os.R_OK):
        raise JarvisError(
            component="ai.hermes",
            code=HERMES_UNAVAILABLE,
            technical_message=(
                f"Configured litellm.ca_bundle_path does not exist or is unreadable: {ca_path}"
            ),
            user_message="The configured corporate CA certificate bundle could not be read.",
            likely_causes=[
                "litellm.ca_bundle_path points to a missing or moved PEM file.",
                "The current Windows user lacks read access to the CA bundle.",
            ],
            suggested_actions=[
                "Set litellm.ca_bundle_path in Settings to an existing, readable .pem/.crt file."
            ],
        )
    return str(ca_path.resolve())


def _build_isolated_env(
    isolated_root: Path, repo_path: Path, *, ca_bundle_path: str = ""
) -> dict[str, str]:
    resolved_root = isolated_root.resolve()
    hermes_home = resolved_root / "hermes_home"
    local_appdata = resolved_root / "localappdata"
    appdata = resolved_root / "appdata"
    user_profile = resolved_root / "userprofile"
    xdg_config = resolved_root / "xdg_config"
    xdg_data = resolved_root / "xdg_data"
    xdg_cache = resolved_root / "xdg_cache"
    for directory in (
        hermes_home,
        local_appdata,
        appdata,
        user_profile,
        xdg_config,
        xdg_data,
        xdg_cache,
    ):
        directory.mkdir(parents=True, exist_ok=True)

    env: dict[str, str] = {}
    for key, val in os.environ.items():
        upper = key.upper()
        if upper.startswith("HERMES_") or upper in _SCRUBBED_PROVIDER_ENV_KEYS:
            continue
        env[key] = val

    env["HERMES_HOME"] = str(hermes_home)
    env["LOCALAPPDATA"] = str(local_appdata)
    env["APPDATA"] = str(appdata)
    env["USERPROFILE"] = str(user_profile)
    env["HOME"] = str(user_profile)
    env["XDG_CONFIG_HOME"] = str(xdg_config)
    env["XDG_DATA_HOME"] = str(xdg_data)
    env["XDG_CACHE_HOME"] = str(xdg_cache)
    env["JARVIS_HERMES_ISOLATED_ROOT"] = str(resolved_root)
    env["JARVIS_HERMES_REPO_PATH"] = str(repo_path.resolve())
    env["HERMES_SAFE_MODE"] = "1"
    env["HERMES_IGNORE_USER_CONFIG"] = "1"
    env["HERMES_IGNORE_RULES"] = "1"
    env["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
    env["PYTHONPATH"] = str(repo_path.resolve())
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    resolved_ca = _validate_ca_bundle_path(ca_bundle_path)
    if resolved_ca:
        env["SSL_CERT_FILE"] = resolved_ca
        env["REQUESTS_CA_BUNDLE"] = resolved_ca
    return env


def _remove_dir_contents(directory: Path) -> tuple[int, list[str]]:
    removed = 0
    remaining: list[str] = []
    if not directory.exists():
        return 0, []
    for child in list(directory.iterdir()):
        try:
            if child.is_dir() and not child.is_symlink():
                shutil.rmtree(child)
            else:
                child.unlink()
            removed += 1
        except OSError:
            remaining.append(str(child))
    return removed, remaining


class HermesWorkerSupervisor:
    """Supervises ONE isolated, warm Hermes Agent v0.23.6 child worker process."""

    def __init__(
        self,
        config: AppConfig,
        secret_store: SecretStore,
        clock: Clock,
        isolated_root: Path | str | None = None,
    ) -> None:
        self.config = config
        self.secret_store = secret_store
        self.clock = clock
        self._redactor = Redactor()

        if isolated_root is not None:
            self.isolated_root = Path(isolated_root).resolve()
            self._owns_isolated_root = False
        else:
            self.isolated_root = Path(
                tempfile.mkdtemp(prefix="jarvis_hermes_iso_")
            ).resolve()
            self._owns_isolated_root = True
        self.isolated_root.mkdir(parents=True, exist_ok=True)
        for sub in _ISOLATED_SUBDIRS:
            (self.isolated_root / sub).mkdir(parents=True, exist_ok=True)

        self._lifecycle_lock = threading.RLock()
        self._rpc_lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self._stdout_queue: queue.Queue[dict[str, Any] | None] | None = None
        self._stdout_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        self._stderr_tail: deque[str] = deque(maxlen=200)
        self._start_thread: threading.Thread | None = None
        self._idle_timer: threading.Timer | None = None

        self._state = "stopped"
        self._hermes_version = "unknown"
        self._hermes_home = ""
        self._writing_skill_digest = ""
        self._attached_tools: list[str] = []
        self._isolation_verified = False
        self._cold_start_ms: float | None = None
        self._restart_count = 0
        self._consecutive_failures = 0
        self._needs_restart_backoff = False
        self._active_rpcs = 0
        self._last_error = ""
        self._last_used_monotonic = 0.0
        self._stopped_explicitly = False

    def reset_restarts(self) -> None:
        with self._lifecycle_lock:
            self._restart_count = 0
            self._consecutive_failures = 0
            self._needs_restart_backoff = False

    def _cancel_idle_timer_unlocked(self) -> None:
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None

    def _schedule_idle_timer_unlocked(self) -> None:
        self._cancel_idle_timer_unlocked()
        idle_secs = int(self.config.hermes.idle_shutdown_seconds or 0)
        if idle_secs <= 0:
            return
        timer = threading.Timer(float(idle_secs), self._on_idle_timeout)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    def _on_idle_timeout(self) -> None:
        with self._lifecycle_lock:
            idle_secs = float(self.config.hermes.idle_shutdown_seconds or 0)
            if self._proc is None or self._active_rpcs > 0 or idle_secs <= 0:
                return
            if (time.monotonic() - self._last_used_monotonic) >= idle_secs:
                self._terminate_process_unlocked(graceful=True)
                self._state = "stopped"
                self._isolation_verified = False
                self._needs_restart_backoff = False

    def _drain_stdout(
        self, stream: Any, out_queue: queue.Queue[dict[str, Any] | None]
    ) -> None:
        try:
            for raw_line in stream:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    out_queue.put(json.loads(line))
                except json.JSONDecodeError:
                    self._stderr_tail.append(f"[bad-stdout] {line[:300]}")
        except Exception:
            pass
        finally:
            out_queue.put(None)

    def _drain_stderr(self, stream: Any) -> None:
        try:
            for raw_line in stream:
                text = raw_line.rstrip("\r\n")
                if text:
                    self._stderr_tail.append(text[:500])
        except Exception:
            pass

    def _terminate_process_unlocked(self, *, graceful: bool = False) -> None:
        self._cancel_idle_timer_unlocked()
        proc = self._proc
        stdout_thread = self._stdout_thread
        stderr_thread = self._stderr_thread
        self._proc = None
        self._stdout_queue = None
        self._stdout_thread = None
        self._stderr_thread = None

        if proc is None:
            return

        if graceful and proc.poll() is None and proc.stdin is not None:
            try:
                proc.stdin.write(
                    json.dumps({"id": f"shutdown_{uuid.uuid4().hex[:8]}", "method": "shutdown"})
                    + "\n"
                )
                proc.stdin.flush()
            except OSError:
                pass
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                pass

        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=2.5)
            except (OSError, subprocess.TimeoutExpired):
                pass
        if proc.poll() is None:
            try:
                proc.kill()
                proc.wait(timeout=2.0)
            except (OSError, subprocess.TimeoutExpired):
                pass

        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except OSError:
                    pass

        for thread in (stdout_thread, stderr_thread):
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout=1.0)

    def _send_rpc_unlocked(
        self,
        req_id: str,
        method: str,
        params: dict[str, Any],
        *,
        timeout: float,
        cancel_event: threading.Event | None = None,
        stream_callback: Callable[[str], None] | None = None,
        api_key_for_redaction: str = "",
    ) -> dict[str, Any]:
        proc = self._proc
        out_q = self._stdout_queue
        if proc is None or out_q is None or proc.stdin is None:
            raise JarvisError(
                component="ai.hermes",
                code=HERMES_UNAVAILABLE,
                technical_message="Hermes worker process is not running.",
                user_message="The Hermes coordinator worker is not running.",
            )

        frame = json.dumps(
            {"id": req_id, "method": method, "params": params},
            ensure_ascii=False,
        )
        try:
            proc.stdin.write(frame + "\n")
            proc.stdin.flush()
        except OSError as exc:
            raise JarvisError(
                component="ai.hermes",
                code=HERMES_UNAVAILABLE,
                technical_message=f"Failed writing to Hermes worker stdin: {exc}",
                user_message="Lost connection to the Hermes coordinator worker.",
            ) from exc

        deadline = time.monotonic() + max(0.1, float(timeout))
        while True:
            if cancel_event is not None and cancel_event.is_set():
                raise JarvisError(
                    component="ai.hermes",
                    code=REQUEST_CANCELLED,
                    technical_message="Hermes RPC cancelled by caller.",
                    user_message="The Hermes request was cancelled.",
                )
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_TIMEOUT,
                    technical_message=f"Hermes RPC '{method}' timed out after {timeout:.2f}s.",
                    user_message="The Hermes coordinator took too long to respond.",
                )
            slice_wait = min(0.05, remaining)
            try:
                msg = out_q.get(timeout=slice_wait)
            except queue.Empty:
                if proc.poll() is not None:
                    tail = " | ".join(list(self._stderr_tail)[-5:])
                    safe_tail = self._redactor.redact_text(
                        tail, (api_key_for_redaction,) if api_key_for_redaction else ()
                    )
                    raise JarvisError(
                        component="ai.hermes",
                        code=HERMES_UNAVAILABLE,
                        technical_message=(
                            f"Hermes worker exited unexpectedly (rc={proc.returncode}): {safe_tail}"
                        ),
                        user_message="The Hermes coordinator worker crashed unexpectedly.",
                    )
                continue

            if msg is None:
                tail = " | ".join(list(self._stderr_tail)[-5:])
                safe_tail = self._redactor.redact_text(
                    tail, (api_key_for_redaction,) if api_key_for_redaction else ()
                )
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_UNAVAILABLE,
                    technical_message=f"Hermes worker closed stdout unexpectedly: {safe_tail}",
                    user_message="Lost connection to the Hermes coordinator worker.",
                )

            if msg.get("id") != req_id:
                continue
            if msg.get("event") == "delta":
                text = msg.get("text")
                if stream_callback is not None and isinstance(text, str) and text:
                    stream_callback(text)
                continue
            return msg

    def start_async(self) -> None:
        with self._lifecycle_lock:
            if self._state in ("ready", "starting"):
                return
            self._stopped_explicitly = False
            thread = threading.Thread(target=self._safe_async_start, daemon=True)
            self._start_thread = thread
            thread.start()

    def _safe_async_start(self) -> None:
        try:
            self.ensure_started()
        except Exception:
            pass

    def ensure_started(self) -> dict[str, Any]:
        with self._lifecycle_lock:
            if self._stopped_explicitly:
                self._state = "stopped"
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_UNAVAILABLE,
                    technical_message="Hermes worker startup aborted because supervisor was stopped.",
                    user_message="Hermes coordinator was stopped.",
                )
            if self._proc is not None and self._proc.poll() is None and self._state == "ready":
                return self.health_status()

            proc_died_while_idle = self._proc is not None and self._proc.poll() is not None
            needs_restart = self._needs_restart_backoff or proc_died_while_idle
            if self._proc is not None:
                self._terminate_process_unlocked(graceful=False)
                self._state = "degraded"

            if not self.config.hermes.enabled:
                self._state = "unavailable"
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_UNAVAILABLE,
                    technical_message="Hermes integration is disabled in configuration.",
                    user_message="Hermes coordinator is disabled.",
                )

            if needs_restart:
                self._restart_count += 1
                if self._restart_count > int(self.config.hermes.max_restarts) or (
                    self._consecutive_failures > int(self.config.hermes.max_restarts)
                ):
                    self._state = "unavailable"
                    raise JarvisError(
                        component="ai.hermes",
                        code=HERMES_UNAVAILABLE,
                        technical_message=(
                            f"Hermes worker exceeded max_restarts ({self.config.hermes.max_restarts})."
                        ),
                        user_message="Hermes coordinator failed repeatedly and was stopped.",
                    )
                backoff_exp = max(1, self._consecutive_failures or self._restart_count)
                backoff = min(1.5, 0.1 * (2 ** min(backoff_exp, 4)))
                time.sleep(backoff)

            repo_path, python_path, _ = _discover_hermes_paths(self.config.hermes)
            if repo_path is None or python_path is None:
                self._state = "unavailable"
                self._last_error = "Hermes repo or venv Python not found."
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_UNAVAILABLE,
                    technical_message=(
                        f"Hermes runtime not found (repo={repo_path}, python={python_path})."
                    ),
                    user_message="Installed Hermes Agent v0.23.6 runtime was not found.",
                    likely_causes=["Hermes is not installed under %LOCALAPPDATA%\\hermes."],
                    suggested_actions=["Configure explicit Hermes paths in Settings."],
                )

            self._state = "starting"
            self._isolation_verified = False
            self._attached_tools = []
            self._stderr_tail.clear()
            try:
                env = _build_isolated_env(
                    self.isolated_root,
                    repo_path,
                    ca_bundle_path=self.config.litellm.ca_bundle_path,
                )
            except JarvisError as exc:
                self._state = "unavailable"
                self._last_error = exc.technical_message
                raise
            t0 = time.perf_counter()

            proc = subprocess.Popen(
                [str(python_path), "-u", str(_ENTRY_SCRIPT)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
                cwd=str(self.isolated_root),
                creationflags=_WIN_NO_WINDOW | _WIN_NEW_GROUP,
            )
            out_q: queue.Queue[dict[str, Any] | None] = queue.Queue()
            stdout_t = threading.Thread(
                target=self._drain_stdout, args=(proc.stdout, out_q), daemon=True
            )
            stderr_t = threading.Thread(
                target=self._drain_stderr, args=(proc.stderr,), daemon=True
            )
            stdout_t.start()
            stderr_t.start()

            self._proc = proc
            self._stdout_queue = out_q
            self._stdout_thread = stdout_t
            self._stderr_thread = stderr_t

            if self._stopped_explicitly:
                self._terminate_process_unlocked(graceful=False)
                self._state = "stopped"
                self._isolation_verified = False
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_UNAVAILABLE,
                    technical_message="Hermes worker terminated because stop() was called concurrently.",
                    user_message="Hermes coordinator was stopped.",
                )

            api_key = (self.secret_store.get_secret("litellm_api_key") or "").strip()
            probe_params = {
                "base_url": self.config.litellm.base_url,
                "api_key": api_key or "jarvis-probe-placeholder",
                "model": self.config.litellm.default_model or "probe-model",
                "run_budget_seconds": float(self.config.hermes.startup_timeout_seconds),
            }
            try:
                reply = self._send_rpc_unlocked(
                    f"probe_{uuid.uuid4().hex[:12]}",
                    "probe",
                    probe_params,
                    timeout=float(self.config.hermes.startup_timeout_seconds),
                    api_key_for_redaction=api_key,
                )
            except JarvisError as exc:
                self._consecutive_failures += 1
                self._needs_restart_backoff = True
                self._last_error = exc.technical_message
                self._terminate_process_unlocked(graceful=False)
                self._state = "degraded"
                raise

            if not reply.get("ok"):
                err_code = str(reply.get("error_code") or HERMES_UNAVAILABLE)
                err_msg = self._redactor.redact_text(
                    str(reply.get("error") or "Hermes probe failed."),
                    (api_key,) if api_key else (),
                )
                self._consecutive_failures += 1
                self._needs_restart_backoff = True
                self._last_error = err_msg
                self._terminate_process_unlocked(graceful=False)
                if err_code == HERMES_ISOLATION_FAILED:
                    self._state = "isolation_failed"
                    raise JarvisError(
                        component="ai.hermes",
                        code=HERMES_ISOLATION_FAILED,
                        technical_message=err_msg,
                        user_message="Hermes isolation verification failed; worker was stopped.",
                    )
                self._state = "degraded"
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_UNAVAILABLE,
                    technical_message=err_msg,
                    user_message="Hermes coordinator failed to initialize.",
                )

            attached = list(reply.get("attached_tools") or [])
            reported_home_raw = str(reply.get("hermes_home") or "")
            reported_home = Path(reported_home_raw).resolve(strict=False)
            if attached or not reported_home_raw or not _is_within(reported_home, self.isolated_root):
                self._terminate_process_unlocked(graceful=False)
                self._consecutive_failures += 1
                self._needs_restart_backoff = True
                self._state = "isolation_failed"
                self._isolation_verified = False
                self._attached_tools = attached
                msg = (
                    f"Hermes isolation gate rejected worker: attached_tools={attached}, "
                    f"hermes_home={reported_home_raw!r}, isolated_root={str(self.isolated_root)!r}"
                )
                self._last_error = msg
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_ISOLATION_FAILED,
                    technical_message=msg,
                    user_message="Hermes isolation verification failed; worker was stopped.",
                )

            if self._stopped_explicitly:
                self._terminate_process_unlocked(graceful=False)
                self._state = "stopped"
                self._isolation_verified = False
                raise JarvisError(
                    component="ai.hermes",
                    code=HERMES_UNAVAILABLE,
                    technical_message="Hermes worker terminated after probe because stop() was called concurrently.",
                    user_message="Hermes coordinator was stopped.",
                )

            self._cold_start_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self._hermes_version = str(reply.get("hermes_version") or "unknown")
            self._hermes_home = str(reported_home)
            self._attached_tools = []
            self._isolation_verified = True
            self._needs_restart_backoff = False
            self._last_error = ""
            self._state = "ready"
            self._last_used_monotonic = time.monotonic()
            self._schedule_idle_timer_unlocked()
            return self.health_status()

    def run(
        self,
        system_prompt: str,
        user_message: str,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        timeout: float | None = None,
        cancel_event: threading.Event | None = None,
        stream_callback: Callable[[str], None] | None = None,
    ) -> dict[str, Any]:
        with self._rpc_lock:
            self._writing_skill_digest = ""
            if self.config.mode == "production":
                style, digest = load_writing_skill()
                system_prompt = apply_writing_skill(system_prompt, style)
                self._writing_skill_digest = digest
            self.ensure_started()
            if cancel_event is not None and cancel_event.is_set():
                raise JarvisError(
                    component="ai.hermes",
                    code=REQUEST_CANCELLED,
                    technical_message="Request cancelled before sending to Hermes worker.",
                    user_message="The Hermes request was cancelled.",
                )

            eff_key = (
                api_key
                if api_key is not None
                else (self.secret_store.get_secret("litellm_api_key") or "").strip()
            )
            eff_base_url = base_url or self.config.litellm.base_url
            eff_model = model or self.config.litellm.default_model
            eff_timeout = float(
                timeout if timeout is not None else self.config.hermes.request_timeout_seconds
            )
            req_id = f"run_{uuid.uuid4().hex[:12]}"
            params = {
                "base_url": eff_base_url,
                "api_key": eff_key or "jarvis-local-key",
                "model": eff_model,
                "run_budget_seconds": eff_timeout,
                "system_prompt": system_prompt,
                "user_message": user_message,
                "stream": stream_callback is not None,
            }

            with self._lifecycle_lock:
                self._active_rpcs += 1
                self._cancel_idle_timer_unlocked()

            try:
                reply = self._send_rpc_unlocked(
                    req_id,
                    "run",
                    params,
                    timeout=eff_timeout,
                    cancel_event=cancel_event,
                    stream_callback=stream_callback,
                    api_key_for_redaction=eff_key,
                )
            except JarvisError as exc:
                with self._lifecycle_lock:
                    if exc.code in (HERMES_TIMEOUT, REQUEST_CANCELLED, HERMES_UNAVAILABLE):
                        self._terminate_process_unlocked(graceful=False)
                        self._state = "degraded"
                        self._last_error = exc.technical_message
                        self._needs_restart_backoff = True
                        if exc.code in (HERMES_TIMEOUT, HERMES_UNAVAILABLE):
                            self._consecutive_failures += 1
                raise
            finally:
                with self._lifecycle_lock:
                    self._active_rpcs = max(0, self._active_rpcs - 1)
                    self._last_used_monotonic = time.monotonic()
                    if (
                        self._proc is not None
                        and self._proc.poll() is None
                        and self._state == "ready"
                    ):
                        self._schedule_idle_timer_unlocked()

            if not reply.get("ok"):
                err_code = str(reply.get("error_code") or "HERMES_RUN_FAILED")
                err_msg = self._redactor.redact_text(
                    str(reply.get("error") or "Hermes run failed."),
                    (eff_key,) if eff_key else (),
                )
                if err_code == HERMES_ISOLATION_FAILED:
                    with self._lifecycle_lock:
                        self._terminate_process_unlocked(graceful=False)
                        self._state = "isolation_failed"
                        self._isolation_verified = False
                        self._needs_restart_backoff = True
                        self._consecutive_failures += 1
                        self._last_error = err_msg
                raise JarvisError(
                    component="ai.hermes",
                    code=err_code,
                    technical_message=err_msg,
                    user_message="The Hermes coordinator could not complete this request.",
                )
            with self._lifecycle_lock:
                self._consecutive_failures = 0
            return reply

    def purge_worker_data(self, *, stop_worker: bool = True) -> dict[str, Any]:
        with self._rpc_lock:
            with self._lifecycle_lock:
                rpc_ok = False
                removed = 0
                remaining: list[str] = []
                if self._proc is not None and self._proc.poll() is None:
                    try:
                        reply = self._send_rpc_unlocked(
                            f"purge_{uuid.uuid4().hex[:8]}",
                            "purge",
                            {},
                            timeout=5.0,
                        )
                        rpc_ok = bool(reply.get("ok"))
                        removed += int(reply.get("removed_count") or 0)
                    except JarvisError:
                        rpc_ok = False
                    if stop_worker:
                        self._terminate_process_unlocked(graceful=True)
                        self._state = "stopped"
                        self._isolation_verified = False
                        self._needs_restart_backoff = False

                for attempt in range(5):
                    remaining = []
                    for sub in _ISOLATED_SUBDIRS:
                        r_cnt, r_left = _remove_dir_contents(self.isolated_root / sub)
                        removed += r_cnt
                        remaining.extend(r_left)
                    if not remaining:
                        break
                    if attempt < 4:
                        time.sleep(0.05)

                return {
                    "purged": len(remaining) == 0,
                    "rpc_purged": rpc_ok,
                    "removed_count": removed,
                    "remaining_files": remaining,
                }

    def stop(self) -> None:
        with self._lifecycle_lock:
            self._stopped_explicitly = True
            self._cancel_idle_timer_unlocked()
            start_thread = self._start_thread
            self._start_thread = None

        if start_thread is not None and start_thread is not threading.current_thread():
            start_thread.join(timeout=3.0)

        with self._lifecycle_lock:
            self._terminate_process_unlocked(graceful=True)
            self._state = "stopped"
            self._isolation_verified = False
            self._needs_restart_backoff = False

        self.purge_worker_data(stop_worker=False)

        if self._owns_isolated_root and self.isolated_root.exists():
            for attempt in range(5):
                try:
                    shutil.rmtree(self.isolated_root)
                    break
                except OSError:
                    if attempt == 4:
                        raise
                    time.sleep(0.1)

    def health_status(self) -> dict[str, Any]:
        with self._lifecycle_lock:
            pid = self._proc.pid if (self._proc is not None and self._proc.poll() is None) else None
            state = self._state
            if state == "ready" and pid is None:
                state = "degraded"
            return {
                "component": "hermes",
                "state": state,
                "hermes_version": self._hermes_version,
                "hermes_home": self._hermes_home,
                "persian_writing_required": self.config.mode == "production",
                "persian_writing_sha256": self._writing_skill_digest,
                "isolation_verified": self._isolation_verified,
                "attached_tools": list(self._attached_tools),
                "attached_tools_count": len(self._attached_tools),
                "cold_start_ms": self._cold_start_ms,
                "restart_count": self._restart_count,
                "pid": pid,
                "last_error": self._last_error,
            }

    def run_hermes_cli_probe(
        self,
        base_url: str,
        api_key: str,
        model: str,
        timeout: float = 25.0,
    ) -> dict[str, Any]:
        """Run documented noninteractive `hermes chat` probe under isolated env."""
        repo_path, _, exe_path = _discover_hermes_paths(self.config.hermes)
        if exe_path is None or repo_path is None:
            return {
                "ok": False,
                "error_code": HERMES_UNAVAILABLE,
                "error": f"Hermes CLI not found (exe={exe_path}, repo={repo_path}).",
            }
        probe_dir = Path(tempfile.mkdtemp(prefix="jarvis_hermes_cli_probe_"))
        try:
            env = _build_isolated_env(probe_dir, repo_path)
            cmd = [
                str(exe_path),
                "chat",
                "--query-file",
                "-",
                "--oneshot",
                "--format",
                "stream-json",
                "--safe-mode",
                "--provider",
                "custom",
                "--base-url",
                base_url,
                "--api-key",
                api_key,
                "--model",
                model,
                "--max-turns",
                "1",
                "--run-budget",
                str(int(max(1, timeout))),
                "--source",
                "tool",
            ]
            t0 = time.perf_counter()
            proc = subprocess.run(
                cmd,
                input='Respond with {"kind":"answer","answer_text":"ok"}\n',
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=float(timeout),
                env=env,
                cwd=str(probe_dir),
                creationflags=_WIN_NO_WINDOW,
                check=False,
            )
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            secrets = (api_key,) if api_key else ()
            return {
                "ok": proc.returncode == 0,
                "returncode": proc.returncode,
                "elapsed_ms": elapsed_ms,
                "stdout": self._redactor.redact_text(proc.stdout[-4000:], secrets),
                "stderr": self._redactor.redact_text(proc.stderr[-2000:], secrets),
            }
        except subprocess.TimeoutExpired:
            return {
                "ok": False,
                "error_code": HERMES_TIMEOUT,
                "error": f"Hermes CLI probe timed out after {timeout:.1f}s.",
            }
        finally:
            shutil.rmtree(probe_dir, ignore_errors=True)
