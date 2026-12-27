from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import json
import logging
import os
from pathlib import Path
import tempfile
import threading

logger = logging.getLogger(__name__)

CRYPTPROTECT_UI_FORBIDDEN = 0x1
DPAPI_FIELD_PREFIX = "dpapi:"


class _DATA_BLOB(ctypes.Structure):
    _fields_ = [
        ("cbData", wintypes.DWORD),
        ("pbData", ctypes.POINTER(ctypes.c_byte)),
    ]


_crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

_crypt32.CryptProtectData.argtypes = [
    ctypes.POINTER(_DATA_BLOB),
    wintypes.LPCWSTR,
    ctypes.POINTER(_DATA_BLOB),
    ctypes.c_void_p,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(_DATA_BLOB),
]
_crypt32.CryptProtectData.restype = wintypes.BOOL

_crypt32.CryptUnprotectData.argtypes = [
    ctypes.POINTER(_DATA_BLOB),
    ctypes.POINTER(wintypes.LPWSTR),
    ctypes.POINTER(_DATA_BLOB),
    ctypes.c_void_p,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(_DATA_BLOB),
]
_crypt32.CryptUnprotectData.restype = wintypes.BOOL

_kernel32.LocalFree.argtypes = [ctypes.c_void_p]
_kernel32.LocalFree.restype = ctypes.c_void_p


def _make_blob(data: bytes) -> tuple[_DATA_BLOB, ctypes.Array[ctypes.c_char] | None]:
    if not data:
        return _DATA_BLOB(0, None), None
    buf = ctypes.create_string_buffer(data, len(data))
    ptr = ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte))
    return _DATA_BLOB(len(data), ptr), buf


def dpapi_protect(data: bytes) -> bytes:
    """Encrypt bytes using Windows DPAPI under the current user scope."""
    in_blob, _keepalive = _make_blob(data)
    out_blob = _DATA_BLOB()
    ok = _crypt32.CryptProtectData(
        ctypes.byref(in_blob),
        "JarvisSecret",
        None,
        None,
        None,
        CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if out_blob.cbData == 0 or not out_blob.pbData:
            return b""
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            _kernel32.LocalFree(out_blob.pbData)


def dpapi_unprotect(blob: bytes) -> bytes:
    """Decrypt bytes protected by Windows DPAPI under the current user scope."""
    in_blob, _keepalive = _make_blob(blob)
    out_blob = _DATA_BLOB()
    ok = _crypt32.CryptUnprotectData(
        ctypes.byref(in_blob),
        None,
        None,
        None,
        None,
        CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if out_blob.cbData == 0 or not out_blob.pbData:
            return b""
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            _kernel32.LocalFree(out_blob.pbData)


def restrict_path_to_current_user(path: Path) -> bool:
    """Best-effort Windows DACL tightening restricting path access to current user."""
    try:
        import ntsecuritycon
        import win32api
        import win32con
        import win32security

        token = win32security.OpenProcessToken(
            win32api.GetCurrentProcess(), win32con.TOKEN_QUERY
        )
        try:
            user_sid = win32security.GetTokenInformation(
                token, win32security.TokenUser
            )[0]
        finally:
            win32api.CloseHandle(token)

        dacl = win32security.ACL()
        inherit_flags = (
            win32security.OBJECT_INHERIT_ACE | win32security.CONTAINER_INHERIT_ACE
            if path.is_dir()
            else 0
        )
        dacl.AddAccessAllowedAceEx(
            win32security.ACL_REVISION,
            inherit_flags,
            ntsecuritycon.FILE_ALL_ACCESS,
            user_sid,
        )
        win32security.SetNamedSecurityInfo(
            str(path),
            win32security.SE_FILE_OBJECT,
            win32security.DACL_SECURITY_INFORMATION
            | win32security.PROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            dacl,
            None,
        )
        return True
    except Exception as exc:
        logger.warning("Could not tighten ACL on %s: %s", path, exc)
        return False


def encrypt_field(plaintext: str) -> str:
    """Encrypt a sensitive string field using DPAPI with a 'dpapi:' prefix."""
    protected = dpapi_protect(plaintext.encode("utf-8"))
    return DPAPI_FIELD_PREFIX + base64.b64encode(protected).decode("ascii")


def decrypt_field(ciphertext: str) -> str:
    """Decrypt a 'dpapi:'-prefixed string field, leaving unprefixed values unchanged."""
    if not ciphertext.startswith(DPAPI_FIELD_PREFIX):
        return ciphertext
    raw = base64.b64decode(ciphertext[len(DPAPI_FIELD_PREFIX) :].encode("ascii"))
    return dpapi_unprotect(raw).decode("utf-8")


class SecretStore:
    """DPAPI-backed key/value secret store persisted in secrets.dpapi.json."""

    def __init__(self, data_dir: Path | str) -> None:
        self.data_dir = Path(data_dir)
        self.path = self.data_dir / "secrets.dpapi.json"
        self._lock = threading.RLock()

    def _read_raw_unlocked(self) -> dict[str, str]:
        if not self.path.exists():
            return {}
        data = json.loads(self.path.read_text(encoding="utf-8"))
        secrets = data.get("secrets", {})
        if not isinstance(secrets, dict):
            return {}
        return {str(k): str(v) for k, v in secrets.items()}

    def _write_raw_unlocked(self, secrets: dict[str, str]) -> None:
        existed = self.data_dir.exists()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        if not existed:
            restrict_path_to_current_user(self.data_dir)

        payload = {"version": 1, "secrets": dict(sorted(secrets.items()))}
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.data_dir,
                prefix=".secrets.",
                suffix=".tmp",
                delete=False,
            ) as handle:
                json.dump(payload, handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
                tmp_path = Path(handle.name)
            os.replace(tmp_path, self.path)
            tmp_path = None
        finally:
            if tmp_path is not None and tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
        restrict_path_to_current_user(self.path)

    def set_secret(self, key: str, value: str) -> None:
        with self._lock:
            secrets = self._read_raw_unlocked()
            encoded = base64.b64encode(dpapi_protect(value.encode("utf-8"))).decode(
                "ascii"
            )
            secrets[key] = encoded
            self._write_raw_unlocked(secrets)

    def get_secret(self, key: str) -> str | None:
        with self._lock:
            secrets = self._read_raw_unlocked()
            encoded = secrets.get(key)
            if encoded is None:
                return None
            return dpapi_unprotect(base64.b64decode(encoded.encode("ascii"))).decode(
                "utf-8"
            )

    def delete_secret(self, key: str) -> bool:
        with self._lock:
            secrets = self._read_raw_unlocked()
            if key not in secrets:
                return False
            del secrets[key]
            self._write_raw_unlocked(secrets)
            return True

    def list_keys(self) -> list[str]:
        with self._lock:
            return sorted(self._read_raw_unlocked().keys())

    def known_secret_values(self) -> list[str]:
        with self._lock:
            values: list[str] = []
            for encoded in self._read_raw_unlocked().values():
                decoded = dpapi_unprotect(
                    base64.b64decode(encoded.encode("ascii"))
                ).decode("utf-8")
                if decoded:
                    values.append(decoded)
            return values
