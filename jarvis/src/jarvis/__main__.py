from __future__ import annotations

import argparse
from collections.abc import Sequence
import json
import os
from pathlib import Path
import sys
import threading
from typing import Any

from jarvis import APP_NAME, __version__ as APP_VERSION
from jarvis.app import JarvisHost
from jarvis.core.errors import JarvisError
from jarvis.security.redaction import Redactor
from jarvis.ui.desktop_window import DesktopWindowLauncher
from jarvis.ui.tray import SystemTrayHost


def default_data_dir() -> Path:
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        return Path(local_app) / APP_NAME
    return Path.home() / "AppData" / "Local" / APP_NAME


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="jarvis",
        description="Project Jarvis — Standalone Local-First Windows Enterprise AI Assistant",
    )
    parser.add_argument(
        "--version",
        action="store_true",
        help="Print Jarvis version and exit.",
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=default_data_dir(),
        help="Application data directory (default: %%LOCALAPPDATA%%\\Jarvis).",
    )
    parser.add_argument(
        "--mode",
        choices=("simulation", "production"),
        default=None,
        help="Override operating mode (simulation or production).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=0,
        help="Localhost HTTP port on 127.0.0.1 (0 picks a free port).",
    )
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run without launching desktop window or system tray (ideal for CI/tests).",
    )
    parser.add_argument(
        "--tray",
        action="store_true",
        help="Run interactive desktop tray + app window (default unless --headless).",
    )
    parser.add_argument(
        "--diagnose",
        action="store_true",
        help="Run all 28 diagnostic checks and print sanitized JSON summary.",
    )
    parser.add_argument(
        "--export-diagnostics",
        type=Path,
        default=None,
        metavar="ZIP_PATH",
        help="Export strictly sanitized diagnostics ZIP bundle to ZIP_PATH.",
    )
    parser.add_argument(
        "--hermes-probe",
        action="store_true",
        help="Run isolated Hermes worker probe without touching real mail.",
    )
    parser.add_argument(
        "--backup",
        type=Path,
        default=None,
        metavar="DIR",
        help="Create verified SQLite backup with SHA-256 manifest in DIR.",
    )
    parser.add_argument(
        "--restore",
        type=Path,
        default=None,
        metavar="BACKUP_FILE",
        help="Verify and restore SQLite database from BACKUP_FILE.",
    )
    parser.add_argument(
        "--embedded",
        action="store_true",
        help="Run in embedded host mode managed via stdin/stdout JSON protocol.",
    )
    parser.add_argument(
        "--exit-with-parent",
        action="store_true",
        help="Shut down cleanly when stdin reaches EOF.",
    )
    parser.add_argument(
        "--no-ipc",
        action="store_true",
        help="Disable the Windows Named Pipe IPC server.",
    )
    parser.add_argument(
        "--no-hermes",
        action="store_true",
        help="Do not start the Hermes worker asynchronously on startup.",
    )
    return parser


_MAX_CONTROL_LINE_BYTES = 1024 * 1024


def _emit_host_line(prefix: str, payload: dict[str, Any]) -> None:
    sys.stdout.write(f"{prefix}: {json.dumps(payload, ensure_ascii=True)}\n")
    sys.stdout.flush()


def _redact_startup_message(message: str, extra_secrets: Sequence[str] = ()) -> str:
    return Redactor().redact_text(message, [s for s in extra_secrets if s])


def _classify_startup_error(exc: BaseException) -> str:
    seen: set[int] = set()
    in_pipe_context = False
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, (ImportError, ModuleNotFoundError)):
            return "MISSING_DEPENDENCY"
        msg = str(cur)
        is_pipe = (
            in_pipe_context
            or (isinstance(cur, JarvisError) and cur.component == "ipc.named_pipe")
            or "CreateNamedPipe" in msg
        )
        if is_pipe:
            in_pipe_context = True
        winerror = getattr(cur, "winerror", None)
        if winerror is None and cur.args and isinstance(cur.args[0], int):
            if type(cur).__name__ == "error" and type(cur).__module__ == "pywintypes":
                winerror = cur.args[0]
        if winerror == 231 or (winerror == 5 and in_pipe_context):
            return "PIPE_IN_USE"
        if in_pipe_context and any(
            marker in msg
            for marker in (
                "ERROR_ACCESS_DENIED",
                "ERROR_PIPE_BUSY",
                "Access is denied",
                "All pipe instances are busy",
                "pipe is busy",
            )
        ):
            return "PIPE_IN_USE"
        if "CreateNamedPipe" in msg and ("(5," in msg or "(231," in msg):
            return "PIPE_IN_USE"
        cur = cur.__cause__ or cur.__context__
    return "STARTUP_FAILED"


def _read_control_line(stream: Any) -> str:
    raw = stream.readline(_MAX_CONTROL_LINE_BYTES)
    if isinstance(raw, bytes):
        return raw.decode("utf-8")
    return str(raw)


def _read_embedded_handshake(stream: Any) -> tuple[str, dict[str, str] | None]:
    try:
        line = _read_control_line(stream)
    except UnicodeDecodeError as exc:
        raise ValueError("Invalid UTF-8 in embedded handshake.") from exc
    if not line or not line.strip():
        raise ValueError("Missing embedded handshake JSON on stdin.")
    try:
        data = json.loads(line)
    except json.JSONDecodeError as exc:
        raise ValueError("Malformed JSON in embedded handshake.") from exc
    if not isinstance(data, dict):
        raise ValueError("Embedded handshake must be a JSON object.")

    session_token = data.get("session_token")
    if not isinstance(session_token, str) or not session_token.strip():
        raise ValueError("Embedded handshake requires a non-empty string session_token.")

    raw_bridge = data.get("pi_planner")
    bridge: dict[str, str] | None = None
    if raw_bridge is not None:
        if not isinstance(raw_bridge, dict):
            raise ValueError("Embedded handshake pi_planner must be an object or null.")
        base_url = raw_bridge.get("base_url")
        token = raw_bridge.get("token")
        if not isinstance(base_url, str) or not isinstance(token, str):
            raise ValueError("Embedded handshake pi_planner requires string base_url and token.")
        clean_url = base_url.strip()
        clean_token = token.strip()
        if clean_url or clean_token:
            bridge = {"base_url": clean_url, "token": clean_token}

    return session_token.strip(), bridge


def _run_stdin_command_loop(
    stream: Any,
    host: JarvisHost,
    stop_event: threading.Event,
    *,
    exit_with_parent: bool,
) -> None:
    while not stop_event.is_set():
        try:
            line = _read_control_line(stream)
        except (OSError, ValueError, UnicodeDecodeError):
            if exit_with_parent:
                stop_event.set()
            break
        if not line:
            if exit_with_parent:
                stop_event.set()
            break
        text = line.strip()
        if not text:
            continue
        try:
            msg = json.loads(text)
        except json.JSONDecodeError:
            continue
        if not isinstance(msg, dict):
            continue
        cmd = str(msg.get("cmd") or "").strip().lower()
        if cmd == "shutdown":
            stop_event.set()
            break
        if cmd == "update_pi_planner":
            base_url = msg.get("base_url")
            token = msg.get("token")
            if isinstance(base_url, str) and isinstance(token, str):
                try:
                    host.update_pi_planner_bridge(base_url, token)
                except (JarvisError, ValueError):
                    continue


def _run_embedded(args: argparse.Namespace) -> int:
    stdin_stream = getattr(sys.stdin, "buffer", None) or sys.stdin
    try:
        session_token, pi_planner_bridge = _read_embedded_handshake(stdin_stream)
    except BaseException as exc:
        _emit_host_line(
            "Jarvis-Error",
            {
                "code": _classify_startup_error(exc),
                "message": _redact_startup_message(str(exc)),
            },
        )
        return 1

    extra_secrets: list[str] = [session_token]
    if pi_planner_bridge and pi_planner_bridge.get("token"):
        extra_secrets.append(pi_planner_bridge["token"])

    host: JarvisHost | None = None
    try:
        host = JarvisHost(
            args.data_dir,
            mode=args.mode,
            enable_ipc=not args.no_ipc,
            enable_http=True,
            http_port=args.port,
            start_scheduler=True,
            start_hermes_async=not args.no_hermes,
            session_token=session_token,
            pi_planner_bridge=pi_planner_bridge,
        )
        host.set_desktop_notifier(host.publish_host_notification)
        host.start()
    except BaseException as exc:
        if host is not None:
            try:
                extra_secrets.extend(host.known_redaction_secrets())
            except Exception:
                pass
            try:
                host.stop()
            except Exception:
                pass
        raw_msg = exc.user_message if isinstance(exc, JarvisError) else str(exc)
        _emit_host_line(
            "Jarvis-Error",
            {
                "code": _classify_startup_error(exc),
                "message": _redact_startup_message(raw_msg, extra_secrets),
            },
        )
        return 1

    stop_event = threading.Event()
    _emit_host_line(
        "Jarvis-Ready",
        {
            "base_url": host.base_url,
            "mode": host.config.mode,
            "version": APP_VERSION,
            "pipe": host.pipe_name or "",
            "data_dir": str(host.data_dir),
        },
    )
    reader_thread = threading.Thread(
        target=_run_stdin_command_loop,
        args=(stdin_stream, host, stop_event),
        kwargs={"exit_with_parent": bool(args.exit_with_parent)},
        name="jarvis-embedded-stdin",
        daemon=True,
    )
    reader_thread.start()
    try:
        while not stop_event.is_set():
            stop_event.wait(timeout=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        host.stop()
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)

    if args.version:
        print(f"{APP_NAME} {APP_VERSION}")
        return 0

    if args.embedded:
        return _run_embedded(args)

    one_shot = any(
        [
            args.diagnose,
            args.export_diagnostics is not None,
            args.hermes_probe,
            args.backup is not None,
            args.restore is not None,
        ]
    )

    if one_shot:
        with JarvisHost(
            args.data_dir,
            mode=args.mode,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
            start_hermes_async=False,
        ) as host:
            if args.diagnose:
                report = host.diagnostic_center.run_all(probe_ai_network=False).to_dict()
                print(json.dumps(report, indent=2, ensure_ascii=False))
                return 0
            if args.export_diagnostics is not None:
                zip_path = host.export_diagnostics_bundle(
                    dest_zip_path=args.export_diagnostics,
                    probe_ai_network=False,
                )
                print(
                    json.dumps(
                        {"ok": True, "zip_path": str(zip_path), "size_bytes": zip_path.stat().st_size},
                        indent=2,
                        ensure_ascii=False,
                    )
                )
                return 0
            if args.hermes_probe:
                result = host.test_hermes_connection(start_worker=True)
                print(json.dumps(result, indent=2, ensure_ascii=False))
                return 0 if result.get("ok") else 1
            if args.backup is not None:
                bkp_path = host.create_database_backup(dest_dir=args.backup, label="cli")
                print(
                    json.dumps(
                        {"ok": True, "backup_path": str(bkp_path)},
                        indent=2,
                        ensure_ascii=False,
                    )
                )
                return 0
            if args.restore is not None:
                host.restore_database_backup(args.restore)
                print(
                    json.dumps(
                        {"ok": True, "restored_from": str(args.restore)},
                        indent=2,
                        ensure_ascii=False,
                    )
                )
                return 0

    # Long-running daemon / interactive desktop mode
    stop_event = threading.Event()
    host = JarvisHost(
        args.data_dir,
        mode=args.mode,
        enable_ipc=True,
        enable_http=True,
        http_port=args.port,
        start_scheduler=True,
        start_hermes_async=not args.headless,
    )
    launcher = DesktopWindowLauncher(
        args.data_dir / "ui_profile",
        headless=bool(args.headless),
        http_server=host.http_server,
    )
    tray = SystemTrayHost(
        on_open=lambda: launcher.open(host.create_launch_url()),
        on_quick_instruction=lambda: launcher.open(host.create_launch_url("quick-capture")),
        on_pause=host.pause_automation,
        on_resume=host.resume_automation,
        on_pending_approvals=lambda: launcher.open(host.create_launch_url("approvals")),
        on_run_diagnostics=lambda: launcher.open(host.create_launch_url("diagnostics")),
        on_exit=stop_event.set,
        pending_approvals_count=lambda: len(host.approvals.list_approvals(status="pending")),
        is_automation_paused=host.is_automation_paused,
        tooltip=f"{APP_NAME} ({host.config.mode})",
        headless=bool(args.headless),
    )
    host.set_desktop_notifier(tray.notify_payload)

    host.start()
    tray.start()
    try:
        if not args.headless:
            launcher.open(host.create_launch_url())
        else:
            print(
                json.dumps(
                    {
                        "app": APP_NAME,
                        "version": APP_VERSION,
                        "mode": host.config.mode,
                        "url": host.dashboard_url,
                        "pipe": host.pipe_name or "",
                    },
                    ensure_ascii=False,
                ),
                flush=True,
            )
        while not stop_event.is_set():
            stop_event.wait(timeout=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        tray.stop()
        host.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
