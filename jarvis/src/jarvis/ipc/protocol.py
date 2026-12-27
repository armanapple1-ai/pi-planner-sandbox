from __future__ import annotations

import json
import re
import struct
import sys
from typing import Any
import uuid

from jarvis.core.errors import JarvisError

MAX_FRAME_BYTES = 4 * 1024 * 1024  # 4 MiB hard cap

IPC_FRAME_TOO_LARGE = "IPC_FRAME_TOO_LARGE"
IPC_INVALID_FRAME = "IPC_INVALID_FRAME"
IPC_PIPE_ERROR = "IPC_PIPE_ERROR"
IPC_TIMEOUT = "IPC_TIMEOUT"

ALLOWED_IPC_ACTIONS: frozenset[str] = frozenset(
    {
        "ping",
        "outlook_send",
        "forward_to_jarvis",
        "reply_to_jarvis",
        "status",
        "mixed_recipient_check",
    }
)
VALID_RESPONSE_STATUSES: frozenset[str] = frozenset({"queued", "ok", "error"})

_PIPE_PREFIX = "\\\\.\\pipe\\"
_SAFE_PIPE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")
_SAFE_PREFIX_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")


def current_user_sid() -> str:
    """Return the current Windows user SID string (e.g. 'S-1-5-21-...')."""
    if sys.platform != "win32":
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_PIPE_ERROR,
            technical_message="Windows user SID lookup is only supported on win32.",
            user_message="Local Named Pipe IPC requires Windows.",
        )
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
        return str(win32security.ConvertSidToStringSid(user_sid))
    finally:
        win32api.CloseHandle(token)


def validate_local_pipe_name(pipe_name: str) -> str:
    """Validate that pipe_name targets a single-segment local Windows Named Pipe."""
    if not isinstance(pipe_name, str) or not pipe_name:
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message="Named pipe name must be a non-empty string.",
            user_message="Invalid local IPC pipe configuration.",
        )
    if not pipe_name.lower().startswith(_PIPE_PREFIX):
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=(
                f"Rejected non-local named pipe path {pipe_name!r}; "
                "must start with '\\\\.\\pipe\\'."
            ),
            user_message="Only local Windows Named Pipes are permitted for IPC.",
        )
    leaf = pipe_name[len(_PIPE_PREFIX) :]
    if (
        not leaf
        or ".." in leaf
        or "\\" in leaf
        or "/" in leaf
        or "\x00" in leaf
        or not _SAFE_PIPE_SEGMENT_RE.match(leaf)
    ):
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=f"Invalid named pipe leaf name: {leaf!r}.",
            user_message="Invalid local IPC pipe name.",
        )
    return _PIPE_PREFIX + leaf


def default_pipe_name(prefix: str = "Jarvis") -> str:
    """Return '\\\\.\\pipe\\<prefix>_<UserSID>' matching NamedPipeClient.cs."""
    if not isinstance(prefix, str) or not _SAFE_PREFIX_RE.match(prefix):
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=f"Invalid pipe prefix: {prefix!r}.",
            user_message="Invalid local IPC pipe prefix.",
        )
    return rf"\\.\pipe\{prefix}_{current_user_sid()}"


def encode_frame(
    payload: dict[str, Any], *, max_frame_bytes: int = MAX_FRAME_BYTES
) -> bytes:
    """Encode a JSON object with a 4-byte little-endian uint32 length prefix."""
    if not isinstance(payload, dict):
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=f"IPC payload must be a dict, got {type(payload).__name__}.",
            user_message="Invalid local IPC message payload.",
        )
    if max_frame_bytes <= 0:
        raise ValueError("max_frame_bytes must be a positive integer.")
    cap = min(MAX_FRAME_BYTES, int(max_frame_bytes))
    try:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(
            "utf-8"
        )
    except (TypeError, ValueError) as exc:
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=f"Failed to serialize IPC JSON payload: {exc}",
            user_message="Could not encode local IPC message.",
        ) from exc
    if len(body) > cap:
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_FRAME_TOO_LARGE,
            technical_message=(
                f"IPC frame size {len(body)} bytes exceeds limit of {cap} bytes."
            ),
            user_message="Local IPC message exceeded the maximum allowed size.",
        )
    return struct.pack("<I", len(body)) + body


def decode_length_prefix(
    raw_length_prefix: bytes, *, max_frame_bytes: int = MAX_FRAME_BYTES
) -> int:
    """Validate and decode a 4-byte little-endian uint32 length prefix."""
    if not isinstance(raw_length_prefix, (bytes, bytearray, memoryview)):
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message="Length prefix must be bytes.",
            user_message="Received malformed IPC frame header.",
        )
    raw = bytes(raw_length_prefix)
    if len(raw) != 4:
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=(
                f"Expected 4-byte IPC length prefix, received {len(raw)} byte(s)."
            ),
            user_message="Received incomplete IPC frame header.",
        )
    if max_frame_bytes <= 0:
        raise ValueError("max_frame_bytes must be a positive integer.")
    length = int(struct.unpack("<I", raw)[0])
    cap = min(MAX_FRAME_BYTES, int(max_frame_bytes))
    if length == 0:
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message="IPC frame length prefix cannot be zero.",
            user_message="Received empty IPC frame.",
        )
    if length > cap:
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_FRAME_TOO_LARGE,
            technical_message=(
                f"Declared IPC frame length {length} bytes exceeds limit of {cap} bytes."
            ),
            user_message="Rejected oversized local IPC frame.",
        )
    return length


def decode_frame(
    raw_length_prefix: bytes,
    body: bytes,
    *,
    max_frame_bytes: int = MAX_FRAME_BYTES,
) -> dict[str, Any]:
    """Validate length prefix and decode a UTF-8 JSON object frame."""
    expected_len = decode_length_prefix(
        raw_length_prefix, max_frame_bytes=max_frame_bytes
    )
    if not isinstance(body, (bytes, bytearray, memoryview)):
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message="IPC frame body must be bytes.",
            user_message="Received malformed IPC frame body.",
        )
    body_bytes = bytes(body)
    if len(body_bytes) != expected_len:
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=(
                f"IPC frame length mismatch: header declared {expected_len} bytes "
                f"but received {len(body_bytes)} bytes."
            ),
            user_message="Received truncated or corrupted IPC frame.",
        )
    try:
        decoded = json.loads(body_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=f"Invalid UTF-8 JSON in IPC frame: {exc}",
            user_message="Received invalid JSON over local IPC.",
        ) from exc
    if not isinstance(decoded, dict):
        raise JarvisError(
            component="ipc.protocol",
            code=IPC_INVALID_FRAME,
            technical_message=(
                f"IPC JSON frame root must be an object, got {type(decoded).__name__}."
            ),
            user_message="Received invalid IPC message structure.",
        )
    return decoded


def build_request(
    action: str,
    payload: dict[str, Any] | None = None,
    *,
    request_id: str | None = None,
) -> dict[str, Any]:
    """Construct a standard Jarvis IPC request envelope."""
    return {
        "request_id": request_id or f"ipc_{uuid.uuid4().hex[:16]}",
        "action": str(action),
        "payload": dict(payload) if payload is not None else {},
    }


def build_response(
    ok: bool,
    request_id: str,
    status: str,
    data: dict[str, Any] | None = None,
    error: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Construct a standard Jarvis IPC response envelope."""
    norm_status = status if status in VALID_RESPONSE_STATUSES else ("ok" if ok else "error")
    return {
        "ok": bool(ok),
        "request_id": str(request_id or ""),
        "status": norm_status,
        "data": dict(data) if data is not None else {},
        "error": dict(error) if error is not None else None,
    }


def normalize_request(raw: dict[str, Any]) -> dict[str, Any]:
    """Normalize both standard IPC envelopes and flat C# PipeCaptureRequest JSON."""
    request_id = str(raw.get("request_id") or "")
    action = str(raw.get("action") or "")
    if isinstance(raw.get("payload"), dict):
        payload = dict(raw["payload"])
    else:
        payload = {
            k: v
            for k, v in raw.items()
            if k not in ("request_id", "action", "payload")
        }
    return {
        "request_id": request_id,
        "action": action,
        "payload": payload,
    }
