from __future__ import annotations

from collections.abc import Callable
import ctypes
from ctypes import wintypes
from datetime import datetime, timezone
import json
from pathlib import Path
import struct
import sys
from typing import Any

from jarvis.core.errors import OUTLOOK_ADDIN_DISABLED, OUTLOOK_ARCHITECTURE_MISMATCH

ADDIN_PROG_ID = "Jarvis.OutlookAddIn"
_TH32CS_SNAPPROCESS = 0x00000002
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


def get_python_bitness() -> str:
    return "x64" if struct.calcsize("P") * 8 == 64 else "x86"


def get_current_session_id() -> int | None:
    if sys.platform != "win32":
        return None
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcessId.restype = wintypes.DWORD
        kernel32.ProcessIdToSessionId.argtypes = [
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
        ]
        kernel32.ProcessIdToSessionId.restype = wintypes.BOOL
        pid = kernel32.GetCurrentProcessId()
        session_id = wintypes.DWORD(0)
        if kernel32.ProcessIdToSessionId(pid, ctypes.byref(session_id)):
            return int(session_id.value)
    except Exception:
        return None
    return None


def is_outlook_process_running() -> bool:
    """Check running processes via Win32 Toolhelp snapshot without launching Outlook."""
    if sys.platform != "win32":
        return False
    handle = None
    kernel32 = None
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        kernel32.Process32FirstW.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(_PROCESSENTRY32W),
        ]
        kernel32.Process32FirstW.restype = wintypes.BOOL
        kernel32.Process32NextW.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(_PROCESSENTRY32W),
        ]
        kernel32.Process32NextW.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        handle = kernel32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
        if not handle or handle == _INVALID_HANDLE_VALUE:
            return False

        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
        if not kernel32.Process32FirstW(handle, ctypes.byref(entry)):
            return False
        while True:
            if entry.szExeFile.lower() == "outlook.exe":
                return True
            if not kernel32.Process32NextW(handle, ctypes.byref(entry)):
                return False
    except Exception:
        return False
    finally:
        if kernel32 is not None and handle and handle != _INVALID_HANDLE_VALUE:
            try:
                kernel32.CloseHandle(handle)
            except Exception:
                pass


def _read_reg_value(hive_name: str, subkey: str, value_name: str) -> Any:
    if sys.platform != "win32":
        return None
    import winreg

    hive = winreg.HKEY_LOCAL_MACHINE if hive_name == "HKLM" else winreg.HKEY_CURRENT_USER
    if hive_name == "HKLM":
        flag_candidates = (
            winreg.KEY_READ | winreg.KEY_WOW64_64KEY,
            winreg.KEY_READ | winreg.KEY_WOW64_32KEY,
        )
    else:
        flag_candidates = (winreg.KEY_READ,)
    for flags in flag_candidates:
        try:
            with winreg.OpenKey(hive, subkey, 0, flags) as key:
                val, _ = winreg.QueryValueEx(key, value_name)
                return val
        except OSError:
            continue
    return None


def _enum_reg_values(hive_name: str, subkey: str) -> list[tuple[str, Any]]:
    if sys.platform != "win32":
        return []
    import winreg

    hive = winreg.HKEY_LOCAL_MACHINE if hive_name == "HKLM" else winreg.HKEY_CURRENT_USER
    results: list[tuple[str, Any]] = []
    try:
        with winreg.OpenKey(hive, subkey, 0, winreg.KEY_READ) as key:
            idx = 0
            while True:
                try:
                    name, val, _ = winreg.EnumValue(key, idx)
                    results.append((name, val))
                    idx += 1
                except OSError:
                    break
    except OSError:
        return []
    return results


def _normalize_bitness(raw: Any) -> str | None:
    if not raw:
        return None
    text = str(raw).strip().lower()
    if "64" in text or "amd64" in text:
        return "x64"
    if "86" in text or "32" in text:
        return "x86"
    return None


def _infer_bitness_from_path(outlook_path: str) -> str | None:
    lower = outlook_path.lower()
    if "program files (x86)" in lower:
        return "x86"
    if "program files\\" in lower:
        return "x64"
    return None


def _get_file_version(path: str) -> str | None:
    if sys.platform != "win32" or not path:
        return None
    try:
        import win32api

        info = win32api.GetFileVersionInfo(path, "\\")
        ms = info["FileVersionMS"]
        ls = info["FileVersionLS"]
        return f"{ms >> 16}.{ms & 0xFFFF}.{ls >> 16}.{ls & 0xFFFF}"
    except Exception:
        return None


class OutlookValidator:
    """Read-only Windows environment validator for Classic Outlook COM & VSTO add-in.

    Never launches OUTLOOK.EXE, never writes to the registry, and never reads mail items.
    """

    def __init__(
        self,
        *,
        reg_reader: Callable[[str, str, str], Any] | None = None,
        reg_enumerator: Callable[[str, str], list[tuple[str, Any]]] | None = None,
        process_checker: Callable[[], bool] | None = None,
        session_checker: Callable[[], int | None] | None = None,
        file_exists: Callable[[str], bool] | None = None,
        python_bitness: str | None = None,
    ) -> None:
        self._reg_reader = reg_reader or _read_reg_value
        self._reg_enumerator = reg_enumerator or _enum_reg_values
        self._process_checker = process_checker or is_outlook_process_running
        self._session_checker = session_checker or get_current_session_id
        self._file_exists = file_exists or (lambda p: Path(p).is_file())
        self._python_bitness = python_bitness or get_python_bitness()

    def _detect_outlook_path(self) -> tuple[str | None, str | None]:
        app_path_keys = [
            (r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\OUTLOOK.EXE", None),
            (r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\OUTLOOK.EXE", "x86"),
        ]
        for subkey, hint in app_path_keys:
            raw = self._reg_reader("HKLM", subkey, "")
            if isinstance(raw, str) and raw.strip():
                candidate = raw.strip().strip('"')
                if self._file_exists(candidate):
                    return candidate, hint or _infer_bitness_from_path(candidate)

        common_paths = [
            (r"C:\Program Files\Microsoft Office\root\Office16\OUTLOOK.EXE", "x64"),
            (r"C:\Program Files (x86)\Microsoft Office\root\Office16\OUTLOOK.EXE", "x86"),
            (r"C:\Program Files\Microsoft Office\Office16\OUTLOOK.EXE", "x64"),
            (r"C:\Program Files (x86)\Microsoft Office\Office16\OUTLOOK.EXE", "x86"),
            (r"C:\Program Files\Microsoft Office\Office15\OUTLOOK.EXE", "x64"),
            (r"C:\Program Files (x86)\Microsoft Office\Office15\OUTLOOK.EXE", "x86"),
        ]
        for candidate, hint in common_paths:
            if self._file_exists(candidate):
                return candidate, hint
        return None, None

    def _detect_click_to_run(self) -> tuple[str | None, str | None]:
        c2r_key = r"SOFTWARE\Microsoft\Office\ClickToRun\Configuration"
        version = self._reg_reader("HKLM", c2r_key, "VersionToReport")
        platform = self._reg_reader("HKLM", c2r_key, "Platform")
        return (
            str(version) if version else None,
            _normalize_bitness(platform),
        )

    def _check_addin(self) -> tuple[bool, int | None, bool, str | None]:
        addin_key = rf"Software\Microsoft\Office\Outlook\Addins\{ADDIN_PROG_ID}"
        load_behavior = self._reg_reader("HKCU", addin_key, "LoadBehavior")
        friendly_name = self._reg_reader("HKCU", addin_key, "FriendlyName")
        manifest = self._reg_reader("HKCU", addin_key, "Manifest")

        registered = any(v is not None for v in (load_behavior, friendly_name, manifest))
        behavior_int = int(load_behavior) if isinstance(load_behavior, (int, str)) and str(load_behavior).isdigit() else None
        disabled = registered and behavior_int == 0

        disabled_reason: str | None = "LoadBehavior is 0" if disabled else None
        if not disabled_reason:
            for office_ver in ("16.0", "15.0"):
                items_key = rf"Software\Microsoft\Office\{office_ver}\Outlook\Resiliency\DisabledItems"
                for _, blob in self._reg_enumerator("HKCU", items_key):
                    decoded = ""
                    if isinstance(blob, (bytes, bytearray)):
                        decoded = bytes(blob).decode("utf-16le", errors="ignore").lower()
                    elif isinstance(blob, str):
                        decoded = blob.lower()
                    if "jarvis" in decoded:
                        disabled = True
                        disabled_reason = f"Found in Outlook {office_ver} DisabledItems"
                        break
                if disabled_reason:
                    break
        return registered, behavior_int, disabled, disabled_reason

    def validate(self) -> dict[str, Any]:
        issues: list[dict[str, str]] = []

        outlook_path, path_bitness = self._detect_outlook_path()
        c2r_version, c2r_bitness = self._detect_click_to_run()
        outlook_version = c2r_version or (_get_file_version(outlook_path) if outlook_path else None)
        outlook_bitness = c2r_bitness or path_bitness
        outlook_installed = outlook_path is not None

        bitness_compatible = True
        if outlook_installed and outlook_bitness and outlook_bitness != self._python_bitness:
            bitness_compatible = False
            issues.append(
                {
                    "code": OUTLOOK_ARCHITECTURE_MISMATCH,
                    "severity": "warning",
                    "message": (
                        f"Outlook Classic bitness ({outlook_bitness}) does not match "
                        f"Python process bitness ({self._python_bitness}) for in-proc COM."
                    ),
                }
            )

        if not outlook_installed:
            issues.append(
                {
                    "code": "OUTLOOK_NOT_INSTALLED",
                    "severity": "info",
                    "message": "Classic Outlook (OUTLOOK.EXE) was not found on this machine.",
                }
            )

        outlook_running = bool(self._process_checker()) if outlook_installed else False

        addin_registered, addin_load_behavior, addin_disabled, disabled_reason = self._check_addin()
        if addin_disabled:
            issues.append(
                {
                    "code": OUTLOOK_ADDIN_DISABLED,
                    "severity": "warning",
                    "message": f"Jarvis Outlook add-in is disabled ({disabled_reason}).",
                }
            )

        session_id = self._session_checker()
        if sys.platform != "win32" and session_id is None:
            interactive_session = False
        elif session_id is None:
            interactive_session = False
        else:
            interactive_session = session_id != 0

        if session_id == 0:
            issues.append(
                {
                    "code": "COM_SESSION_0_BLOCKED",
                    "severity": "error",
                    "message": "COM automation is blocked in Windows Session 0 (non-interactive).",
                }
            )

        can_automate_com = bool(
            sys.platform == "win32"
            and interactive_session
            and outlook_installed
            and outlook_running
        )

        return {
            "platform": sys.platform,
            "outlook_installed": outlook_installed,
            "outlook_path": outlook_path,
            "outlook_version": outlook_version,
            "outlook_bitness": outlook_bitness,
            "python_bitness": self._python_bitness,
            "bitness_compatible": bitness_compatible,
            "outlook_running": outlook_running,
            "addin_prog_id": ADDIN_PROG_ID,
            "addin_registered": addin_registered,
            "addin_load_behavior": addin_load_behavior,
            "addin_disabled": addin_disabled,
            "session_id": session_id,
            "interactive_session": interactive_session,
            "can_automate_com": can_automate_com,
            "issues": issues,
            "checked_at_utc": datetime.now(timezone.utc).isoformat(),
        }


def main() -> int:
    report = OutlookValidator().validate()
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
