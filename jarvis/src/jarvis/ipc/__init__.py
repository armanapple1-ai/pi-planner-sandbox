"""Authenticated local IPC over current-user SID restricted Windows Named Pipes."""

from jarvis.ipc.named_pipe import (
    NamedPipeClient,
    NamedPipeServer,
    build_current_user_security_attributes,
)
from jarvis.ipc.protocol import (
    ALLOWED_IPC_ACTIONS,
    IPC_FRAME_TOO_LARGE,
    IPC_INVALID_FRAME,
    IPC_PIPE_ERROR,
    IPC_TIMEOUT,
    MAX_FRAME_BYTES,
    VALID_RESPONSE_STATUSES,
    build_request,
    build_response,
    current_user_sid,
    decode_frame,
    decode_length_prefix,
    default_pipe_name,
    encode_frame,
    normalize_request,
    validate_local_pipe_name,
)

__all__ = [
    "ALLOWED_IPC_ACTIONS",
    "IPC_FRAME_TOO_LARGE",
    "IPC_INVALID_FRAME",
    "IPC_PIPE_ERROR",
    "IPC_TIMEOUT",
    "MAX_FRAME_BYTES",
    "NamedPipeClient",
    "NamedPipeServer",
    "VALID_RESPONSE_STATUSES",
    "build_current_user_security_attributes",
    "build_request",
    "build_response",
    "current_user_sid",
    "decode_frame",
    "decode_length_prefix",
    "default_pipe_name",
    "encode_frame",
    "normalize_request",
    "validate_local_pipe_name",
]
