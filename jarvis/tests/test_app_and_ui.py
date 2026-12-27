from __future__ import annotations

from datetime import datetime, timezone
import http.client
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib.parse import urlparse
import uuid
import zipfile

import requests

from jarvis.app import JarvisHost
from jarvis.core.clock import SimulatedClock
from jarvis.ipc.named_pipe import NamedPipeClient
from jarvis.ipc.protocol import build_request
from jarvis.ui.desktop_window import DesktopWindowLauncher
from jarvis.ui.tray import SystemTrayHost


class TestAppAndUI(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="jarvis_t10_")
        self.data_dir = Path(self._tmpdir.name) / "jarvis_data"
        self.clock = SimulatedClock(
            datetime(2026, 12, 23, 8, 0, tzinfo=timezone.utc),
            tz_name="Asia/Tehran",
        )

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _unique_pipe_name(self) -> str:
        return rf"\\.\pipe\JarvisTest_{uuid.uuid4().hex[:12]}"

    def _auth_headers(self, host: JarvisHost) -> dict[str, str]:
        return {"Authorization": f"Bearer {host.session_token}"}

    def test_host_startup_non_blocking_auth_and_static_assets(self) -> None:
        baseline_threads = {t.ident for t in threading.enumerate() if t.is_alive()}
        pipe_name = self._unique_pipe_name()

        host = JarvisHost(
            self.data_dir,
            mode="simulation",
            clock=self.clock,
            enable_ipc=True,
            enable_http=True,
            http_port=0,
            pipe_name=pipe_name,
            start_scheduler=True,
            start_hermes_async=False,
        )
        t0 = time.perf_counter()
        host.start()
        startup_elapsed = time.perf_counter() - t0
        try:
            self.assertLess(startup_elapsed, 5.0)
            self.assertIn("127.0.0.1", host.dashboard_url)
            self.assertIn(f"token={host.session_token}", host.dashboard_url)
            self.assertTrue(host.http_server is not None)
            self.assertEqual(host.http_server.host, "127.0.0.1")

            with requests.Session() as sess:
                # Unauthenticated /api/overview MUST fail with 401
                unauth = sess.get(f"{host.base_url}/api/overview", timeout=5)
                self.assertEqual(unauth.status_code, 401)
                self.assertEqual(unauth.headers.get("X-Content-Type-Options"), "nosniff")
                self.assertEqual(unauth.headers.get("X-Frame-Options"), "DENY")
                self.assertEqual(unauth.headers.get("Referrer-Policy"), "no-referrer")
                self.assertIn("default-src 'self'", unauth.headers.get("Content-Security-Policy", ""))

                # Authenticated /api/overview MUST return 200 with explicit mode & separate Hermes/LiteLLM health
                auth = sess.get(
                    f"{host.base_url}/api/overview",
                    headers=self._auth_headers(host),
                    timeout=5,
                )
                self.assertEqual(auth.status_code, 200)
                overview = auth.json()
                self.assertEqual(overview["mode"], "simulation")
                self.assertIn("hermes", overview)
                self.assertIn("litellm", overview)
                self.assertEqual(overview["hermes"]["component"], "hermes")
                self.assertEqual(overview["litellm"]["component"], "litellm")
                self.assertIn("outlook", overview)
                self.assertIn("scheduler", overview)

                # Static HTML/CSS/JS assertions (Modern Web Guidance + zero external CDNs)
                html_resp = sess.get(host.dashboard_url, timeout=5)
                self.assertEqual(html_resp.status_code, 200)
                self.assertIn("jarvis_session=", html_resp.headers.get("Set-Cookie", ""))
                html = html_resp.text
                self.assertIn('<meta name="color-scheme" content="light dark">', html)
                self.assertIn("<dialog", html)
                self.assertNotIn('role="dialog"', html)
                self.assertNotIn("aria-modal", html)
                self.assertNotIn("https://", html)
                self.assertNotIn("http://", html)

                # Cookie bootstrap enables authenticated API access without Bearer header
                cookie_overview = sess.get(f"{host.base_url}/api/overview", timeout=5)
                self.assertEqual(cookie_overview.status_code, 200)

                css_resp = sess.get(f"{host.base_url}/styles.css", timeout=5)
                self.assertEqual(css_resp.status_code, 200)
                css = css_resp.text
                self.assertIn("light-dark(", css)
                self.assertIn("overscroll-behavior: contain", css)
                self.assertIn("dialog::backdrop", css)
                self.assertIn("@container", css)
                self.assertNotIn("https://", css)

                js_resp = sess.get(f"{host.base_url}/app.js", timeout=5)
                self.assertEqual(js_resp.status_code, 200)
                js = js_resp.text
                self.assertIn("showModal", js)
                self.assertIn("returnValue", js)
                self.assertNotIn("https://", js)
        finally:
            host.stop()

        # Verify zero leaked threads after clean stop()
        deadline = time.monotonic() + 2.0
        leaked = []
        while time.monotonic() < deadline:
            leaked = [
                t
                for t in threading.enumerate()
                if t.is_alive() and t.ident not in baseline_threads
            ]
            if not leaked:
                break
            time.sleep(0.05)
        self.assertEqual(leaked, [], f"Leaked threads after JarvisHost.stop(): {leaked}")

    def test_ui_api_forward_capture_reply_memory_objectives_and_approvals(self) -> None:
        pipe_name = self._unique_pipe_name()
        with JarvisHost(
            self.data_dir,
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            pipe_name=pipe_name,
            start_scheduler=False,
        ) as host:
            headers = self._auth_headers(host)
            with requests.Session() as sess:
                # 1. Forward to Jarvis (English compound Remember + Remind)
                fwd_en = sess.post(
                    f"{host.base_url}/api/capture/forward",
                    headers=headers,
                    json={
                        "user_instruction": "Remember this and remind me tomorrow at 10.",
                        "original_email": {
                            "subject": "DEV-1004 Launch Readiness",
                            "sender": "pm@corp.invalid",
                            "body_text": "Please track DEV-1004 readiness.",
                        },
                    },
                    timeout=5,
                )
                self.assertIn(fwd_en.status_code, (200, 202))
                en_data = fwd_en.json()
                self.assertIn(en_data["status"], ("queued", "completed"))
                en_conv_id = en_data["conversation_id"]
                self.assertTrue(en_conv_id)
                self.assertTrue(en_data["reminder_ids"])
                self.assertTrue(en_data["memory_ids"])
                orig_rem = host.scheduler.get_reminder(en_data["reminder_ids"][0])
                self.assertIsNotNone(orig_rem)
                assert orig_rem is not None
                orig_due = orig_rem.due_at_utc

                # 2. Forward to Jarvis (Persian RTL)
                fwd_fa = sess.post(
                    f"{host.base_url}/api/capture/forward",
                    headers=headers,
                    json={
                        "user_instruction": "فردا ساعت ۱۰ یادآوری کن دربارهٔ گزارش اسپرینت",
                    },
                    timeout=5,
                )
                self.assertIn(fwd_fa.status_code, (200, 202))
                fa_data = fwd_fa.json()
                self.assertIn(fa_data["status"], ("queued", "completed"))
                fa_conv_id = fa_data["conversation_id"]

                # 3. GET /api/conversations & /api/inbox confirm replies + RTL markup
                convs_resp = sess.get(f"{host.base_url}/api/conversations", headers=headers, timeout=5)
                self.assertEqual(convs_resp.status_code, 200)
                conv_ids = {c["id"] for c in convs_resp.json()["conversations"]}
                self.assertIn(en_conv_id, conv_ids)
                self.assertIn(fa_conv_id, conv_ids)

                conv_detail = sess.get(
                    f"{host.base_url}/api/conversations/{fa_conv_id}",
                    headers=headers,
                    timeout=5,
                )
                self.assertEqual(conv_detail.status_code, 200)
                fa_msgs = conv_detail.json()["assistant_messages"]
                self.assertTrue(fa_msgs)
                self.assertIn('dir="rtl" lang="fa"', fa_msgs[0]["body_html"])

                inbox_resp = sess.get(f"{host.base_url}/api/inbox", headers=headers, timeout=5)
                self.assertEqual(inbox_resp.status_code, 200)
                inbox_msgs = inbox_resp.json()["messages"]
                self.assertGreaterEqual(len(inbox_msgs), 2)
                mark_read = sess.post(
                    f"{host.base_url}/api/inbox/{inbox_msgs[0]['id']}/read",
                    headers=headers,
                    json={"read": True},
                    timeout=5,
                )
                self.assertEqual(mark_read.status_code, 200)
                self.assertTrue(mark_read.json()["ok"])

                # 4. POST /api/capture/reply ("Postpone this until next Monday.") updates existing reminder
                reply_resp = sess.post(
                    f"{host.base_url}/api/capture/reply",
                    headers=headers,
                    json={
                        "conversation_id": en_conv_id,
                        "user_instruction": "Postpone this until next Monday.",
                    },
                    timeout=5,
                )
                self.assertIn(reply_resp.status_code, (200, 202))
                updated_rem = host.scheduler.get_reminder(orig_rem.id)
                self.assertIsNotNone(updated_rem)
                assert updated_rem is not None
                self.assertNotEqual(updated_rem.due_at_utc, orig_due)
                self.assertEqual(updated_rem.superseded_due_at_utc, orig_due)

                # 5. Memory: search, add, pin, delete (purges FTS5!)
                mem_add = sess.post(
                    f"{host.base_url}/api/memory",
                    headers=headers,
                    json={
                        "category": "decision",
                        "title": "Architecture Freeze Policy",
                        "content": "Keep API gateway frozen until Q4 audit completes for DEV-1004.",
                        "source_ref": "email:arch-01",
                    },
                    timeout=5,
                )
                self.assertEqual(mem_add.status_code, 201)
                mem_id = mem_add.json()["memory"]["id"]

                mem_search = sess.get(
                    f"{host.base_url}/api/memory",
                    headers=headers,
                    params={"q": "Architecture Freeze"},
                    timeout=5,
                )
                self.assertEqual(mem_search.status_code, 200)
                hit_ids = [item["id"] for item in mem_search.json()["items"]]
                self.assertIn(mem_id, hit_ids)

                mem_pin = sess.patch(
                    f"{host.base_url}/api/memory/{mem_id}",
                    headers=headers,
                    json={"pinned": True},
                    timeout=5,
                )
                self.assertEqual(mem_pin.status_code, 200)
                self.assertTrue(mem_pin.json()["memory"]["pinned"])

                mem_del = sess.delete(
                    f"{host.base_url}/api/memory/{mem_id}",
                    headers=headers,
                    timeout=5,
                )
                self.assertEqual(mem_del.status_code, 200)
                self.assertTrue(mem_del.json()["deleted"])

                # Verify FTS5 purged
                mem_after_del = sess.get(
                    f"{host.base_url}/api/memory",
                    headers=headers,
                    params={"q": "Architecture Freeze"},
                    timeout=5,
                )
                self.assertEqual(mem_after_del.status_code, 200)
                self.assertNotIn(mem_id, [item["id"] for item in mem_after_del.json()["items"]])
                with host.db.transaction() as conn:
                    fts_count = conn.execute(
                        "SELECT COUNT(*) FROM memories_fts WHERE memory_id = ?",
                        (mem_id,),
                    ).fetchone()[0]
                self.assertEqual(fts_count, 0)

                # 6. Objectives: create -> list -> pause -> resume -> evaluate -> patch -> cancel
                obj = host.objective_store.create_objective(
                    title="Monitor DEV-1004 Predecessors",
                    original_instruction="Notify when all predecessors of DEV-1004 are closed",
                    conversation_id=en_conv_id,
                    monitoring_spec={"type": "all_predecessors_closed", "issue_key": "DEV-1004"},
                )
                host.objective_store.transition(obj.id, "active", "Activated for monitoring")

                objs_resp = sess.get(f"{host.base_url}/api/objectives", headers=headers, timeout=5)
                self.assertEqual(objs_resp.status_code, 200)
                self.assertIn(obj.id, [o["id"] for o in objs_resp.json()["objectives"]])

                pause_resp = sess.post(
                    f"{host.base_url}/api/objectives/{obj.id}/pause",
                    headers=headers,
                    json={"reason": "Hold review"},
                    timeout=5,
                )
                self.assertEqual(pause_resp.status_code, 200)
                self.assertEqual(pause_resp.json()["objective"]["state"], "paused")

                resume_resp = sess.post(
                    f"{host.base_url}/api/objectives/{obj.id}/resume",
                    headers=headers,
                    json={},
                    timeout=5,
                )
                self.assertEqual(resume_resp.status_code, 200)
                self.assertEqual(resume_resp.json()["objective"]["state"], "active")

                eval_resp = sess.post(
                    f"{host.base_url}/api/objectives/{obj.id}/evaluate",
                    headers=headers,
                    json={},
                    timeout=5,
                )
                self.assertEqual(eval_resp.status_code, 200)
                self.assertTrue(eval_resp.json()["ok"])

                patch_resp = sess.patch(
                    f"{host.base_url}/api/objectives/{obj.id}",
                    headers=headers,
                    json={"deadline_utc": "2026-12-30T12:00:00+00:00"},
                    timeout=5,
                )
                self.assertEqual(patch_resp.status_code, 200)
                self.assertIn("2026-12-30", patch_resp.json()["objective"]["deadline_utc"])

                cancel_resp = sess.post(
                    f"{host.base_url}/api/objectives/{obj.id}/cancel",
                    headers=headers,
                    json={"reason": "No longer required"},
                    timeout=5,
                )
                self.assertEqual(cancel_resp.status_code, 200)
                self.assertEqual(cancel_resp.json()["objective"]["state"], "cancelled")

                # 7. Approvals: create pending -> edit voids old & creates new -> approve new -> reject another
                apr1 = host.approvals.create_approval(
                    action_type="send_real_email",
                    target_id="draft_001",
                    payload={"to": ["pm@corp.invalid"], "subject": "Status", "body": "Initial"},
                )
                apr2 = host.approvals.create_approval(
                    action_type="modify_jira_issue",
                    target_id="DEV-1004",
                    payload={"status": "Done"},
                )

                list_apr = sess.get(f"{host.base_url}/api/approvals", headers=headers, timeout=5)
                self.assertEqual(list_apr.status_code, 200)
                self.assertGreaterEqual(list_apr.json()["pending_count"], 2)

                edit_apr = sess.post(
                    f"{host.base_url}/api/approvals/{apr1.id}/edit",
                    headers=headers,
                    json={
                        "payload": {
                            "to": ["pm@corp.invalid"],
                            "subject": "Status Revised",
                            "body": "Updated safely",
                        }
                    },
                    timeout=5,
                )
                self.assertEqual(edit_apr.status_code, 200)
                new_apr_id = edit_apr.json()["approval"]["id"]
                self.assertNotEqual(new_apr_id, apr1.id)
                old_rec = host.approvals.get_approval(apr1.id)
                self.assertIsNotNone(old_rec)
                assert old_rec is not None
                self.assertEqual(old_rec.status, "voided")
                self.assertEqual(old_rec.superseded_by, new_apr_id)

                approve_new = sess.post(
                    f"{host.base_url}/api/approvals/{new_apr_id}/approve",
                    headers=headers,
                    json={"reason": "Reviewed and confirmed"},
                    timeout=5,
                )
                self.assertEqual(approve_new.status_code, 200)
                self.assertEqual(approve_new.json()["approval"]["status"], "approved")

                reject_other = sess.post(
                    f"{host.base_url}/api/approvals/{apr2.id}/reject",
                    headers=headers,
                    json={"reason": "Keep Jira read-only"},
                    timeout=5,
                )
                self.assertEqual(reject_other.status_code, 200)
                self.assertEqual(reject_other.json()["approval"]["status"], "rejected")

                # 8. Activity, Daily Briefing, Knowledge QA, Agents, Mixed-Recipient Check
                act_resp = sess.get(f"{host.base_url}/api/activity", headers=headers, timeout=5)
                self.assertEqual(act_resp.status_code, 200)
                self.assertIn("activity", act_resp.json())

                brief_resp = sess.post(
                    f"{host.base_url}/api/briefings/daily",
                    headers=headers,
                    json={"deliver_to_inbox": True, "language": "en"},
                    timeout=5,
                )
                self.assertEqual(brief_resp.status_code, 200)
                self.assertEqual(brief_resp.json()["briefing"]["kind"], "daily")

                qa_resp = sess.post(
                    f"{host.base_url}/api/knowledge/ask",
                    headers=headers,
                    json={"question": "DEV-1004"},
                    timeout=5,
                )
                self.assertEqual(qa_resp.status_code, 200)
                self.assertIn("answer_text", qa_resp.json())
                self.assertIn("citations", qa_resp.json())

                mixed_resp = sess.post(
                    f"{host.base_url}/api/capture/mixed-check",
                    headers=headers,
                    json={
                        "recipients": ["jarvis@ai.invalid", "colleague@corp.invalid"],
                        "subject": "Mixed test",
                        "body": "Test body",
                    },
                    timeout=5,
                )
                self.assertEqual(mixed_resp.status_code, 200)
                self.assertTrue(mixed_resp.json()["blocked"])
                self.assertEqual(mixed_resp.json()["sanitized_draft"]["to"], ["colleague@corp.invalid"])

    def test_ui_api_settings_secrets_never_returned_and_diagnostics_export(self) -> None:
        secret_value = "sk-ui-secret-4444"
        with JarvisHost(
            self.data_dir,
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=False,
        ) as host:
            headers = self._auth_headers(host)
            with requests.Session() as sess:
                put_resp = sess.put(
                    f"{host.base_url}/api/settings",
                    headers=headers,
                    json={
                        "litellm": {"default_model": "gpt-4o-mini"},
                        "litellm_api_key": secret_value,
                        "ui": {"theme": "dark", "language": "fa"},
                    },
                    timeout=5,
                )
                self.assertEqual(put_resp.status_code, 200)
                self.assertNotIn(secret_value, put_resp.text)

                get_resp = sess.get(f"{host.base_url}/api/settings", headers=headers, timeout=5)
                self.assertEqual(get_resp.status_code, 200)
                self.assertNotIn(secret_value, get_resp.text)
                settings_data = get_resp.json()
                self.assertTrue(settings_data["secrets_status"]["litellm_api_key"])
                self.assertEqual(settings_data["config"]["ui"]["theme"], "dark")
                self.assertEqual(host.secret_store.get_secret("litellm_api_key"), secret_value)

                # config.json on disk must NOT contain plaintext secret
                config_text = host.config_manager.path.read_text(encoding="utf-8")
                self.assertNotIn(secret_value, config_text)

                # Diagnostics run + preview + sanitized ZIP export
                diag_run = sess.get(
                    f"{host.base_url}/api/diagnostics/run",
                    headers=headers,
                    timeout=10,
                )
                self.assertEqual(diag_run.status_code, 200)
                report = diag_run.json()
                self.assertEqual(len(report["checks"]), 29)
                self.assertNotIn(secret_value, diag_run.text)

                diag_prev = sess.get(
                    f"{host.base_url}/api/diagnostics/preview",
                    headers=headers,
                    timeout=10,
                )
                self.assertEqual(diag_prev.status_code, 200)
                self.assertNotIn(secret_value, diag_prev.text)
                self.assertIn("diagnostic_report.json", diag_prev.json()["files"])

                diag_exp = sess.post(
                    f"{host.base_url}/api/diagnostics/export",
                    headers=headers,
                    json={"probe_ai_network": False},
                    timeout=10,
                )
                self.assertEqual(diag_exp.status_code, 200)
                zip_path = Path(diag_exp.json()["zip_path"])
                self.assertTrue(zip_path.is_file())
                with zipfile.ZipFile(zip_path, "r") as zf:
                    names = zf.namelist()
                    self.assertIn("diagnostic_report.json", names)
                    for name in names:
                        content = zf.read(name).decode("utf-8", errors="replace")
                        self.assertNotIn(secret_value, content)

                # Backup & restore roundtrip via HTTP API
                bkp_resp = sess.post(
                    f"{host.base_url}/api/backup",
                    headers=headers,
                    json={"label": "ui_test"},
                    timeout=5,
                )
                self.assertEqual(bkp_resp.status_code, 200)
                bkp_path = Path(bkp_resp.json()["backup_path"])
                self.assertTrue(bkp_path.is_file())

                rest_resp = sess.post(
                    f"{host.base_url}/api/restore",
                    headers=headers,
                    json={"backup_file": str(bkp_path)},
                    timeout=5,
                )
                self.assertEqual(rest_resp.status_code, 200)
                self.assertTrue(rest_resp.json()["ok"])

    def test_named_pipe_wired_through_jarvis_host_and_tray_callbacks(self) -> None:
        pipe_name = self._unique_pipe_name()
        with JarvisHost(
            self.data_dir,
            mode="simulation",
            clock=self.clock,
            enable_ipc=True,
            enable_http=True,
            http_port=0,
            pipe_name=pipe_name,
            start_scheduler=True,
        ) as host:
            client = NamedPipeClient(pipe_name, timeout_ms=5000)

            # 1. Ping over live Named Pipe
            ping_resp = client.send_request(build_request("ping", {}))
            self.assertTrue(ping_resp["ok"])
            self.assertEqual(ping_resp["status"], "ok")
            self.assertTrue(ping_resp["data"]["pong"])

            # 2. Forward to Jarvis using flat C# PipeCaptureRequest JSON layout
            req_id = f"ipc_{uuid.uuid4().hex[:10]}"
            fwd_resp = client.send_request(
                {
                    "request_id": req_id,
                    "action": "forward_to_jarvis",
                    "target_identity": "jarvis@ai.invalid",
                    "user_instruction": "Remember this and remind me tomorrow at 10.",
                    "outlook_message_id": "ol_msg_99",
                    "subject": "Quarterly Audit Follow-up",
                    "sender": "audit@corp.invalid",
                    "original_timestamp": "2026-12-23T07:45:00+00:00",
                    "quoted_body": "Please confirm audit sign-off.",
                }
            )
            self.assertTrue(fwd_resp["ok"])
            self.assertEqual(fwd_resp["status"], "queued")
            self.assertEqual(fwd_resp["request_id"], req_id)
            # Top-level C# PipeAck compatibility fields MUST be populated
            self.assertTrue(fwd_resp["conversation_id"])
            self.assertEqual(fwd_resp["error_code"], "")
            self.assertEqual(fwd_resp["error_message"], "")

            # Verify durable capture exists in SQLite
            captured = host.capture_service.get_captured_by_request_id(req_id)
            self.assertIsNotNone(captured)

            # Wait briefly for async execution to finish cleanly
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                task = host.get_request_status(req_id)
                if task and task["done"]:
                    break
                time.sleep(0.05)

            # 3. Exercise SystemTrayHost callbacks & DesktopWindowLauncher in headless mode
            opened: list[str] = []
            launcher = DesktopWindowLauncher(self.data_dir / "ui_profile", headless=True)
            launch_res = launcher.open(host.dashboard_url)
            self.assertFalse(launch_res["launched"])
            self.assertEqual(launch_res["method"], "headless_suppressed")

            host.approvals.create_approval(
                action_type="send_real_email",
                target_id="draft_tray",
                payload={"to": ["lead@corp.invalid"], "subject": "Tray Test"},
            )
            diag_runs: list[dict] = []
            exited: list[bool] = []
            tray = SystemTrayHost(
                on_open=lambda: opened.append("open"),
                on_quick_instruction=lambda: opened.append("quick"),
                on_pause=host.pause_automation,
                on_resume=host.resume_automation,
                on_pending_approvals=lambda: opened.append("approvals"),
                on_run_diagnostics=lambda: diag_runs.append(
                    host.diagnostic_center.run_all(probe_ai_network=False).to_dict()
                ),
                on_exit=lambda: exited.append(True),
                pending_approvals_count=lambda: len(host.approvals.list_approvals(status="pending")),
                is_automation_paused=host.is_automation_paused,
                headless=True,
            )
            tray.start()
            try:
                menu = tray.get_menu_items()
                self.assertEqual(len(menu), 7)
                labels = [item["label"] for item in menu]
                self.assertTrue(any("Pending Approvals (1)" in lbl for lbl in labels))

                tray.invoke_command("pause_automation")
                self.assertTrue(host.is_automation_paused())

                tray.invoke_command("resume_automation")
                self.assertFalse(host.is_automation_paused())

                tray.invoke_command("run_diagnostics")
                self.assertEqual(len(diag_runs), 1)
                self.assertEqual(len(diag_runs[0]["checks"]), 29)

                tray.invoke_command("open_jarvis")
                tray.invoke_command("quick_instruction")
                tray.invoke_command("pending_approvals")
                tray.invoke_command("exit")
                self.assertEqual(opened, ["open", "quick", "approvals"])
                self.assertEqual(exited, [True])

                self.assertTrue(tray.show_notification("Jarvis", "Reminder fired"))
                self.assertEqual(len(tray.recent_notifications), 1)
            finally:
                tray.stop()

    def test_sse_request_stream_and_cancellation(self) -> None:
        with JarvisHost(
            self.data_dir,
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=False,
        ) as host:
            headers = self._auth_headers(host)

            # Inject a slow streaming coordinator hook to test live SSE deltas AND cancellation cleanly
            started_ev = threading.Event()
            orig_coordinate = host.coordinator_router.coordinate

            def _slow_coordinate(req):
                started_ev.set()
                if req.stream_callback is not None:
                    req.stream_callback("Provisional chunk 1...")
                for _ in range(40):
                    if req.cancel_event is not None and req.cancel_event.is_set():
                        from jarvis.ai.contracts import CoordinatorResult, REQUEST_CANCELLED

                        return CoordinatorResult(
                            kind="failure",
                            request_id=req.request_id,
                            failure_code=REQUEST_CANCELLED,
                            failure_message="Cancelled by user.",
                            coordinator_backend="simulator",
                            provisional_streamed=True,
                        )
                    time.sleep(0.025)
                return orig_coordinate(req)

            host.coordinator_router.coordinate = _slow_coordinate  # type: ignore[method-assign]

            with requests.Session() as sess:
                submit = sess.post(
                    f"{host.base_url}/api/capture/forward",
                    headers=headers,
                    json={
                        "user_instruction": "Summarize the sprint risks in detail",
                        "async": True,
                    },
                    timeout=5,
                )
                self.assertEqual(submit.status_code, 202)
                req_id = submit.json()["request_id"]
                self.assertEqual(submit.json()["status"], "queued")

                self.assertTrue(started_ev.wait(timeout=3.0))

                # Open SSE stream in a separate thread while triggering cancellation
                sse_events: list[tuple[str, dict]] = []
                sse_error: list[BaseException] = []

                def _read_sse() -> None:
                    parsed = urlparse(host.base_url)
                    conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=5)
                    try:
                        conn.request(
                            "GET",
                            f"/api/requests/{req_id}/stream?token={host.session_token}",
                        )
                        resp = conn.getresponse()
                        self.assertEqual(resp.status, 200)
                        current_event = "message"
                        while True:
                            raw_line = resp.readline()
                            if not raw_line:
                                break
                            line = raw_line.decode("utf-8", errors="replace").strip()
                            if line.startswith("event:"):
                                current_event = line.split(":", 1)[1].strip()
                            elif line.startswith("data:"):
                                payload = json.loads(line.split(":", 1)[1].strip())
                                sse_events.append((current_event, payload))
                                if current_event == "done":
                                    break
                    except BaseException as exc:
                        sse_error.append(exc)
                    finally:
                        conn.close()

                sse_thread = threading.Thread(target=_read_sse, daemon=True)
                sse_thread.start()

                time.sleep(0.1)
                cancel_resp = sess.post(
                    f"{host.base_url}/api/requests/{req_id}/cancel",
                    headers=headers,
                    timeout=5,
                )
                self.assertEqual(cancel_resp.status_code, 200)
                self.assertTrue(cancel_resp.json()["cancelled"])

                sse_thread.join(timeout=4.0)
                self.assertFalse(sse_thread.is_alive())
                self.assertEqual(sse_error, [])

                event_names = [ev for ev, _ in sse_events]
                self.assertIn("delta", event_names)
                self.assertIn("done", event_names)

                status_resp = sess.get(
                    f"{host.base_url}/api/requests/{req_id}",
                    headers=headers,
                    timeout=5,
                )
                self.assertEqual(status_resp.status_code, 200)
                self.assertEqual(status_resp.json()["state"], "cancelled")
                self.assertTrue(status_resp.json()["done"])

    def test_cli_version_and_diagnose_entrypoints(self) -> None:
        env = {"PYTHONPATH": "src;.", **dict(__import__("os").environ)}
        repo_root = Path(__file__).resolve().parents[1]

        ver = subprocess.run(
            [sys.executable, "-m", "jarvis", "--version"],
            cwd=str(repo_root),
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(ver.returncode, 0, ver.stderr)
        self.assertIn("Jarvis ", ver.stdout)

        diag = subprocess.run(
            [
                sys.executable,
                "-m",
                "jarvis",
                "--data-dir",
                str(self.data_dir / "cli_diag"),
                "--mode",
                "simulation",
                "--headless",
                "--diagnose",
            ],
            cwd=str(repo_root),
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        self.assertEqual(diag.returncode, 0, diag.stderr)
        parsed = json.loads(diag.stdout)
        self.assertEqual(parsed["mode"], "simulation")
        self.assertEqual(len(parsed["checks"]), 29)

    def test_production_guard_agents_automation_and_preserved_input(self) -> None:
        from jarvis.ui.server import DashboardHttpServer

        # 1. DashboardHttpServer strictly forbids non-127.0.0.1 bindings
        with self.assertRaises(ValueError):
            DashboardHttpServer(None, host="0.0.0.0", port=0, session_token="tok")  # type: ignore[arg-type]

        # 2. Production mode NEVER attaches simulated adapters & forbids simulator backend
        with JarvisHost(
            self.data_dir / "prod_host",
            mode="production",
            clock=self.clock,
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=False,
        ) as prod_host:
            x_headers = {"X-Jarvis-Token": prod_host.session_token}
            with requests.Session() as sess:
                ov = sess.get(f"{prod_host.base_url}/api/overview", headers=x_headers, timeout=5)
                self.assertEqual(ov.status_code, 200)
                ov_data = ov.json()
                self.assertEqual(ov_data["mode"], "production")
                for name, st in ov_data["adapters"].items():
                    self.assertNotEqual(st["state"], "simulated", f"Adapter {name} simulated in production!")

                # Refuses simulator coordinator backend in production
                bad_cfg = sess.post(
                    f"{prod_host.base_url}/api/agents/config",
                    headers=x_headers,
                    json={"coordinator_backend": "simulator"},
                    timeout=5,
                )
                self.assertEqual(bad_cfg.status_code, 403)

                # Invalid virtual identity preserves user draft input
                bad_fwd = sess.post(
                    f"{prod_host.base_url}/api/capture/forward",
                    headers=x_headers,
                    json={
                        "target_identity": "nonexistent@ai.invalid",
                        "user_instruction": "Keep my draft text safe!",
                    },
                    timeout=5,
                )
                self.assertEqual(bad_fwd.status_code, 400)
                self.assertEqual(
                    bad_fwd.json()["preserved_input"]["user_instruction"],
                    "Keep my draft text safe!",
                )

                # Agents list & config toggle, Automation pause/resume, Wizard completion, Weekly briefing
                agents = sess.get(f"{prod_host.base_url}/api/agents", headers=x_headers, timeout=5)
                self.assertEqual(agents.status_code, 200)
                self.assertEqual(len(agents.json()["roles"]), 6)

                upd_agents = sess.post(
                    f"{prod_host.base_url}/api/agents/config",
                    headers=x_headers,
                    json={"virtual_identities": [{"email": "critic@ai.invalid", "enabled": False}]},
                    timeout=5,
                )
                self.assertEqual(upd_agents.status_code, 200)
                critic_ident = [
                    i for i in upd_agents.json()["virtual_identities"] if i["email"] == "critic@ai.invalid"
                ][0]
                self.assertFalse(critic_ident["enabled"])

                p_res = sess.post(f"{prod_host.base_url}/api/automation/pause", headers=x_headers, timeout=5)
                self.assertEqual(p_res.status_code, 200)
                self.assertTrue(p_res.json()["automation_paused"])
                r_res = sess.post(f"{prod_host.base_url}/api/automation/resume", headers=x_headers, timeout=5)
                self.assertEqual(r_res.status_code, 200)
                self.assertFalse(r_res.json()["automation_paused"])

                wiz = sess.post(
                    f"{prod_host.base_url}/api/settings/complete-wizard",
                    headers=x_headers,
                    json={"ui": {"language": "en"}},
                    timeout=5,
                )
                self.assertEqual(wiz.status_code, 200)
                self.assertTrue(wiz.json()["config"]["ui"]["first_run_completed"])

                wk = sess.post(
                    f"{prod_host.base_url}/api/briefings/weekly",
                    headers=x_headers,
                    json={"deliver_to_inbox": True, "language": "fa"},
                    timeout=5,
                )
                self.assertEqual(wk.status_code, 200)
                self.assertEqual(wk.json()["briefing"]["kind"], "weekly")

                test_ol = sess.post(f"{prod_host.base_url}/api/settings/test-outlook", headers=x_headers, json={}, timeout=5)
                self.assertEqual(test_ol.status_code, 200)
                test_hm = sess.post(f"{prod_host.base_url}/api/settings/test-hermes", headers=x_headers, json={"start": False}, timeout=5)
                self.assertEqual(test_hm.status_code, 200)
                self.assertEqual(test_hm.json()["hermes"]["component"], "hermes")

    def test_production_sim_coordinator_absent_and_validated_before_secrets(self) -> None:
        with JarvisHost(
            self.data_dir / "prod_no_sim",
            mode="production",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
        ) as host:
            self.assertIsNone(host.sim_coordinator)
            self.assertIsNone(host.coordinator_router.sim_coord)

            # Seed an existing DPAPI secret and confirm invalid update_settings neither writes new nor deletes old secrets
            host.secret_store.set_secret("litellm_api_key", "sk-keep-original-9999")
            with self.assertRaises(Exception):
                host.update_settings(
                    {
                        "mode": "production",
                        "coordinator_backend": "simulator",
                        "litellm_api_key": "sk-should-not-write",
                        "jira_token": "tok-should-not-write",
                        "delete_secrets": ["litellm_api_key"],
                    }
                )
            self.assertEqual(
                host.secret_store.get_secret("litellm_api_key"),
                "sk-keep-original-9999",
            )
            self.assertIsNone(host.secret_store.get_secret("jira_token"))
            self.assertIsNone(host.sim_coordinator)
            self.assertIsNone(host.coordinator_router.sim_coord)

            # Mode switch production -> simulation instantiates SimulatorCoordinator on host & router
            host.update_settings({"mode": "simulation"})
            self.assertIsNotNone(host.sim_coordinator)
            self.assertIs(host.coordinator_router.sim_coord, host.sim_coordinator)

            # Mode switch simulation -> production clears SimulatorCoordinator on host & router
            host.update_settings({"mode": "production", "coordinator_backend": "auto"})
            self.assertIsNone(host.sim_coordinator)
            self.assertIsNone(host.coordinator_router.sim_coord)

    def test_locked_db_restore_upgrades_v1_backup_to_current_schema(self) -> None:
        from jarvis.storage.backup import create_backup
        from jarvis.storage.database import JarvisDatabase
        from jarvis.storage.migrations import SCHEMA_VERSION

        # Build an older v1 SQLite database with persisted v1 data + verified backup manifest
        v1_dir = self.data_dir / "v1_source"
        v1_db_path = v1_dir / "jarvis.db"
        v1_db = JarvisDatabase(v1_db_path, target_version=1, clock=self.clock)
        try:
            self.assertEqual(v1_db.schema_version(), 1)
            with v1_db.transaction() as conn:
                conn.execute(
                    """
                    INSERT INTO conversations (
                        id, subject, external_conversation_id, virtual_identity,
                        status, revision, created_at, updated_at, metadata_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        "conv_v1_legacy",
                        "Legacy V1 Thread",
                        "",
                        "jarvis@ai.invalid",
                        "open",
                        1,
                        self.clock.iso_utc(),
                        self.clock.iso_utc(),
                        "{}",
                    ),
                )
            v1_backup_path = create_backup(v1_db_path, v1_dir / "backups", label="v1_legacy")
        finally:
            v1_db.close()

        with JarvisHost(
            self.data_dir / "restore_target",
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=True,
        ) as host:
            # Hammer DB reads concurrently while restoring v1 backup to prove lock safety on Windows
            stop_readers = threading.Event()
            reader_errors: list[BaseException] = []

            def _reader_loop() -> None:
                while not stop_readers.is_set():
                    try:
                        host.db.schema_version()
                    except BaseException as exc:
                        reader_errors.append(exc)
                        return
                    time.sleep(0.005)

            reader = threading.Thread(target=_reader_loop, daemon=True)
            reader.start()
            try:
                host.restore_database_backup(v1_backup_path)
            finally:
                stop_readers.set()
                reader.join(timeout=2.0)

            self.assertEqual(reader_errors, [], f"Concurrent DB lock/restore error: {reader_errors}")
            self.assertEqual(host.db.schema_version(), SCHEMA_VERSION)
            convs = host.list_conversations()
            self.assertTrue(any(c["id"] == "conv_v1_legacy" for c in convs))
            # Migration v2 table (preferences) and v3 indexes exist after restore
            self.assertEqual(host.preference_learner.list_preferences(), [])

    def test_app_js_syntax_valid_and_sse_onerror_recovers_by_request_id(self) -> None:
        repo_root = Path(__file__).resolve().parents[1]
        app_js_path = repo_root / "src" / "jarvis" / "ui" / "static" / "app.js"
        res = subprocess.run(
            ["node", "--check", str(app_js_path)],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(res.returncode, 0, f"node --check failed: {res.stderr}")
        js_text = app_js_path.read_text(encoding="utf-8")
        self.assertIn("es.onerror", js_text)
        self.assertIn("handlers.onError", js_text)
        self.assertIn('apiFetch("/api/requests/" + encodeURIComponent(requestId))', js_text)
        self.assertIn('"real"', js_text)

        index_html = (repo_root / "src" / "jarvis" / "ui" / "static" / "index.html").read_text(
            encoding="utf-8"
        )
        for lvl in range(1, 6):
            self.assertIn(f'<option value="{lvl}">', index_html)
        self.assertNotIn('<option value="0">', index_html)
        self.assertNotIn('<option value="preference">', index_html)

    def test_final_fix_wave_host_ui_auth_ipc_adapters_and_scripts(self) -> None:
        from unittest import mock

        repo_root = Path(__file__).resolve().parents[1]
        pipe_name = self._unique_pipe_name()

        with JarvisHost(
            self.data_dir / "fw_host",
            mode="production",
            clock=self.clock,
            enable_ipc=True,
            enable_http=True,
            http_port=0,
            pipe_name=pipe_name,
            start_scheduler=False,
        ) as host:
            # 1. Autonomy 1..5 accepted; 0, 6, bool rejected
            for lvl in (1, 2, 3, 4, 5):
                res = host.update_settings({"security": {"autonomy_level": lvl}})
                self.assertEqual(res["config"]["security"]["autonomy_level"], lvl)
            for bad in (0, 6, True, False):
                with self.assertRaises(ValueError):
                    host.update_settings({"security": {"autonomy_level": bad}})

            # 2. Live update_settings refreshes real adapters & rebinds consumers in production mode
            old_reg = host.adapter_registry
            host.update_settings(
                {
                    "jira": {"enabled": True, "base_url": "https://jira.corp.local"},
                    "virtual_identity": {"display_name": "Jarvis Prod"},
                }
            )
            self.assertIsNot(host.adapter_registry, old_reg)
            self.assertIs(host.meeting_prep.adapter_registry, host.adapter_registry)
            self.assertIs(host.risk_analyzer.adapter_registry, host.adapter_registry)
            self.assertIs(host.briefing_generator.adapter_registry, host.adapter_registry)
            self.assertIs(host.diagnostic_center.adapter_registry, host.adapter_registry)
            self.assertEqual(host.adapter_registry.jira.jira_config.base_url, "https://jira.corp.local")  # type: ignore[attr-defined]

            # 3. Production "real" Outlook state recognized as healthy by test_outlook_connection()
            with mock.patch.object(
                host.adapter_registry.outlook,
                "status",
                return_value=type(
                    "St",
                    (),
                    {
                        "to_dict": lambda _s: {"name": "outlook", "state": "real", "message": "ok"},
                        "state": "real",
                    },
                )(),
            ):
                ol_check = host.test_outlook_connection()
                self.assertTrue(ol_check["ok"])
                self.assertEqual(ol_check["adapter"]["state"], "real")

            # 4. One-time bootstrap code (?code=...) exchanges once for HttpOnly SameSite=Strict cookie
            # and Edge --app command omits long-lived session_token
            fake_edge = self.data_dir / "msedge.exe"
            fake_edge.write_text("", encoding="utf-8")
            launcher = DesktopWindowLauncher(
                self.data_dir / "ui_profile_fw",
                headless=False,
                edge_paths=[fake_edge],
                http_server=host.http_server,
            )
            launch_url = host.create_launch_url("approvals")
            self.assertIn("?code=", launch_url)
            self.assertNotIn(host.session_token, launch_url)
            cmd = launcher.build_launch_command(host.dashboard_url, route_hash="approvals")
            assert cmd is not None
            cmd_joined = " ".join(cmd)
            self.assertIn("?code=", cmd_joined)
            self.assertNotIn(host.session_token, cmd_joined)

            with requests.Session() as sess:
                first_boot = sess.get(launch_url, timeout=5)
                self.assertEqual(first_boot.status_code, 200)
                set_cookie = first_boot.headers.get("Set-Cookie", "")
                self.assertIn("jarvis_session=", set_cookie)
                self.assertIn("HttpOnly", set_cookie)
                self.assertIn("SameSite=Strict", set_cookie)
                self.assertEqual(sess.get(f"{host.base_url}/api/overview", timeout=5).status_code, 200)

            # Second session reusing the exact same single-use code must NOT receive session cookie
            with requests.Session() as sess2:
                replay_boot = sess2.get(launch_url, timeout=5)
                self.assertEqual(replay_boot.status_code, 200)
                self.assertEqual(replay_boot.headers.get("Set-Cookie", ""), "")
                self.assertEqual(sess2.get(f"{host.base_url}/api/overview", timeout=5).status_code, 401)

            # 5. IPC forward_to_jarvis stores Outlook conversation_id as external_conversation_id,
            # keeps Jarvis conv_... primary ID, and reply_to_jarvis resolves via external_conversation_id.
            client = NamedPipeClient(pipe_name, timeout_ms=5000)
            fwd_ack = client.send_request(
                {
                    "request_id": "req_ipc_ext_1",
                    "action": "forward_to_jarvis",
                    "target_identity": "jarvis@ai.invalid",
                    "user_instruction": "Remember this project update.",
                    "conversation_id": "AAQkOutlookThread777",
                    "subject": "Outlook External Thread",
                    "sender": "pm@corp.invalid",
                    "quoted_body": "Details.",
                }
            )
            self.assertTrue(fwd_ack["ok"])
            jarvis_cid = fwd_ack["conversation_id"]
            self.assertTrue(jarvis_cid.startswith("conv_"))
            self.assertNotEqual(jarvis_cid, "AAQkOutlookThread777")
            detail = host.get_conversation_detail(jarvis_cid)
            self.assertIsNotNone(detail)
            assert detail is not None
            self.assertEqual(detail["conversation"]["external_conversation_id"], "AAQkOutlookThread777")

            # Wait for forward task before sending reply
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                st = host.get_request_status("req_ipc_ext_1")
                if st and st["done"]:
                    break
                time.sleep(0.05)

            rep_ack = client.send_request(
                {
                    "request_id": "req_ipc_ext_2",
                    "action": "reply_to_jarvis",
                    "conversation_id": "AAQkOutlookThread777",
                    "user_instruction": "Follow up note.",
                }
            )
            self.assertTrue(rep_ack["ok"])
            self.assertEqual(rep_ack["conversation_id"], jarvis_cid)

        # 6. Duplicate active request_id guard + recursive condition context + objective inbox delivery + linked memories > 200
        with JarvisHost(
            self.data_dir / "fw_sim_host",
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
        ) as sim_host:
            started_ev = threading.Event()
            release_ev = threading.Event()
            call_count = 0
            orig_coord = sim_host.coordinator_router.coordinate

            def _blocking_coord(req):
                nonlocal call_count
                call_count += 1
                started_ev.set()
                release_ev.wait(timeout=5.0)
                return orig_coord(req)

            sim_host.coordinator_router.coordinate = _blocking_coord  # type: ignore[method-assign]
            try:
                r1 = sim_host.submit_forward_request(
                    user_instruction="Summarize sprint risks",
                    request_id="req_dup_active_1",
                    async_exec=True,
                )
                self.assertTrue(started_ev.wait(timeout=3.0))
                first_task = sim_host.get_request_task("req_dup_active_1")
                r2 = sim_host.submit_forward_request(
                    user_instruction="Summarize sprint risks",
                    request_id="req_dup_active_1",
                    async_exec=True,
                )
                self.assertTrue(r2["replayed"])
                self.assertEqual(r2["conversation_id"], r1["conversation_id"])
                self.assertIs(sim_host.get_request_task("req_dup_active_1"), first_task)
                release_ev.set()
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    st = sim_host.get_request_status("req_dup_active_1")
                    if st and st["done"]:
                        break
                    time.sleep(0.05)
                self.assertEqual(call_count, 1)
            finally:
                release_ev.set()
                sim_host.coordinator_router.coordinate = orig_coord  # type: ignore[method-assign]

            # Duplicate active reply_to_jarvis guard
            conv_id = r1["conversation_id"]
            sim_host.capture_service.capture_forward_to_jarvis(
                user_instruction="Seed thread",
                request_id="req_seed_rep",
                conversation_id="conv_dup_rep",
            )
            started_rep = threading.Event()
            release_rep = threading.Event()
            rep_calls = 0

            def _blocking_rep(req):
                nonlocal rep_calls
                rep_calls += 1
                started_rep.set()
                release_rep.wait(timeout=5.0)
                return orig_coord(req)

            sim_host.coordinator_router.coordinate = _blocking_rep  # type: ignore[method-assign]
            try:
                rr1 = sim_host.submit_reply_request(
                    conversation_id="conv_dup_rep",
                    user_instruction="Reply once",
                    request_id="req_dup_rep_1",
                    async_exec=True,
                )
                self.assertTrue(started_rep.wait(timeout=3.0))
                rep_task = sim_host.get_request_task("req_dup_rep_1")
                rr2 = sim_host.submit_reply_request(
                    conversation_id="conv_dup_rep",
                    user_instruction="Reply once",
                    request_id="req_dup_rep_1",
                    async_exec=True,
                )
                self.assertTrue(rr2["replayed"])
                self.assertEqual(rr2["conversation_id"], rr1["conversation_id"])
                self.assertIs(sim_host.get_request_task("req_dup_rep_1"), rep_task)
                release_rep.set()
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    st = sim_host.get_request_status("req_dup_rep_1")
                    if st and st["done"]:
                        break
                    time.sleep(0.05)
                self.assertEqual(rep_calls, 1)
            finally:
                release_rep.set()
                sim_host.coordinator_router.coordinate = orig_coord  # type: ignore[method-assign]

            # Recursive _build_objective_condition_context across nested and/or/not
            nested_obj = sim_host.objective_store.create_objective(
                title="Nested condition objective",
                original_instruction="Watch nested conditions",
                conversation_id=conv_id,
                monitoring_spec={
                    "type": "and",
                    "conditions": [
                        {
                            "type": "or",
                            "conditions": [
                                {"type": "capacity_exceeds", "team": "Framework", "threshold_pct": 100.0},
                                {"type": "meeting_offset", "meeting_id": "mtg_framework_planning", "offset_minutes": -30},
                            ],
                        },
                        {
                            "type": "not",
                            "condition": {
                                "type": "jira_status",
                                "issue_key": "DEV-1004",
                                "target_statuses": ["Done", "Closed", "Resolved"],
                            },
                        },
                    ],
                },
                next_evaluation_utc=self.clock.iso_utc(),
            )
            sim_host.objective_store.transition(nested_obj.id, "active", "Start")
            ctx = sim_host._build_objective_condition_context(nested_obj)
            self.assertIn("DEV-1004", ctx.get("jira_issues", {}))
            self.assertGreater(ctx.get("capacity_pct", 0.0), 100.0)
            self.assertTrue(ctx.get("meetings"))

            # Scheduler tick matches nested_obj & delivers message to LocalAssistantInbox
            tick_evs = sim_host.scheduler.tick()
            self.assertTrue(
                any(e.objective_id == nested_obj.id and e.kind == "objective_condition_matched" for e in tick_evs)
            )
            inbox_for_obj = sim_host.inbox.list_messages(conversation_id=conv_id)
            self.assertTrue(
                any(
                    any(lnk.get("id") == nested_obj.id for lnk in msg.record_links)
                    for msg in inbox_for_obj
                )
            )

            # Budget-exhausted objective_failed persists notification & delivers local inbox message
            fail_obj = sim_host.objective_store.create_objective(
                title="Budget exhausted objective",
                original_instruction="Watch DEV-1004",
                conversation_id="conv_fail_inbox",
                monitoring_spec={"type": "jira_status", "issue_key": "DEV-1004"},
                next_evaluation_utc=self.clock.iso_utc(),
                budget={"max_iterations": 1, "max_tokens": 1000, "max_retries": 3, "used_iterations": 1},
            )
            sim_host.objective_store.transition(fail_obj.id, "active", "Start")
            fail_evs = sim_host.scheduler.tick()
            self.assertTrue(
                any(e.objective_id == fail_obj.id and e.kind == "objective_failed" for e in fail_evs)
            )
            self.assertTrue(sim_host.inbox.list_messages(conversation_id="conv_fail_inbox"))

            # get_conversation_detail fetches linked_mem_ids missing from initial 200-memory slice
            old_mem = sim_host.memory_store.add_memory(
                category="semantic",
                title="Old Linked Memory",
                content="Should appear even after 205 newer memories.",
            )
            sim_host.inbox.deliver_message(
                conversation_id="conv_old_mem_link",
                subject="Linked",
                body_text="Linked body",
                request_id="req_old_mem_link",
                record_links=[{"kind": "memory", "id": old_mem.id}],
            )
            with sim_host.db.transaction() as conn:
                conn.execute(
                    """
                    INSERT INTO conversations (
                        id, subject, external_conversation_id, virtual_identity,
                        status, revision, created_at, updated_at, metadata_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        "conv_old_mem_link",
                        "Old Linked Thread",
                        "",
                        "jarvis@ai.invalid",
                        "open",
                        1,
                        "2026-12-23T08:00:00+00:00",
                        "2026-12-23T08:00:00+00:00",
                        "{}",
                    ),
                )
            for idx in range(205):
                sim_host.clock.advance(seconds=1)
                sim_host.memory_store.add_memory(
                    category="episodic",
                    title=f"Filler {idx}",
                    content=f"Filler content {idx}",
                )
            det_old = sim_host.get_conversation_detail("conv_old_mem_link")
            self.assertIsNotNone(det_old)
            assert det_old is not None
            self.assertIn(old_mem.id, {m["id"] for m in det_old["memories"]})

        # 7. Validate all PowerShell 5.1 scripts via System.Management.Automation.Language.Parser
        ps_check = (
            "$errs = @(); "
            "Get-ChildItem -Path scripts,adapters\\outlook_addin -Filter *.ps1 | ForEach-Object { "
            "$t = $null; $e = $null; "
            "[void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$t, [ref]$e); "
            "if ($e) { $errs += $e } "
            "}; "
            "if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_ }; exit 1 }"
        )
        ps_res = subprocess.run(
            ["powershell.exe", "-NoProfile", "-Command", ps_check],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        self.assertEqual(ps_res.returncode, 0, ps_res.stderr)

        # Verify packaging, installer, and documentation alignment
        self.assertIn("CaBundlePath", (repo_root / "scripts" / "hermes-probe.ps1").read_text(encoding="utf-8"))
        self.assertIn("git", (repo_root / "scripts" / "package.ps1").read_text(encoding="utf-8"))
        iss_text = (repo_root / "installer" / "Jarvis.iss").read_text(encoding="utf-8")
        self.assertIn("GetDiagnoseParams", iss_text)
        self.assertIn("-wal", iss_text)
        self.assertIn("-shm", iss_text)
        cfg_doc = (repo_root / "docs" / "CONFIGURATION.md").read_text(encoding="utf-8")
        self.assertIn('"simulator"', cfg_doc)
        sec_doc = (repo_root / "docs" / "SECURITY.md").read_text(encoding="utf-8")
        self.assertIn("consumed_by_operation()", sec_doc)


if __name__ == "__main__":
    unittest.main()
