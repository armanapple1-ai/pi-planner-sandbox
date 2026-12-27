from __future__ import annotations

import contextlib
import http.client
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from urllib.parse import urlparse
import uuid

from jarvis import __main__ as jarvis_main
from jarvis.app import JarvisHost
from jarvis.ipc.named_pipe import NamedPipeServer


_JARVIS_ROOT = Path(__file__).resolve().parents[1]
_REPO_ROOT = _JARVIS_ROOT.parent


def _parse_prefixed_json_lines(text: str, prefix: str) -> list[dict]:
    found: list[dict] = []
    marker = f"{prefix}: "
    for line in text.splitlines():
        if line.startswith(marker):
            found.append(json.loads(line[len(marker) :]))
    return found


def _spawn_embedded(
    data_dir: Path,
    *,
    extra_args: list[str] | None = None,
) -> subprocess.Popen[str]:
    env = dict(os.environ)
    env["PYTHONPATH"] = f"{_JARVIS_ROOT / 'src'};{_JARVIS_ROOT}"
    env["PYTHONUTF8"] = "1"
    cmd = [
        sys.executable,
        "-B",
        "-m",
        "jarvis",
        "--embedded",
        "--mode",
        "simulation",
        "--port",
        "0",
        "--exit-with-parent",
        "--no-ipc",
        "--no-hermes",
        "--data-dir",
        str(data_dir),
        *(extra_args or []),
    ]
    return subprocess.Popen(
        cmd,
        cwd=str(_REPO_ROOT),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
    )


def _close_proc_pipes(proc: subprocess.Popen[str]) -> tuple[str, str]:
    stdout_rest = ""
    stderr_rest = ""
    try:
        if proc.stdin is not None and not proc.stdin.closed:
            proc.stdin.close()
    except OSError:
        pass
    try:
        if proc.stdout is not None and not proc.stdout.closed:
            stdout_rest = proc.stdout.read()
    except OSError:
        pass
    try:
        if proc.stderr is not None and not proc.stderr.closed:
            stderr_rest = proc.stderr.read()
    except OSError:
        pass
    if proc.stdout is not None and not proc.stdout.closed:
        proc.stdout.close()
    if proc.stderr is not None and not proc.stderr.closed:
        proc.stderr.close()
    return stdout_rest, stderr_rest


def _read_ready_line(proc: subprocess.Popen[str], timeout: float = 10.0) -> str:
    result: list[str] = []

    def _reader() -> None:
        assert proc.stdout is not None
        while True:
            line = proc.stdout.readline()
            if not line:
                return
            result.append(line)
            if line.startswith("Jarvis-Ready: ") or line.startswith("Jarvis-Error: "):
                return

    th = threading.Thread(target=_reader, daemon=True)
    th.start()
    th.join(timeout=timeout)
    return "".join(result)


class TestEmbeddedHost(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="jarvis_embedded_")
        self.data_dir = Path(self._tmpdir.name) / "jarvis_data"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_embedded_handshake_ready_line_has_no_token_and_exits_on_stdin_eof(self) -> None:
        session_tok = f"sess_{uuid.uuid4().hex}"
        bridge_tok = f"bridge_{uuid.uuid4().hex}"
        proc = _spawn_embedded(self.data_dir)
        captured_stdout = ""
        captured_stderr = ""
        try:
            assert proc.stdin is not None
            proc.stdin.write(
                json.dumps(
                    {
                        "session_token": session_tok,
                        "pi_planner": {
                            "base_url": "http://127.0.0.1:9999",
                            "token": bridge_tok,
                        },
                    }
                )
                + "\n"
            )
            proc.stdin.flush()

            captured_stdout = _read_ready_line(proc, timeout=10.0)
            ready_items = _parse_prefixed_json_lines(captured_stdout, "Jarvis-Ready")
            self.assertEqual(len(ready_items), 1, f"Expected Jarvis-Ready, got: {captured_stdout!r}")
            ready = ready_items[0]
            self.assertEqual(ready["mode"], "simulation")
            self.assertEqual(ready["pipe"], "")
            self.assertIn("127.0.0.1:", ready["base_url"])
            self.assertTrue(ready.get("version"))
            self.assertEqual(Path(ready["data_dir"]).resolve(), self.data_dir.resolve())

            parsed = urlparse(ready["base_url"])
            conn = http.client.HTTPConnection(parsed.hostname or "127.0.0.1", parsed.port, timeout=5)
            try:
                conn.request("POST", "/api/host/bootstrap", body=b"{}", headers={"Content-Type": "application/json"})
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 401)
            finally:
                conn.close()

            conn = http.client.HTTPConnection(parsed.hostname or "127.0.0.1", parsed.port, timeout=5)
            try:
                body = json.dumps({"route_hash": "approvals"}).encode("utf-8")
                conn.request(
                    "POST",
                    "/api/host/bootstrap",
                    body=body,
                    headers={
                        "Authorization": f"Bearer {session_tok}",
                        "Content-Type": "application/json",
                    },
                )
                resp = conn.getresponse()
                payload = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertTrue(payload["ok"])
                launch_url = payload["launch_url"]
                self.assertIn("?code=", launch_url)
                self.assertIn("#approvals", launch_url)
                self.assertNotIn(session_tok, launch_url)
                self.assertNotIn(bridge_tok, launch_url)
            finally:
                conn.close()

            proc.stdin.close()
            proc.wait(timeout=8.0)
            self.assertEqual(proc.returncode, 0)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5.0)
            rest_out, rest_err = _close_proc_pipes(proc)
            captured_stdout += rest_out
            captured_stderr += rest_err

        self.assertNotIn(session_tok, captured_stdout)
        self.assertNotIn(session_tok, captured_stderr)
        self.assertNotIn(bridge_tok, captured_stdout)
        self.assertNotIn(bridge_tok, captured_stderr)

    def test_embedded_malformed_handshake_or_immediate_eof_exits_with_structured_error(self) -> None:
        cases = [
            ("invalid_json", "{not-json-secret-xyz\n", "secret-xyz"),
            ("immediate_eof", "", ""),
            ("missing_token", json.dumps({"pi_planner": None}) + "\n", ""),
        ]
        for label, stdin_data, secret_marker in cases:
            with self.subTest(case=label):
                case_dir = self.data_dir / label
                proc = _spawn_embedded(case_dir)
                stdout_text = ""
                stderr_text = ""
                try:
                    assert proc.stdin is not None
                    if stdin_data:
                        proc.stdin.write(stdin_data)
                        proc.stdin.flush()
                    proc.stdin.close()
                    proc.wait(timeout=8.0)
                    self.assertNotEqual(proc.returncode, 0)
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.wait(timeout=5.0)
                    stdout_text, stderr_text = _close_proc_pipes(proc)

                errors = _parse_prefixed_json_lines(stdout_text, "Jarvis-Error")
                self.assertEqual(len(errors), 1, f"Expected Jarvis-Error in {stdout_text!r} / {stderr_text!r}")
                self.assertEqual(errors[0]["code"], "STARTUP_FAILED")
                self.assertTrue(errors[0].get("message"))
                if secret_marker:
                    self.assertNotIn(secret_marker, stdout_text)
                    self.assertNotIn(secret_marker, stderr_text)

    @unittest.skipUnless(sys.platform == "win32", "Windows Named Pipes only")
    def test_embedded_pipe_in_use_emits_structured_error(self) -> None:
        pipe_name = rf"\\.\pipe\JarvisEmbedTest_{uuid.uuid4().hex[:12]}"
        session_tok = f"sess_{uuid.uuid4().hex}"
        bridge_tok = f"bridge_{uuid.uuid4().hex}"
        holder = NamedPipeServer(pipe_name, handler=lambda req: {"ok": True})
        holder.start()
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        fake_stdin = io.StringIO(
            json.dumps(
                {
                    "session_token": session_tok,
                    "pi_planner": {"base_url": "http://127.0.0.1:9999", "token": bridge_tok},
                }
            )
            + "\n"
        )
        try:
            with (
                mock.patch("jarvis.app.default_pipe_name", return_value=pipe_name),
                mock.patch.object(sys, "stdin", fake_stdin),
                contextlib.redirect_stdout(stdout_buf),
                contextlib.redirect_stderr(stderr_buf),
            ):
                rc = jarvis_main.main(
                    [
                        "--embedded",
                        "--mode",
                        "simulation",
                        "--port",
                        "0",
                        "--no-hermes",
                        "--data-dir",
                        str(self.data_dir / "pipe_busy"),
                    ]
                )
        finally:
            holder.stop(timeout=3.0)

        out = stdout_buf.getvalue()
        err = stderr_buf.getvalue()
        self.assertNotEqual(rc, 0)
        errors = _parse_prefixed_json_lines(out, "Jarvis-Error")
        self.assertEqual(len(errors), 1, f"Expected Jarvis-Error in {out!r}")
        self.assertEqual(errors[0]["code"], "PIPE_IN_USE")
        self.assertNotIn(session_tok, out)
        self.assertNotIn(session_tok, err)
        self.assertNotIn(bridge_tok, out)
        self.assertNotIn(bridge_tok, err)

    def test_embedded_missing_dependency_emits_structured_error(self) -> None:
        session_tok = f"sess_{uuid.uuid4().hex}"
        stdout_buf = io.StringIO()
        fake_stdin = io.StringIO(json.dumps({"session_token": session_tok, "pi_planner": None}) + "\n")
        with (
            mock.patch.object(
                jarvis_main,
                "JarvisHost",
                side_effect=ModuleNotFoundError(f"missing dep {session_tok}"),
            ),
            mock.patch.object(sys, "stdin", fake_stdin),
            contextlib.redirect_stdout(stdout_buf),
        ):
            rc = jarvis_main.main(
                [
                    "--embedded",
                    "--mode",
                    "simulation",
                    "--port",
                    "0",
                    "--no-ipc",
                    "--no-hermes",
                    "--data-dir",
                    str(self.data_dir / "missing_dep"),
                ]
            )
        out = stdout_buf.getvalue()
        self.assertNotEqual(rc, 0)
        errors = _parse_prefixed_json_lines(out, "Jarvis-Error")
        self.assertEqual(len(errors), 1, f"Expected Jarvis-Error in {out!r}")
        self.assertEqual(errors[0]["code"], "MISSING_DEPENDENCY")
        self.assertNotIn(session_tok, out)

        fs_err = PermissionError("access denied on data_dir")
        fs_err.winerror = 5  # type: ignore[attr-defined]
        self.assertEqual(jarvis_main._classify_startup_error(fs_err), "STARTUP_FAILED")

    def test_host_notifications_sse_streams_redacted_events_and_wakes_on_stop(self) -> None:
        session_tok = f"sess_{uuid.uuid4().hex}"
        bridge_tok = f"bridge_{uuid.uuid4().hex}"
        host = JarvisHost(
            self.data_dir / "sse",
            mode="simulation",
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=False,
            start_hermes_async=False,
            session_token=session_tok,
            pi_planner_bridge={"base_url": "http://127.0.0.1:9999", "token": bridge_tok},
        )
        host.set_desktop_notifier(host.publish_host_notification)
        host.start()

        parsed = urlparse(host.base_url)
        connected = threading.Event()
        received_event = threading.Event()
        stream_done = threading.Event()
        lines: list[str] = []
        errors: list[BaseException] = []

        def _sse_client() -> None:
            conn = http.client.HTTPConnection(parsed.hostname or "127.0.0.1", parsed.port, timeout=10)
            try:
                conn.request(
                    "GET",
                    "/api/host/notifications",
                    headers={"Authorization": f"Bearer {session_tok}"},
                )
                resp = conn.getresponse()
                if resp.status != 200:
                    raise AssertionError(f"Expected 200 SSE, got {resp.status}")
                if "text/event-stream" not in (resp.getheader("Content-Type") or ""):
                    raise AssertionError(f"Unexpected Content-Type: {resp.getheader('Content-Type')!r}")
                connected.set()
                while True:
                    raw = resp.readline()
                    if not raw:
                        break
                    text = raw.decode("utf-8")
                    lines.append(text)
                    if text.startswith("data: "):
                        received_event.set()
            except BaseException as exc:
                errors.append(exc)
            finally:
                conn.close()
                stream_done.set()

        try:
            unauth_conn = http.client.HTTPConnection(parsed.hostname or "127.0.0.1", parsed.port, timeout=5)
            try:
                unauth_conn.request("GET", "/api/host/notifications")
                unauth_resp = unauth_conn.getresponse()
                unauth_resp.read()
                self.assertEqual(unauth_resp.status, 401)
            finally:
                unauth_conn.close()

            th = threading.Thread(target=_sse_client, name="test-sse-client", daemon=True)
            th.start()
            self.assertTrue(connected.wait(timeout=5.0), "SSE client did not connect in time")

            host._dispatch_desktop_notification(
                {
                    "title": "Reminder",
                    "body": f"Bearer secret123 sess={session_tok} bridge={bridge_tok}",
                    "kind": "reminder_fired",
                    "route": "objectives",
                }
            )
            self.assertTrue(received_event.wait(timeout=5.0), f"SSE did not deliver event; lines={lines!r}")
        finally:
            t0 = time.monotonic()
            host.stop()
            closed_in_time = stream_done.wait(timeout=3.0)
            elapsed = time.monotonic() - t0

        self.assertTrue(closed_in_time, f"SSE stream did not close on host.stop() within 3s (elapsed={elapsed:.2f}s)")
        self.assertEqual(errors, [])
        joined = "".join(lines)
        self.assertIn("event: notification", joined)
        self.assertNotIn("secret123", joined)
        self.assertNotIn(session_tok, joined)
        self.assertNotIn(bridge_tok, joined)
        data_lines = [ln[len("data: ") :].strip() for ln in lines if ln.startswith("data: ")]
        self.assertEqual(len(data_lines), 1)
        payload = json.loads(data_lines[0])
        self.assertEqual(payload["kind"], "reminder_fired")
        self.assertEqual(payload["route"], "objectives")
        self.assertIn("[REDACTED]", payload["body"])

    def test_live_stdin_update_pi_planner_and_shutdown_commands(self) -> None:
        session_tok = f"sess_{uuid.uuid4().hex}"
        old_tok = f"oldtok_{uuid.uuid4().hex}"
        new_tok = "newtok"

        # A. Real subprocess verifies live update + explicit shutdown command (stdin kept open)
        proc = _spawn_embedded(self.data_dir / "live_cmd")
        captured_stdout = ""
        captured_stderr = ""
        try:
            assert proc.stdin is not None
            proc.stdin.write(
                json.dumps(
                    {
                        "session_token": session_tok,
                        "pi_planner": {"base_url": "http://127.0.0.1:3344", "token": old_tok},
                    }
                )
                + "\n"
            )
            proc.stdin.flush()
            captured_stdout = _read_ready_line(proc, timeout=10.0)
            self.assertEqual(len(_parse_prefixed_json_lines(captured_stdout, "Jarvis-Ready")), 1)

            proc.stdin.write(
                json.dumps(
                    {
                        "cmd": "update_pi_planner",
                        "base_url": "http://127.0.0.1:4455",
                        "token": new_tok,
                    }
                )
                + "\n"
            )
            proc.stdin.write(json.dumps({"cmd": "shutdown"}) + "\n")
            proc.stdin.flush()
            proc.wait(timeout=8.0)
            self.assertEqual(proc.returncode, 0)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5.0)
            rest_out, rest_err = _close_proc_pipes(proc)
            captured_stdout += rest_out
            captured_stderr += rest_err

        self.assertNotIn(session_tok, captured_stdout + captured_stderr)
        self.assertNotIn(old_tok, captured_stdout + captured_stderr)
        self.assertNotIn(new_tok, captured_stdout + captured_stderr)
        cfg_path = self.data_dir / "live_cmd" / "config.json"
        if cfg_path.exists():
            cfg_text = cfg_path.read_text(encoding="utf-8")
            self.assertNotIn(new_tok, cfg_text)
            self.assertNotIn(old_tok, cfg_text)

        # B. In-process host verifies in-memory bridge update, hook invocation, redaction, and mode switch preservation
        host = JarvisHost(
            self.data_dir / "in_mem",
            mode="simulation",
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
            start_hermes_async=False,
            session_token=session_tok,
            pi_planner_bridge={"base_url": "http://127.0.0.1:3344", "token": old_tok},
        )
        try:
            seen_updates: list[tuple[str, str]] = []
            setattr(
                host.adapter_registry.pi_planner,
                "update_connection",
                lambda url, tok: seen_updates.append((url, tok)),
            )
            stop_ev = threading.Event()
            cmd_stream = io.StringIO(
                json.dumps(
                    {
                        "cmd": "update_pi_planner",
                        "base_url": "http://127.0.0.1:4455",
                        "token": new_tok,
                    }
                )
                + "\n"
                + json.dumps({"cmd": "shutdown"})
                + "\n"
            )
            jarvis_main._run_stdin_command_loop(cmd_stream, host, stop_ev, exit_with_parent=False)
            self.assertTrue(stop_ev.is_set())
            self.assertEqual(
                host._pi_planner_bridge,
                {"base_url": "http://127.0.0.1:4455", "token": new_tok},
            )
            self.assertEqual(seen_updates, [("http://127.0.0.1:4455", new_tok)])

            host.publish_host_notification({"title": "Bridge", "body": f"leak {new_tok}"})
            drained = list(
                host.iter_host_notifications(
                    cursor=0,
                    stop_event=stop_ev,
                    timeout=0.05,
                )
            )
            self.assertEqual(len(drained), 0)  # stop_ev already set

            read_stop = threading.Event()
            gen = host.iter_host_notifications(cursor=0, stop_event=read_stop, timeout=0.5)
            try:
                ev = next(gen)
            finally:
                read_stop.set()
                gen.close()
            self.assertIsNotNone(ev)
            self.assertNotIn(new_tok, json.dumps(ev))

            host.update_settings({"mode": "production"})
            self.assertEqual(
                host._pi_planner_bridge,
                {"base_url": "http://127.0.0.1:4455", "token": new_tok},
            )
            in_mem_cfg = (self.data_dir / "in_mem" / "config.json").read_text(encoding="utf-8")
            self.assertNotIn(new_tok, in_mem_cfg)
            self.assertNotIn(old_tok, in_mem_cfg)
            self.assertNotIn(new_tok, host.secret_store.known_secret_values())
            self.assertNotIn(old_tok, host.secret_store.known_secret_values())
        finally:
            host.stop()

    def test_live_stdin_invalid_update_pi_planner_keeps_command_loop_alive(self) -> None:
        session_tok = f"sess_{uuid.uuid4().hex}"
        old_tok = f"oldtok_{uuid.uuid4().hex}"
        bad_tok = f"badtok_{uuid.uuid4().hex}"
        good_tok = f"goodtok_{uuid.uuid4().hex}"

        # A. Invalid commands followed by valid update + explicit shutdown (stdin kept open)
        proc = _spawn_embedded(self.data_dir / "bad_cmd_shutdown")
        captured_stdout = ""
        captured_stderr = ""
        try:
            assert proc.stdin is not None
            proc.stdin.write(
                json.dumps(
                    {
                        "session_token": session_tok,
                        "pi_planner": {"base_url": "http://127.0.0.1:3344", "token": old_tok},
                    }
                )
                + "\n"
            )
            proc.stdin.flush()
            captured_stdout = _read_ready_line(proc, timeout=10.0)
            self.assertEqual(len(_parse_prefixed_json_lines(captured_stdout, "Jarvis-Ready")), 1)

            for bad_url in ("https://evil.example/api", "not-a-url"):
                proc.stdin.write(
                    json.dumps(
                        {"cmd": "update_pi_planner", "base_url": bad_url, "token": bad_tok}
                    )
                    + "\n"
                )
            proc.stdin.write(
                json.dumps(
                    {
                        "cmd": "update_pi_planner",
                        "base_url": "http://127.0.0.1:4455",
                        "token": good_tok,
                    }
                )
                + "\n"
            )
            proc.stdin.write(json.dumps({"cmd": "shutdown"}) + "\n")
            proc.stdin.flush()
            proc.wait(timeout=8.0)
            self.assertEqual(proc.returncode, 0)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5.0)
            rest_out, rest_err = _close_proc_pipes(proc)
            captured_stdout += rest_out
            captured_stderr += rest_err

        combined = captured_stdout + captured_stderr
        for secret in (session_tok, old_tok, bad_tok, good_tok):
            self.assertNotIn(secret, combined)

        # B. Non-loopback command followed by stdin EOF still exits cleanly (--exit-with-parent)
        eof_proc = _spawn_embedded(self.data_dir / "bad_cmd_eof")
        eof_stdout = ""
        eof_stderr = ""
        try:
            assert eof_proc.stdin is not None
            eof_proc.stdin.write(
                json.dumps(
                    {
                        "session_token": session_tok,
                        "pi_planner": {"base_url": "http://127.0.0.1:3344", "token": old_tok},
                    }
                )
                + "\n"
            )
            eof_proc.stdin.flush()
            eof_stdout = _read_ready_line(eof_proc, timeout=10.0)
            self.assertEqual(len(_parse_prefixed_json_lines(eof_stdout, "Jarvis-Ready")), 1)
            eof_proc.stdin.write(
                json.dumps(
                    {
                        "cmd": "update_pi_planner",
                        "base_url": "http://10.0.0.1:8080",
                        "token": bad_tok,
                    }
                )
                + "\n"
            )
            eof_proc.stdin.flush()
            eof_proc.stdin.close()
            eof_proc.wait(timeout=8.0)
            self.assertEqual(eof_proc.returncode, 0)
        finally:
            if eof_proc.poll() is None:
                eof_proc.terminate()
                eof_proc.wait(timeout=5.0)
            rest_out, rest_err = _close_proc_pipes(eof_proc)
            eof_stdout += rest_out
            eof_stderr += rest_err

        eof_combined = eof_stdout + eof_stderr
        for secret in (session_tok, old_tok, bad_tok):
            self.assertNotIn(secret, eof_combined)

        # C. In-process check verifies invalid command is ignored and next valid update applies
        host = JarvisHost(
            self.data_dir / "bad_cmd_in_mem",
            mode="simulation",
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
            start_hermes_async=False,
            session_token=session_tok,
            pi_planner_bridge={"base_url": "http://127.0.0.1:3344", "token": old_tok},
        )
        try:
            stop_ev = threading.Event()
            cmd_stream = io.StringIO(
                json.dumps(
                    {
                        "cmd": "update_pi_planner",
                        "base_url": "https://evil.example",
                        "token": bad_tok,
                    }
                )
                + "\n"
                + json.dumps(
                    {
                        "cmd": "update_pi_planner",
                        "base_url": "http://127.0.0.1:4455",
                        "token": good_tok,
                    }
                )
                + "\n"
                + json.dumps({"cmd": "shutdown"})
                + "\n"
            )
            jarvis_main._run_stdin_command_loop(cmd_stream, host, stop_ev, exit_with_parent=False)
            self.assertTrue(stop_ev.is_set())
            self.assertEqual(
                host._pi_planner_bridge,
                {"base_url": "http://127.0.0.1:4455", "token": good_tok},
            )
        finally:
            host.stop()

    def test_embedded_non_ascii_data_dir_without_pythonutf8(self) -> None:
        session_tok = f"sess_{uuid.uuid4().hex}"
        bridge_tok = f"bridge_{uuid.uuid4().hex}"
        persian_dir = self.data_dir / "کاربر_جارویس"
        env = dict(os.environ)
        env["PYTHONPATH"] = f"{_JARVIS_ROOT / 'src'};{_JARVIS_ROOT}"
        env.pop("PYTHONUTF8", None)
        env["PYTHONIOENCODING"] = "cp1252"
        cmd = [
            sys.executable,
            "-B",
            "-m",
            "jarvis",
            "--embedded",
            "--mode",
            "simulation",
            "--port",
            "0",
            "--exit-with-parent",
            "--no-ipc",
            "--no-hermes",
            "--data-dir",
            str(persian_dir),
        ]
        proc = subprocess.Popen(
            cmd,
            cwd=str(_REPO_ROOT),
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="cp1252",
            bufsize=1,
        )
        captured_stdout = ""
        captured_stderr = ""
        try:
            assert proc.stdin is not None
            proc.stdin.write(
                json.dumps(
                    {
                        "session_token": session_tok,
                        "pi_planner": {
                            "base_url": "http://127.0.0.1:9999",
                            "token": bridge_tok,
                        },
                    },
                    ensure_ascii=True,
                )
                + "\n"
            )
            proc.stdin.flush()

            captured_stdout = _read_ready_line(proc, timeout=10.0)
            ready_items = _parse_prefixed_json_lines(captured_stdout, "Jarvis-Ready")
            self.assertEqual(
                len(ready_items),
                1,
                f"Expected ASCII-safe Jarvis-Ready under cp1252, got: {captured_stdout!r}",
            )
            self.assertEqual(Path(ready_items[0]["data_dir"]).resolve(), persian_dir.resolve())

            proc.stdin.close()
            proc.wait(timeout=8.0)
            self.assertEqual(proc.returncode, 0)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5.0)
            rest_out, rest_err = _close_proc_pipes(proc)
            captured_stdout += rest_out
            captured_stderr += rest_err

        self.assertNotIn("UnicodeEncodeError", captured_stderr)
        self.assertNotIn(session_tok, captured_stdout + captured_stderr)
        self.assertNotIn(bridge_tok, captured_stdout + captured_stderr)

    def test_http_500_redacts_session_and_bridge_tokens(self) -> None:
        session_tok = f"rawsess_{uuid.uuid4().hex}"
        bridge_tok = f"rawbridge_{uuid.uuid4().hex}"
        host = JarvisHost(
            self.data_dir / "http500",
            mode="simulation",
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=False,
            start_hermes_async=False,
            session_token=session_tok,
            pi_planner_bridge={"base_url": "http://127.0.0.1:9999", "token": bridge_tok},
        )
        host.start()
        try:
            parsed = urlparse(host.base_url)
            with mock.patch.object(
                host,
                "get_overview_data",
                side_effect=RuntimeError(f"boom {session_tok} and {bridge_tok} raw"),
            ):
                conn = http.client.HTTPConnection(
                    parsed.hostname or "127.0.0.1", parsed.port, timeout=5
                )
                try:
                    conn.request(
                        "GET",
                        "/api/overview",
                        headers={"Authorization": f"Bearer {session_tok}"},
                    )
                    resp = conn.getresponse()
                    raw_body = resp.read().decode("utf-8")
                    self.assertEqual(resp.status, 500)
                finally:
                    conn.close()
        finally:
            host.stop()

        payload = json.loads(raw_body)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error"]["code"], "INTERNAL_ERROR")
        self.assertNotIn(session_tok, raw_body)
        self.assertNotIn(bridge_tok, raw_body)
        self.assertIn("[REDACTED]", payload["error"]["message"])


if __name__ == "__main__":
    unittest.main()
