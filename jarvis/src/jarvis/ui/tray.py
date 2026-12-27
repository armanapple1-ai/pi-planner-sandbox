from __future__ import annotations

from collections import deque
from collections.abc import Callable
import sys
import threading
from typing import Any
import uuid

_TRAY_CALLBACK_MSG = 0x0400 + 20  # WM_USER + 20

CMD_OPEN_JARVIS = 1001
CMD_QUICK_INSTRUCTION = 1002
CMD_PAUSE_AUTOMATION = 1003
CMD_RESUME_AUTOMATION = 1004
CMD_PENDING_APPROVALS = 1005
CMD_RUN_DIAGNOSTICS = 1006
CMD_EXIT = 1007

_ACTION_TO_CMD_ID: dict[str, int] = {
    "open": CMD_OPEN_JARVIS,
    "open_jarvis": CMD_OPEN_JARVIS,
    "quick": CMD_QUICK_INSTRUCTION,
    "quick_instruction": CMD_QUICK_INSTRUCTION,
    "pause": CMD_PAUSE_AUTOMATION,
    "pause_automation": CMD_PAUSE_AUTOMATION,
    "resume": CMD_RESUME_AUTOMATION,
    "resume_automation": CMD_RESUME_AUTOMATION,
    "approvals": CMD_PENDING_APPROVALS,
    "pending_approvals": CMD_PENDING_APPROVALS,
    "diagnostics": CMD_RUN_DIAGNOSTICS,
    "run_diagnostics": CMD_RUN_DIAGNOSTICS,
    "exit": CMD_EXIT,
}


class SystemTrayHost:
    """Native Windows pywin32 System Tray host with 7 menu entries and headless test mode."""

    def __init__(
        self,
        *,
        on_open: Callable[[], Any] | None = None,
        on_quick_instruction: Callable[[], Any] | None = None,
        on_pause: Callable[[], Any] | None = None,
        on_resume: Callable[[], Any] | None = None,
        on_pending_approvals: Callable[[], Any] | None = None,
        on_run_diagnostics: Callable[[], Any] | None = None,
        on_exit: Callable[[], Any] | None = None,
        pending_approvals_count: Callable[[], int] | None = None,
        is_automation_paused: Callable[[], bool] | None = None,
        tooltip: str = "Jarvis Assistant",
        headless: bool = False,
    ) -> None:
        self._callbacks: dict[int, Callable[[], Any] | None] = {
            CMD_OPEN_JARVIS: on_open,
            CMD_QUICK_INSTRUCTION: on_quick_instruction,
            CMD_PAUSE_AUTOMATION: on_pause,
            CMD_RESUME_AUTOMATION: on_resume,
            CMD_PENDING_APPROVALS: on_pending_approvals,
            CMD_RUN_DIAGNOSTICS: on_run_diagnostics,
            CMD_EXIT: on_exit,
        }
        self._pending_count_fn = pending_approvals_count
        self._is_paused_fn = is_automation_paused
        self.tooltip = (tooltip or "Jarvis Assistant")[:120]
        self.headless = bool(headless) or (sys.platform != "win32")

        self._lock = threading.RLock()
        self._running = False
        self._thread: threading.Thread | None = None
        self._ready_event = threading.Event()
        self._hwnd: int | None = None
        self._class_name = f"JarvisTrayWnd_{uuid.uuid4().hex[:10]}"
        self._class_atom: Any = None
        self._icon_added = False
        self._last_error: str = ""
        self.recent_notifications: deque[dict[str, str]] = deque(maxlen=50)

    def _safe_pending_count(self) -> int:
        if self._pending_count_fn is None:
            return 0
        try:
            return max(0, int(self._pending_count_fn()))
        except Exception:
            return 0

    def _safe_is_paused(self) -> bool:
        if self._is_paused_fn is None:
            return False
        try:
            return bool(self._is_paused_fn())
        except Exception:
            return False

    def get_menu_items(self) -> list[dict[str, Any]]:
        """Return all 7 required tray menu entries with live pending approval count."""
        pending = self._safe_pending_count()
        paused = self._safe_is_paused()
        return [
            {
                "id": CMD_OPEN_JARVIS,
                "action": "open_jarvis",
                "label": "Open Jarvis",
                "enabled": True,
            },
            {
                "id": CMD_QUICK_INSTRUCTION,
                "action": "quick_instruction",
                "label": "Quick Instruction",
                "enabled": True,
            },
            {
                "id": CMD_PAUSE_AUTOMATION,
                "action": "pause_automation",
                "label": "Pause Automation",
                "enabled": not paused,
            },
            {
                "id": CMD_RESUME_AUTOMATION,
                "action": "resume_automation",
                "label": "Resume Automation",
                "enabled": paused,
            },
            {
                "id": CMD_PENDING_APPROVALS,
                "action": "pending_approvals",
                "label": f"Pending Approvals ({pending})",
                "enabled": True,
                "pending_count": pending,
            },
            {
                "id": CMD_RUN_DIAGNOSTICS,
                "action": "run_diagnostics",
                "label": "Run Diagnostics",
                "enabled": True,
            },
            {
                "id": CMD_EXIT,
                "action": "exit",
                "label": "Exit",
                "enabled": True,
            },
        ]

    def invoke_command(self, action_or_id: str | int) -> Any:
        """Dispatch a tray menu command by action name or Win32 command ID."""
        if isinstance(action_or_id, int):
            cmd_id = action_or_id
        else:
            key = str(action_or_id or "").strip().lower()
            if key not in _ACTION_TO_CMD_ID:
                raise ValueError(f"Unknown tray command: {action_or_id!r}")
            cmd_id = _ACTION_TO_CMD_ID[key]

        callback = self._callbacks.get(cmd_id)
        if callback is None:
            return None
        return callback()

    def show_notification(self, title: str, message: str) -> bool:
        """Display a native Win32 tray balloon notification (or record in headless mode)."""
        clean_title = str(title or "Jarvis")[:63]
        clean_msg = str(message or "")[:255]
        self.recent_notifications.append({"title": clean_title, "message": clean_msg})

        if self.headless:
            return True

        with self._lock:
            hwnd = self._hwnd
            icon_added = self._icon_added
        if not hwnd or not icon_added:
            return False

        try:
            import win32gui

            flags = win32gui.NIF_INFO
            nid = (
                hwnd,
                0,
                flags,
                _TRAY_CALLBACK_MSG,
                0,
                self.tooltip,
                clean_msg,
                10,
                clean_title,
                win32gui.NIIF_INFO,
            )
            win32gui.Shell_NotifyIcon(win32gui.NIM_MODIFY, nid)
            return True
        except Exception as exc:
            with self._lock:
                self._last_error = str(exc)
            return False

    def notify_payload(self, payload: dict[str, Any]) -> None:
        """Adapter hook matching NotificationDispatcher's desktop_notifier signature."""
        title = str(payload.get("title") or "Jarvis")
        body = str(payload.get("body") or payload.get("message") or "")
        self.show_notification(title, body)

    def start(self) -> None:
        with self._lock:
            if self._running:
                return
            if self.headless:
                self._running = True
                return
            self._ready_event.clear()
            self._running = True
            thread = threading.Thread(
                target=self._run_win32_loop,
                name="jarvis-system-tray",
                daemon=True,
            )
            self._thread = thread
            thread.start()

        self._ready_event.wait(timeout=3.0)

    def stop(self, timeout: float = 3.0) -> None:
        with self._lock:
            if not self._running and self._thread is None:
                return
            self._running = False
            hwnd = self._hwnd
            thread = self._thread

        if not self.headless and hwnd:
            try:
                import win32con
                import win32gui

                win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
            except Exception:
                pass

        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=max(0.2, float(timeout)))

        with self._lock:
            if self._thread is thread:
                self._thread = None
            self._hwnd = None
            self._icon_added = False

    def is_running(self) -> bool:
        with self._lock:
            if self.headless:
                return self._running
            return bool(self._running and self._thread is not None and self._thread.is_alive())

    def _run_win32_loop(self) -> None:
        import win32api
        import win32con
        import win32gui

        hinst = win32api.GetModuleHandle(None)
        hwnd: int | None = None
        class_atom: Any = None

        def _wnd_proc(window_hwnd: int, msg: int, wparam: int, lparam: int) -> int:
            if msg == _TRAY_CALLBACK_MSG:
                if lparam == win32con.WM_LBUTTONDBLCLK:
                    try:
                        self.invoke_command(CMD_OPEN_JARVIS)
                    except Exception:
                        pass
                elif lparam == win32con.WM_RBUTTONUP:
                    self._show_popup_menu(window_hwnd)
                return 0
            if msg == win32con.WM_COMMAND:
                cmd_id = win32api.LOWORD(wparam)
                try:
                    self.invoke_command(cmd_id)
                except Exception as exc:
                    with self._lock:
                        self._last_error = str(exc)
                if cmd_id == CMD_EXIT:
                    win32gui.PostMessage(window_hwnd, win32con.WM_CLOSE, 0, 0)
                return 0
            if msg == win32con.WM_CLOSE:
                win32gui.DestroyWindow(window_hwnd)
                return 0
            if msg == win32con.WM_DESTROY:
                with self._lock:
                    if self._icon_added:
                        try:
                            win32gui.Shell_NotifyIcon(win32gui.NIM_DELETE, (window_hwnd, 0))
                        except Exception:
                            pass
                        self._icon_added = False
                win32gui.PostQuitMessage(0)
                return 0
            return win32gui.DefWindowProc(window_hwnd, msg, wparam, lparam)

        try:
            wnd_class = win32gui.WNDCLASS()
            wnd_class.hInstance = hinst
            wnd_class.lpszClassName = self._class_name
            wnd_class.lpfnWndProc = _wnd_proc
            class_atom = win32gui.RegisterClass(wnd_class)
            with self._lock:
                self._class_atom = class_atom

            hwnd = win32gui.CreateWindow(
                class_atom,
                "JarvisTrayHost",
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                hinst,
                None,
            )
            hicon = win32gui.LoadIcon(0, win32con.IDI_APPLICATION)
            flags = win32gui.NIF_ICON | win32gui.NIF_MESSAGE | win32gui.NIF_TIP
            win32gui.Shell_NotifyIcon(
                win32gui.NIM_ADD,
                (hwnd, 0, flags, _TRAY_CALLBACK_MSG, hicon, self.tooltip),
            )
            with self._lock:
                self._hwnd = hwnd
                self._icon_added = True
            self._ready_event.set()
            win32gui.PumpMessages()
        except Exception as exc:
            with self._lock:
                self._last_error = str(exc)
            self._ready_event.set()
        finally:
            if hwnd is not None:
                with self._lock:
                    if self._icon_added:
                        try:
                            win32gui.Shell_NotifyIcon(win32gui.NIM_DELETE, (hwnd, 0))
                        except Exception:
                            pass
                        self._icon_added = False
            if class_atom is not None:
                try:
                    win32gui.UnregisterClass(class_atom, hinst)
                except Exception:
                    pass
            with self._lock:
                self._hwnd = None
                self._running = False

    def _show_popup_menu(self, hwnd: int) -> None:
        import win32con
        import win32gui

        menu = win32gui.CreatePopupMenu()
        try:
            for item in self.get_menu_items():
                flags = win32con.MF_STRING
                if not item["enabled"]:
                    flags |= win32con.MF_GRAYED
                win32gui.AppendMenu(menu, flags, int(item["id"]), str(item["label"]))
            pos = win32gui.GetCursorPos()
            try:
                win32gui.SetForegroundWindow(hwnd)
            except Exception:
                pass
            win32gui.TrackPopupMenu(
                menu,
                win32con.TPM_LEFTALIGN | win32con.TPM_BOTTOMALIGN,
                pos[0],
                pos[1],
                0,
                hwnd,
                None,
            )
            win32gui.PostMessage(hwnd, win32con.WM_NULL, 0, 0)
        finally:
            win32gui.DestroyMenu(menu)
