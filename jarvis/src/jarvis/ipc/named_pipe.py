from __future__ import annotations

from collections.abc import Callable
import sys
import threading
import time
from typing import Any

from jarvis.core.errors import JarvisError
from jarvis.ipc.protocol import (
    IPC_PIPE_ERROR,
    IPC_TIMEOUT,
    MAX_FRAME_BYTES,
    build_response,
    decode_frame,
    decode_length_prefix,
    encode_frame,
    validate_local_pipe_name,
)
from jarvis.security.redaction import Redactor

_PIPE_BUFFER_SIZE = 65536
_PIPE_MAX_INSTANCES = 16
_FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000


def build_current_user_security_attributes():
    """Build Win32 SECURITY_ATTRIBUTES granting GENERIC_READ|GENERIC_WRITE ONLY to current user SID."""
    if sys.platform != "win32":
        raise JarvisError(
            component="ipc.named_pipe",
            code=IPC_PIPE_ERROR,
            technical_message="Windows SECURITY_ATTRIBUTES are only supported on win32.",
            user_message="Local Named Pipe security descriptors require Windows.",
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
    finally:
        win32api.CloseHandle(token)

    sa = win32security.SECURITY_ATTRIBUTES()
    sa.bInheritHandle = False
    sd = win32security.SECURITY_DESCRIPTOR()
    dacl = win32security.ACL()
    access_mask = win32con.GENERIC_READ | win32con.GENERIC_WRITE
    dacl.AddAccessAllowedAce(win32security.ACL_REVISION, access_mask, user_sid)
    sd.SetSecurityDescriptorOwner(user_sid, False)
    sd.SetSecurityDescriptorDacl(True, dacl, False)
    sa.SECURITY_DESCRIPTOR = sd
    return sa


def _wait_overlapped(
    handle: Any,
    overlapped: Any,
    *,
    timeout_ms: int,
    stop_event: Any = None,
) -> int:
    import pywintypes
    import win32event
    import win32file

    wait_ms = max(1, int(timeout_ms))
    if stop_event is not None:
        wait_res = win32event.WaitForMultipleObjects(
            [overlapped.hEvent, stop_event], False, wait_ms
        )
        if wait_res == win32event.WAIT_OBJECT_0:
            return int(win32file.GetOverlappedResult(handle, overlapped, False))
        # Stopped or timed out: cancel pending I/O and settle before freeing buffer.
        try:
            win32file.CancelIo(handle)
        except pywintypes.error:
            pass
        try:
            win32file.GetOverlappedResult(handle, overlapped, True)
        except pywintypes.error:
            pass
        if wait_res == win32event.WAIT_OBJECT_0 + 1:
            raise InterruptedError("IPC server stopping.")
        raise TimeoutError(f"IPC overlapped I/O timed out after {wait_ms}ms.")

    wait_res = win32event.WaitForSingleObject(overlapped.hEvent, wait_ms)
    if wait_res == win32event.WAIT_OBJECT_0:
        return int(win32file.GetOverlappedResult(handle, overlapped, False))
    try:
        win32file.CancelIo(handle)
    except pywintypes.error:
        pass
    try:
        win32file.GetOverlappedResult(handle, overlapped, True)
    except pywintypes.error:
        pass
    raise TimeoutError(f"IPC overlapped I/O timed out after {wait_ms}ms.")


def _read_exact_overlapped(
    handle: Any,
    length: int,
    *,
    timeout_ms: int,
    stop_event: Any = None,
    allow_clean_eof: bool = False,
) -> bytes:
    import pywintypes
    import win32api
    import win32event
    import win32file
    import winerror

    collected = bytearray()
    deadline = time.monotonic() + (max(1, int(timeout_ms)) / 1000.0)
    event = win32event.CreateEvent(None, True, False, None)
    try:
        while len(collected) < length:
            remaining_ms = int((deadline - time.monotonic()) * 1000.0)
            if remaining_ms <= 0:
                raise TimeoutError(f"IPC read timed out after {timeout_ms}ms.")

            to_read = min(length - len(collected), _PIPE_BUFFER_SIZE)
            buf = win32file.AllocateReadBuffer(to_read)
            win32event.ResetEvent(event)
            ov = pywintypes.OVERLAPPED()
            ov.hEvent = event

            try:
                hr, _ = win32file.ReadFile(handle, buf, ov)
            except pywintypes.error as exc:
                if exc.winerror in (
                    winerror.ERROR_BROKEN_PIPE,
                    winerror.ERROR_PIPE_NOT_CONNECTED,
                ):
                    if allow_clean_eof and len(collected) == 0:
                        return b""
                    raise EOFError("Named pipe closed by peer before frame completed.") from exc
                raise

            if hr == winerror.ERROR_IO_PENDING:
                try:
                    nbytes = _wait_overlapped(
                        handle,
                        ov,
                        timeout_ms=remaining_ms,
                        stop_event=stop_event,
                    )
                except pywintypes.error as exc:
                    if exc.winerror in (
                        winerror.ERROR_BROKEN_PIPE,
                        winerror.ERROR_PIPE_NOT_CONNECTED,
                    ):
                        if allow_clean_eof and len(collected) == 0:
                            return b""
                        raise EOFError("Named pipe closed by peer before frame completed.") from exc
                    raise
            elif hr == 0:
                nbytes = int(win32file.GetOverlappedResult(handle, ov, True))
            else:
                raise OSError(f"Unexpected ReadFile result code: {hr}")

            if nbytes == 0:
                if allow_clean_eof and len(collected) == 0:
                    return b""
                raise EOFError("Named pipe EOF before frame completed.")
            collected.extend(bytes(buf[:nbytes]))
    finally:
        win32api.CloseHandle(event)
    return bytes(collected)


def _write_all_overlapped(
    handle: Any,
    data: bytes,
    *,
    timeout_ms: int,
    stop_event: Any = None,
) -> None:
    import pywintypes
    import win32api
    import win32event
    import win32file
    import winerror

    view = memoryview(data)
    offset = 0
    total = len(data)
    deadline = time.monotonic() + (max(1, int(timeout_ms)) / 1000.0)
    event = win32event.CreateEvent(None, True, False, None)
    try:
        while offset < total:
            remaining_ms = int((deadline - time.monotonic()) * 1000.0)
            if remaining_ms <= 0:
                raise TimeoutError(f"IPC write timed out after {timeout_ms}ms.")

            chunk = bytes(view[offset : offset + _PIPE_BUFFER_SIZE])
            win32event.ResetEvent(event)
            ov = pywintypes.OVERLAPPED()
            ov.hEvent = event

            hr, _ = win32file.WriteFile(handle, chunk, ov)
            if hr == winerror.ERROR_IO_PENDING:
                written = _wait_overlapped(
                    handle,
                    ov,
                    timeout_ms=remaining_ms,
                    stop_event=stop_event,
                )
            elif hr == 0:
                written = int(win32file.GetOverlappedResult(handle, ov, True))
            else:
                raise OSError(f"Unexpected WriteFile result code: {hr}")

            if written <= 0:
                raise OSError("Named pipe write made no progress.")
            offset += written
    finally:
        win32api.CloseHandle(event)


class NamedPipeServer:
    """Current-user SID restricted Windows Named Pipe server using 4-byte LE JSON framing."""

    def __init__(
        self,
        pipe_name: str,
        handler: Callable[[dict[str, Any]], dict[str, Any]],
        max_frame_bytes: int = MAX_FRAME_BYTES,
        *,
        io_timeout_ms: int = 10000,
    ) -> None:
        self.pipe_name = validate_local_pipe_name(pipe_name)
        self._handler = handler
        self.max_frame_bytes = min(MAX_FRAME_BYTES, max(1, int(max_frame_bytes)))
        self._io_timeout_ms = max(250, int(io_timeout_ms))
        self._redactor = Redactor()

        self._lock = threading.RLock()
        self._stop_flag = threading.Event()
        self._ready_event = threading.Event()
        self._win_stop_event: Any = None
        self._thread: threading.Thread | None = None
        self._running = False
        self._startup_error: BaseException | None = None
        self._requests_handled = 0
        self._last_error = ""

    def _set_last_error(self, message: str) -> None:
        safe = self._redactor.redact_text(message)
        with self._lock:
            self._last_error = safe

    def _create_pipe_instance(self, *, first_instance: bool = False) -> Any:
        import win32file
        import win32pipe

        sa = build_current_user_security_attributes()
        open_mode = win32pipe.PIPE_ACCESS_DUPLEX | win32file.FILE_FLAG_OVERLAPPED
        if first_instance:
            open_mode |= _FILE_FLAG_FIRST_PIPE_INSTANCE
        return win32pipe.CreateNamedPipe(
            self.pipe_name,
            open_mode,
            (
                win32pipe.PIPE_TYPE_BYTE
                | win32pipe.PIPE_READMODE_BYTE
                | win32pipe.PIPE_WAIT
                | win32pipe.PIPE_REJECT_REMOTE_CLIENTS
            ),
            _PIPE_MAX_INSTANCES,
            _PIPE_BUFFER_SIZE,
            _PIPE_BUFFER_SIZE,
            5000,
            sa,
        )

    def start(self) -> None:
        if sys.platform != "win32":
            raise JarvisError(
                component="ipc.named_pipe",
                code=IPC_PIPE_ERROR,
                technical_message="NamedPipeServer is only supported on Windows.",
                user_message="Local Named Pipe IPC requires Windows.",
            )
        import win32api
        import win32event

        with self._lock:
            if self._running and self._thread is not None and self._thread.is_alive():
                return
            self._stop_flag.clear()
            self._ready_event.clear()
            self._startup_error = None
            self._win_stop_event = win32event.CreateEvent(None, True, False, None)
            self._running = True
            thread = threading.Thread(
                target=self._accept_loop,
                name="jarvis-named-pipe-server",
                daemon=True,
            )
            self._thread = thread
            thread.start()

        self._ready_event.wait(timeout=5.0)
        if self._startup_error is not None:
            err = self._startup_error
            self.stop(timeout=2.0)
            if isinstance(err, JarvisError):
                raise err
            raise JarvisError(
                component="ipc.named_pipe",
                code=IPC_PIPE_ERROR,
                technical_message=f"NamedPipeServer failed to start on {self.pipe_name}: {err}",
                user_message="Could not start local IPC named pipe server.",
            ) from err
        if not self._ready_event.is_set():
            self.stop(timeout=2.0)
            raise JarvisError(
                component="ipc.named_pipe",
                code=IPC_TIMEOUT,
                technical_message=f"Timed out waiting for NamedPipeServer on {self.pipe_name}.",
                user_message="Local IPC server did not initialize in time.",
            )

    def stop(self, timeout: float = 5.0) -> None:
        import pywintypes
        import win32api
        import win32event

        with self._lock:
            self._stop_flag.set()
            thread = self._thread
            stop_ev = self._win_stop_event
            if stop_ev is not None:
                try:
                    win32event.SetEvent(stop_ev)
                except pywintypes.error:
                    pass

        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=max(0.1, float(timeout)))

        with self._lock:
            self._running = False
            if self._thread is thread:
                self._thread = None
            if self._win_stop_event is not None:
                try:
                    win32api.CloseHandle(self._win_stop_event)
                except pywintypes.error:
                    pass
                self._win_stop_event = None

    def is_running(self) -> bool:
        with self._lock:
            return bool(
                self._running and self._thread is not None and self._thread.is_alive()
            )

    def health_status(self) -> dict[str, Any]:
        with self._lock:
            running = bool(
                self._running and self._thread is not None and self._thread.is_alive()
            )
            return {
                "running": running,
                "pipe_name": self.pipe_name,
                "owner_sid_restricted": True,
                "requests_handled": self._requests_handled,
                "last_error": self._last_error,
            }

    def _close_pipe_handle(self, pipe: Any, *, disconnect: bool) -> None:
        import pywintypes
        import win32file
        import win32pipe

        if pipe is None:
            return
        if disconnect:
            try:
                win32pipe.DisconnectNamedPipe(pipe)
            except pywintypes.error:
                pass
        try:
            win32file.CloseHandle(pipe)
        except pywintypes.error:
            pass

    def _accept_loop(self) -> None:
        import pywintypes
        import win32api
        import win32event
        import win32file
        import win32pipe
        import winerror

        pipe: Any = None
        next_pipe: Any = None
        connect_event: Any = None
        try:
            pipe = self._create_pipe_instance(first_instance=True)
            connect_event = win32event.CreateEvent(None, True, False, None)
            self._ready_event.set()

            while not self._stop_flag.is_set():
                win32event.ResetEvent(connect_event)
                ov = pywintypes.OVERLAPPED()
                ov.hEvent = connect_event
                connected = False

                try:
                    hr = win32pipe.ConnectNamedPipe(pipe, ov)
                    if hr == 0 or hr == winerror.ERROR_PIPE_CONNECTED:
                        connected = True
                    elif hr == winerror.ERROR_IO_PENDING:
                        wait_res = win32event.WaitForMultipleObjects(
                            [connect_event, self._win_stop_event],
                            False,
                            win32event.INFINITE,
                        )
                        if wait_res == win32event.WAIT_OBJECT_0:
                            try:
                                win32file.GetOverlappedResult(pipe, ov, False)
                                connected = True
                            except pywintypes.error as exc:
                                if exc.winerror == winerror.ERROR_PIPE_CONNECTED:
                                    connected = True
                                elif not self._stop_flag.is_set():
                                    self._set_last_error(
                                        f"ConnectNamedPipe overlapped error: {exc}"
                                    )
                        else:
                            try:
                                win32file.CancelIo(pipe)
                            except pywintypes.error:
                                pass
                            try:
                                win32file.GetOverlappedResult(pipe, ov, True)
                            except pywintypes.error:
                                pass
                            break
                except pywintypes.error as exc:
                    if exc.winerror == winerror.ERROR_PIPE_CONNECTED:
                        connected = True
                    elif exc.winerror == winerror.ERROR_NO_DATA:
                        connected = False
                    elif self._stop_flag.is_set():
                        break
                    else:
                        self._set_last_error(f"ConnectNamedPipe failed: {exc}")

                if self._stop_flag.is_set():
                    break

                # Keep a live listening instance in the kernel while serving current client.
                next_pipe = None
                try:
                    next_pipe = self._create_pipe_instance(first_instance=False)
                except Exception as exc:
                    self._set_last_error(f"Failed creating replacement pipe instance: {exc}")

                try:
                    if connected:
                        self._handle_client_connection(pipe)
                finally:
                    self._close_pipe_handle(pipe, disconnect=connected)
                    pipe = None

                if self._stop_flag.is_set():
                    self._close_pipe_handle(next_pipe, disconnect=False)
                    next_pipe = None
                    break

                if next_pipe is not None:
                    pipe = next_pipe
                    next_pipe = None
                else:
                    pipe = self._create_pipe_instance(first_instance=False)
        except BaseException as exc:
            self._startup_error = exc
            self._set_last_error(str(exc))
            self._ready_event.set()
        finally:
            self._close_pipe_handle(pipe, disconnect=False)
            self._close_pipe_handle(next_pipe, disconnect=False)
            if connect_event is not None:
                try:
                    win32api.CloseHandle(connect_event)
                except pywintypes.error:
                    pass
            with self._lock:
                self._running = False

    def _send_response(self, pipe: Any, response: dict[str, Any]) -> None:
        import pywintypes
        import win32file

        wire = encode_frame(response, max_frame_bytes=self.max_frame_bytes)
        _write_all_overlapped(
            pipe,
            wire,
            timeout_ms=self._io_timeout_ms,
            stop_event=self._win_stop_event,
        )
        try:
            win32file.FlushFileBuffers(pipe)
        except pywintypes.error:
            pass

    def _handle_client_connection(self, pipe: Any) -> None:
        request_id = ""
        try:
            header = _read_exact_overlapped(
                pipe,
                4,
                timeout_ms=self._io_timeout_ms,
                stop_event=self._win_stop_event,
                allow_clean_eof=True,
            )
            if not header:
                return

            try:
                body_len = decode_length_prefix(
                    header, max_frame_bytes=self.max_frame_bytes
                )
            except JarvisError as exc:
                self._set_last_error(exc.technical_message)
                err_resp = build_response(
                    ok=False,
                    request_id="",
                    status="error",
                    data={},
                    error=exc.to_dict(),
                )
                self._send_response(pipe, err_resp)
                return

            body = _read_exact_overlapped(
                pipe,
                body_len,
                timeout_ms=self._io_timeout_ms,
                stop_event=self._win_stop_event,
            )
            request = decode_frame(header, body, max_frame_bytes=self.max_frame_bytes)
            request_id = str(request.get("request_id") or "")

            try:
                raw_resp = self._handler(request)
                if not isinstance(raw_resp, dict):
                    raise JarvisError(
                        component="ipc.named_pipe",
                        code=IPC_PIPE_ERROR,
                        technical_message="IPC handler did not return a dict.",
                        user_message="Internal local IPC handler error.",
                    )
                response = dict(raw_resp)
                response.setdefault("ok", response.get("status") != "error")
                response.setdefault("request_id", request_id)
                response.setdefault("status", "ok" if response["ok"] else "error")
                response.setdefault("data", {})
                response.setdefault("error", None)
            except JarvisError as exc:
                self._set_last_error(exc.technical_message)
                response = build_response(
                    ok=False,
                    request_id=request_id,
                    status="error",
                    data={},
                    error=exc.to_dict(),
                )
            except Exception as exc:
                safe_msg = self._redactor.redact_text(str(exc))
                self._set_last_error(safe_msg)
                response = build_response(
                    ok=False,
                    request_id=request_id,
                    status="error",
                    data={},
                    error={
                        "component": "ipc.named_pipe",
                        "code": IPC_PIPE_ERROR,
                        "message": safe_msg,
                    },
                )

            with self._lock:
                self._requests_handled += 1
            self._send_response(pipe, response)
        except (EOFError, InterruptedError):
            return
        except TimeoutError as exc:
            self._set_last_error(str(exc))
        except JarvisError as exc:
            self._set_last_error(exc.technical_message)
            try:
                self._send_response(
                    pipe,
                    build_response(
                        ok=False,
                        request_id=request_id,
                        status="error",
                        data={},
                        error=exc.to_dict(),
                    ),
                )
            except Exception:
                pass
        except Exception as exc:
            self._set_last_error(f"NamedPipe client I/O error: {exc}")

    def __enter__(self) -> NamedPipeServer:
        self.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.stop()


class NamedPipeClient:
    """Windows Named Pipe client matching NamedPipeClient.cs 4-byte LE JSON framing."""

    def __init__(
        self,
        pipe_name: str,
        timeout_ms: int = 5000,
        *,
        max_frame_bytes: int = MAX_FRAME_BYTES,
    ) -> None:
        self.pipe_name = validate_local_pipe_name(pipe_name)
        self.timeout_ms = max(50, int(timeout_ms))
        self.max_frame_bytes = min(MAX_FRAME_BYTES, max(1, int(max_frame_bytes)))

    def send_request(self, payload: dict[str, Any]) -> dict[str, Any]:
        if sys.platform != "win32":
            raise JarvisError(
                component="ipc.named_pipe",
                code=IPC_PIPE_ERROR,
                technical_message="NamedPipeClient is only supported on Windows.",
                user_message="Local Named Pipe IPC requires Windows.",
            )
        import pywintypes
        import win32file
        import win32pipe
        import winerror

        wire = encode_frame(payload, max_frame_bytes=self.max_frame_bytes)
        deadline = time.monotonic() + (self.timeout_ms / 1000.0)
        handle: Any = None

        while True:
            remaining_ms = int((deadline - time.monotonic()) * 1000.0)
            if remaining_ms <= 0:
                raise JarvisError(
                    component="ipc.named_pipe",
                    code=IPC_TIMEOUT,
                    technical_message=(
                        f"Timed out connecting to named pipe {self.pipe_name} "
                        f"after {self.timeout_ms}ms."
                    ),
                    user_message="Timed out connecting to the local Jarvis service.",
                    likely_causes=["Jarvis background IPC server is busy or stopped."],
                    suggested_actions=["Ensure Jarvis is running and retry."],
                )
            try:
                handle = win32file.CreateFile(
                    self.pipe_name,
                    win32file.GENERIC_READ | win32file.GENERIC_WRITE,
                    0,
                    None,
                    win32file.OPEN_EXISTING,
                    win32file.FILE_FLAG_OVERLAPPED,
                    None,
                )
                break
            except pywintypes.error as exc:
                if exc.winerror == winerror.ERROR_PIPE_BUSY:
                    try:
                        win32pipe.WaitNamedPipe(self.pipe_name, max(1, remaining_ms))
                    except pywintypes.error as wait_exc:
                        raise JarvisError(
                            component="ipc.named_pipe",
                            code=IPC_TIMEOUT,
                            technical_message=(
                                f"WaitNamedPipe timed out for {self.pipe_name}: {wait_exc}"
                            ),
                            user_message="The local Jarvis IPC pipe did not become available in time.",
                        ) from wait_exc
                    continue
                raise JarvisError(
                    component="ipc.named_pipe",
                    code=IPC_PIPE_ERROR,
                    technical_message=(
                        f"Could not open named pipe {self.pipe_name}: {exc}"
                    ),
                    user_message="Could not connect to the local Jarvis service.",
                    likely_causes=[
                        "Jarvis IPC server is not running.",
                        "Named pipe access was denied by current-user SID ACL.",
                    ],
                    suggested_actions=[
                        "Start Jarvis desktop host and verify Diagnostics > Local IPC Connectivity."
                    ],
                ) from exc

        try:
            remaining_ms = max(1, int((deadline - time.monotonic()) * 1000.0))
            _write_all_overlapped(handle, wire, timeout_ms=remaining_ms)

            remaining_ms = max(1, int((deadline - time.monotonic()) * 1000.0))
            resp_header = _read_exact_overlapped(handle, 4, timeout_ms=remaining_ms)
            resp_len = decode_length_prefix(
                resp_header, max_frame_bytes=self.max_frame_bytes
            )

            remaining_ms = max(1, int((deadline - time.monotonic()) * 1000.0))
            resp_body = _read_exact_overlapped(handle, resp_len, timeout_ms=remaining_ms)
            return decode_frame(
                resp_header, resp_body, max_frame_bytes=self.max_frame_bytes
            )
        except JarvisError:
            raise
        except TimeoutError as exc:
            raise JarvisError(
                component="ipc.named_pipe",
                code=IPC_TIMEOUT,
                technical_message=f"Named pipe I/O timed out on {self.pipe_name}: {exc}",
                user_message="Local Jarvis IPC request timed out.",
            ) from exc
        except (pywintypes.error, EOFError, OSError) as exc:
            raise JarvisError(
                component="ipc.named_pipe",
                code=IPC_PIPE_ERROR,
                technical_message=f"Named pipe I/O failed on {self.pipe_name}: {exc}",
                user_message="Communication with the local Jarvis service was interrupted.",
            ) from exc
        finally:
            try:
                win32file.CloseHandle(handle)
            except pywintypes.error:
                pass
