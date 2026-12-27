from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import struct
import tempfile
import threading
import time
import unittest
import uuid
import zipfile

import win32file
import win32security

from adapters.contracts import AdapterStatus
from adapters.outlook.validator import OutlookValidator
from jarvis import __version__ as APP_VERSION
from jarvis.ai.litellm_client import ProviderCapabilities
from jarvis.core.clock import SimulatedClock
from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore, restrict_path_to_current_user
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
from jarvis.diagnostics.checks import DiagnosticCenter, DiagnosticCheckResult, DiagnosticReport
from jarvis.diagnostics.exporter import DiagnosticExporter
from jarvis.ipc.named_pipe import (
    NamedPipeClient,
    NamedPipeServer,
    build_current_user_security_attributes,
)
from jarvis.ipc.protocol import (
    MAX_FRAME_BYTES,
    current_user_sid,
    decode_frame,
    default_pipe_name,
    encode_frame,
    normalize_request,
)
from jarvis.security.redaction import Redactor
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.migrations import SCHEMA_VERSION


EXPECTED_29_CHECKS = (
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

VALID_STATUSES = {"ok", "warning", "degraded", "error", "unsupported", "skipped"}


class _FakeAdapter:
    def __init__(self, status_obj: AdapterStatus) -> None:
        self._status = status_obj

    def status(self) -> AdapterStatus:
        return self._status


class _FakeAdapterRegistry:
    def __init__(
        self,
        *,
        outlook: AdapterStatus,
        jira: AdapterStatus,
        sqlserver: AdapterStatus,
        pi_planner: AdapterStatus,
    ) -> None:
        self.outlook = _FakeAdapter(outlook)
        self.jira = _FakeAdapter(jira)
        self.sqlserver = _FakeAdapter(sqlserver)
        self.pi_planner = _FakeAdapter(pi_planner)

    def all_statuses(self) -> dict[str, AdapterStatus]:
        return {
            "outlook": self.outlook.status(),
            "jira": self.jira.status(),
            "sqlserver": self.sqlserver.status(),
            "pi_planner": self.pi_planner.status(),
        }


class _FakeHermesSupervisor:
    def __init__(self, status_dict: dict) -> None:
        self._status = dict(status_dict)

    def health_status(self) -> dict:
        return dict(self._status)


class _FakeLiteLLMClient:
    def __init__(
        self,
        health_dict: dict,
        capabilities: ProviderCapabilities | None = None,
    ) -> None:
        self._health = dict(health_dict)
        self._capabilities = capabilities

    def health_check(self) -> dict:
        return dict(self._health)

    def detect_capabilities(self, model: str | None = None) -> ProviderCapabilities:
        if self._capabilities is None:
            raise JarvisError(
                component="ai.litellm",
                code=AI_MODEL_UNAVAILABLE,
                technical_message="Capabilities unavailable",
                user_message="Capabilities unavailable",
            )
        return self._capabilities


class _FakeScheduler:
    def __init__(self, status_dict: dict) -> None:
        self._status = dict(status_dict)

    def health_status(self) -> dict:
        return dict(self._status)


class _FakeIpcServer:
    def __init__(self, status_dict: dict) -> None:
        self._status = dict(status_dict)

    def health_status(self) -> dict:
        return dict(self._status)


class TestIpcAndDiagnostics(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmpdir.cleanup)
        self.data_dir = Path(self._tmpdir.name) / "jarvis_data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        restrict_path_to_current_user(self.data_dir)
        self.clock = SimulatedClock(
            datetime(2026, 12, 22, 9, 0, 0, tzinfo=timezone.utc)
        )
        self.db = JarvisDatabase(self.data_dir / "jarvis.db", clock=self.clock)
        self.addCleanup(self.db.close)
        self.secret_store = SecretStore(self.data_dir)
        self.config = AppConfig()

    def test_named_pipe_server_client_roundtrip_and_owner_sid_acl(self) -> None:
        # 1. Verify current_user_sid and default_pipe_name match C# NamedPipeClient.cs
        sid_str = current_user_sid()
        self.assertTrue(sid_str.startswith("S-1-"))
        self.assertEqual(default_pipe_name(), rf"\\.\pipe\Jarvis_{sid_str}")
        self.assertEqual(default_pipe_name("Custom"), rf"\\.\pipe\Custom_{sid_str}")

        # 2. Verify build_current_user_security_attributes grants ONLY current user SID
        sa = build_current_user_security_attributes()
        dacl = sa.SECURITY_DESCRIPTOR.GetSecurityDescriptorDacl()
        self.assertIsNotNone(dacl)
        self.assertEqual(dacl.GetAceCount(), 1)
        _, _, ace_sid = dacl.GetAce(0)
        self.assertEqual(win32security.ConvertSidToStringSid(ace_sid), sid_str)

        # 3. Verify 4-byte little-endian framing matches C# BitConverter.GetBytes / ToInt32
        sample_req = {
            "request_id": "req-wire-1",
            "action": "ping",
            "payload": {"msg": "سلام جارویس"},
        }
        wire = encode_frame(sample_req)
        prefix, body = wire[:4], wire[4:]
        self.assertEqual(struct.unpack("<I", prefix)[0], len(body))
        self.assertEqual(decode_frame(prefix, body), sample_req)

        # Oversized frame rejected at protocol layer
        with self.assertRaises(JarvisError):
            encode_frame({"blob": "x" * (MAX_FRAME_BYTES + 16)})
        with self.assertRaises(JarvisError):
            decode_frame(struct.pack("<I", MAX_FRAME_BYTES + 1), b"{}")
        with self.assertRaises(JarvisError):
            decode_frame(struct.pack("<I", 0), b"")

        # 4. Spin up real NamedPipeServer and exercise roundtrips + ACL + oversized wire rejection
        pipe_name = rf"\\.\pipe\JarvisTest_{uuid.uuid4().hex}"
        received_requests: list[dict] = []

        def handler(req: dict) -> dict:
            received_requests.append(req)
            action = req.get("action")
            req_id = str(req.get("request_id") or "")
            if action == "ping":
                return {
                    "ok": True,
                    "request_id": req_id,
                    "status": "ok",
                    "data": {"pong": True, "sid": sid_str},
                    "error": None,
                }
            if action == "forward_to_jarvis":
                payload = req.get("payload") or {}
                return {
                    "ok": True,
                    "request_id": req_id,
                    "status": "queued",
                    "data": {
                        "conversation_id": "conv-ipc-1",
                        "subject": payload.get("subject", ""),
                        "instruction": payload.get("user_instruction", ""),
                    },
                    "error": None,
                }
            return {
                "ok": False,
                "request_id": req_id,
                "status": "error",
                "data": {},
                "error": {"code": "UNKNOWN_ACTION", "message": f"Unknown action: {action}"},
            }

        threads_before = {t.ident for t in threading.enumerate()}
        server = NamedPipeServer(pipe_name, handler, max_frame_bytes=64 * 1024)
        self.addCleanup(server.stop)
        server.start()
        self.assertTrue(server.is_running())

        client = NamedPipeClient(pipe_name, timeout_ms=5000)

        # Ping roundtrip
        ping_resp = client.send_request(
            {"request_id": "req-ping-1", "action": "ping", "payload": {}}
        )
        self.assertTrue(ping_resp["ok"])
        self.assertEqual(ping_resp["request_id"], "req-ping-1")
        self.assertEqual(ping_resp["status"], "ok")
        self.assertTrue(ping_resp["data"]["pong"])

        # Forward to Jarvis roundtrip (with Persian + ZWNJ preserved over UTF-8 wire)
        fwd_resp = client.send_request(
            {
                "request_id": "req-fwd-1",
                "action": "forward_to_jarvis",
                "payload": {
                    "target_identity": "jarvis@ai.invalid",
                    "subject": "DEV-104 برنامه\u200cریزی",
                    "user_instruction": "فردا ساعت ۱۰ یادآوری کن",
                },
            }
        )
        self.assertTrue(fwd_resp["ok"])
        self.assertEqual(fwd_resp["request_id"], "req-fwd-1")
        self.assertEqual(fwd_resp["status"], "queued")
        self.assertEqual(fwd_resp["data"]["conversation_id"], "conv-ipc-1")
        self.assertEqual(fwd_resp["data"]["subject"], "DEV-104 برنامه\u200cریزی")

        # Verify kernel object DACL on the live pipe has ONLY current user SID
        raw_handle = win32file.CreateFile(
            pipe_name,
            win32file.GENERIC_READ | win32file.GENERIC_WRITE,
            0,
            None,
            win32file.OPEN_EXISTING,
            0,
            None,
        )
        try:
            sec_info = win32security.GetSecurityInfo(
                raw_handle,
                win32security.SE_KERNEL_OBJECT,
                win32security.DACL_SECURITY_INFORMATION,
            )
            live_dacl = sec_info.GetSecurityDescriptorDacl()
            self.assertEqual(live_dacl.GetAceCount(), 1)
            _, _, live_sid = live_dacl.GetAce(0)
            self.assertEqual(win32security.ConvertSidToStringSid(live_sid), sid_str)

            # Send oversized length prefix directly on wire -> server rejects cleanly
            oversized_header = struct.pack("<I", 64 * 1024 + 100)
            win32file.WriteFile(raw_handle, oversized_header)
            _, resp_hdr = win32file.ReadFile(raw_handle, 4)
            resp_len = struct.unpack("<I", bytes(resp_hdr))[0]
            _, resp_body = win32file.ReadFile(raw_handle, resp_len)
            oversized_resp = decode_frame(bytes(resp_hdr), bytes(resp_body))
            self.assertFalse(oversized_resp["ok"])
            self.assertEqual(oversized_resp["status"], "error")
            self.assertEqual(oversized_resp["error"]["code"], "IPC_FRAME_TOO_LARGE")
        finally:
            win32file.CloseHandle(raw_handle)

        # Client-side oversized payload rejected before sending
        with self.assertRaises(JarvisError):
            client.send_request(
                {"request_id": "req-big", "action": "ping", "payload": {"blob": "a" * (MAX_FRAME_BYTES + 1)}}
            )

        # Verify anti-squatting: starting a second server on the same active pipe fails cleanly
        squatter = NamedPipeServer(pipe_name, handler)
        with self.assertRaises(JarvisError):
            squatter.start()

        # Verify concurrent client requests + C# flat PipeCaptureRequest wire compatibility
        concurrent_errors: list[Exception] = []
        concurrent_results: list[dict] = []
        results_lock = threading.Lock()

        def _worker(idx: int) -> None:
            try:
                c = NamedPipeClient(pipe_name, timeout_ms=5000)
                if idx == 0:
                    # Flat C# PipeCaptureRequest shape matching NamedPipeClient.cs
                    resp = c.send_request(
                        {
                            "request_id": f"req-cs-{idx}",
                            "action": "ping",
                            "target_identity": "jarvis@ai.invalid",
                        }
                    )
                else:
                    resp = c.send_request(
                        {"request_id": f"req-conc-{idx}", "action": "ping", "payload": {}}
                    )
                with results_lock:
                    concurrent_results.append(resp)
            except Exception as exc:
                with results_lock:
                    concurrent_errors.append(exc)

        workers = [threading.Thread(target=_worker, args=(i,)) for i in range(4)]
        for w in workers:
            w.start()
        for w in workers:
            w.join(timeout=5.0)
        self.assertEqual(concurrent_errors, [])
        self.assertEqual(len(concurrent_results), 4)
        self.assertTrue(all(r["ok"] for r in concurrent_results))
        norm = normalize_request(
            {
                "request_id": "req-cs-flat",
                "action": "forward_to_jarvis",
                "subject": "Test",
                "quoted_body": "Quoted",
            }
        )
        self.assertEqual(norm["payload"]["subject"], "Test")

        # Server still responsive after rejecting oversized wire frame
        ping_after = client.send_request(
            {"request_id": "req-ping-2", "action": "ping", "payload": {}}
        )
        self.assertTrue(ping_after["ok"])

        health = server.health_status()
        self.assertTrue(health["running"])
        self.assertEqual(health["pipe_name"], pipe_name)
        self.assertTrue(health["owner_sid_restricted"])
        self.assertGreaterEqual(health["requests_handled"], 7)

        # Clean stop returns quickly with zero orphaned threads
        t0 = time.perf_counter()
        server.stop(timeout=3.0)
        stop_elapsed = time.perf_counter() - t0
        self.assertLess(stop_elapsed, 2.0)
        self.assertFalse(server.is_running())
        self.assertFalse(server.health_status()["running"])

        # Restart cycle works cleanly and stops with zero orphaned threads
        server.start()
        self.assertTrue(server.is_running())
        self.assertTrue(
            client.send_request({"request_id": "req-restart", "action": "ping", "payload": {}})["ok"]
        )
        server.stop(timeout=3.0)
        self.assertFalse(server.is_running())

        threads_after = {t.ident for t in threading.enumerate()}
        self.assertTrue(
            threads_after.issubset(threads_before),
            f"Leaked threads after stop(): {threads_after - threads_before}",
        )

        # Connecting to stopped pipe maps Win32 error to JarvisError
        with self.assertRaises(JarvisError):
            NamedPipeClient(pipe_name, timeout_ms=250).send_request(
                {"request_id": "req-down", "action": "ping", "payload": {}}
            )

    def test_diagnostic_center_runs_all_28_checks_and_maps_error_codes(self) -> None:
        # Configure baseline valid secrets/settings
        self.config.mode = "production"
        self.config.litellm.base_url = "https://litellm.corp.invalid/v1"
        self.config.litellm.default_model = "corp-gpt-4o"
        self.config.litellm.embedding_model = "text-embedding-3-small"
        self.config.jira.enabled = True
        self.config.jira.base_url = "https://jira.corp.invalid"
        self.config.sql_server.enabled = True
        self.config.sql_server.server = "sql01.corp.invalid"
        self.config.sql_server.database = "JiraDW"
        self.secret_store.set_secret("litellm_api_key", "sk-diag-secret-must-not-leak-1234")
        self.secret_store.set_secret("jira_token", "jira-diag-secret-5678")

        # Fake OutlookValidator triggering mismatch + disabled add-in
        def fake_reg_reader(hive: str, subkey: str, value_name: str):
            if hive == "HKLM" and "App Paths\\OUTLOOK.EXE" in subkey and value_name == "":
                return r"C:\Program Files (x86)\Microsoft Office\root\Office16\OUTLOOK.EXE"
            if hive == "HKLM" and "ClickToRun" in subkey:
                if value_name == "VersionToReport":
                    return "16.0.17928.20114"
                if value_name == "Platform":
                    return "x86"
            if hive == "HKCU" and "Jarvis.OutlookAddIn" in subkey:
                if value_name == "LoadBehavior":
                    return 0
                if value_name == "FriendlyName":
                    return "Jarvis Outlook Add-In"
            return None

        outlook_validator = OutlookValidator(
            reg_reader=fake_reg_reader,
            reg_enumerator=lambda _h, _k: [],
            process_checker=lambda: False,
            session_checker=lambda: 1,
            file_exists=lambda p: p.endswith("OUTLOOK.EXE"),
            python_bitness="x64",
        )

        # Fake adapters triggering OUTLOOK_COM_UNAVAILABLE, LOCAL_STORE_UNAVAILABLE, JIRA_AUTHENTICATION_FAILED
        adapter_registry = _FakeAdapterRegistry(
            outlook=AdapterStatus(
                name="outlook",
                state="disconnected",
                message="Outlook COM disconnected",
                details={"local_store_available": False, "error_code": LOCAL_STORE_UNAVAILABLE},
            ),
            jira=AdapterStatus(
                name="jira",
                state="failed",
                message="Last Jira operation failed: HTTP 401 authentication failure",
                details={"read_only": True},
            ),
            sqlserver=AdapterStatus(
                name="sqlserver",
                state="unsupported",
                message="pyodbc is not installed",
                details={"approved_views": self.config.sql_server.approved_views},
            ),
            pi_planner=AdapterStatus(
                name="pi_planner",
                state="unsupported",
                message="Stub adapter",
            ),
        )

        # Hermes isolation failure (MUST be separate from LiteLLM!)
        hermes_isolated_fail = _FakeHermesSupervisor(
            {
                "component": "hermes",
                "state": "isolation_failed",
                "hermes_version": "0.23.6",
                "hermes_home": "",
                "isolation_verified": False,
                "attached_tools": ["terminal"],
                "attached_tools_count": 1,
                "last_error": "Hermes isolation gate rejected worker",
            }
        )

        # LiteLLM healthy endpoint + model available, but native tool calling unsupported!
        litellm_no_tools = _FakeLiteLLMClient(
            health_dict={
                "component": "litellm",
                "state": "ready",
                "base_url": self.config.litellm.base_url,
                "models_count": 1,
                "models": ["corp-gpt-4o"],
                "latency_ms": 18.5,
                "error_code": "",
            },
            capabilities=ProviderCapabilities(
                chat_completions=True,
                native_tool_calling=False,
                structured_outputs=True,
                json_mode=True,
                embeddings=True,
                streaming=True,
                models=["corp-gpt-4o"],
            ),
        )

        # Stopped scheduler -> SCHEDULER_UNAVAILABLE
        stopped_scheduler = _FakeScheduler(
            {
                "running": False,
                "paused": False,
                "last_tick_utc": "",
                "last_error": "",
                "scheduled_reminders": 0,
                "active_objectives": 0,
            }
        )

        running_ipc = _FakeIpcServer(
            {
                "running": True,
                "pipe_name": default_pipe_name(),
                "owner_sid_restricted": True,
                "requests_handled": 5,
                "last_error": "",
            }
        )

        center = DiagnosticCenter(
            self.config,
            self.secret_store,
            self.db,
            self.clock,
            data_dir=self.data_dir,
            scheduler=stopped_scheduler,
            ipc_server=running_ipc,
            hermes_supervisor=hermes_isolated_fail,
            litellm_client=litellm_no_tools,
            adapter_registry=adapter_registry,
            outlook_validator=outlook_validator,
        )

        report = center.run_all(probe_ai_network=True)
        self.assertIsInstance(report, DiagnosticReport)
        self.assertEqual(report.app_version, APP_VERSION)
        self.assertEqual(report.mode, "production")
        self.assertTrue(report.correlation_id)
        self.assertEqual(report.generated_at_utc, self.clock.iso_utc())

        check_map: dict[str, DiagnosticCheckResult] = {c.name: c for c in report.checks}
        self.assertEqual(len(report.checks), len(EXPECTED_29_CHECKS))
        for expected_name in EXPECTED_29_CHECKS:
            self.assertIn(expected_name, check_map, f"Missing diagnostic check: {expected_name}")
            chk = check_map[expected_name]
            self.assertIn(chk.status, VALID_STATUSES)
            self.assertTrue(chk.correlation_id)
            self.assertTrue(chk.timestamp)
            self.assertTrue(chk.summary)

        # Verify structured error code mappings
        self.assertEqual(check_map["outlook_bitness"].error_code, OUTLOOK_ARCHITECTURE_MISMATCH)
        self.assertEqual(check_map["outlook_addin_loading"].error_code, OUTLOOK_ADDIN_DISABLED)
        self.assertEqual(check_map["outlook_com_connectivity"].error_code, OUTLOOK_COM_UNAVAILABLE)
        self.assertEqual(check_map["local_message_store"].error_code, LOCAL_STORE_UNAVAILABLE)
        self.assertEqual(check_map["hermes_worker_health"].error_code, HERMES_ISOLATION_FAILED)
        self.assertEqual(check_map["ai_tool_calling_support"].error_code, AI_TOOL_CALL_UNSUPPORTED)
        self.assertIn("json", check_map["ai_tool_calling_support"].summary.lower())
        self.assertEqual(check_map["ai_endpoint_connectivity"].status, "ok")
        self.assertEqual(check_map["ai_authentication"].status, "ok")
        self.assertEqual(check_map["ai_model_availability"].status, "ok")
        self.assertEqual(check_map["ai_structured_output_support"].status, "ok")
        self.assertEqual(check_map["ai_embedding_availability"].status, "ok")
        self.assertEqual(check_map["database_integrity"].status, "ok")
        self.assertEqual(check_map["database_migration_status"].status, "ok")
        self.assertEqual(check_map["database_migration_status"].details["schema_version"], SCHEMA_VERSION)
        self.assertEqual(check_map["scheduler_health"].error_code, SCHEDULER_UNAVAILABLE)
        self.assertEqual(check_map["jira_connectivity"].error_code, JIRA_AUTHENTICATION_FAILED)
        self.assertEqual(check_map["local_ipc_connectivity"].status, "ok")
        self.assertEqual(check_map["corporate_ca_tls"].status, "ok")
        self.assertEqual(check_map["timezone_and_calendar"].status, "ok")

        # Hermes health is strictly separate from LiteLLM health
        self.assertNotEqual(
            check_map["hermes_worker_health"].category,
            check_map["ai_endpoint_connectivity"].category,
        )
        self.assertIn("hermes", report.integration_capabilities)
        self.assertIn("litellm", report.integration_capabilities)

        # Zero secrets leaked in serialized report
        dumped = json.dumps(report.to_dict(), ensure_ascii=False)
        self.assertNotIn("sk-diag-secret-must-not-leak-1234", dumped)
        self.assertNotIn("jira-diag-secret-5678", dumped)

        # Second pass: verify AI_AUTHENTICATION_FAILED, AI_MODEL_UNAVAILABLE, and HERMES_UNAVAILABLE
        hermes_down = _FakeHermesSupervisor(
            {
                "component": "hermes",
                "state": "unavailable",
                "hermes_version": "0.23.6",
                "isolation_verified": False,
                "attached_tools": [],
                "attached_tools_count": 0,
                "last_error": "Hermes worker stopped",
            }
        )
        litellm_auth_fail = _FakeLiteLLMClient(
            health_dict={
                "component": "litellm",
                "state": "auth_failed",
                "base_url": self.config.litellm.base_url,
                "models_count": 0,
                "models": [],
                "latency_ms": 12.0,
                "error_code": AI_AUTHENTICATION_FAILED,
            }
        )
        center2 = DiagnosticCenter(
            self.config,
            self.secret_store,
            self.db,
            self.clock,
            data_dir=self.data_dir,
            hermes_supervisor=hermes_down,
            litellm_client=litellm_auth_fail,
            outlook_validator=outlook_validator,
        )
        report2 = center2.run_all(probe_ai_network=True)
        map2 = {c.name: c for c in report2.checks}
        self.assertEqual(map2["hermes_worker_health"].error_code, HERMES_UNAVAILABLE)
        self.assertEqual(map2["ai_authentication"].error_code, AI_AUTHENTICATION_FAILED)
        self.assertEqual(map2["ai_model_availability"].error_code, AI_MODEL_UNAVAILABLE)

        # Third pass: verify missing CA bundle + disabled TLS + minimal zero-optional-args run_all
        self.config.litellm.ca_bundle_path = str(self.data_dir / "nonexistent_corp_ca.pem")
        center3 = DiagnosticCenter(self.config, self.secret_store, self.db, self.clock)
        report3 = center3.run_all(probe_ai_network=False)
        map3 = {c.name: c for c in report3.checks}
        self.assertEqual(len(report3.checks), len(EXPECTED_29_CHECKS))
        self.assertEqual(map3["corporate_ca_tls"].status, "error")
        self.assertEqual(map3["corporate_ca_tls"].error_code, "CA_BUNDLE_NOT_FOUND")

        self.config.litellm.ca_bundle_path = ""
        self.config.litellm.verify_tls = False
        report4 = center3.run_all(probe_ai_network=False)
        map4 = {c.name: c for c in report4.checks}
        self.assertEqual(map4["corporate_ca_tls"].status, "warning")
        self.assertEqual(map4["corporate_ca_tls"].error_code, "TLS_VERIFICATION_DISABLED")

    def test_diagnostic_preview_and_zip_export_contain_zero_secrets_or_email_bodies(self) -> None:
        # Scenario 28: Plant secrets, confidential email body, attachments, PII, and raw secret error logs
        secret_api_key = "sk-super-secret-bank-key-9999"
        secret_bearer = "corp-jwt-token-8888"
        secret_jira_pat = "jira-pat-secret-7777"
        secret_sql_pw = "P@ssw0rd!Bank#1"
        confidential_body = "CONFIDENTIAL_WIRE_TRANSFER_ACCOUNT_998877"
        confidential_html = "<p>CONFIDENTIAL_WIRE_TRANSFER_ACCOUNT_998877 HTML</p>"
        confidential_quoted = "Quoted confidential memo WIRE_SECRET_QUOTED_4455"
        confidential_memory = "PRIVATE_MEMORY_SALARY_TABLE_7766"
        attachment_filename = "executive_merger_secret_plan.xlsx"
        attachment_content = "BASE64_MERGER_PAYLOAD_SECRET_1122"
        personal_email = "cfo.private@bankcorp.invalid"

        self.secret_store.set_secret("litellm_api_key", secret_api_key)
        self.secret_store.set_secret("jira_token", secret_jira_pat)
        self.secret_store.set_secret("sql_password", secret_sql_pw)

        now_iso = self.clock.iso_utc()
        with self.db.transaction() as conn:
            conn.execute(
                """
                INSERT INTO captured_messages (
                    id, request_id, conversation_id, direction, sender, recipients_json,
                    subject, user_instruction, quoted_content, body_text, body_html,
                    original_timestamp, outlook_message_id, jira_keys_json, attachments_json,
                    status, created_at, metadata_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "cap_1",
                    "req_1",
                    "conv_1",
                    "forward_to_jarvis",
                    personal_email,
                    json.dumps(["jarvis@ai.invalid"]),
                    "Urgent wire",
                    "Remind me tomorrow",
                    confidential_quoted,
                    confidential_body,
                    confidential_html,
                    now_iso,
                    "ol_msg_1",
                    json.dumps(["DEV-100"]),
                    json.dumps([{"filename": attachment_filename, "content": attachment_content}]),
                    "queued",
                    now_iso,
                    json.dumps({"sender": personal_email}),
                ),
            )
            conn.execute(
                """
                INSERT INTO assistant_messages (
                    id, conversation_id, request_id, display_name, sender_address,
                    subject, body_text, body_html, unread, provisional,
                    source_message_id, record_links_json, attachments_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "amsg_1",
                    "conv_1",
                    "req_1",
                    "Jarvis",
                    "jarvis@ai.invalid",
                    "Re: Urgent wire",
                    f"Saved note regarding {confidential_body}",
                    confidential_html,
                    1,
                    0,
                    "cap_1",
                    json.dumps(["rem_1"]),
                    json.dumps([{"filename": attachment_filename}]),
                    now_iso,
                ),
            )
            conn.execute(
                """
                INSERT INTO memories (
                    id, category, title, content, provenance, confidence,
                    pinned, valid, superseded_by, source_ref, metadata_json,
                    revision, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "mem_1",
                    "episodic",
                    "Confidential Note",
                    confidential_memory,
                    "explicit_fact",
                    0.95,
                    1,
                    1,
                    None,
                    "cap_1",
                    "{}",
                    1,
                    now_iso,
                    now_iso,
                ),
            )
            conn.execute(
                """
                INSERT INTO activity_log (
                    id, request_id, component, event_type, summary, duration_ms,
                    model_used, tokens_in, tokens_out, status, error_code, detail_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "act_1",
                    "req_1",
                    "ai.litellm",
                    "request_error",
                    (
                        f"Auth error for {personal_email}: Authorization: Bearer {secret_bearer} "
                        f"api_key={secret_api_key} jira_pat={secret_jira_pat} PWD={{{secret_sql_pw}}}"
                    ),
                    42.5,
                    "gpt-4o-mini",
                    120,
                    0,
                    "error",
                    AI_AUTHENTICATION_FAILED,
                    json.dumps(
                        {
                            "http_status": 401,
                            "body_text": confidential_body,
                            "attachment_content": attachment_content,
                            "attachments": [{"filename": attachment_filename}],
                            "api_key": secret_api_key,
                        }
                    ),
                    now_iso,
                ),
            )
            conn.execute(
                """
                INSERT INTO audit_log (
                    id, correlation_id, actor, action_type, target_id,
                    decision, autonomy_level, approval_id, detail_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "aud_1",
                    "corr_1",
                    personal_email,
                    "send_real_email",
                    "mail_secret_1",
                    "denied",
                    3,
                    None,
                    json.dumps(
                        {
                            "reason": f"Blocked email with token Bearer {secret_bearer}",
                            "body_text": confidential_body,
                            "attachments": [attachment_filename],
                        }
                    ),
                    now_iso,
                ),
            )

        # Plant an application log file containing raw secrets, URL credentials, & PII
        url_secret_pw = "UrlEmbeddedPass9876"
        log_file = self.data_dir / "jarvis.log"
        log_file.write_text(
            "\n".join(
                [
                    f"2026-12-22T09:00:00Z ERROR ai.litellm Failed call key={secret_api_key}",
                    f"2026-12-22T09:00:01Z ERROR http Authorization: Bearer {secret_bearer}",
                    f"2026-12-22T09:00:02Z ERROR jira pat={secret_jira_pat} user={personal_email}",
                    f"2026-12-22T09:00:03Z ERROR sqlserver connect failed PWD={{{secret_sql_pw}}}",
                    f"2026-12-22T09:00:04Z INFO capture body_text={confidential_body}",
                    f"2026-12-22T09:00:05Z ERROR proxy https://svc:{url_secret_pw}@jira.corp.invalid/api tokens_in=120",
                ]
            )
            + "\n",
            encoding="utf-8",
        )

        center = DiagnosticCenter(
            self.config,
            self.secret_store,
            self.db,
            self.clock,
            data_dir=self.data_dir,
            redactor=Redactor(),
        )
        exporter = DiagnosticExporter(
            center,
            self.config,
            self.secret_store,
            self.db,
            redactor=Redactor(),
            log_paths=[log_file],
        )

        preview = exporter.preview_bundle(probe_ai_network=False)
        expected_files = {
            "environment_summary.json",
            "config_sanitized.json",
            "diagnostic_report.json",
            "integration_capabilities.json",
            "activity_and_errors_redacted.json",
            "logs_redacted.txt",
        }
        self.assertEqual(set(preview.keys()), expected_files)

        dest_zip = self.data_dir / "Jarvis-Diagnostics.zip"
        exported_path = exporter.export_zip(dest_zip, probe_ai_network=False)
        self.assertEqual(exported_path, dest_zip)
        self.assertTrue(dest_zip.is_file())

        forbidden_strings = (
            secret_api_key,
            secret_bearer,
            secret_jira_pat,
            secret_sql_pw,
            url_secret_pw,
            confidential_body,
            confidential_html,
            confidential_quoted,
            confidential_memory,
            attachment_filename,
            attachment_content,
            personal_email,
        )

        # Verify deterministic ZIP output across repeated exports with identical state
        dest_zip_2 = self.data_dir / "Jarvis-Diagnostics-Copy.zip"
        exporter.export_zip(dest_zip_2, probe_ai_network=False)
        self.assertEqual(dest_zip.read_bytes(), dest_zip_2.read_bytes())

        # Verify preview matches ZIP contents byte-for-byte, ALL JSON files parse cleanly,
        # and ZERO forbidden strings exist anywhere
        with zipfile.ZipFile(dest_zip, "r") as zf:
            zip_names = set(zf.namelist())
            self.assertEqual(zip_names, expected_files)
            for fname in sorted(expected_files):
                content = zf.read(fname).decode("utf-8")
                self.assertEqual(content, preview[fname], f"Preview mismatch for {fname}")
                if fname.endswith(".json"):
                    parsed = json.loads(content)
                    self.assertIsInstance(parsed, dict)
                for forbidden in forbidden_strings:
                    self.assertNotIn(
                        forbidden,
                        content,
                        f"Leaked forbidden string {forbidden!r} inside {fname}",
                    )

        # Safe non-secret metric fields stay intact (e.g. tokens_in=120, token_budget_per_request)
        self.assertIn("tokens_in=120", preview["logs_redacted.txt"])
        cfg_json = json.loads(preview["config_sanitized.json"])
        self.assertEqual(cfg_json["litellm"]["token_budget_per_request"], 8000)
        self.assertEqual(cfg_json["virtual_identity"]["email"], "jarvis@ai.invalid")

        # Verify JSON files parse cleanly and preserve safe diagnostic metadata
        diag_json = json.loads(preview["diagnostic_report.json"])
        self.assertEqual(len(diag_json["checks"]), len(EXPECTED_29_CHECKS))
        act_json = json.loads(preview["activity_and_errors_redacted.json"])
        self.assertEqual(len(act_json["activity_log"]), 1)
        self.assertEqual(act_json["activity_log"][0]["error_code"], AI_AUTHENTICATION_FAILED)
        self.assertEqual(act_json["activity_log"][0]["tokens_in"], 120)
        self.assertEqual(len(act_json["audit_log"]), 1)
        self.assertEqual(act_json["audit_log"][0]["decision"], "denied")

        # Verify exported ZIP ACL is restricted to current user SID
        sid_str = current_user_sid()
        sec_info = win32security.GetNamedSecurityInfo(
            str(dest_zip),
            win32security.SE_FILE_OBJECT,
            win32security.DACL_SECURITY_INFORMATION,
        )
        zip_dacl = sec_info.GetSecurityDescriptorDacl()
        self.assertEqual(zip_dacl.GetAceCount(), 1)
        _, _, zip_ace_sid = zip_dacl.GetAce(0)
        self.assertEqual(win32security.ConvertSidToStringSid(zip_ace_sid), sid_str)


if __name__ == "__main__":
    unittest.main()
