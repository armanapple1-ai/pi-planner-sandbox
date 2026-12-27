"""Managed pool of isolated Hermes Agent background workers for Ask AI.

Discovers the local Hermes Agent runtime, enforces strict per-worker temp-dir
and env isolation, exposes an in-memory bounded job manager with real mid-run
cancellation and secret redaction, and never imports ai_assistant.
"""
from __future__ import annotations

import atexit
from collections import deque
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Any, Callable
import uuid

MAX_AT_ONCE = 4
ENV_HERMES_REPO = 'PI_PLANNER_HERMES_REPO'
ENV_HERMES_PYTHON = 'PI_PLANNER_HERMES_PYTHON'

APP_DIR = Path(__file__).resolve().parent
DEFAULT_WORKER_SCRIPT = APP_DIR / 'hermes_chat_worker.py'

_WIN_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
_WIN_NEW_GROUP = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0)

_ISOLATED_SUBDIRS: tuple[str, ...] = (
    'hermes_home',
    'localappdata',
    'appdata',
    'userprofile',
    'xdg_config',
    'xdg_data',
    'xdg_cache',
)

_SCRUBBED_PROVIDER_ENV_KEYS: frozenset[str] = frozenset({
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'LITELLM_API_KEY',
    'OPENROUTER_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'XAI_API_KEY',
    'GROQ_API_KEY',
})

_ISOLATED_CONFIG_YAML = (
    'tools:\n'
    '  tool_search:\n'
    '    enabled: "off"\n'
)

_ERROR_STATUS: dict[str, int] = {
    'HERMES_UNAVAILABLE': 503,
    'HERMES_ISOLATION_FAILED': 503,
    'AI_TIMEOUT': 504,
    'AI_AUTH_FAILED': 502,
    'AI_NOT_FOUND': 502,
    'AI_RATE_LIMITED': 429,
    'AI_ERROR': 502,
    'AI_BAD_REPLY': 502,
    'AI_NO_FINAL_ANSWER': 502,
    'AI_ANSWER_INCOMPLETE': 502,
    'AI_CANCELLED': 499,
    'AI_BUSY': 429,
}

_DEFAULT_PROBE_TIMEOUT = 30.0
_DEFAULT_CANCEL_GRACE = 2.0
_DEFAULT_IDLE_TIMEOUT = 300.0
_DEFAULT_JOB_TTL = 600.0
_DEFAULT_MAX_RETAINED_JOBS = 64


class HermesChatError(Exception):
    """Structured error raised by the isolated Hermes worker pool and job manager."""

    def __init__(
        self,
        message: str,
        code: str = 'AI_ERROR',
        status: int | None = None,
        retry_after: int | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status = int(status if status is not None else _ERROR_STATUS.get(code, 502))
        self.retry_after = retry_after


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def _is_within(child: Path, parent: Path) -> bool:
    child_norm = Path(os.path.normcase(str(child.resolve(strict=False))))
    parent_norm = Path(os.path.normcase(str(parent.resolve(strict=False))))
    try:
        child_norm.relative_to(parent_norm)
        return True
    except ValueError:
        return False


def _redact(text: str, secret: str = '') -> str:
    value = str(text or '')
    if secret:
        value = value.replace(secret, '***')
    return value


def _remove_tree(path: Path) -> None:
    if not path.exists():
        return
    for attempt in range(6):
        try:
            shutil.rmtree(path)
            return
        except OSError:
            if attempt < 5:
                time.sleep(0.05 * (attempt + 1))


def discover_hermes_paths(
    repo_override: Path | str | None = None,
    python_override: Path | str | None = None,
) -> tuple[Path | None, Path | None]:
    """Auto-discover installed Hermes repo and venv Python without touching user config."""
    local_app_data = os.environ.get('LOCALAPPDATA') or str(Path.home() / 'AppData' / 'Local')
    hermes_root = Path(local_app_data) / 'hermes'

    repo_path: Path | None = None
    env_repo = os.environ.get(ENV_HERMES_REPO)
    if repo_override is not None:
        raw_repo = str(repo_override).strip()
        if raw_repo:
            candidate = Path(raw_repo)
            if candidate.is_dir():
                repo_path = candidate.resolve()
    elif env_repo is not None and env_repo.strip():
        candidate = Path(env_repo.strip())
        if candidate.is_dir():
            repo_path = candidate.resolve()
    else:
        candidate = hermes_root / 'hermes-agent'
        if (candidate / 'run_agent.py').is_file():
            repo_path = candidate.resolve()

    python_path: Path | None = None
    env_py = os.environ.get(ENV_HERMES_PYTHON)
    if python_override is not None:
        raw_py = str(python_override).strip()
        if raw_py:
            candidate = Path(raw_py)
            if candidate.is_file():
                python_path = candidate.resolve()
    elif env_py is not None and env_py.strip():
        candidate = Path(env_py.strip())
        if candidate.is_file():
            python_path = candidate.resolve()
    else:
        installs_dir = hermes_root / 'installs'
        if installs_dir.is_dir():
            matches = sorted(installs_dir.glob('*/environments/*/venv/Scripts/python.exe'))
            if matches:
                python_path = matches[0].resolve()

    return repo_path, python_path


def _build_isolated_env(isolated_root: Path, repo_path: Path) -> dict[str, str]:
    resolved_root = isolated_root.resolve()
    dirs: dict[str, Path] = {}
    for sub in _ISOLATED_SUBDIRS:
        target = resolved_root / sub
        target.mkdir(parents=True, exist_ok=True)
        dirs[sub] = target

    # Disable Hermes v0.23 tool_search bridge inside the isolated HERMES_HOME so
    # AIAgent attaches only the exact whitelisted planning tool schemas (or none).
    (dirs['hermes_home'] / 'config.yaml').write_text(_ISOLATED_CONFIG_YAML, encoding='utf-8')

    env: dict[str, str] = {}
    for key, val in os.environ.items():
        upper = key.upper()
        if upper.startswith('HERMES_') or upper in _SCRUBBED_PROVIDER_ENV_KEYS:
            continue
        env[key] = val

    env['HERMES_HOME'] = str(dirs['hermes_home'])
    env['LOCALAPPDATA'] = str(dirs['localappdata'])
    env['APPDATA'] = str(dirs['appdata'])
    env['USERPROFILE'] = str(dirs['userprofile'])
    env['HOME'] = str(dirs['userprofile'])
    env['XDG_CONFIG_HOME'] = str(dirs['xdg_config'])
    env['XDG_DATA_HOME'] = str(dirs['xdg_data'])
    env['XDG_CACHE_HOME'] = str(dirs['xdg_cache'])
    env['PI_PLANNER_HERMES_ISOLATED_ROOT'] = str(resolved_root)
    env['PI_PLANNER_HERMES_REPO_PATH'] = str(repo_path.resolve())
    env['HERMES_SAFE_MODE'] = '1'
    env['HERMES_IGNORE_USER_CONFIG'] = '1'
    env['HERMES_IGNORE_RULES'] = '1'
    env['HERMES_DISABLE_LAZY_INSTALLS'] = '1'
    env['PYTHONPATH'] = os.pathsep.join([str(repo_path.resolve()), str(APP_DIR)])
    env['PYTHONUTF8'] = '1'
    env['PYTHONIOENCODING'] = 'utf-8'
    return env


class _WorkerInstance:
    """Supervises one isolated Hermes child process and its temporary root directory."""

    def __init__(self, worker_script: Path, repo_path: Path, python_path: Path) -> None:
        self.worker_script = worker_script
        self.repo_path = repo_path
        self.python_path = python_path
        self.isolated_root = Path(tempfile.mkdtemp(prefix='pi_planner_hermes_iso_')).resolve()
        self.version = 'unknown'
        self.hermes_home = ''
        self.isolation_verified = False
        self.last_used = time.monotonic()

        self._lock = threading.RLock()
        self._stdin_lock = threading.Lock()
        self._diag_lock = threading.Lock()
        self._active_secret = ''
        self._proc: subprocess.Popen[str] | None = None
        self._stdout_queue: queue.Queue[dict[str, Any] | None] | None = None
        self._stdout_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        self._stderr_tail: deque[str] = deque(maxlen=200)
        self._destroyed = False

    def _append_diag(self, text: str) -> None:
        with self._diag_lock:
            safe = _redact(text, self._active_secret)
            self._stderr_tail.append(safe)

    def clear_diag(self) -> None:
        with self._diag_lock:
            self._active_secret = ''
            self._stderr_tail.clear()

    def is_alive(self) -> bool:
        with self._lock:
            return not self._destroyed and self._proc is not None and self._proc.poll() is None

    def _drain_stdout(self, stream: Any, out_q: queue.Queue[dict[str, Any] | None]) -> None:
        try:
            for raw_line in stream:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    out_q.put(json.loads(line))
                except json.JSONDecodeError:
                    self._append_diag(f'[bad-stdout] {line[:300]}')
        except Exception:
            pass
        finally:
            out_q.put(None)

    def _drain_stderr(self, stream: Any) -> None:
        try:
            for raw_line in stream:
                text = raw_line.rstrip('\r\n')
                if text:
                    self._append_diag(text[:500])
        except Exception:
            pass

    def _write_frame(self, payload: dict[str, Any]) -> None:
        with self._lock:
            proc = None if self._destroyed else self._proc
        if proc is None or proc.stdin is None:
            raise HermesChatError('Hermes worker process is not running.', code='HERMES_UNAVAILABLE', status=503)
        line = json.dumps(payload, ensure_ascii=False) + '\n'
        with self._stdin_lock:
            try:
                proc.stdin.write(line)
                proc.stdin.flush()
            except (OSError, ValueError) as exc:
                raise HermesChatError(
                    f'Lost connection to Hermes worker: {exc}',
                    code='HERMES_UNAVAILABLE',
                    status=503,
                ) from exc

    def _stderr_summary(self, secret: str = '') -> str:
        with self._diag_lock:
            tail = ' | '.join(list(self._stderr_tail)[-5:])
        return _redact(tail, secret)

    def start_and_probe(self, timeout: float) -> None:
        try:
            env = _build_isolated_env(self.isolated_root, self.repo_path)
            proc = subprocess.Popen(
                [str(self.python_path), '-u', str(self.worker_script)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding='utf-8',
                errors='replace',
                bufsize=1,
                env=env,
                cwd=str(self.isolated_root),
                creationflags=_WIN_NO_WINDOW | _WIN_NEW_GROUP,
            )
            out_q: queue.Queue[dict[str, Any] | None] = queue.Queue()
            stdout_t = threading.Thread(target=self._drain_stdout, args=(proc.stdout, out_q), daemon=True)
            stderr_t = threading.Thread(target=self._drain_stderr, args=(proc.stderr,), daemon=True)
            stdout_t.start()
            stderr_t.start()

            with self._lock:
                if self._destroyed:
                    proc.kill()
                    raise HermesChatError('Hermes worker stopped during startup.', code='HERMES_UNAVAILABLE', status=503)
                self._proc = proc
                self._stdout_queue = out_q
                self._stdout_thread = stdout_t
                self._stderr_thread = stderr_t

            req_id = f'probe_{uuid.uuid4().hex[:12]}'
            reply = self._rpc_wait(
                req_id,
                'probe',
                {
                    'base_url': 'http://127.0.0.1:4000/v1',
                    'api_key': '',
                    'key_header': 'Authorization',
                    'model': 'probe-model',
                    'run_budget_seconds': float(timeout),
                },
                timeout=float(timeout),
            )
            if not reply.get('ok'):
                err_code = str(reply.get('error_code') or 'HERMES_UNAVAILABLE')
                err_msg = _redact(str(reply.get('error') or 'Hermes probe failed.'))
                if err_code == 'HERMES_ISOLATION_FAILED':
                    raise HermesChatError(err_msg, code='HERMES_ISOLATION_FAILED', status=503)
                raise HermesChatError(err_msg, code='HERMES_UNAVAILABLE', status=503)

            attached = list(reply.get('attached_tools') or [])
            reported_home_raw = str(reply.get('hermes_home') or '')
            reported_home = Path(reported_home_raw).resolve(strict=False)
            if attached or not reported_home_raw or not _is_within(reported_home, self.isolated_root):
                raise HermesChatError(
                    f'Hermes isolation gate rejected worker: attached_tools={attached}, hermes_home={reported_home_raw!r}.',
                    code='HERMES_ISOLATION_FAILED',
                    status=503,
                )

            self.version = str(reply.get('hermes_version') or 'unknown')
            self.hermes_home = str(reported_home)
            self.isolation_verified = True
            self.last_used = time.monotonic()
        except BaseException:
            self.destroy(graceful=False)
            raise

    def _rpc_wait(
        self,
        req_id: str,
        method: str,
        params: dict[str, Any],
        *,
        timeout: float,
        cancel_event: threading.Event | None = None,
        on_status: Callable[[dict[str, Any]], None] | None = None,
        on_delta: Callable[[str], None] | None = None,
        api_key_for_redaction: str = '',
    ) -> dict[str, Any]:
        proc = self._proc
        out_q = self._stdout_queue
        if proc is None or out_q is None:
            raise HermesChatError('Hermes worker process is not running.', code='HERMES_UNAVAILABLE', status=503)

        with self._diag_lock:
            self._active_secret = api_key_for_redaction
        try:
            self._write_frame({'id': req_id, 'method': method, 'params': params})
            deadline = time.monotonic() + max(0.1, float(timeout))
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    if cancel_event is not None and cancel_event.is_set():
                        raise HermesChatError('Request cancelled.', code='AI_CANCELLED')
                    raise HermesChatError(
                        f'The Hermes worker did not answer within {timeout:.0f} seconds.',
                        code='AI_TIMEOUT',
                        status=504,
                    )
                try:
                    msg = out_q.get(timeout=min(0.05, remaining))
                except queue.Empty:
                    if proc.poll() is not None:
                        if cancel_event is not None and cancel_event.is_set():
                            raise HermesChatError('Request cancelled.', code='AI_CANCELLED')
                        tail = self._stderr_summary(api_key_for_redaction)
                        raise HermesChatError(
                            f'Hermes worker exited unexpectedly (rc={proc.returncode})' + (f': {tail}' if tail else '.'),
                            code='HERMES_UNAVAILABLE',
                            status=503,
                        )
                    continue

                if msg is None:
                    if cancel_event is not None and cancel_event.is_set():
                        raise HermesChatError('Request cancelled.', code='AI_CANCELLED')
                    tail = self._stderr_summary(api_key_for_redaction)
                    raise HermesChatError(
                        'Hermes worker closed stdout unexpectedly' + (f': {tail}' if tail else '.'),
                        code='HERMES_UNAVAILABLE',
                        status=503,
                    )

                if msg.get('id') != req_id:
                    continue
                event = msg.get('event')
                if event == 'status':
                    if on_status is not None:
                        on_status(msg)
                    continue
                if event == 'delta':
                    text = msg.get('text')
                    if on_delta is not None and isinstance(text, str) and text:
                        on_delta(text)
                    continue
                return msg
        finally:
            with self._diag_lock:
                self._active_secret = ''

    def send_cancel(self, target_id: str) -> None:
        if not target_id or not self.is_alive():
            return
        try:
            self._write_frame({
                'id': f'cancel_{uuid.uuid4().hex[:8]}',
                'method': 'cancel',
                'params': {'target_id': target_id},
            })
        except HermesChatError:
            pass

    def run_rpc(
        self,
        req_id: str,
        params: dict[str, Any],
        *,
        timeout: float,
        cancel_event: threading.Event | None = None,
        on_status: Callable[[dict[str, Any]], None] | None = None,
        on_delta: Callable[[str], None] | None = None,
        api_key_for_redaction: str = '',
    ) -> dict[str, Any]:
        reply = self._rpc_wait(
            req_id,
            'run',
            params,
            timeout=timeout,
            cancel_event=cancel_event,
            on_status=on_status,
            on_delta=on_delta,
            api_key_for_redaction=api_key_for_redaction,
        )
        self.last_used = time.monotonic()
        return reply

    def destroy(self, *, graceful: bool = False) -> None:
        with self._lock:
            if self._destroyed:
                return
            self._destroyed = True
            proc = self._proc
            stdout_t = self._stdout_thread
            stderr_t = self._stderr_thread
            self._proc = None
            self._stdout_queue = None
            self._stdout_thread = None
            self._stderr_thread = None

        if proc is not None:
            if graceful and proc.poll() is None and proc.stdin is not None:
                try:
                    line = json.dumps({'id': f'shutdown_{uuid.uuid4().hex[:8]}', 'method': 'shutdown'}) + '\n'
                    with self._stdin_lock:
                        proc.stdin.write(line)
                        proc.stdin.flush()
                    proc.wait(timeout=1.5)
                except (OSError, ValueError, subprocess.TimeoutExpired):
                    pass

            if proc.poll() is None:
                try:
                    proc.terminate()
                    proc.wait(timeout=2.0)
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
                    except (OSError, ValueError):
                        pass

            for thread in (stdout_t, stderr_t):
                if thread is not None and thread is not threading.current_thread():
                    thread.join(timeout=1.0)

        _remove_tree(self.isolated_root)


class HermesWorkerPool:
    """Pool of warm isolated Hermes worker processes (1 kept warm, up to max_workers)."""

    def __init__(
        self,
        *,
        max_workers: int = MAX_AT_ONCE,
        probe_timeout_seconds: float = _DEFAULT_PROBE_TIMEOUT,
        idle_timeout_seconds: float = _DEFAULT_IDLE_TIMEOUT,
    ) -> None:
        self._lock = threading.RLock()
        self._max_workers = max(1, int(max_workers))
        self._probe_timeout = float(probe_timeout_seconds)
        self._idle_timeout = float(idle_timeout_seconds)
        self._worker_script: Path = DEFAULT_WORKER_SCRIPT
        self._repo_override: Path | str | None = None
        self._python_override: Path | str | None = None

        self._idle: list[_WorkerInstance] = []
        self._in_use: set[_WorkerInstance] = set()
        self._tracked_roots: list[str] = []
        self._warmup_thread: threading.Thread | None = None
        self._reaper_timer: threading.Timer | None = None

        self._state = 'stopped'
        self._version = 'unknown'
        self._isolation_verified = False
        self._last_error = ''
        self._consecutive_failures = 0
        self._stopped = False

    def _resolve_paths(self) -> tuple[Path | None, Path | None]:
        return discover_hermes_paths(
            repo_override=self._repo_override,
            python_override=self._python_override,
        )

    def _schedule_reaper_unlocked(self) -> None:
        if self._reaper_timer is not None:
            self._reaper_timer.cancel()
            self._reaper_timer = None
        if self._stopped or self._idle_timeout <= 0 or len(self._idle) <= 1:
            return
        timer = threading.Timer(min(30.0, self._idle_timeout), self._reap_idle)
        timer.daemon = True
        self._reaper_timer = timer
        timer.start()

    def _reap_idle(self) -> None:
        to_destroy: list[_WorkerInstance] = []
        with self._lock:
            now = time.monotonic()
            keep: list[_WorkerInstance] = []
            for worker in self._idle:
                if not worker.is_alive():
                    to_destroy.append(worker)
                elif len(keep) >= 1 and (now - worker.last_used) >= self._idle_timeout:
                    to_destroy.append(worker)
                else:
                    keep.append(worker)
            self._idle = keep
            self._schedule_reaper_unlocked()
        for worker in to_destroy:
            worker.destroy(graceful=True)

    def health(self) -> dict[str, Any]:
        with self._lock:
            state = self._state
            version = self._version
            verified = self._isolation_verified
            error = self._last_error
            if state in ('stopped', 'unavailable'):
                repo_path, py_path = self._resolve_paths()
                if repo_path is None or py_path is None:
                    return {
                        'engine': 'hermes',
                        'state': 'unavailable',
                        'version': version,
                        'isolationVerified': False,
                        'error': error or 'Hermes runtime not found.',
                    }
            return {
                'engine': 'hermes',
                'state': state,
                'version': version,
                'isolationVerified': verified,
                'error': error,
            }

    def check_available(self) -> tuple[Path, Path]:
        repo_path, py_path = self._resolve_paths()
        if repo_path is None or py_path is None:
            with self._lock:
                self._state = 'unavailable'
                self._isolation_verified = False
                self._last_error = f'Hermes runtime not found (repo={repo_path}, python={py_path}).'
            raise HermesChatError(
                'Hermes Agent runtime is not available on this server.',
                code='HERMES_UNAVAILABLE',
                status=503,
            )
        return repo_path, py_path

    def warmup_async(self) -> None:
        with self._lock:
            if self._state in ('ready', 'starting'):
                return
            if self._warmup_thread is not None and self._warmup_thread.is_alive():
                return
            self._stopped = False
            thread = threading.Thread(target=self._warmup_task, daemon=True)
            self._warmup_thread = thread
            thread.start()

    def _warmup_task(self) -> None:
        try:
            worker = self.acquire()
            self.release(worker, healthy=True)
        except HermesChatError:
            pass
        except Exception:
            pass

    def acquire(self, *, cancel_event: threading.Event | None = None) -> _WorkerInstance:
        while True:
            with self._lock:
                if self._stopped:
                    self._stopped = False
                while self._idle:
                    candidate = self._idle.pop(0)
                    if candidate.is_alive():
                        self._in_use.add(candidate)
                        self._state = 'ready'
                        self._schedule_reaper_unlocked()
                        return candidate
                    threading.Thread(target=candidate.destroy, kwargs={'graceful': False}, daemon=True).start()

                repo_path, py_path = self.check_available()
                worker_script = self._worker_script
                probe_timeout = self._probe_timeout
                failures = self._consecutive_failures
                if self._state != 'ready':
                    self._state = 'starting'

            if cancel_event is not None and cancel_event.is_set():
                raise HermesChatError('Request cancelled.', code='AI_CANCELLED')

            if failures > 0:
                time.sleep(min(1.0, 0.05 * (2 ** min(failures, 4))))
                if cancel_event is not None and cancel_event.is_set():
                    raise HermesChatError('Request cancelled.', code='AI_CANCELLED')

            worker = _WorkerInstance(worker_script, repo_path, py_path)
            with self._lock:
                self._tracked_roots.append(str(worker.isolated_root))
            try:
                worker.start_and_probe(timeout=probe_timeout)
            except HermesChatError as exc:
                with self._lock:
                    self._consecutive_failures += 1
                    self._last_error = _redact(str(exc))
                    self._isolation_verified = False
                    if exc.code == 'HERMES_ISOLATION_FAILED':
                        self._state = 'isolation_failed'
                    else:
                        self._state = 'unavailable'
                raise

            with self._lock:
                if self._stopped:
                    worker.destroy(graceful=False)
                    raise HermesChatError('Hermes worker pool was shut down.', code='HERMES_UNAVAILABLE', status=503)
                self._in_use.add(worker)
                self._consecutive_failures = 0
                self._state = 'ready'
                self._version = worker.version
                self._isolation_verified = True
                self._last_error = ''
                return worker

    def is_stopped(self) -> bool:
        with self._lock:
            return self._stopped

    def release(self, worker: _WorkerInstance, *, healthy: bool = True) -> None:
        destroy_now = False
        worker.clear_diag()
        with self._lock:
            self._in_use.discard(worker)
            if healthy and not self._stopped and worker.is_alive() and len(self._idle) < self._max_workers:
                worker.last_used = time.monotonic()
                self._idle.append(worker)
                self._consecutive_failures = 0
                self._schedule_reaper_unlocked()
            else:
                destroy_now = True
        if destroy_now:
            worker.destroy(graceful=False)

    def record_failure(self, code: str, message: str) -> None:
        with self._lock:
            self._last_error = _redact(message)
            self._consecutive_failures += 1
            if code == 'HERMES_ISOLATION_FAILED':
                self._state = 'isolation_failed'
                self._isolation_verified = False
            elif code == 'HERMES_UNAVAILABLE':
                self._state = 'unavailable'
                self._isolation_verified = False

    def shutdown(self) -> None:
        with self._lock:
            self._stopped = True
            if self._reaper_timer is not None:
                self._reaper_timer.cancel()
                self._reaper_timer = None
            warmup_t = self._warmup_thread
            self._warmup_thread = None
            workers = list(self._idle) + list(self._in_use)
            self._idle.clear()
            self._in_use.clear()
            self._state = 'stopped'
            self._isolation_verified = False

        if warmup_t is not None and warmup_t is not threading.current_thread():
            warmup_t.join(timeout=2.0)

        for worker in workers:
            worker.destroy(graceful=True)

        # Clean up any leftover isolated temp roots created by this pool.
        with self._lock:
            roots = list(self._tracked_roots)
        for root in roots:
            _remove_tree(Path(root))

    def reset_for_tests(
        self,
        *,
        repo_path: Path | str | None = None,
        python_path: Path | str | None = None,
        worker_script: Path | str | None = None,
        max_workers: int = MAX_AT_ONCE,
        probe_timeout_seconds: float = _DEFAULT_PROBE_TIMEOUT,
        idle_timeout_seconds: float = _DEFAULT_IDLE_TIMEOUT,
    ) -> None:
        self.shutdown()
        with self._lock:
            self._repo_override = repo_path
            self._python_override = python_path
            self._worker_script = Path(worker_script) if worker_script is not None else DEFAULT_WORKER_SCRIPT
            self._max_workers = max(1, int(max_workers))
            self._probe_timeout = float(probe_timeout_seconds)
            self._idle_timeout = float(idle_timeout_seconds)
            self._tracked_roots.clear()
            self._state = 'stopped'
            self._version = 'unknown'
            self._isolation_verified = False
            self._last_error = ''
            self._consecutive_failures = 0
            self._stopped = False

    def _known_roots_for_tests(self) -> list[str]:
        with self._lock:
            return list(self._tracked_roots)


class _ChatJob:
    def __init__(self, job_id: str, owner: str, mode: str) -> None:
        self.job_id = job_id
        self.owner = owner
        self.mode = mode
        self.status = 'running'
        self.phase = 'starting'
        self.activity = 'Starting Hermes…'
        self.partial_reply = ''
        self.tool_calls: list[dict[str, str]] = []
        self.created_at = _utc_iso()
        self.started_mono = time.monotonic()
        self.updated_mono = self.started_mono
        self.result: dict[str, Any] | None = None
        self.error = ''
        self.error_code = ''
        self.retry_after: int | None = None
        self.cancel_requested = False
        self.cancel_event = threading.Event()
        self.done_event = threading.Event()
        self.worker: _WorkerInstance | None = None
        self.active_req_id = ''
        self.worker_released = False
        self.slot_released = False
        self.lock = threading.Lock()

    def is_terminal(self) -> bool:
        return self.status in ('completed', 'failed', 'cancelled')

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            if self.status == 'completed' and self.result is not None:
                return {'jobId': self.job_id, 'status': 'completed', **self.result}
            if self.status in ('failed', 'cancelled'):
                return {
                    'jobId': self.job_id,
                    'status': self.status,
                    'engine': 'hermes',
                    'error': self.error,
                    'code': self.error_code,
                    'retryAfter': self.retry_after,
                }
            return {
                'jobId': self.job_id,
                'status': self.status,
                'engine': 'hermes',
                'phase': self.phase,
                'activity': self.activity,
                'partialReply': self.partial_reply,
                'toolCalls': [dict(entry) for entry in self.tool_calls],
                'elapsedMs': int(round((time.monotonic() - self.started_mono) * 1000)),
            }


class ChatJobManager:
    """In-memory bounded job manager routing all Ask AI runs through HermesWorkerPool."""

    def __init__(
        self,
        *,
        max_at_once: int = MAX_AT_ONCE,
        cancel_grace_seconds: float = _DEFAULT_CANCEL_GRACE,
        job_ttl_seconds: float = _DEFAULT_JOB_TTL,
        max_retained_jobs: int = _DEFAULT_MAX_RETAINED_JOBS,
    ) -> None:
        self._pool = HermesWorkerPool(max_workers=max_at_once)
        self._max_at_once = int(max_at_once)
        self._slots = threading.BoundedSemaphore(self._max_at_once)
        self._cancel_grace_seconds = float(cancel_grace_seconds)
        self._job_ttl_seconds = float(job_ttl_seconds)
        self._max_retained_jobs = int(max_retained_jobs)
        self._jobs: dict[str, _ChatJob] = {}
        self._lock = threading.Lock()

    def _prune_unlocked(self) -> None:
        now = time.monotonic()
        expired = [
            jid for jid, job in self._jobs.items()
            if job.is_terminal() and (now - job.updated_mono) >= self._job_ttl_seconds
        ]
        for jid in expired:
            self._jobs.pop(jid, None)
        terminal = [
            (job.updated_mono, jid)
            for jid, job in self._jobs.items()
            if job.is_terminal()
        ]
        if len(terminal) > self._max_retained_jobs:
            terminal.sort()
            for _, jid in terminal[:len(terminal) - self._max_retained_jobs]:
                self._jobs.pop(jid, None)

    def _get_owned_job(self, job_id: str, owner: str, mode: str) -> _ChatJob | None:
        if not job_id or not owner or not mode:
            return None
        with self._lock:
            self._prune_unlocked()
            job = self._jobs.get(job_id)
            if job is None or job.owner != owner or job.mode != mode:
                return None
            return job

    def health(self) -> dict[str, Any]:
        return self._pool.health()

    def warmup_async(self) -> None:
        self._pool.warmup_async()

    def submit_job(self, *, owner: str, mode: str, payload: dict[str, Any]) -> dict[str, Any]:
        if not owner or not isinstance(owner, str):
            raise ValueError('Job owner is required.')
        if mode not in ('live', 'sandbox'):
            raise ValueError("Job mode must be 'live' or 'sandbox'.")
        if not isinstance(payload, dict):
            raise ValueError('Job payload must be a dict.')

        # Refuse immediately if Hermes runtime paths are missing.
        self._pool.check_available()

        if not self._slots.acquire(blocking=False):
            raise HermesChatError(
                'The company AI is answering other questions right now. Try again in a moment.',
                code='AI_BUSY',
                status=429,
                retry_after=5,
            )

        job_id = uuid.uuid4().hex
        job = _ChatJob(job_id, owner, mode)
        payload_copy = dict(payload)
        with self._lock:
            self._prune_unlocked()
            self._jobs[job_id] = job

        thread = threading.Thread(target=self._execute_job, args=(job, payload_copy), daemon=True)
        thread.start()
        return {
            'jobId': job.job_id,
            'status': 'running',
            'engine': 'hermes',
            'createdAt': job.created_at,
        }

    def _release_slot(self, job: _ChatJob) -> None:
        with job.lock:
            if job.slot_released:
                return
            job.slot_released = True
        self._slots.release()

    def _finish_cancelled(self, job: _ChatJob, message: str = 'Request cancelled.') -> None:
        with job.lock:
            if job.is_terminal():
                return
            job.status = 'cancelled'
            job.error = message
            job.error_code = 'AI_CANCELLED'
            job.retry_after = None
            job.updated_mono = time.monotonic()
            job.worker = None
            job.active_req_id = ''

    def _finish_failed(self, job: _ChatJob, error: HermesChatError, api_key: str) -> None:
        safe_msg = _redact(str(error), api_key)
        with job.lock:
            if job.is_terminal():
                return
            if job.cancel_requested or error.code == 'AI_CANCELLED':
                job.status = 'cancelled'
                job.error = safe_msg or 'Request cancelled.'
                job.error_code = 'AI_CANCELLED'
                job.retry_after = None
            else:
                job.status = 'failed'
                job.error = safe_msg
                job.error_code = error.code
                job.retry_after = error.retry_after
            job.updated_mono = time.monotonic()
            job.worker = None
            job.active_req_id = ''

    def _finish_completed(self, job: _ChatJob, result: dict[str, Any]) -> None:
        with job.lock:
            if job.is_terminal():
                return
            if job.cancel_requested:
                job.status = 'cancelled'
                job.error = 'Request cancelled.'
                job.error_code = 'AI_CANCELLED'
                job.retry_after = None
            else:
                job.status = 'completed'
                job.result = result
            job.updated_mono = time.monotonic()
            job.worker = None
            job.active_req_id = ''

    def _execute_job(self, job: _ChatJob, payload: dict[str, Any]) -> None:
        api_key = str(payload.get('api_key') or '')
        worker: _WorkerInstance | None = None
        worker_healthy = False
        try:
            worker = self._pool.acquire(cancel_event=job.cancel_event)
            req_id = f'run_{uuid.uuid4().hex[:12]}'
            with job.lock:
                if job.cancel_requested or job.is_terminal():
                    worker_healthy = True
                    cancelled_early = True
                else:
                    cancelled_early = False
                    job.worker = worker
                    job.active_req_id = req_id
                    job.phase = 'thinking'
                    job.activity = 'Thinking…'
                    job.updated_mono = time.monotonic()
            if cancelled_early:
                self._finish_cancelled(job)
                return

            timeout_seconds = max(1.0, float(payload.get('timeout_seconds') or 60.0))
            # Allow modest extra RPC margin so the worker enforces its own run_budget_seconds cleanly.
            rpc_timeout = timeout_seconds + 15.0

            def _on_status(msg: dict[str, Any]) -> None:
                with job.lock:
                    if job.is_terminal() or job.cancel_requested:
                        return
                    phase = str(msg.get('phase') or job.phase)
                    activity = _redact(str(msg.get('activity') or job.activity), api_key)
                    tool_name = str(msg.get('tool') or '')
                    job.phase = phase
                    job.activity = activity
                    if phase == 'tool_call' and tool_name:
                        job.tool_calls.append({'name': tool_name, 'label': activity, 'status': 'running'})
                    elif phase == 'tool_done' and tool_name:
                        for entry in reversed(job.tool_calls):
                            if entry['name'] == tool_name and entry['status'] == 'running':
                                entry['status'] = 'done'
                                break
                    job.updated_mono = time.monotonic()

            def _on_delta(chunk: str) -> None:
                safe_chunk = _redact(chunk, api_key)
                with job.lock:
                    if job.is_terminal() or job.cancel_requested:
                        return
                    if job.phase != 'answering':
                        job.phase = 'answering'
                        job.activity = 'Writing answer…'
                    job.partial_reply += safe_chunk
                    job.updated_mono = time.monotonic()

            rpc_params = {
                'base_url': str(payload.get('base_url') or ''),
                'api_key': api_key,
                'key_header': str(payload.get('key_header') or 'Authorization'),
                'model': str(payload.get('model') or ''),
                'system_prompt': str(payload.get('system_prompt') or ''),
                'messages': list(payload.get('messages') or []),
                'max_tokens': int(payload.get('max_tokens') or 4096),
                'temperature': float(payload.get('temperature', 0.2)),
                'timeout_seconds': timeout_seconds,
                'thinking_mode': str(payload.get('thinking_mode') or 'server'),
                'planning_tools': bool(payload.get('planning_tools', True)),
                'snapshot': payload.get('snapshot'),
                'allow_repair': bool(payload.get('allow_repair', True)),
            }

            reply = worker.run_rpc(
                req_id,
                rpc_params,
                timeout=rpc_timeout,
                cancel_event=job.cancel_event,
                on_status=_on_status,
                on_delta=_on_delta,
                api_key_for_redaction=api_key,
            )

            if not reply.get('ok'):
                err_code = str(reply.get('error_code') or 'AI_ERROR')
                err_msg = _redact(str(reply.get('error') or 'Hermes run failed.'), api_key)
                retry_after = reply.get('retry_after')
                retry_int = int(retry_after) if isinstance(retry_after, (int, float)) else None
                if err_code == 'HERMES_ISOLATION_FAILED':
                    worker_healthy = False
                    self._pool.record_failure('HERMES_ISOLATION_FAILED', err_msg)
                elif err_code == 'HERMES_UNAVAILABLE':
                    worker_healthy = False
                    if not job.cancel_requested and not self._pool.is_stopped():
                        self._pool.record_failure('HERMES_UNAVAILABLE', err_msg)
                elif err_code == 'AI_CANCELLED':
                    worker_healthy = not job.cancel_requested or worker.is_alive()
                else:
                    worker_healthy = worker.is_alive()
                raise HermesChatError(err_msg, code=err_code, retry_after=retry_int)

            worker_healthy = True
            has_snapshot = payload.get('snapshot') is not None
            completed_payload = {
                'reply': _redact(str(reply.get('reply') or ''), api_key),
                'model': str(reply.get('model') or payload.get('model') or ''),
                'durationMs': int(round((time.monotonic() - job.started_mono) * 1000)),
                'contextUsed': bool(payload.get('context_used', False)),
                'evidence': list(reply.get('evidence') or []),
                'retrieval': reply.get('retrieval'),
                'evidenceCoverage': str(
                    reply.get('evidenceCoverage') or ('uncited' if has_snapshot else 'not_available')
                ),
                'engine': 'hermes',
                'hermesVersion': str(reply.get('hermes_version') or worker.version or 'unknown'),
                'toolsAttached': list(reply.get('tools_attached') or []),
            }
            self._finish_completed(job, completed_payload)
        except HermesChatError as exc:
            if exc.code in ('AI_TIMEOUT', 'HERMES_UNAVAILABLE', 'HERMES_ISOLATION_FAILED'):
                worker_healthy = False
                if exc.code == 'HERMES_ISOLATION_FAILED' or (
                    exc.code == 'HERMES_UNAVAILABLE'
                    and not job.cancel_requested
                    and not self._pool.is_stopped()
                ):
                    self._pool.record_failure(exc.code, _redact(str(exc), api_key))
            self._finish_failed(job, exc, api_key)
        except Exception as exc:
            worker_healthy = False
            safe = _redact(str(exc), api_key)
            if not job.cancel_requested and not self._pool.is_stopped():
                self._pool.record_failure('AI_ERROR', safe)
            self._finish_failed(job, HermesChatError(safe or 'Unexpected Hermes worker error.', code='AI_ERROR'), api_key)
        finally:
            payload.pop('api_key', None)
            release_worker = False
            with job.lock:
                if worker is not None and not job.worker_released:
                    job.worker_released = True
                    release_worker = True
                job.worker = None
                job.active_req_id = ''
            if release_worker and worker is not None:
                self._pool.release(worker, healthy=worker_healthy and not job.cancel_requested)
            self._release_slot(job)
            job.done_event.set()

    def get_job(self, job_id: str, *, owner: str, mode: str) -> dict[str, Any] | None:
        job = self._get_owned_job(job_id, owner, mode)
        return job.snapshot() if job is not None else None

    def cancel_job(self, job_id: str, *, owner: str, mode: str) -> dict[str, Any] | None:
        job = self._get_owned_job(job_id, owner, mode)
        if job is None:
            return None
        with job.lock:
            if job.is_terminal():
                already_terminal = True
                worker = None
                req_id = ''
            else:
                already_terminal = False
                job.cancel_requested = True
                job.cancel_event.set()
                worker = job.worker
                req_id = job.active_req_id
        if already_terminal:
            return job.snapshot()

        if worker is not None and req_id:
            worker.send_cancel(req_id)

        finished = job.done_event.wait(timeout=self._cancel_grace_seconds)
        if not finished:
            # Worker ignored cancel past grace window: kill it and delete its temp dir immediately.
            stuck_worker: _WorkerInstance | None = None
            with job.lock:
                if not job.worker_released:
                    stuck_worker = job.worker or worker
                    job.worker_released = stuck_worker is not None
                job.worker = None
                job.active_req_id = ''
            if stuck_worker is not None:
                self._pool.release(stuck_worker, healthy=False)
            self._finish_cancelled(job, 'Request cancelled (worker recycled).')
            self._release_slot(job)
            job.done_event.set()
        return job.snapshot()

    def run_sync(
        self,
        *,
        owner: str,
        mode: str,
        payload: dict[str, Any],
        timeout: float | None = None,
    ) -> dict[str, Any]:
        started = self.submit_job(owner=owner, mode=mode, payload=payload)
        job_id = started['jobId']
        job = self._get_owned_job(job_id, owner, mode)
        if job is None:
            raise HermesChatError('Hermes job disappeared.', code='AI_ERROR', status=502)
        wait_timeout = (
            float(timeout)
            if timeout is not None
            else max(10.0, float(payload.get('timeout_seconds') or 60.0) + 30.0)
        )
        if not job.done_event.wait(timeout=wait_timeout):
            self.cancel_job(job_id, owner=owner, mode=mode)
            raise HermesChatError(
                'The company AI did not answer in time.',
                code='AI_TIMEOUT',
                status=504,
            )
        snap = job.snapshot()
        if snap['status'] == 'completed':
            return {k: v for k, v in snap.items() if k not in ('jobId', 'status')}
        raise HermesChatError(
            str(snap.get('error') or 'Hermes request failed.'),
            code=str(snap.get('code') or 'AI_ERROR'),
            retry_after=snap.get('retryAfter'),
        )

    def shutdown(self) -> None:
        with self._lock:
            jobs = list(self._jobs.values())
        for job in jobs:
            with job.lock:
                if not job.is_terminal():
                    job.cancel_requested = True
                    job.cancel_event.set()
                    worker = job.worker
                    req_id = job.active_req_id
                else:
                    worker = None
                    req_id = ''
            if worker is not None and req_id:
                worker.send_cancel(req_id)
        self._pool.shutdown()
        for job in jobs:
            if not job.done_event.is_set():
                self._finish_cancelled(job, 'Server shutting down.')
                self._release_slot(job)
                job.done_event.set()
        with self._lock:
            self._jobs.clear()

    def reset_for_tests(
        self,
        *,
        repo_path: Path | str | None = None,
        python_path: Path | str | None = None,
        worker_script: Path | str | None = None,
        max_at_once: int = MAX_AT_ONCE,
        cancel_grace_seconds: float = _DEFAULT_CANCEL_GRACE,
        probe_timeout_seconds: float = _DEFAULT_PROBE_TIMEOUT,
        idle_timeout_seconds: float = _DEFAULT_IDLE_TIMEOUT,
        job_ttl_seconds: float = _DEFAULT_JOB_TTL,
        max_retained_jobs: int = _DEFAULT_MAX_RETAINED_JOBS,
    ) -> None:
        self.shutdown()
        self._max_at_once = int(max_at_once)
        self._slots = threading.BoundedSemaphore(self._max_at_once)
        self._cancel_grace_seconds = float(cancel_grace_seconds)
        self._job_ttl_seconds = float(job_ttl_seconds)
        self._max_retained_jobs = int(max_retained_jobs)
        self._pool.reset_for_tests(
            repo_path=repo_path,
            python_path=python_path,
            worker_script=worker_script,
            max_workers=max_at_once,
            probe_timeout_seconds=probe_timeout_seconds,
            idle_timeout_seconds=idle_timeout_seconds,
        )


MANAGER = ChatJobManager()


def warmup_async() -> None:
    MANAGER.warmup_async()


def shutdown() -> None:
    MANAGER.shutdown()


atexit.register(shutdown)
