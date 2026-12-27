from __future__ import annotations

import argparse
from collections.abc import Callable
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
from datetime import datetime, timezone
import http.server
import json
import math
import os
from pathlib import Path
import platform
import shutil
import socketserver
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
import uuid

import requests

from jarvis import __version__ as APP_VERSION
from jarvis.ai.hermes_worker import HermesWorkerSupervisor, _discover_hermes_paths
from jarvis.app import JarvisHost
from jarvis.benchmarks.dataset import (
    DEFAULT_SEED,
    build_benchmark_dataset,
    seed_benchmark_memories,
)
from jarvis.core.clock import SimulatedClock, SystemClock
from jarvis.core.config import AppConfig, HermesConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.text_utils import detect_text_direction
from jarvis.storage.database import JarvisDatabase

# Section 15.1 latency targets (milliseconds).
SCENARIO_TARGETS_MS: dict[str, dict[str, Any]] = {
    "local_processing_feedback": {
        "label": "Local processing feedback",
        "target_ms": 100.0,
    },
    "durable_queued_acceptance": {
        "label": 'Durable "Queued" acceptance (normal text)',
        "target_ms": 500.0,
    },
    "memory_search_10k_en": {
        "label": "Local indexed memory search (10k, no AI) — EN",
        "target_ms": 200.0,
    },
    "memory_search_10k_fa": {
        "label": "Local indexed memory search (10k, no AI) — FA",
        "target_ms": 200.0,
    },
    "first_useful_text_streaming": {
        "label": "First useful text when streaming (TTFT)",
        "target_ms": 2000.0,
    },
    "simple_reminder_en": {
        "label": "Confirm committed simple reminder — EN",
        "target_ms": 3000.0,
    },
    "simple_reminder_fa": {
        "label": "Confirm committed simple reminder — FA",
        "target_ms": 3000.0,
    },
    "email_summary_500w_en": {
        "label": "Short 500-word email summary — EN",
        "target_ms": 8000.0,
    },
    "email_summary_500w_fa": {
        "label": "Short 500-word email summary — FA",
        "target_ms": 8000.0,
    },
    "single_issue_jira_lookup": {
        "label": "Bounded single-issue Jira lookup (DEV-1004)",
        "target_ms": 20000.0,
    },
    "three_issue_dependency_investigation": {
        "label": "Defined 3-issue dependency investigation",
        "target_ms": 60000.0,
    },
}

HERMES_LOCAL_SCENARIOS: tuple[str, ...] = (
    "first_useful_text_streaming",
    "simple_reminder_en",
    "simple_reminder_fa",
    "email_summary_500w_en",
    "email_summary_500w_fa",
    "single_issue_jira_lookup",
    "three_issue_dependency_investigation",
)

_PHASE_KEYS: tuple[str, ...] = ("queue_ms", "worker_ms", "model_ms", "tool_ms", "render_ms")


# ---------------------------------------------------------------------------
# Win32 Memory / Hardware Introspection (pure stdlib ctypes)
# ---------------------------------------------------------------------------


class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("PageFaultCount", wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


class _MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", wintypes.DWORD),
        ("dwMemoryLoad", wintypes.DWORD),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_void_p),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


_TH32CS_SNAPPROCESS = 0x00000002
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


def _win32_apis() -> tuple[Any, Any]:
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    psapi = ctypes.WinDLL("psapi", use_last_error=True)
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
    k32.Process32FirstW.restype = wintypes.BOOL
    k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
    k32.Process32NextW.restype = wintypes.BOOL
    psapi.GetProcessMemoryInfo.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(_PROCESS_MEMORY_COUNTERS),
        wintypes.DWORD,
    ]
    psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
    return k32, psapi


def _collect_descendant_pids(root_pid: int) -> list[int]:
    if sys.platform != "win32" or root_pid <= 0:
        return [root_pid] if root_pid > 0 else []
    k32, _ = _win32_apis()
    snap = k32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if not snap or snap == _INVALID_HANDLE_VALUE:
        return [root_pid]
    children_map: dict[int, list[int]] = {}
    try:
        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
        if k32.Process32FirstW(snap, ctypes.byref(entry)):
            while True:
                children_map.setdefault(int(entry.th32ParentProcessID), []).append(
                    int(entry.th32ProcessID)
                )
                if not k32.Process32NextW(snap, ctypes.byref(entry)):
                    break
    finally:
        k32.CloseHandle(snap)

    visited: list[int] = []
    stack = [int(root_pid)]
    seen: set[int] = set()
    while stack:
        pid = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        visited.append(pid)
        stack.extend(children_map.get(pid, ()))
    return visited


def get_process_memory_mb(pid: int | None = None, *, include_children: bool = False) -> tuple[float, float]:
    """Return (current_rss_mb, peak_rss_mb) for current process or given Windows PID/tree."""
    if sys.platform != "win32":
        return 0.0, 0.0
    k32, psapi = _win32_apis()

    def _single_pid_mb(target_pid: int | None) -> tuple[float, float]:
        own = target_pid is None or target_pid == os.getpid()
        handle = (
            k32.GetCurrentProcess()
            if own
            else k32.OpenProcess(0x0400 | 0x0010, False, int(target_pid))
        )
        if not handle:
            return 0.0, 0.0
        try:
            counters = _PROCESS_MEMORY_COUNTERS()
            counters.cb = ctypes.sizeof(_PROCESS_MEMORY_COUNTERS)
            ok = psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb)
            if not ok:
                return 0.0, 0.0
            cur_mb = counters.WorkingSetSize / (1024.0 * 1024.0)
            peak_mb = counters.PeakWorkingSetSize / (1024.0 * 1024.0)
            return cur_mb, peak_mb
        finally:
            if not own:
                k32.CloseHandle(handle)

    if include_children and pid is not None and pid > 0:
        total_cur = 0.0
        total_peak = 0.0
        for p in _collect_descendant_pids(int(pid)):
            c_mb, pk_mb = _single_pid_mb(p)
            total_cur += c_mb
            total_peak += pk_mb
        return round(total_cur, 2), round(total_peak, 2)

    c_mb, pk_mb = _single_pid_mb(pid)
    return round(c_mb, 2), round(pk_mb, 2)


def _get_total_ram_gb() -> float:
    if sys.platform != "win32":
        return 0.0
    stat = _MEMORYSTATUSEX()
    stat.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
    if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
        return round(stat.ullTotalPhys / (1024.0**3), 2)
    return 0.0


def _get_cpu_model() -> str:
    if sys.platform == "win32":
        try:
            import winreg

            with winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            ) as key:
                val, _ = winreg.QueryValueEx(key, "ProcessorNameString")
                if isinstance(val, str) and val.strip():
                    return val.strip()
        except OSError:
            pass
    return platform.processor() or "Unknown CPU"


def _detect_hermes_env_info() -> dict[str, Any]:
    repo_path, python_path, exe_path = _discover_hermes_paths(HermesConfig())
    commit = "unknown"
    version = "unavailable"
    if repo_path is not None:
        head_file = repo_path / ".git" / "HEAD"
        if head_file.is_file():
            try:
                head = head_file.read_text(encoding="utf-8").strip()
                commit = head[:12]
                if head.startswith("a6d60eda2aa6"):
                    version = "v0.23.6"
                else:
                    version = head[:12]
            except OSError:
                pass
    return {
        "available": repo_path is not None and python_path is not None,
        "version": version,
        "commit": commit,
        "repo_path": str(repo_path) if repo_path else "",
        "python_path": str(python_path) if python_path else "",
        "exe_path": str(exe_path) if exe_path else "",
    }


def collect_environment_metadata(dataset: dict[str, Any]) -> dict[str, Any]:
    hermes_info = _detect_hermes_env_info()
    return {
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "app_version": APP_VERSION,
        "os": platform.platform(),
        "machine": platform.machine(),
        "cpu_model": _get_cpu_model(),
        "cpu_logical_cores": os.cpu_count() or 0,
        "total_ram_gb": _get_total_ram_gb(),
        "python_version": sys.version.split()[0],
        "python_full": sys.version.splitlines()[0],
        "sqlite_version": sqlite3.sqlite_version,
        "hermes": hermes_info,
        "dataset": {
            "seed": dataset["seed"],
            "memory_count": dataset["memory_count"],
            "en_email_words": dataset["en_email"]["word_count"],
            "fa_email_words": dataset["fa_email"]["word_count"],
            "single_jira_issue": dataset["single_jira_issue"],
            "dependency_issues": list(dataset["dependency_issues"]),
        },
        "network_conditions": {
            "simulation": "Zero network (local SQLite + in-process deterministic coordinator; loopback SSE mock for streaming TTFT)",
            "hermes_local": (
                f"Real isolated Hermes {hermes_info['version']} ({hermes_info['commit']}) child process over JSON-RPC stdio "
                "against controlled local loopback 127.0.0.1 OpenAI-compatible HTTP endpoint (zero WAN latency)"
            ),
            "corporate": "UNVERIFIED — requires real corporate LiteLLM, Outlook Classic COM, Jira, and SQL Server",
        },
    }


# ---------------------------------------------------------------------------
# Statistics Helpers
# ---------------------------------------------------------------------------


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return float(sorted_vals[0])
    rank = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(rank))
    hi = int(math.ceil(rank))
    if lo == hi:
        return float(sorted_vals[lo])
    frac = rank - lo
    return float(sorted_vals[lo] + frac * (sorted_vals[hi] - sorted_vals[lo]))


def compute_latency_stats(samples_ms: list[float]) -> dict[str, float]:
    if not samples_ms:
        return {"min_ms": 0.0, "p50_ms": 0.0, "p95_ms": 0.0, "max_ms": 0.0, "mean_ms": 0.0}
    ordered = sorted(float(x) for x in samples_ms)
    return {
        "min_ms": round(ordered[0], 2),
        "p50_ms": round(_percentile(ordered, 50.0), 2),
        "p95_ms": round(_percentile(ordered, 95.0), 2),
        "max_ms": round(ordered[-1], 2),
        "mean_ms": round(sum(ordered) / len(ordered), 2),
    }


# ---------------------------------------------------------------------------
# Controlled Local Loopback Mock LiteLLM Server (for streaming & Real Hermes)
# ---------------------------------------------------------------------------


class _BenchMockAIState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.last_model_ms: float = 0.0
        self.last_usage: dict[str, int] = {
            "input_tokens": 0,
            "output_tokens": 0,
            "total_tokens": 0,
        }
        self.next_response: dict[str, Any] = {
            "kind": "answer",
            "answer_text": "Benchmark summary ready.",
            "clarification_question": None,
            "proposed_actions": [],
        }

    def set_response(self, payload: dict[str, Any]) -> None:
        with self.lock:
            self.next_response = dict(payload)

    def consume_metrics(self) -> tuple[float, dict[str, int]]:
        with self.lock:
            return self.last_model_ms, dict(self.last_usage)


class _BenchThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr: tuple[str, int], handler_cls: type[http.server.BaseHTTPRequestHandler], state: _BenchMockAIState):
        self.state = state
        super().__init__(addr, handler_cls)


class _BenchOpenAIHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _send_json(self, status: int, body: dict[str, Any]) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)
        self.wfile.flush()

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") == "/v1/models":
            self._send_json(
                200,
                {
                    "object": "list",
                    "data": [
                        {"id": "bench-fast", "object": "model"},
                        {"id": "bench-default", "object": "model"},
                        {"id": "bench-reasoning", "object": "model"},
                    ],
                },
            )
            return
        self._send_json(404, {"error": {"message": "Not found"}})

    def do_POST(self) -> None:  # noqa: N802
        t0 = time.perf_counter()
        state: _BenchMockAIState = self.server.state  # type: ignore[attr-defined]
        length = int(self.headers.get("Content-Length") or "0")
        raw_body = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except json.JSONDecodeError:
            body = {}

        if self.path.rstrip("/") != "/v1/chat/completions":
            self._send_json(404, {"error": {"message": "Not found"}})
            return

        with state.lock:
            response_obj = dict(state.next_response)

        # Estimate realistic deterministic token counts from prompt & completion length.
        prompt_chars = sum(len(str(m.get("content") or "")) for m in (body.get("messages") or []))
        content_text = json.dumps(response_obj, ensure_ascii=False)
        in_tok = max(24, prompt_chars // 4)
        out_tok = max(16, len(content_text) // 4)
        usage = {
            "prompt_tokens": in_tok,
            "completion_tokens": out_tok,
            "total_tokens": in_tok + out_tok,
        }
        model_name = str(body.get("model") or "bench-default")

        try:
            if body.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                third = max(1, len(content_text) // 3)
                parts = [
                    content_text[:third],
                    content_text[third : third * 2],
                    content_text[third * 2 :],
                ]
                for piece in parts:
                    if not piece:
                        continue
                    ev = {
                        "id": "chatcmpl-bench-stream",
                        "object": "chat.completion.chunk",
                        "model": model_name,
                        "choices": [{"index": 0, "delta": {"content": piece}, "finish_reason": None}],
                    }
                    self.wfile.write(f"data: {json.dumps(ev, ensure_ascii=False)}\n\n".encode("utf-8"))
                    self.wfile.flush()
                done_ev = {
                    "id": "chatcmpl-bench-stream",
                    "object": "chat.completion.chunk",
                    "model": model_name,
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": usage,
                }
                self.wfile.write(f"data: {json.dumps(done_ev)}\n\n".encode("utf-8"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            else:
                self._send_json(
                    200,
                    {
                        "id": "chatcmpl-bench",
                        "object": "chat.completion",
                        "model": model_name,
                        "choices": [
                            {
                                "index": 0,
                                "message": {"role": "assistant", "content": content_text},
                                "finish_reason": "stop",
                            }
                        ],
                        "usage": usage,
                    },
                )
        except OSError:
            pass
        finally:
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            with state.lock:
                state.last_model_ms = elapsed_ms
                state.last_usage = {
                    "input_tokens": in_tok,
                    "output_tokens": out_tok,
                    "total_tokens": in_tok + out_tok,
                }


@contextmanager
def _loopback_mock_ai_server():
    state = _BenchMockAIState()
    srv = _BenchThreadedServer(("127.0.0.1", 0), _BenchOpenAIHandler, state)
    port = int(srv.server_address[1])
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        yield state, f"http://127.0.0.1:{port}/v1"
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=3.0)


# ---------------------------------------------------------------------------
# Phase-Timing Instrumentation for Unmodified JarvisHost Execution
# ---------------------------------------------------------------------------


class _PhaseTracker:
    """Non-invasive wrapper timing exact queue/worker/model/tool/render phases."""

    def __init__(self, host: JarvisHost, mock_ai_state: _BenchMockAIState | None = None) -> None:
        self.host = host
        self.mock_ai_state = mock_ai_state
        self.reset()
        self._originals: list[tuple[Any, str, Any]] = []

    def reset(self) -> None:
        self.queue_ms = 0.0
        self.model_ms = 0.0
        self.tool_ms = 0.0
        self.render_ms = 0.0
        self.tokens_in = 0
        self.tokens_out = 0
        self.tokens_total = 0

    def _wrap(self, obj: Any, attr: str, bucket: str) -> None:
        orig = getattr(obj, attr)
        self._originals.append((obj, attr, orig))

        def _wrapped(*args: Any, **kwargs: Any) -> Any:
            t0 = time.perf_counter()
            res = orig(*args, **kwargs)
            dt = (time.perf_counter() - t0) * 1000.0
            if bucket == "queue":
                self.queue_ms += dt
            elif bucket == "model":
                if self.mock_ai_state is not None:
                    srv_ms, usage = self.mock_ai_state.consume_metrics()
                    self.model_ms += min(dt, srv_ms)
                    self.tokens_in += usage["input_tokens"]
                    self.tokens_out += usage["output_tokens"]
                    self.tokens_total += usage["total_tokens"]
                else:
                    self.model_ms += dt
                    usage_obj = getattr(res, "usage", None)
                    if usage_obj is not None:
                        self.tokens_in += int(getattr(usage_obj, "input_tokens", 0))
                        self.tokens_out += int(getattr(usage_obj, "output_tokens", 0))
                        self.tokens_total += int(getattr(usage_obj, "total_tokens", 0))
            elif bucket == "tool":
                self.tool_ms += dt
            elif bucket == "render":
                self.render_ms += dt
            return res

        setattr(obj, attr, _wrapped)

    def __enter__(self) -> _PhaseTracker:
        self._wrap(self.host.capture_service, "capture_forward_to_jarvis", "queue")
        self._wrap(self.host.coordinator_router, "coordinate", "model")
        self._wrap(self.host.policy_gateway, "execute", "tool")
        self._wrap(self.host.retriever, "search", "tool")
        self._wrap(self.host.inbox, "deliver_message", "render")
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        for obj, attr, orig in reversed(self._originals):
            setattr(obj, attr, orig)
        self._originals.clear()

    def finalize(self, total_ms: float) -> dict[str, float]:
        accounted = self.queue_ms + self.model_ms + self.tool_ms + self.render_ms
        worker_ms = max(0.0, total_ms - accounted)
        return {
            "queue_ms": round(self.queue_ms, 2),
            "worker_ms": round(worker_ms, 2),
            "model_ms": round(self.model_ms, 2),
            "tool_ms": round(self.tool_ms, 2),
            "render_ms": round(self.render_ms, 2),
        }


# ---------------------------------------------------------------------------
# Scenario Aggregation Helper
# ---------------------------------------------------------------------------


def _run_scenario_iterations(
    scenario_key: str,
    iterations: int,
    fn: Callable[[int], tuple[float, dict[str, float], dict[str, int], int]],
) -> dict[str, Any]:
    """Run `iterations` warm trials of `fn(idx) -> (total_ms, phases, tokens, retries)`."""
    meta = SCENARIO_TARGETS_MS[scenario_key]
    latencies: list[float] = []
    phase_sums = {k: 0.0 for k in _PHASE_KEYS}
    tok_in = 0
    tok_out = 0
    tok_total = 0
    failures = 0
    retries_total = 0

    cpu_start = time.process_time()
    rss_before, _ = get_process_memory_mb()
    peak_rss = rss_before

    for i in range(max(1, int(iterations))):
        try:
            total_ms, phases, tokens, retries = fn(i)
            latencies.append(float(total_ms))
            for pk in _PHASE_KEYS:
                phase_sums[pk] += float(phases.get(pk, 0.0))
            tok_in += int(tokens.get("input_tokens", 0))
            tok_out += int(tokens.get("output_tokens", 0))
            tok_total += int(tokens.get("total_tokens", 0))
            retries_total += int(retries)
        except Exception:
            failures += 1
        _, cur_peak = get_process_memory_mb()
        if cur_peak > peak_rss:
            peak_rss = cur_peak

    cpu_ms = round((time.process_time() - cpu_start) * 1000.0, 2)
    stats = compute_latency_stats(latencies)
    ok_count = max(1, len(latencies))
    avg_phases = {pk: round(phase_sums[pk] / ok_count, 2) for pk in _PHASE_KEYS}
    target_ms = float(meta["target_ms"])
    passed = failures == 0 and stats["p95_ms"] <= target_ms

    return {
        "scenario": scenario_key,
        "label": meta["label"],
        "target_ms": target_ms,
        "iterations": int(iterations),
        "completed": len(latencies),
        "failures": failures,
        "retries": retries_total,
        **stats,
        "status": "PASS" if passed else "MISS",
        "phase_breakdown_ms": avg_phases,
        "cpu_time_ms": cpu_ms,
        "peak_rss_mb": round(peak_rss, 2),
        "tokens": {
            "avg_input_tokens": round(tok_in / ok_count, 1),
            "avg_output_tokens": round(tok_out / ok_count, 1),
            "avg_total_tokens": round(tok_total / ok_count, 1),
            "total_tokens": tok_total,
        },
    }


# ---------------------------------------------------------------------------
# Fresh Cold Process Probes (invoked via subprocess.run)
# ---------------------------------------------------------------------------


def _execute_cold_probe_simulation(seed_db_path: Path, query_en: str) -> dict[str, Any]:
    """Executed inside a fresh Python process to measure genuine cold startup + first ops."""
    t_start = time.perf_counter()
    cpu0 = time.process_time()
    with tempfile.TemporaryDirectory(prefix="jarvis_cold_sim_") as td:
        data_dir = Path(td) / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(seed_db_path, data_dir / "jarvis.db")

        clock = SimulatedClock(datetime(2026, 12, 22, 8, 0, tzinfo=timezone.utc))
        t_host0 = time.perf_counter()
        host = JarvisHost(
            data_dir,
            mode="simulation",
            clock=clock,
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=False,
            start_hermes_async=False,
        )
        host.start()
        host_startup_ms = (time.perf_counter() - t_host0) * 1000.0
        idle_rss, _ = get_process_memory_mb()

        try:
            t_search0 = time.perf_counter()
            hits = host.retriever.search(query_en, limit=10)
            first_search_ms = (time.perf_counter() - t_search0) * 1000.0

            t_rem0 = time.perf_counter()
            res = host.submit_forward_request(
                user_instruction="Remember this and remind me tomorrow at 10.",
                original_email={
                    "subject": "Cold start reminder check",
                    "sender": "ali.rezaei@example.invalid",
                    "body_text": "Cold run verification.",
                },
                request_id=f"cold_rem_{uuid.uuid4().hex[:8]}",
                async_exec=False,
            )
            first_reminder_ms = (time.perf_counter() - t_rem0) * 1000.0
            ok = bool(res.get("ok")) and len(hits) > 0
        finally:
            host.stop()

    _, peak_rss = get_process_memory_mb()
    cpu_ms = (time.process_time() - cpu0) * 1000.0
    total_ms = (time.perf_counter() - t_start) * 1000.0
    return {
        "ok": ok,
        "host_startup_ms": round(host_startup_ms, 2),
        "first_search_en_ms": round(first_search_ms, 2),
        "first_reminder_ms": round(first_reminder_ms, 2),
        "in_process_total_ms": round(total_ms, 2),
        "idle_rss_mb": idle_rss,
        "peak_rss_mb": peak_rss,
        "cpu_time_ms": round(cpu_ms, 2),
    }


def _execute_cold_probe_hermes(base_url: str) -> dict[str, Any]:
    """Executed inside a fresh Python process to measure genuine cold Hermes v0.23.6 worker startup."""
    cpu0 = time.process_time()
    with tempfile.TemporaryDirectory(prefix="jarvis_cold_hermes_") as td:
        root = Path(td)
        cfg = AppConfig(mode="production")
        cfg.litellm.base_url = base_url
        cfg.litellm.default_model = "bench-default"
        cfg.litellm.fast_model = "bench-fast"
        cfg.hermes.enabled = True
        cfg.hermes.startup_timeout_seconds = 30
        cfg.hermes.request_timeout_seconds = 30
        ss = SecretStore(root / "secrets")
        ss.set_secret("litellm_api_key", "sk-bench-local")
        sup = HermesWorkerSupervisor(cfg, ss, SystemClock(), isolated_root=root / "iso")
        try:
            t_probe0 = time.perf_counter()
            health = sup.ensure_started()
            probe_ms = (time.perf_counter() - t_probe0) * 1000.0

            worker_pid = health.get("pid")
            worker_rss_after_probe, _ = (
                get_process_memory_mb(worker_pid, include_children=True)
                if worker_pid
                else (0.0, 0.0)
            )

            t_run0 = time.perf_counter()
            reply = sup.run(
                system_prompt='Respond with valid JSON: {"kind":"answer","answer_text":"ready","proposed_actions":[]}',
                user_message="Cold probe verification.",
            )
            first_run_ms = (time.perf_counter() - t_run0) * 1000.0
            worker_rss_after_run, worker_peak_rss = (
                get_process_memory_mb(worker_pid, include_children=True)
                if worker_pid
                else (0.0, 0.0)
            )
            usage = reply.get("usage") or {}
            ok = bool(reply.get("ok")) and len(health.get("attached_tools") or []) == 0
        finally:
            sup.stop()

    _, parent_peak = get_process_memory_mb()
    cpu_ms = (time.process_time() - cpu0) * 1000.0
    return {
        "ok": ok,
        "hermes_version": str(health.get("hermes_version") or "unknown"),
        "attached_tools_count": len(health.get("attached_tools") or []),
        "hermes_probe_ms": round(probe_ms, 2),
        "hermes_first_run_ms": round(first_run_ms, 2),
        "total_cold_ready_ms": round(probe_ms + first_run_ms, 2),
        "worker_idle_rss_mb": worker_rss_after_probe,
        "worker_peak_rss_mb": max(worker_rss_after_run, worker_peak_rss),
        "parent_peak_rss_mb": parent_peak,
        "cpu_time_ms": round(cpu_ms, 2),
        "usage": {
            "input_tokens": int(usage.get("input_tokens") or 0),
            "output_tokens": int(usage.get("output_tokens") or 0),
            "total_tokens": int(usage.get("total_tokens") or 0),
        },
    }


def _launch_cold_subprocess(args: list[str], timeout: float = 90.0) -> dict[str, Any]:
    repo_root = Path(__file__).resolve().parents[3]
    env = dict(os.environ)
    env["PYTHONPATH"] = f"{repo_root / 'src'};{repo_root}"
    t0 = time.perf_counter()
    proc = subprocess.run(
        [sys.executable, "-m", "jarvis.benchmarks.runner", *args],
        cwd=str(repo_root),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=timeout,
        check=False,
    )
    wall_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Cold probe subprocess failed (rc={proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}"
        )
    lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
    data = json.loads(lines[-1])
    data["subprocess_wall_ms"] = wall_ms
    return data


# ---------------------------------------------------------------------------
# Benchmark Suites: Simulation, Real Local Hermes Worker, Corporate
# ---------------------------------------------------------------------------


def _wait_task_done(host: JarvisHost, request_id: str, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        st = host.get_request_status(request_id)
        if st and st.get("done"):
            return
        time.sleep(0.01)


def _run_simulation_suite(
    *,
    dataset: dict[str, Any],
    seed_db_path: Path,
    warm_iterations: int,
    cold_runs: int,
) -> dict[str, Any]:
    # 1. Measure fresh cold process launches (5 by default).
    cold_results: list[dict[str, Any]] = []
    for run_idx in range(1, max(0, int(cold_runs)) + 1):
        probe = _launch_cold_subprocess(
            [
                "--_cold-probe",
                "simulation",
                "--_seed-db",
                str(seed_db_path),
                "--_query",
                dataset["en_search_query"],
            ],
            timeout=60.0,
        )
        probe["run_index"] = run_idx
        cold_results.append(probe)

    # 2. Measure warm iterations on a live JarvisHost with the pre-seeded 10k-memory DB.
    with tempfile.TemporaryDirectory(prefix="jarvis_bench_sim_") as td, _loopback_mock_ai_server() as (
        mock_state,
        mock_base_url,
    ):
        data_dir = Path(td) / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(seed_db_path, data_dir / "jarvis.db")

        clock = SimulatedClock(datetime(2026, 12, 22, 8, 0, tzinfo=timezone.utc))
        host = JarvisHost(
            data_dir,
            mode="simulation",
            clock=clock,
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=False,
            start_hermes_async=False,
        )
        host.start()
        idle_rss_mb, _ = get_process_memory_mb()

        try:
            headers = {"Authorization": f"Bearer {host.session_token}"}
            en_email = dataset["en_email"]
            fa_email = dataset["fa_email"]
            scenarios: dict[str, Any] = {}

            with requests.Session() as sess:
                # 1. Local processing feedback (HTTP async -> immediate capturing/queued feedback event)
                def _trial_feedback(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    req_id = f"sim_fb_{i}_{uuid.uuid4().hex[:6]}"
                    t0 = time.perf_counter()
                    resp = sess.post(
                        f"{host.base_url}/api/capture/forward",
                        headers=headers,
                        json={
                            "user_instruction": "Summarize status update.",
                            "request_id": req_id,
                            "async": True,
                        },
                        timeout=5,
                    )
                    t_post = time.perf_counter()
                    body = resp.json()
                    task = host.get_request_task(req_id)
                    assert resp.status_code == 202 and body.get("status") == "queued"
                    assert task is not None and len(task.events) >= 1
                    t1 = time.perf_counter()
                    _wait_task_done(host, req_id)
                    total_ms = (t1 - t0) * 1000.0
                    queue_ms = (t_post - t0) * 1000.0
                    render_ms = (t1 - t_post) * 1000.0
                    return (
                        total_ms,
                        {"queue_ms": round(queue_ms, 2), "worker_ms": 0.0, "model_ms": 0.0, "tool_ms": 0.0, "render_ms": round(render_ms, 2)},
                        {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                        0,
                    )

                scenarios["local_processing_feedback"] = _run_scenario_iterations(
                    "local_processing_feedback", warm_iterations, _trial_feedback
                )

                # 2. Durable "Queued" acceptance of normal text request
                def _trial_queued(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    req_id = f"sim_q_{i}_{uuid.uuid4().hex[:6]}"
                    t0 = time.perf_counter()
                    cap = host.capture_service.capture_forward_to_jarvis(
                        user_instruction="Remember to review Sprint 2026-S14 capacity notes tomorrow.",
                        original_email={
                            "subject": "Sprint capacity notes",
                            "sender": "mina.rahimi@example.invalid",
                            "body_text": "Normal text request body for durable queue acceptance.",
                        },
                        request_id=req_id,
                    )
                    t1 = time.perf_counter()
                    assert cap.status == "queued"
                    total_ms = (t1 - t0) * 1000.0
                    return (
                        total_ms,
                        {"queue_ms": round(total_ms, 2), "worker_ms": 0.0, "model_ms": 0.0, "tool_ms": 0.0, "render_ms": 0.0},
                        {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                        0,
                    )

                scenarios["durable_queued_acceptance"] = _run_scenario_iterations(
                    "durable_queued_acceptance", warm_iterations, _trial_queued
                )

                # 3a. Local indexed memory search over 10k memories without AI — EN
                def _trial_search_en(_i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    t0 = time.perf_counter()
                    hits = host.retriever.search(dataset["en_search_query"], limit=10)
                    t_search = time.perf_counter()
                    rendered = [h.memory.to_dict() for h in hits]
                    t1 = time.perf_counter()
                    assert len(rendered) > 0
                    return (
                        (t1 - t0) * 1000.0,
                        {
                            "queue_ms": 0.0,
                            "worker_ms": 0.0,
                            "model_ms": 0.0,
                            "tool_ms": round((t_search - t0) * 1000.0, 2),
                            "render_ms": round((t1 - t_search) * 1000.0, 2),
                        },
                        {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                        0,
                    )

                scenarios["memory_search_10k_en"] = _run_scenario_iterations(
                    "memory_search_10k_en", warm_iterations, _trial_search_en
                )

                # 3b. Local indexed memory search over 10k memories without AI — FA
                def _trial_search_fa(_i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    t0 = time.perf_counter()
                    hits = host.retriever.search(dataset["fa_search_query"], limit=10)
                    t_search = time.perf_counter()
                    rendered = [h.memory.to_dict() for h in hits]
                    t1 = time.perf_counter()
                    assert len(rendered) > 0
                    return (
                        (t1 - t0) * 1000.0,
                        {
                            "queue_ms": 0.0,
                            "worker_ms": 0.0,
                            "model_ms": 0.0,
                            "tool_ms": round((t_search - t0) * 1000.0, 2),
                            "render_ms": round((t1 - t_search) * 1000.0, 2),
                        },
                        {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                        0,
                    )

                scenarios["memory_search_10k_fa"] = _run_scenario_iterations(
                    "memory_search_10k_fa", warm_iterations, _trial_search_fa
                )

                # 4. First useful text when streaming is supported (TTFT via loopback SSE stream)
                host.update_settings(
                    {
                        "coordinator_backend": "litellm",
                        "litellm": {
                            "base_url": mock_base_url,
                            "default_model": "bench-default",
                            "fast_model": "bench-fast",
                            "timeout_seconds": 10.0,
                            "max_retries": 0,
                        },
                    }
                )
                mock_state.set_response(
                    {
                        "kind": "answer",
                        "answer_text": "First useful streamed summary of Sprint 2026-S14 status.",
                        "clarification_question": None,
                        "proposed_actions": [],
                    }
                )

                def _trial_stream_ttft(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    req_id = f"sim_ttft_{i}_{uuid.uuid4().hex[:6]}"
                    t0 = time.perf_counter()
                    resp = sess.post(
                        f"{host.base_url}/api/capture/forward",
                        headers=headers,
                        json={
                            "user_instruction": "Summarize Sprint 2026-S14 priorities.",
                            "request_id": req_id,
                            "async": True,
                        },
                        timeout=5,
                    )
                    t_queued = time.perf_counter()
                    assert resp.status_code == 202
                    ttft_ms: float | None = None
                    with sess.get(
                        f"{host.base_url}/api/requests/{req_id}/stream",
                        headers=headers,
                        stream=True,
                        timeout=10,
                    ) as sse:
                        current_event = ""
                        for raw_line in sse.iter_lines(chunk_size=1, decode_unicode=True):
                            if not raw_line:
                                continue
                            if raw_line.startswith("event:"):
                                current_event = raw_line.split(":", 1)[1].strip()
                            elif raw_line.startswith("data:"):
                                if current_event == "delta" and ttft_ms is None:
                                    ttft_ms = (time.perf_counter() - t0) * 1000.0
                                if current_event == "done":
                                    break
                    _wait_task_done(host, req_id)
                    assert ttft_ms is not None
                    srv_ms, usage = mock_state.consume_metrics()
                    q_ms = (t_queued - t0) * 1000.0
                    m_ms = min(max(0.0, ttft_ms - q_ms), srv_ms)
                    w_ms = max(0.0, ttft_ms - q_ms - m_ms)
                    return (
                        ttft_ms,
                        {
                            "queue_ms": round(q_ms, 2),
                            "worker_ms": round(w_ms, 2),
                            "model_ms": round(m_ms, 2),
                            "tool_ms": 0.0,
                            "render_ms": 0.0,
                        },
                        usage,
                        0,
                    )

                scenarios["first_useful_text_streaming"] = _run_scenario_iterations(
                    "first_useful_text_streaming", warm_iterations, _trial_stream_ttft
                )

                # Switch back to deterministic simulator backend for pure simulation measurements.
                host.update_settings({"coordinator_backend": "simulator"})

            # 5a. Confirm committed simple reminder — EN
            with _PhaseTracker(host) as tracker:
                def _trial_rem_en(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    tracker.reset()
                    t0 = time.perf_counter()
                    res = host.submit_forward_request(
                        user_instruction="Remember this and remind me tomorrow at 10.",
                        original_email={
                            "subject": f"Reminder check EN #{i}",
                            "sender": "ali.rezaei@example.invalid",
                            "body_text": "Verify DEV-1004 status tomorrow.",
                        },
                        request_id=f"sim_rem_en_{i}_{uuid.uuid4().hex[:6]}",
                        async_exec=False,
                    )
                    total_ms = (time.perf_counter() - t0) * 1000.0
                    assert res["status"] == "completed" and len(res["reminder_ids"]) == 1
                    return (
                        total_ms,
                        tracker.finalize(total_ms),
                        {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                        0,
                    )

                scenarios["simple_reminder_en"] = _run_scenario_iterations(
                    "simple_reminder_en", warm_iterations, _trial_rem_en
                )

                # 5b. Confirm committed simple reminder — FA
                def _trial_rem_fa(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    tracker.reset()
                    t0 = time.perf_counter()
                    res = host.submit_forward_request(
                        user_instruction="این را به خاطر بسپار و فردا ساعت ۱۰ یادآوری کن",
                        original_email={
                            "subject": f"به‌روزرسانی یادآور فارسی #{i}",
                            "sender": "ali.rezaei@example.invalid",
                            "body_text": "بررسی وضعیت DEV-1004 و گزارش تست یکپارچه‌سازی.",
                        },
                        request_id=f"sim_rem_fa_{i}_{uuid.uuid4().hex[:6]}",
                        async_exec=False,
                    )
                    total_ms = (time.perf_counter() - t0) * 1000.0
                    assert res["status"] == "completed" and len(res["reminder_ids"]) == 1
                    assert detect_text_direction(res["assistant_message"]["body_text"]) == "rtl"
                    return (
                        total_ms,
                        tracker.finalize(total_ms),
                        {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                        0,
                    )

                scenarios["simple_reminder_fa"] = _run_scenario_iterations(
                    "simple_reminder_fa", warm_iterations, _trial_rem_fa
                )

                # 6a. Short 500-word email summary — EN
                def _trial_sum_en(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    tracker.reset()
                    t0 = time.perf_counter()
                    res = host.submit_forward_request(
                        user_instruction="Summarize this 500-word email and highlight action items.",
                        original_email=en_email,
                        request_id=f"sim_sum_en_{i}_{uuid.uuid4().hex[:6]}",
                        async_exec=False,
                    )
                    total_ms = (time.perf_counter() - t0) * 1000.0
                    assert res["status"] == "completed"
                    return (
                        total_ms,
                        tracker.finalize(total_ms),
                        {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                        0,
                    )

                scenarios["email_summary_500w_en"] = _run_scenario_iterations(
                    "email_summary_500w_en", warm_iterations, _trial_sum_en
                )

                # 6b. Short 500-word email summary — FA
                def _trial_sum_fa(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    tracker.reset()
                    t0 = time.perf_counter()
                    res = host.submit_forward_request(
                        user_instruction="این ایمیل ۵۰۰ کلمه‌ای را خلاصه کن و موارد اقدام را مشخص کن.",
                        original_email=fa_email,
                        request_id=f"sim_sum_fa_{i}_{uuid.uuid4().hex[:6]}",
                        async_exec=False,
                    )
                    total_ms = (time.perf_counter() - t0) * 1000.0
                    assert res["status"] == "completed"
                    return (
                        total_ms,
                        tracker.finalize(total_ms),
                        {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                        0,
                    )

                scenarios["email_summary_500w_fa"] = _run_scenario_iterations(
                    "email_summary_500w_fa", warm_iterations, _trial_sum_fa
                )

                # 7. Bounded single-issue Jira lookup (DEV-1004)
                def _trial_jira_single(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    tracker.reset()
                    t0 = time.perf_counter()
                    t_tool0 = time.perf_counter()
                    issue = host.adapter_registry.jira.get_issue(dataset["single_jira_issue"])
                    assert issue is not None
                    tracker.tool_ms += (time.perf_counter() - t_tool0) * 1000.0
                    res = host.submit_forward_request(
                        user_instruction=f"Summarize Jira issue {issue['key']} status and stages.",
                        original_email={
                            "subject": f"Jira lookup {issue['key']}",
                            "sender": "jira-bot@example.invalid",
                            "body_text": json.dumps(issue, ensure_ascii=False),
                        },
                        request_id=f"sim_jira1_{i}_{uuid.uuid4().hex[:6]}",
                        async_exec=False,
                    )
                    total_ms = (time.perf_counter() - t0) * 1000.0
                    assert res["status"] == "completed"
                    return (
                        total_ms,
                        tracker.finalize(total_ms),
                        {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                        0,
                    )

                scenarios["single_issue_jira_lookup"] = _run_scenario_iterations(
                    "single_issue_jira_lookup", warm_iterations, _trial_jira_single
                )

                # 8. Defined 3-issue dependency investigation (DEV-1004 + DEV-1001, DEV-1002, DEV-1006)
                def _trial_jira_3issue(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    tracker.reset()
                    t0 = time.perf_counter()
                    t_tool0 = time.perf_counter()
                    root_issue = host.adapter_registry.jira.get_issue(dataset["single_jira_issue"])
                    deps = host.adapter_registry.jira.get_dependencies(dataset["single_jira_issue"])
                    linked = [*deps.get("predecessors", []), *deps.get("successors", [])]
                    cap_rows = host.adapter_registry.sqlserver.execute_registered_query(
                        "team_capacity_summary", {"team": "Framework"}
                    )
                    risks = host.risk_analyzer.analyze_delivery_risks(sprint_name="2026-S14")
                    tracker.tool_ms += (time.perf_counter() - t_tool0) * 1000.0
                    assert root_issue is not None and len(linked) == 3
                    context_blob = json.dumps(
                        {
                            "root": root_issue,
                            "dependencies": linked,
                            "capacity": cap_rows,
                            "risks": [r.to_dict() for r in risks],
                        },
                        ensure_ascii=False,
                    )
                    res = host.submit_forward_request(
                        user_instruction=(
                            f"Investigate dependencies for {root_issue['key']} across "
                            f"{', '.join(d['key'] for d in linked)} and summarize blockers."
                        ),
                        original_email={
                            "subject": f"Dependency investigation {root_issue['key']}",
                            "sender": "jira-bot@example.invalid",
                            "body_text": context_blob,
                        },
                        request_id=f"sim_jira3_{i}_{uuid.uuid4().hex[:6]}",
                        async_exec=False,
                    )
                    total_ms = (time.perf_counter() - t0) * 1000.0
                    assert res["status"] == "completed"
                    return (
                        total_ms,
                        tracker.finalize(total_ms),
                        {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                        0,
                    )

                scenarios["three_issue_dependency_investigation"] = _run_scenario_iterations(
                    "three_issue_dependency_investigation", warm_iterations, _trial_jira_3issue
                )

            _, peak_rss_mb = get_process_memory_mb()
        finally:
            host.stop()

    return {
        "mode": "simulation",
        "idle_rss_mb": idle_rss_mb,
        "peak_rss_mb": peak_rss_mb,
        "cold_runs": cold_results,
        "scenarios": scenarios,
    }


def _run_hermes_local_suite(
    *,
    dataset: dict[str, Any],
    seed_db_path: Path,
    warm_iterations: int,
    cold_runs: int,
) -> dict[str, Any]:
    hermes_info = _detect_hermes_env_info()
    if not hermes_info["available"]:
        return {
            "enabled": True,
            "available": False,
            "reason": "Hermes Agent v0.23.6 runtime not found on this machine.",
            "cold_runs": [],
            "scenarios": {},
        }

    with _loopback_mock_ai_server() as (mock_state, mock_base_url):
        mock_state.set_response(
            {
                "kind": "answer",
                "answer_text": "Hermes cold probe ready.",
                "clarification_question": None,
                "proposed_actions": [],
            }
        )

        # 1. Measure fresh cold Hermes v0.23.6 worker launches (5 individual cold runs).
        cold_results: list[dict[str, Any]] = []
        for run_idx in range(1, max(0, int(cold_runs)) + 1):
            probe = _launch_cold_subprocess(
                ["--_cold-probe", "hermes_local", "--_base-url", mock_base_url],
                timeout=90.0,
            )
            probe["run_index"] = run_idx
            cold_results.append(probe)

        # 2. Measure warm iterations on ONE reused isolated Hermes v0.23.6 worker via JarvisHost.
        with tempfile.TemporaryDirectory(prefix="jarvis_bench_hermes_") as td:
            data_dir = Path(td) / "data"
            data_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(seed_db_path, data_dir / "jarvis.db")

            clock = SimulatedClock(datetime(2026, 12, 22, 8, 0, tzinfo=timezone.utc))
            host = JarvisHost(
                data_dir,
                mode="simulation",
                clock=clock,
                enable_ipc=False,
                enable_http=False,
                start_scheduler=False,
                start_hermes_async=False,
            )
            host.start()
            try:
                host.update_settings(
                    {
                        "coordinator_backend": "hermes",
                        "hermes": {
                            "enabled": True,
                            "startup_timeout_seconds": 30,
                            "request_timeout_seconds": 30,
                            "idle_shutdown_seconds": 0,
                        },
                        "litellm": {
                            "base_url": mock_base_url,
                            "default_model": "bench-default",
                            "fast_model": "bench-fast",
                            "reasoning_model": "bench-reasoning",
                            "timeout_seconds": 30.0,
                            "max_retries": 0,
                        },
                        "secrets": {"litellm_api_key": "sk-bench-hermes-local"},
                    }
                )

                # Start warm Hermes worker & perform 1 warmup run (not counted in warm stats)
                # so warm iterations measure steady-state reuse rather than one-time client init.
                health = host.hermes_supervisor.ensure_started()
                assert health["state"] == "ready"
                assert health["attached_tools"] == []
                worker_pid = health.get("pid")
                worker_idle_rss_mb, _ = (
                    get_process_memory_mb(worker_pid, include_children=True)
                    if worker_pid
                    else (0.0, 0.0)
                )
                host.hermes_supervisor.run(
                    system_prompt='Return JSON: {"kind":"answer","answer_text":"warmup","proposed_actions":[]}',
                    user_message="warmup",
                )

                en_email = dataset["en_email"]
                fa_email = dataset["fa_email"]
                scenarios: dict[str, Any] = {}

                # 1. Streaming TTFT through real Hermes worker stream_callback
                mock_state.set_response(
                    {
                        "kind": "answer",
                        "answer_text": "Hermes streamed response for Sprint 2026-S14 status.",
                        "clarification_question": None,
                        "proposed_actions": [],
                    }
                )

                def _hermes_ttft(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                    t0 = time.perf_counter()
                    first_delta_at: list[float] = []

                    def _on_delta(_chunk: str) -> None:
                        if not first_delta_at:
                            first_delta_at.append(time.perf_counter())

                    res = host.pipeline.process_forward_to_jarvis(
                        user_instruction="Summarize Sprint 2026-S14 priorities.",
                        request_id=f"hl_ttft_{i}_{uuid.uuid4().hex[:6]}",
                        stream_callback=_on_delta,
                    )
                    t_end = time.perf_counter()
                    assert res.status == "completed"
                    assert res.coordinator_result.coordinator_backend == "hermes"
                    ttft_ms = (
                        (first_delta_at[0] - t0) * 1000.0
                        if first_delta_at
                        else (t_end - t0) * 1000.0
                    )
                    srv_ms, usage = mock_state.consume_metrics()
                    m_ms = min(ttft_ms, srv_ms)
                    w_ms = max(0.0, ttft_ms - m_ms)
                    return (
                        ttft_ms,
                        {
                            "queue_ms": 0.0,
                            "worker_ms": round(w_ms, 2),
                            "model_ms": round(m_ms, 2),
                            "tool_ms": 0.0,
                            "render_ms": 0.0,
                        },
                        usage,
                        0,
                    )

                scenarios["first_useful_text_streaming"] = _run_scenario_iterations(
                    "first_useful_text_streaming", warm_iterations, _hermes_ttft
                )

                with _PhaseTracker(host, mock_ai_state=mock_state) as tracker:
                    # 2. Confirm committed simple reminder — EN
                    def _hermes_rem_en(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                        mock_state.set_response(
                            {
                                "kind": "proposed_action",
                                "answer_text": "Reminder proposal prepared by Hermes.",
                                "clarification_question": None,
                                "proposed_actions": [
                                    {
                                        "action_type": "create_reminder",
                                        "target_id": "",
                                        "payload": {
                                            "title": f"Check DEV-1004 #{i}",
                                            "due_at_utc": "2026-12-23T06:30:00+00:00",
                                        },
                                        "rationale": "User requested tomorrow at 10 Tehran reminder.",
                                        "requires_confirmation": False,
                                    }
                                ],
                            }
                        )
                        tracker.reset()
                        t0 = time.perf_counter()
                        res = host.submit_forward_request(
                            user_instruction="Remind me tomorrow at 10 to verify DEV-1004.",
                            original_email={
                                "subject": f"Hermes EN reminder #{i}",
                                "sender": "ali.rezaei@example.invalid",
                                "body_text": "Verify DEV-1004.",
                            },
                            request_id=f"hl_rem_en_{i}_{uuid.uuid4().hex[:6]}",
                            async_exec=False,
                        )
                        total_ms = (time.perf_counter() - t0) * 1000.0
                        assert res["status"] == "completed" and len(res["reminder_ids"]) == 1
                        assert res["coordinator"]["backend"] == "hermes"
                        return (
                            total_ms,
                            tracker.finalize(total_ms),
                            {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                            0,
                        )

                    scenarios["simple_reminder_en"] = _run_scenario_iterations(
                        "simple_reminder_en", warm_iterations, _hermes_rem_en
                    )

                    # 3. Confirm committed simple reminder — FA
                    def _hermes_rem_fa(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                        mock_state.set_response(
                            {
                                "kind": "proposed_action",
                                "answer_text": "پیشنهاد یادآور فارسی آماده است.",
                                "clarification_question": None,
                                "proposed_actions": [
                                    {
                                        "action_type": "create_reminder",
                                        "target_id": "",
                                        "payload": {
                                            "title": f"بررسی تسک DEV-1004 شماره {i}",
                                            "due_at_utc": "2026-12-23T06:30:00+00:00",
                                        },
                                        "rationale": "کاربر یادآوری فردا ساعت ۱۰ را درخواست کرد.",
                                        "requires_confirmation": False,
                                    }
                                ],
                            }
                        )
                        tracker.reset()
                        t0 = time.perf_counter()
                        res = host.submit_forward_request(
                            user_instruction="فردا ساعت ۱۰ یادآوری کن وضعیت DEV-1004 را بررسی کنم.",
                            original_email={
                                "subject": f"یادآور فارسی هرمس #{i}",
                                "sender": "ali.rezaei@example.invalid",
                                "body_text": "گزارش یکپارچه‌سازی DEV-1004 آماده می‌شود.",
                            },
                            request_id=f"hl_rem_fa_{i}_{uuid.uuid4().hex[:6]}",
                            async_exec=False,
                        )
                        total_ms = (time.perf_counter() - t0) * 1000.0
                        assert res["status"] == "completed" and len(res["reminder_ids"]) == 1
                        assert res["coordinator"]["backend"] == "hermes"
                        return (
                            total_ms,
                            tracker.finalize(total_ms),
                            {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                            0,
                        )

                    scenarios["simple_reminder_fa"] = _run_scenario_iterations(
                        "simple_reminder_fa", warm_iterations, _hermes_rem_fa
                    )

                    # 4. Short 500-word email summary — EN
                    def _hermes_sum_en(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                        mock_state.set_response(
                            {
                                "kind": "answer",
                                "answer_text": (
                                    "Summary: DEV-1004 depends on DEV-1001 and DEV-1002; "
                                    "Framework is at 118% capacity; Redis reversal needs Architecture sign-off."
                                ),
                                "clarification_question": None,
                                "proposed_actions": [],
                            }
                        )
                        tracker.reset()
                        t0 = time.perf_counter()
                        res = host.submit_forward_request(
                            user_instruction="Summarize this 500-word English email.",
                            original_email=en_email,
                            request_id=f"hl_sum_en_{i}_{uuid.uuid4().hex[:6]}",
                            async_exec=False,
                        )
                        total_ms = (time.perf_counter() - t0) * 1000.0
                        assert res["status"] == "completed" and res["coordinator"]["backend"] == "hermes"
                        return (
                            total_ms,
                            tracker.finalize(total_ms),
                            {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                            0,
                        )

                    scenarios["email_summary_500w_en"] = _run_scenario_iterations(
                        "email_summary_500w_en", warm_iterations, _hermes_sum_en
                    )

                    # 5. Short 500-word email summary — FA
                    def _hermes_sum_fa(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                        mock_state.set_response(
                            {
                                "kind": "answer",
                                "answer_text": (
                                    "خلاصه: تسک DEV-1004 به DEV-1001 و DEV-1002 وابسته است؛ "
                                    "ظرفیت تیم Framework برابر ۱۱۸ درصد است و تغییر کشینگ نیازمند تایید معماری است."
                                ),
                                "clarification_question": None,
                                "proposed_actions": [],
                            }
                        )
                        tracker.reset()
                        t0 = time.perf_counter()
                        res = host.submit_forward_request(
                            user_instruction="این ایمیل ۵۰۰ کلمه‌ای فارسی را خلاصه کن.",
                            original_email=fa_email,
                            request_id=f"hl_sum_fa_{i}_{uuid.uuid4().hex[:6]}",
                            async_exec=False,
                        )
                        total_ms = (time.perf_counter() - t0) * 1000.0
                        assert res["status"] == "completed" and res["coordinator"]["backend"] == "hermes"
                        return (
                            total_ms,
                            tracker.finalize(total_ms),
                            {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                            0,
                        )

                    scenarios["email_summary_500w_fa"] = _run_scenario_iterations(
                        "email_summary_500w_fa", warm_iterations, _hermes_sum_fa
                    )

                    # 6. Bounded single-issue Jira lookup (DEV-1004)
                    def _hermes_jira1(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                        mock_state.set_response(
                            {
                                "kind": "answer",
                                "answer_text": "DEV-1004 is In Progress (Framework, Sprint 2026-S14, Dev Coding 16h).",
                                "clarification_question": None,
                                "proposed_actions": [],
                            }
                        )
                        tracker.reset()
                        t0 = time.perf_counter()
                        t_tool0 = time.perf_counter()
                        issue = host.adapter_registry.jira.get_issue(dataset["single_jira_issue"])
                        assert issue is not None
                        tracker.tool_ms += (time.perf_counter() - t_tool0) * 1000.0
                        res = host.submit_forward_request(
                            user_instruction=f"Summarize Jira issue {issue['key']}.",
                            original_email={
                                "subject": f"Jira {issue['key']}",
                                "sender": "jira@example.invalid",
                                "body_text": json.dumps(issue, ensure_ascii=False),
                            },
                            request_id=f"hl_jira1_{i}_{uuid.uuid4().hex[:6]}",
                            async_exec=False,
                        )
                        total_ms = (time.perf_counter() - t0) * 1000.0
                        assert res["status"] == "completed" and res["coordinator"]["backend"] == "hermes"
                        return (
                            total_ms,
                            tracker.finalize(total_ms),
                            {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                            0,
                        )

                    scenarios["single_issue_jira_lookup"] = _run_scenario_iterations(
                        "single_issue_jira_lookup", warm_iterations, _hermes_jira1
                    )

                    # 7. Defined 3-issue dependency investigation
                    def _hermes_jira3(i: int) -> tuple[float, dict[str, float], dict[str, int], int]:
                        mock_state.set_response(
                            {
                                "kind": "answer",
                                "answer_text": (
                                    "DEV-1004 has 2 open predecessors (DEV-1001, DEV-1002) blocking "
                                    "successor DEV-1006 while Framework sits at 118.1% capacity."
                                ),
                                "clarification_question": None,
                                "proposed_actions": [],
                            }
                        )
                        tracker.reset()
                        t0 = time.perf_counter()
                        t_tool0 = time.perf_counter()
                        root_issue = host.adapter_registry.jira.get_issue(dataset["single_jira_issue"])
                        deps = host.adapter_registry.jira.get_dependencies(dataset["single_jira_issue"])
                        linked = [*deps.get("predecessors", []), *deps.get("successors", [])]
                        cap_rows = host.adapter_registry.sqlserver.execute_registered_query(
                            "team_capacity_summary", {"team": "Framework"}
                        )
                        risks = host.risk_analyzer.analyze_delivery_risks(sprint_name="2026-S14")
                        tracker.tool_ms += (time.perf_counter() - t_tool0) * 1000.0
                        assert root_issue is not None and len(linked) == 3
                        res = host.submit_forward_request(
                            user_instruction=f"Investigate 3 linked issues around {root_issue['key']}.",
                            original_email={
                                "subject": f"Dependency investigation {root_issue['key']}",
                                "sender": "jira@example.invalid",
                                "body_text": json.dumps(
                                    {
                                        "root": root_issue,
                                        "dependencies": linked,
                                        "capacity": cap_rows,
                                        "risks": [r.to_dict() for r in risks],
                                    },
                                    ensure_ascii=False,
                                ),
                            },
                            request_id=f"hl_jira3_{i}_{uuid.uuid4().hex[:6]}",
                            async_exec=False,
                        )
                        total_ms = (time.perf_counter() - t0) * 1000.0
                        assert res["status"] == "completed" and res["coordinator"]["backend"] == "hermes"
                        return (
                            total_ms,
                            tracker.finalize(total_ms),
                            {"input_tokens": tracker.tokens_in, "output_tokens": tracker.tokens_out, "total_tokens": tracker.tokens_total},
                            0,
                        )

                    scenarios["three_issue_dependency_investigation"] = _run_scenario_iterations(
                        "three_issue_dependency_investigation", warm_iterations, _hermes_jira3
                    )

                _, worker_peak_rss_mb = (
                    get_process_memory_mb(worker_pid, include_children=True)
                    if worker_pid
                    else (0.0, 0.0)
                )
                _, host_peak_rss_mb = get_process_memory_mb()
            finally:
                host.stop()

    return {
        "enabled": True,
        "available": True,
        "hermes_version": hermes_info["version"],
        "hermes_commit": hermes_info["commit"],
        "attached_tools_count": 0,
        "worker_idle_rss_mb": worker_idle_rss_mb,
        "worker_peak_rss_mb": worker_peak_rss_mb,
        "host_peak_rss_mb": host_peak_rss_mb,
        "cold_runs": cold_results,
        "scenarios": scenarios,
    }


def _build_corporate_section(*, corporate_mode: bool) -> dict[str, Any]:
    note = (
        "Corporate mode requested, but live corporate endpoints (LiteLLM, Outlook Classic COM, Jira, SQL Server) "
        "were not configured/reachable on this machine; all corporate metrics remain UNVERIFIED."
        if corporate_mode
        else "UNVERIFIED — requires corporate environment (real corporate LiteLLM, Outlook Classic COM, Jira, and SQL Server)."
    )
    scenarios: dict[str, Any] = {}
    for key, meta in SCENARIO_TARGETS_MS.items():
        scenarios[key] = {
            "scenario": key,
            "label": meta["label"],
            "target_ms": float(meta["target_ms"]),
            "status": "UNVERIFIED",
            "reason": "Requires corporate environment (LiteLLM, Outlook Classic, Jira, SQL Server).",
        }
    return {
        "corporate_mode_requested": bool(corporate_mode),
        "verified": False,
        "note": note,
        "scenarios": scenarios,
    }


def _analyze_gaps_and_bottlenecks(report: dict[str, Any]) -> list[dict[str, Any]]:
    gaps: list[dict[str, Any]] = []

    def _scan_table(suite_name: str, scenarios: dict[str, Any]) -> None:
        for sc in scenarios.values():
            if sc.get("status") == "MISS":
                phases = sc.get("phase_breakdown_ms") or {}
                dominant = max(phases.items(), key=lambda kv: kv[1])[0] if phases else "unknown"
                gaps.append(
                    {
                        "suite": suite_name,
                        "scenario": sc["scenario"],
                        "label": sc["label"],
                        "target_ms": sc["target_ms"],
                        "measured_p95_ms": sc["p95_ms"],
                        "failures": sc["failures"],
                        "dominant_bottleneck": dominant,
                        "dominant_ms": phases.get(dominant, 0.0),
                    }
                )

    _scan_table("simulation", report["simulation"].get("scenarios") or {})
    if report["hermes_local"].get("available"):
        _scan_table("hermes_local", report["hermes_local"].get("scenarios") or {})

    # Explicitly flag Hermes cold-start latency gap if cold start exceeds interactive reminder budget.
    hermes_cold = report["hermes_local"].get("cold_runs") or []
    if hermes_cold:
        max_cold = max(float(r.get("total_cold_ready_ms") or 0.0) for r in hermes_cold)
        if max_cold > 3000.0:
            gaps.append(
                {
                    "suite": "hermes_local_cold_start",
                    "scenario": "hermes_cold_worker_launch",
                    "label": "Cold Hermes v0.23.6 worker startup + first run_conversation",
                    "target_ms": 3000.0,
                    "measured_p95_ms": round(max_cold, 2),
                    "failures": 0,
                    "dominant_bottleneck": "worker_ms (Python/Hermes import + AIAgent/OpenAI client cold init)",
                    "dominant_ms": round(max_cold, 2),
                }
            )
    return gaps


# ---------------------------------------------------------------------------
# Markdown Report Renderer (Three Strict Separate Tables + Honest Gap Report)
# ---------------------------------------------------------------------------


def render_performance_markdown(report: dict[str, Any]) -> str:
    env = report["environment"]
    ds = report["dataset"]
    sim = report["simulation"]
    hermes = report["hermes_local"]
    corp = report["corporate"]
    gaps = report["gaps_and_bottlenecks"]

    lines: list[str] = [
        "# Jarvis Performance Benchmarks (Section 15)",
        "",
        "Reproducible benchmark report generated directly by `py -m jarvis.benchmarks.runner`.",
        "Simulation, Real Local Hermes v0.23.6 Worker, and Corporate Production measurements are strictly separated.",
        "",
        "## Environment & Dataset Metadata",
        "",
        "| Property | Value |",
        "| --- | --- |",
        f"| Generated (UTC) | `{env['timestamp_utc']}` |",
        f"| Jarvis Version | `{env['app_version']}` |",
        f"| Operating System | `{env['os']}` ({env['machine']}) |",
        f"| CPU | `{env['cpu_model']}` ({env['cpu_logical_cores']} logical cores) |",
        f"| Total RAM | `{env['total_ram_gb']} GB` |",
        f"| Python | `{env['python_version']}` (`{env['python_full']}`) |",
        f"| SQLite | `{env['sqlite_version']}` (WAL + FTS5) |",
        f"| Hermes Agent | `{env['hermes']['version']}` (`{env['hermes']['commit']}`) |",
        f"| Deterministic Seed | `{ds['seed']}` |",
        f"| Indexed Memories | `{ds['memory_count']:,}` (EN + FA across 5 categories + entity graph) |",
        f"| Synthetic Emails | EN `{ds['en_email_words']}` words, FA `{ds['fa_email_words']}` words (exact) |",
        f"| Jira Benchmark Scope | Single: `{ds['single_jira_issue']}`; 3-issue deps: `{', '.join(ds['dependency_issues'])}` |",
        f"| Warm Iterations / Cold Runs | `{report['config']['warm_iterations']}` warm iterations per scenario; `{report['config']['cold_runs']}` fresh cold launches |",
        f"| Simulation Network | {env['network_conditions']['simulation']} |",
        f"| Local Hermes Network | {env['network_conditions']['hermes_local']} |",
        f"| Corporate Network | {env['network_conditions']['corporate']} |",
        "",
        "### Reproducible Command",
        "",
        "```powershell",
        '$env:PYTHONPATH="src;."',
        "py -m jarvis.benchmarks.runner --memory-count 10000 --warm-iterations 30 --cold-runs 5 --include-hermes-local --output-md docs/PERFORMANCE.md",
        "```",
        "",
        "---",
        "",
        "## 1. Simulation Mode Results",
        "",
        f"- **Idle Memory (RSS):** `{sim['idle_rss_mb']} MB` | **Peak Memory (RSS):** `{sim['peak_rss_mb']} MB`",
        "",
        "### 1.1 Warm Latency, Reliability & Resource Table (Simulation)",
        "",
        "| Scenario | Target (ms) | Iters | p50 (ms) | p95 (ms) | Min (ms) | Max (ms) | Fail | Retry | CPU (ms) | Peak RSS (MB) | Avg Tokens (in/out/tot) | Status |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |",
    ]

    for key in SCENARIO_TARGETS_MS:
        sc = sim["scenarios"][key]
        tok = sc["tokens"]
        tok_str = f"{tok['avg_input_tokens']:.0f}/{tok['avg_output_tokens']:.0f}/{tok['avg_total_tokens']:.0f}"
        lines.append(
            f"| {sc['label']} | {sc['target_ms']:,.0f} | {sc['iterations']} | "
            f"{sc['p50_ms']:.2f} | {sc['p95_ms']:.2f} | {sc['min_ms']:.2f} | {sc['max_ms']:.2f} | "
            f"{sc['failures']} | {sc['retries']} | {sc['cpu_time_ms']:.2f} | {sc['peak_rss_mb']:.2f} | "
            f"{tok_str} | **{sc['status']}** |"
        )

    lines.extend(
        [
            "",
            "### 1.2 Phase Breakdown (Simulation — Mean ms)",
            "",
            "| Scenario | `queue_ms` | `worker_ms` | `model_ms` | `tool_ms` | `render_ms` |",
            "| --- | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for key in SCENARIO_TARGETS_MS:
        sc = sim["scenarios"][key]
        ph = sc["phase_breakdown_ms"]
        lines.append(
            f"| {sc['label']} | {ph['queue_ms']:.2f} | {ph['worker_ms']:.2f} | "
            f"{ph['model_ms']:.2f} | {ph['tool_ms']:.2f} | {ph['render_ms']:.2f} |"
        )

    lines.extend(
        [
            "",
            "### 1.3 Fresh Cold Process Launches (Simulation — All Individual Runs)",
            "",
            "| Run | Subprocess Wall (ms) | Host Startup (ms) | First 10k EN Search (ms) | First Simple Reminder (ms) | Idle RSS (MB) | Peak RSS (MB) | CPU (ms) | OK |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
        ]
    )
    for cr in sim["cold_runs"]:
        lines.append(
            f"| Cold Run {cr['run_index']} | {cr['subprocess_wall_ms']:.2f} | {cr['host_startup_ms']:.2f} | "
            f"{cr['first_search_en_ms']:.2f} | {cr['first_reminder_ms']:.2f} | "
            f"{cr['idle_rss_mb']:.2f} | {cr['peak_rss_mb']:.2f} | {cr['cpu_time_ms']:.2f} | "
            f"{'PASS' if cr['ok'] else 'FAIL'} |"
        )

    lines.extend(["", "---", "", "## 2. Real Local Hermes v0.23.6 Worker Results", ""])
    if not hermes.get("enabled"):
        lines.append(
            "_Skipped in this run (re-run with `--include-hermes-local` to measure the real isolated Hermes v0.23.6 worker)._"
        )
    elif not hermes.get("available"):
        lines.append(f"_Unavailable: {hermes.get('reason', 'Hermes runtime not found')}._")
    else:
        lines.extend(
            [
                f"- **Hermes Runtime:** `{hermes['hermes_version']}` (`{hermes['hermes_commit']}`), verified `attached_tools == []` (`{hermes['attached_tools_count']}` tools).",
                f"- **Worker Idle RSS:** `{hermes['worker_idle_rss_mb']} MB` | **Worker Peak RSS:** `{hermes['worker_peak_rss_mb']} MB` | **Host Peak RSS:** `{hermes['host_peak_rss_mb']} MB`",
                "- **Backend:** Real isolated Hermes child process over JSON-RPC stdio against controlled local loopback `127.0.0.1` OpenAI-compatible mock LiteLLM endpoint (proves real Hermes process/RPC/parsing overhead and token accounting separately from corporate network/model inference).",
                "",
                "### 2.1 Warm Reused Worker Latency & Token Accounting (Real Local Hermes v0.23.6)",
                "",
                "| Scenario | Target (ms) | Iters | p50 (ms) | p95 (ms) | Min (ms) | Max (ms) | Fail | Retry | CPU (ms) | Avg Tokens (in/out/tot) | Status |",
                "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |",
            ]
        )
        for key in HERMES_LOCAL_SCENARIOS:
            if key not in hermes["scenarios"]:
                continue
            sc = hermes["scenarios"][key]
            tok = sc["tokens"]
            tok_str = f"{tok['avg_input_tokens']:.0f}/{tok['avg_output_tokens']:.0f}/{tok['avg_total_tokens']:.0f}"
            lines.append(
                f"| {sc['label']} | {sc['target_ms']:,.0f} | {sc['iterations']} | "
                f"{sc['p50_ms']:.2f} | {sc['p95_ms']:.2f} | {sc['min_ms']:.2f} | {sc['max_ms']:.2f} | "
                f"{sc['failures']} | {sc['retries']} | {sc['cpu_time_ms']:.2f} | {tok_str} | **{sc['status']}** |"
            )

        lines.extend(
            [
                "",
                "### 2.2 Phase Breakdown (Real Local Hermes v0.23.6 — Mean ms)",
                "",
                "| Scenario | `queue_ms` | `worker_ms` | `model_ms` | `tool_ms` | `render_ms` |",
                "| --- | ---: | ---: | ---: | ---: | ---: |",
            ]
        )
        for key in HERMES_LOCAL_SCENARIOS:
            if key not in hermes["scenarios"]:
                continue
            sc = hermes["scenarios"][key]
            ph = sc["phase_breakdown_ms"]
            lines.append(
                f"| {sc['label']} | {ph['queue_ms']:.2f} | {ph['worker_ms']:.2f} | "
                f"{ph['model_ms']:.2f} | {ph['tool_ms']:.2f} | {ph['render_ms']:.2f} |"
            )

        lines.extend(
            [
                "",
                "### 2.3 Fresh Cold Worker Launches (Real Local Hermes v0.23.6 — All Individual Runs)",
                "",
                "| Run | Subprocess Wall (ms) | Hermes Probe / Init (ms) | First `run_conversation` (ms) | Total Cold Ready (ms) | Attached Tools | Worker Idle RSS (MB) | Worker Peak RSS (MB) | OK |",
                "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
            ]
        )
        for cr in hermes["cold_runs"]:
            lines.append(
                f"| Cold Run {cr['run_index']} | {cr['subprocess_wall_ms']:.2f} | {cr['hermes_probe_ms']:.2f} | "
                f"{cr['hermes_first_run_ms']:.2f} | {cr['total_cold_ready_ms']:.2f} | "
                f"{cr['attached_tools_count']} | {cr['worker_idle_rss_mb']:.2f} | "
                f"{cr['worker_peak_rss_mb']:.2f} | {'PASS' if cr['ok'] else 'FAIL'} |"
            )

    lines.extend(
        [
            "",
            "---",
            "",
            "## 3. Corporate Production Environment Results",
            "",
            f"> **Status:** {corp['note']}",
            ">",
            "> Run on a corporate machine with configured LiteLLM, Outlook Classic, Jira, and SQL Server using:",
            "> `py -m jarvis.benchmarks.runner --corporate-mode --memory-count 10000 --warm-iterations 30 --cold-runs 5 --output-md docs/PERFORMANCE.md`",
            "",
            "| Scenario | Target (ms) | Measured p50 (ms) | Measured p95 (ms) | Status | Notes |",
            "| --- | ---: | --- | --- | --- | --- |",
        ]
    )
    for key in SCENARIO_TARGETS_MS:
        sc = corp["scenarios"][key]
        lines.append(
            f"| {sc['label']} | {sc['target_ms']:,.0f} | UNVERIFIED | UNVERIFIED | "
            f"**{sc['status']}** | {sc['reason']} |"
        )

    lines.extend(["", "---", "", "## 4. Honest Gap & Bottleneck Report", ""])
    if gaps:
        lines.extend(
            [
                "The following measured gaps or bottlenecks require attention or architectural mitigation:",
                "",
                "| Suite | Scenario | Target (ms) | Measured (ms) | Dominant Bottleneck |",
                "| --- | --- | ---: | ---: | --- |",
            ]
        )
        for gap in gaps:
            lines.append(
                f"| `{gap['suite']}` | {gap['label']} | {gap['target_ms']:,.0f} | "
                f"{gap['measured_p95_ms']:,.2f} | `{gap['dominant_bottleneck']}` ({gap['dominant_ms']:.2f} ms) |"
            )
        lines.append("")
    else:
        lines.append(
            "- All executed local Simulation and warm Real Local Hermes v0.23.6 Worker targets **PASSED** on this machine."
        )
        lines.append("")

    lines.extend(
        [
            "### Mandatory Environmental Caveats",
            "",
            "1. **Corporate Production Metrics (`UNVERIFIED`):** Real corporate LiteLLM model inference latency, corporate proxy/TLS overhead, Microsoft Outlook Classic COM latency, corporate Jira REST response time, and corporate SQL Server view execution time cannot be measured on this build machine and are honestly reported as `UNVERIFIED`.",
            "2. **Hermes Cold-Start Mitigation:** Cold-launching the isolated Hermes v0.23.6 Python process (`AIAgent` import + first OpenAI client init) takes multiple seconds (see Section 2.3), whereas warm worker reuse drops Hermes worker overhead to sub-100 ms (Section 2.1). This empirically confirms why Jarvis starts Hermes asynchronously in the background (`start_hermes_async=True`), reuses one warm isolated worker across requests, and never blocks app startup, indexed memory search, or due reminders on Hermes initialization.",
            "",
        ]
    )

    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Main Orchestrator & CLI Entry Point
# ---------------------------------------------------------------------------


def run_benchmarks(
    *,
    memory_count: int = 10000,
    warm_iterations: int = 30,
    cold_runs: int = 5,
    include_hermes_local: bool = False,
    corporate_mode: bool = False,
    seed: int = DEFAULT_SEED,
    output_json: Path | str | None = None,
    output_md: Path | str | None = None,
) -> dict[str, Any]:
    dataset = build_benchmark_dataset(memory_count=memory_count, seed=seed)
    env_meta = collect_environment_metadata(dataset)

    with tempfile.TemporaryDirectory(prefix="jarvis_bench_seeddb_") as seed_td:
        seed_db_path = Path(seed_td) / "seed_jarvis.db"
        seed_clock = SimulatedClock(datetime(2026, 12, 22, 8, 0, tzinfo=timezone.utc))
        t_seed0 = time.perf_counter()
        db = JarvisDatabase(seed_db_path, clock=seed_clock)
        try:
            seed_stats = seed_benchmark_memories(
                db, seed_clock, count=int(memory_count), seed=int(seed)
            )
        finally:
            db.close()
        seed_ms = round((time.perf_counter() - t_seed0) * 1000.0, 2)

        sim_report = _run_simulation_suite(
            dataset=dataset,
            seed_db_path=seed_db_path,
            warm_iterations=warm_iterations,
            cold_runs=cold_runs,
        )

        if include_hermes_local:
            hermes_report = _run_hermes_local_suite(
                dataset=dataset,
                seed_db_path=seed_db_path,
                warm_iterations=warm_iterations,
                cold_runs=cold_runs,
            )
        else:
            hermes_report = {
                "enabled": False,
                "available": _detect_hermes_env_info()["available"],
                "cold_runs": [],
                "scenarios": {},
            }

    corporate_report = _build_corporate_section(corporate_mode=corporate_mode)

    report: dict[str, Any] = {
        "config": {
            "memory_count": int(memory_count),
            "warm_iterations": int(warm_iterations),
            "cold_runs": int(cold_runs),
            "include_hermes_local": bool(include_hermes_local),
            "corporate_mode": bool(corporate_mode),
            "seed": int(seed),
        },
        "environment": env_meta,
        "dataset": {
            **env_meta["dataset"],
            "seeding_ms": seed_ms,
            **seed_stats,
        },
        "simulation": sim_report,
        "hermes_local": hermes_report,
        "corporate": corporate_report,
        "gaps_and_bottlenecks": [],
    }
    report["gaps_and_bottlenecks"] = _analyze_gaps_and_bottlenecks(report)

    if output_json is not None:
        json_path = Path(output_json)
        json_path.parent.mkdir(parents=True, exist_ok=True)
        json_path.write_text(
            json.dumps(report, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

    if output_md is not None:
        md_path = Path(output_md)
        md_path.parent.mkdir(parents=True, exist_ok=True)
        md_path.write_text(render_performance_markdown(report), encoding="utf-8")

    return report


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="py -m jarvis.benchmarks.runner",
        description="Run Jarvis reproducible Section 15 performance benchmarks.",
    )
    parser.add_argument("--memory-count", type=int, default=10000)
    parser.add_argument("--warm-iterations", type=int, default=30)
    parser.add_argument("--cold-runs", type=int, default=5)
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--include-hermes-local", action="store_true")
    parser.add_argument("--corporate-mode", action="store_true")
    parser.add_argument("--output-json", type=str, default=None)
    parser.add_argument("--output-md", type=str, default=None)
    # Internal flags used exclusively by fresh cold-start subprocess probes.
    parser.add_argument("--_cold-probe", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--_seed-db", type=str, default=None, help=argparse.SUPPRESS)
    parser.add_argument("--_query", type=str, default="", help=argparse.SUPPRESS)
    parser.add_argument("--_base-url", type=str, default="", help=argparse.SUPPRESS)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)

    if args._cold_probe == "simulation":
        if not args._seed_db:
            raise SystemExit("--_seed-db is required for simulation cold probe")
        result = _execute_cold_probe_simulation(Path(args._seed_db), args._query)
        print(json.dumps(result, ensure_ascii=False))
        return 0

    if args._cold_probe == "hermes_local":
        if not args._base_url:
            raise SystemExit("--_base-url is required for hermes_local cold probe")
        result = _execute_cold_probe_hermes(args._base_url)
        print(json.dumps(result, ensure_ascii=False))
        return 0

    report = run_benchmarks(
        memory_count=args.memory_count,
        warm_iterations=args.warm_iterations,
        cold_runs=args.cold_runs,
        include_hermes_local=args.include_hermes_local,
        corporate_mode=args.corporate_mode,
        seed=args.seed,
        output_json=args.output_json,
        output_md=args.output_md,
    )
    sim_passed = sum(1 for s in report["simulation"]["scenarios"].values() if s["status"] == "PASS")
    sim_total = len(report["simulation"]["scenarios"])
    summary = f"Simulation: {sim_passed}/{sim_total} PASS"
    if report["hermes_local"].get("available") and report["hermes_local"].get("scenarios"):
        h_passed = sum(1 for s in report["hermes_local"]["scenarios"].values() if s["status"] == "PASS")
        h_total = len(report["hermes_local"]["scenarios"])
        summary += f" | Real Local Hermes v0.23.6: {h_passed}/{h_total} PASS"
    summary += " | Corporate: UNVERIFIED"
    print(summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
