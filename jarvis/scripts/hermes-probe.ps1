[CmdletBinding()]
param(
    [string]$BaseUrl = "",
    [string]$Model = "jarvis-probe-model",
    [string]$ApiKeyEnvVar = "",
    [string]$CaBundlePath = "",
    [double]$TimeoutSeconds = 30.0,
    [switch]$CheckPersianWriting
)

$ErrorActionPreference = "Stop"
if ($CheckPersianWriting -and ($BaseUrl -or $ApiKeyEnvVar)) {
    throw "CheckPersianWriting requires the local synthetic endpoint and no credentials."
}
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

Write-Host "=== Project Jarvis Isolated Hermes v0.23.6 Probe ===" -ForegroundColor Cyan

$probePy = @'
import http.server
import json
import os
from pathlib import Path
import shutil
import socketserver
import sys
import tempfile
import threading
import time

from jarvis.ai.hermes_worker import HermesWorkerSupervisor, _discover_hermes_paths
from jarvis.core.clock import SystemClock
from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore
from jarvis.security.redaction import Redactor

custom_base_url = os.environ.get("JARVIS_PROBE_BASE_URL", "").strip()
model_name = os.environ.get("JARVIS_PROBE_MODEL", "").strip() or "jarvis-probe-model"
api_key_env = os.environ.get("JARVIS_PROBE_API_KEY_ENV", "").strip()
ca_bundle_path = os.environ.get("JARVIS_PROBE_CA_BUNDLE", "").strip()
timeout_sec = float(os.environ.get("JARVIS_PROBE_TIMEOUT", "30.0"))


check_writing = os.environ.get("JARVIS_PROBE_WRITING") == "1"
writing_checks = []
expected_text = ""


class _ProbeHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw_req = self.rfile.read(length) if length > 0 else b"{}"
        try:
            req_body = json.loads(raw_req.decode("utf-8", errors="replace"))
        except Exception:
            req_body = {}
        if check_writing and self.path.rstrip("/").endswith("/chat/completions"):
            writing_checks.append(any(
                msg.get("role") == "system" and expected_text in str(msg.get("content"))
                for msg in req_body.get("messages", [])
            ))
        content_text = json.dumps(
            {
                "kind": "answer",
                "answer_text": "Synthetic isolated Hermes probe succeeded with zero real mail.",
                "clarification_question": None,
                "proposed_actions": [],
            },
            ensure_ascii=False,
        )
        if req_body.get("stream"):
            events = [
                {
                    "id": "chatcmpl-jarvis-probe",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": model_name,
                    "choices": [{"index": 0, "delta": {"role": "assistant", "content": content_text}, "finish_reason": None}],
                },
                {
                    "id": "chatcmpl-jarvis-probe",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": model_name,
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 64, "completion_tokens": 24, "total_tokens": 88},
                },
            ]
            sse_bytes = "".join(f"data: {json.dumps(e, ensure_ascii=False)}\n\n" for e in events) + "data: [DONE]\n\n"
            raw = sse_bytes.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)
            self.wfile.flush()
            return

        payload = {
            "id": "chatcmpl-jarvis-probe",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model_name,
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": content_text,
                    },
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 64, "completion_tokens": 24, "total_tokens": 88},
        }
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)
        self.wfile.flush()


class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


redactor = Redactor()
tmp_root = Path(tempfile.mkdtemp(prefix="jarvis_hermes_probe_"))
server = None
server_thread = None
supervisor = None
secret_val = os.environ.get(api_key_env, "").strip() if api_key_env else ""

try:
    cfg = AppConfig(mode="production" if check_writing else "simulation")
    if check_writing:
        from jarvis.ai.persian_writing import load_writing_skill
        expected_text, _ = load_writing_skill()
    cfg.hermes.enabled = True
    cfg.hermes.isolation_strict = True
    cfg.hermes.startup_timeout_seconds = max(25.0, timeout_sec)
    cfg.hermes.request_timeout_seconds = timeout_sec

    repo_path, py_path, exe_path = _discover_hermes_paths(cfg.hermes)
    if repo_path is None or py_path is None:
        out = {
            "ok": False,
            "error_code": "HERMES_UNAVAILABLE",
            "message": "Hermes Agent runtime was not found under %LOCALAPPDATA%\\hermes.",
            "repo_found": repo_path is not None,
            "python_found": py_path is not None,
            "cli_found": exe_path is not None,
            "zero_real_mail_touched": True,
        }
        print(json.dumps(out, indent=2, ensure_ascii=False))
        sys.exit(1)

    if custom_base_url:
        eff_base_url = custom_base_url
        endpoint_mode = "external_gateway"
    else:
        server = _Server(("127.0.0.1", 0), _ProbeHandler)
        port = server.server_address[1]
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        eff_base_url = f"http://127.0.0.1:{port}/v1"
        endpoint_mode = "local_loopback_synthetic"

    cfg.litellm.base_url = eff_base_url
    cfg.litellm.default_model = model_name
    if ca_bundle_path:
        cfg.litellm.ca_bundle_path = ca_bundle_path
        os.environ["SSL_CERT_FILE"] = ca_bundle_path
        os.environ["REQUESTS_CA_BUNDLE"] = ca_bundle_path

    secret_store = SecretStore(tmp_root / "secrets")
    if secret_val:
        secret_store.set_secret("litellm_api_key", secret_val)

    isolated_dir = tmp_root / "isolated_hermes"
    supervisor = HermesWorkerSupervisor(
        cfg,
        secret_store,
        SystemClock(),
        isolated_root=isolated_dir,
    )

    health = supervisor.ensure_started()
    attached_tools = list(health.get("attached_tools") or [])
    hermes_home = str(health.get("hermes_home") or "")
    real_user_hermes = str((Path(os.environ.get("LOCALAPPDATA", "")) / "hermes").resolve(strict=False))
    home_isolated = bool(
        hermes_home
        and Path(hermes_home).resolve(strict=False).is_relative_to(isolated_dir.resolve(strict=False))
        and not Path(hermes_home).resolve(strict=False).is_relative_to(Path(real_user_hermes))
    )

    # Warm run 1
    t1 = time.perf_counter()
    r1 = supervisor.run(
        system_prompt="Return a concise JSON object confirming synthetic probe.",
        user_message="Synthetic probe turn 1 (no real mail).",
        base_url=eff_base_url,
        api_key=secret_val or "jarvis-synthetic-probe-key",
        model=model_name,
        timeout=timeout_sec,
    )
    warm1_ms = round((time.perf_counter() - t1) * 1000.0, 2)

    # Warm run 2 (proves warm worker reuse)
    t2 = time.perf_counter()
    r2 = supervisor.run(
        system_prompt="Return a concise JSON object confirming synthetic probe.",
        user_message="Synthetic probe turn 2 (warm worker reuse, no real mail).",
        base_url=eff_base_url,
        api_key=secret_val or "jarvis-synthetic-probe-key",
        model=model_name,
        timeout=timeout_sec,
    )
    warm2_ms = round((time.perf_counter() - t2) * 1000.0, 2)

    purge_res = supervisor.purge_worker_data(stop_worker=True)

    ok = bool(
        health.get("state") == "ready"
        and health.get("isolation_verified") is True
        and attached_tools == []
        and home_isolated
        and (not check_writing or writing_checks == [True, True])
        and r1.get("ok") is True
        and r2.get("ok") is True
        and list(r2.get("tools_attached") or []) == []
        and purge_res.get("purged") is True
    )

    report = {
        "ok": ok,
        "hermes_version": health.get("hermes_version"),
        "endpoint_mode": endpoint_mode,
        "persian_writing_verified": writing_checks == [True, True] if check_writing else None,
        "isolation_verified": bool(health.get("isolation_verified")),
        "hermes_home_isolated": home_isolated,
        "attached_tools": attached_tools,
        "attached_tools_count": len(attached_tools),
        "cold_start_ms": health.get("cold_start_ms"),
        "warm_run_1_ms": warm1_ms,
        "warm_run_2_ms": warm2_ms,
        "warm_run_2_reused_agent": bool(r2.get("reused")),
        "usage_run_2": r2.get("usage"),
        "isolated_artifacts_purged": bool(purge_res.get("purged")),
        "zero_real_mail_touched": True,
        "secrets_redacted": True,
    }
    safe_report = redactor.redact_dict(report, known_secrets=(secret_val,) if secret_val else ())
    print(json.dumps(safe_report, indent=2, ensure_ascii=False))
    sys.exit(0 if ok else 1)
except Exception as exc:
    safe_err = redactor.redact_text(str(exc), known_secrets=(secret_val,) if secret_val else ())
    print(
        json.dumps(
            {
                "ok": False,
                "error": safe_err,
                "zero_real_mail_touched": True,
                "secrets_redacted": True,
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    sys.exit(1)
finally:
    if supervisor is not None:
        try:
            supervisor.stop()
        except Exception:
            pass
    if server is not None:
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass
    shutil.rmtree(tmp_root, ignore_errors=True)
'@

$env:JARVIS_PROBE_WRITING = if ($CheckPersianWriting) { "1" } else { "0" }
$env:JARVIS_PROBE_BASE_URL = $BaseUrl
$env:JARVIS_PROBE_MODEL = $Model
$env:JARVIS_PROBE_API_KEY_ENV = $ApiKeyEnvVar
$env:JARVIS_PROBE_CA_BUNDLE = $CaBundlePath
$env:JARVIS_PROBE_TIMEOUT = $TimeoutSeconds.ToString([System.Globalization.CultureInfo]::InvariantCulture)
try {
    $probePy | & py -
    $rc = $LASTEXITCODE
} finally {
    Remove-Item Env:JARVIS_PROBE_WRITING -ErrorAction SilentlyContinue
    Remove-Item Env:JARVIS_PROBE_BASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:JARVIS_PROBE_MODEL -ErrorAction SilentlyContinue
    Remove-Item Env:JARVIS_PROBE_API_KEY_ENV -ErrorAction SilentlyContinue
    Remove-Item Env:JARVIS_PROBE_CA_BUNDLE -ErrorAction SilentlyContinue
    Remove-Item Env:JARVIS_PROBE_TIMEOUT -ErrorAction SilentlyContinue
}
exit $rc
