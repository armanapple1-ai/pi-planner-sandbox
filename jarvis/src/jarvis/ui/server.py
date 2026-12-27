from __future__ import annotations

from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac
import json
from pathlib import Path
import secrets
import threading
import time
from typing import TYPE_CHECKING, Any
from urllib.parse import parse_qs, unquote, urlparse

from jarvis.core.errors import JarvisError

if TYPE_CHECKING:
    from jarvis.app import JarvisHost

_STATIC_DIR = Path(__file__).resolve().parent / "static"
_MAX_BODY_BYTES = 4 * 1024 * 1024

_STATIC_FILES: dict[str, tuple[str, str]] = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/b-nazanin-bold.woff2": ("b-nazanin-bold.woff2", "font/woff2"),
}

_SECURITY_HEADERS: tuple[tuple[str, str], ...] = (
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"),
    ("Cache-Control", "no-store"),
    (
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
    ),
)


class _TrackedThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    block_on_close = False

    def __init__(
        self,
        server_address: tuple[str, int],
        request_handler_class: type[BaseHTTPRequestHandler],
        *,
        owner: DashboardHttpServer,
        jarvis_host: JarvisHost,
        session_token: str,
        shutdown_event: threading.Event,
    ) -> None:
        self.owner = owner
        self.jarvis_host = jarvis_host
        self.session_token = session_token
        self.shutdown_event = shutdown_event
        self._threads_lock = threading.Lock()
        self._active_threads: set[threading.Thread] = set()
        super().__init__(server_address, request_handler_class)

    def process_request(self, request: Any, client_address: Any) -> None:
        t = threading.Thread(
            target=self._tracked_thread,
            args=(request, client_address),
            name="jarvis-http-req",
            daemon=True,
        )
        with self._threads_lock:
            self._active_threads.add(t)
        t.start()

    def _tracked_thread(self, request: Any, client_address: Any) -> None:
        try:
            self.process_request_thread(request, client_address)
        finally:
            current = threading.current_thread()
            with self._threads_lock:
                self._active_threads.discard(current)

    def join_active_requests(self, timeout: float = 3.0) -> None:
        deadline = time.monotonic() + max(0.2, float(timeout))
        current = threading.current_thread()
        while time.monotonic() < deadline:
            with self._threads_lock:
                pending = [t for t in self._active_threads if t is not current and t.is_alive()]
            if not pending:
                return
            for t in pending:
                remaining = max(0.05, deadline - time.monotonic())
                t.join(timeout=min(0.25, remaining))


class _DashboardRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Suppress noisy stderr access logging during headless runs and unit tests.
        return

    @property
    def _srv(self) -> _TrackedThreadingHTTPServer:
        return self.server  # type: ignore[return-value]

    @property
    def _host(self) -> JarvisHost:
        return self._srv.jarvis_host

    def _write_security_headers(self) -> None:
        for key, value in _SECURITY_HEADERS:
            self.send_header(key, value)

    def _send_json(
        self,
        status: int,
        payload: dict[str, Any],
        extra_headers: list[tuple[str, str]] | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self._write_security_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for k, v in extra_headers or ():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(
        self,
        status: int,
        data: bytes,
        content_type: str,
        extra_headers: list[tuple[str, str]] | None = None,
    ) -> None:
        self.send_response(status)
        self._write_security_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        for k, v in extra_headers or ():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _extract_token(self, query: dict[str, list[str]]) -> str:
        auth = self.headers.get("Authorization", "").strip()
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        x_token = self.headers.get("X-Jarvis-Token", "").strip()
        if x_token:
            return x_token
        cookie_hdr = self.headers.get("Cookie", "")
        if cookie_hdr:
            cookie: SimpleCookie[str] = SimpleCookie()
            try:
                cookie.load(cookie_hdr)
                morsel = cookie.get("jarvis_session")
                if morsel is not None and morsel.value:
                    return morsel.value.strip()
            except Exception:
                pass
        q_tokens = query.get("token")
        if q_tokens:
            return str(q_tokens[0]).strip()
        return ""

    def _is_authenticated(self, query: dict[str, list[str]]) -> bool:
        provided = self._extract_token(query)
        expected = self._srv.session_token
        if not provided or not expected:
            return False
        return hmac.compare_digest(provided, expected)

    def _read_json_body(self) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length", "0").strip()
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header.") from exc
        if length < 0 or length > _MAX_BODY_BYTES:
            raise ValueError("Request body size exceeds maximum allowed limit.")
        if length == 0:
            return {}
        raw_bytes = self.rfile.read(length)
        if not raw_bytes:
            return {}
        parsed = json.loads(raw_bytes.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError("JSON request body must be an object.")
        return parsed

    def _handle_exception(self, exc: BaseException) -> None:
        if isinstance(exc, JarvisError):
            payload: dict[str, Any] = {
                "ok": False,
                "error": exc.to_dict(),
            }
            preserved = getattr(exc, "preserved_input", None)
            if preserved is not None:
                payload["preserved_input"] = preserved
            status = 400
            if exc.code in ("MEMORY_NOT_FOUND", "CONVERSATION_NOT_FOUND"):
                status = 404
            elif exc.code in ("REVISION_CONFLICT", "APPROVAL_VOIDED"):
                status = 409
            elif exc.code in ("POLICY_DENIED", "PRODUCTION_MOCK_FORBIDDEN"):
                status = 403
            self._send_json(status, payload)
            return
        if isinstance(exc, (ValueError, json.JSONDecodeError)):
            self._send_json(
                400,
                {"ok": False, "error": {"code": "BAD_REQUEST", "message": str(exc)}},
            )
            return
        safe_msg = self._host.redactor.redact_text(
            str(exc), self._host.known_redaction_secrets()
        )
        self._send_json(
            500,
            {"ok": False, "error": {"code": "INTERNAL_ERROR", "message": safe_msg}},
        )

    def _dispatch(self, method: str) -> None:
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        query = parse_qs(parsed.query, keep_blank_values=False)

        try:
            if method == "GET" and path in _STATIC_FILES:
                filename, content_type = _STATIC_FILES[path]
                file_path = (_STATIC_DIR / filename).resolve()
                if not file_path.is_file() or file_path.parent != _STATIC_DIR.resolve():
                    self._send_json(404, {"ok": False, "error": {"code": "NOT_FOUND", "message": "Asset not found"}})
                    return
                extra_headers: list[tuple[str, str]] = []
                if path in ("/", "/index.html"):
                    q_code = (query.get("code") or [""])[0].strip()
                    q_tok = (query.get("token") or [""])[0].strip()
                    code_valid = bool(q_code and self._srv.owner.consume_bootstrap_code(q_code))
                    tok_valid = bool(q_tok and hmac.compare_digest(q_tok, self._srv.session_token))
                    if code_valid or tok_valid:
                        extra_headers.append(
                            (
                                "Set-Cookie",
                                f"jarvis_session={self._srv.session_token}; HttpOnly; SameSite=Strict; Path=/",
                            )
                        )
                self._send_bytes(200, file_path.read_bytes(), content_type, extra_headers=extra_headers)
                return

            if path.startswith("/api/"):
                if not self._is_authenticated(query):
                    self._send_json(
                        HTTPStatus.UNAUTHORIZED,
                        {
                            "ok": False,
                            "error": {
                                "code": "UNAUTHORIZED",
                                "message": "Missing or invalid session token.",
                            },
                        },
                    )
                    return
                self._dispatch_api(method, path, query)
                return

            self._send_json(
                404,
                {"ok": False, "error": {"code": "NOT_FOUND", "message": f"Unknown path: {path}"}},
            )
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return
        except BaseException as exc:
            self._handle_exception(exc)

    def do_GET(self) -> None:  # noqa: N802
        self._dispatch("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._dispatch("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._dispatch("PUT")

    def do_PATCH(self) -> None:  # noqa: N802
        self._dispatch("PATCH")

    def do_DELETE(self) -> None:  # noqa: N802
        self._dispatch("DELETE")

    def _q_str(self, query: dict[str, list[str]], key: str, default: str = "") -> str:
        vals = query.get(key)
        return str(vals[0]) if vals else default

    def _q_bool(self, query: dict[str, list[str]], key: str, default: bool = False) -> bool:
        raw = self._q_str(query, key, "").strip().lower()
        if not raw:
            return default
        return raw in ("1", "true", "yes", "on")

    def _q_int(self, query: dict[str, list[str]], key: str, default: int) -> int:
        raw = self._q_str(query, key, "").strip()
        if not raw:
            return default
        try:
            return int(raw)
        except ValueError:
            return default

    def _dispatch_api(self, method: str, path: str, query: dict[str, list[str]]) -> None:
        host = self._host
        parts = [seg for seg in path.strip("/").split("/") if seg]
        # parts[0] == "api"

        # GET /api/overview
        if method == "GET" and path == "/api/overview":
            self._send_json(200, host.get_overview_data())
            return

        # POST /api/host/bootstrap
        if method == "POST" and path == "/api/host/bootstrap":
            body = self._read_json_body()
            route_hash = str(body.get("route_hash") or "").strip()
            self._send_json(
                200,
                {
                    "ok": True,
                    "launch_url": host.create_launch_url(route_hash=route_hash),
                },
            )
            return

        # GET /api/host/notifications
        if method == "GET" and path == "/api/host/notifications":
            raw_cursor = (
                self.headers.get("Last-Event-ID", "").strip()
                or self._q_str(query, "cursor", "0").strip()
            )
            try:
                cursor = max(0, int(raw_cursor))
            except ValueError:
                cursor = 0
            self._stream_notifications_sse(cursor=cursor)
            return

        # POST /api/capture/forward
        if method == "POST" and path == "/api/capture/forward":
            body = self._read_json_body()
            instruction = str(body.get("user_instruction") or "")
            if not instruction.strip():
                self._send_json(
                    400,
                    {
                        "ok": False,
                        "error": {
                            "code": "EMPTY_INSTRUCTION",
                            "message": "Instruction text cannot be empty.",
                        },
                        "preserved_input": body,
                    },
                )
                return
            async_mode = bool(body.get("async", False)) and not bool(body.get("sync", False))
            try:
                res = host.submit_forward_request(
                    user_instruction=instruction,
                    original_email=body.get("original_email"),
                    attachments=body.get("attachments") or (),
                    request_id=body.get("request_id"),
                    target_identity=str(body.get("target_identity") or host.config.virtual_identity.email),
                    conversation_id=body.get("conversation_id"),
                    async_exec=async_mode,
                )
            except JarvisError as exc:
                if getattr(exc, "preserved_input", None) is None:
                    exc.preserved_input = body  # type: ignore[attr-defined]
                raise
            self._send_json(202 if async_mode else 200, res)
            return

        # POST /api/capture/reply
        if method == "POST" and path == "/api/capture/reply":
            body = self._read_json_body()
            conv_id = str(body.get("conversation_id") or "").strip()
            instruction = str(body.get("user_instruction") or "")
            if not conv_id or not instruction.strip():
                self._send_json(
                    400,
                    {
                        "ok": False,
                        "error": {
                            "code": "INVALID_REPLY",
                            "message": "conversation_id and user_instruction are required.",
                        },
                        "preserved_input": body,
                    },
                )
                return
            async_mode = bool(body.get("async", False)) and not bool(body.get("sync", False))
            try:
                res = host.submit_reply_request(
                    conversation_id=conv_id,
                    user_instruction=instruction,
                    parent_message_id=body.get("parent_message_id"),
                    request_id=body.get("request_id"),
                    target_identity=body.get("target_identity"),
                    async_exec=async_mode,
                )
            except JarvisError as exc:
                if getattr(exc, "preserved_input", None) is None:
                    exc.preserved_input = body  # type: ignore[attr-defined]
                raise
            self._send_json(202 if async_mode else 200, res)
            return

        # POST /api/capture/mixed-check
        if method == "POST" and path == "/api/capture/mixed-check":
            body = self._read_json_body()
            recipients = body.get("recipients")
            if recipients is None:
                recipients = body.get("to") or []
            decision = host.capture_service.evaluate_mixed_recipients(
                recipients=list(recipients),
                subject=str(body.get("subject") or ""),
                body=str(body.get("body") or ""),
                cc=list(body.get("cc") or ()),
                bcc=list(body.get("bcc") or ()),
            )
            self._send_json(
                200,
                {
                    "ok": True,
                    "blocked": decision.blocked,
                    "virtual_recipients": decision.virtual_recipients,
                    "real_recipients": decision.real_recipients,
                    "sanitized_draft": decision.sanitized_draft,
                    "requires_explicit_confirmation": decision.requires_explicit_confirmation,
                    "message": decision.message,
                },
            )
            return

        # /api/requests/<id> | /api/requests/<id>/stream | /api/requests/<id>/cancel
        if len(parts) >= 3 and parts[1] == "requests":
            req_id = parts[2]
            if method == "GET" and len(parts) == 3:
                info = host.get_request_status(req_id)
                if info is None:
                    self._send_json(
                        404,
                        {"ok": False, "error": {"code": "REQUEST_NOT_FOUND", "message": f"Unknown request: {req_id}"}},
                    )
                    return
                self._send_json(200, info)
                return
            if method == "GET" and len(parts) == 4 and parts[3] == "stream":
                self._stream_request_sse(req_id)
                return
            if method == "POST" and len(parts) == 4 and parts[3] == "cancel":
                res = host.cancel_request(req_id)
                if not res.get("found"):
                    self._send_json(
                        404,
                        {"ok": False, "error": {"code": "REQUEST_NOT_FOUND", "message": f"Unknown request: {req_id}"}},
                    )
                    return
                self._send_json(200, res)
                return

        # /api/conversations & /api/conversations/<id>
        if len(parts) >= 2 and parts[1] == "conversations":
            if method == "GET" and len(parts) == 2:
                q = self._q_str(query, "q", "")
                limit = self._q_int(query, "limit", 100)
                convs = host.list_conversations(query=q, limit=limit)
                self._send_json(200, {"ok": True, "conversations": convs})
                return
            if method == "GET" and len(parts) == 3:
                detail = host.get_conversation_detail(parts[2])
                if detail is None:
                    self._send_json(
                        404,
                        {"ok": False, "error": {"code": "CONVERSATION_NOT_FOUND", "message": f"Unknown conversation: {parts[2]}"}},
                    )
                    return
                self._send_json(200, detail)
                return

        # /api/inbox & /api/inbox/<id>/read
        if len(parts) >= 2 and parts[1] == "inbox":
            if method == "GET" and len(parts) == 2:
                q = self._q_str(query, "q", "")
                unread_only = self._q_bool(query, "unread_only", False)
                limit = self._q_int(query, "limit", 100)
                if q.strip():
                    msgs = host.inbox.search_messages(q, limit=limit)
                else:
                    msgs = host.inbox.list_messages(unread_only=unread_only, limit=limit)
                self._send_json(
                    200,
                    {"ok": True, "messages": [m.to_dict() for m in msgs]},
                )
                return
            if method == "POST" and len(parts) == 4 and parts[3] == "read":
                body = self._read_json_body()
                read_flag = bool(body.get("read", True))
                updated = host.inbox.mark_read(parts[2], read=read_flag)
                if not updated:
                    self._send_json(
                        404,
                        {"ok": False, "error": {"code": "MESSAGE_NOT_FOUND", "message": f"Unknown inbox message: {parts[2]}"}},
                    )
                    return
                self._send_json(200, {"ok": True, "id": parts[2], "read": read_flag})
                return

        # /api/objectives
        if len(parts) >= 2 and parts[1] == "objectives":
            if method == "GET" and len(parts) == 2:
                state_param = self._q_str(query, "state", "").strip()
                states = [s.strip() for s in state_param.split(",") if s.strip()] if state_param else None
                limit = self._q_int(query, "limit", 100)
                objs = host.objective_store.list_objectives(states=states, limit=limit)
                self._send_json(200, {"ok": True, "objectives": [o.to_dict() for o in objs]})
                return
            if method == "POST" and len(parts) == 2:
                body = self._read_json_body()
                title = str(body.get("title") or "").strip()
                instruction = str(body.get("original_instruction") or title).strip()
                if not title:
                    raise ValueError("Objective title is required.")
                rec = host.objective_store.create_objective(
                    title=title,
                    original_instruction=instruction,
                    conversation_id=body.get("conversation_id"),
                    desired_outcome=str(body.get("desired_outcome") or ""),
                    success_criteria=str(body.get("success_criteria") or ""),
                    deadline_utc=body.get("deadline_utc"),
                    monitoring_spec=body.get("monitoring_spec"),
                    next_evaluation_utc=body.get("next_evaluation_utc"),
                )
                if bool(body.get("activate", True)):
                    rec = host.objective_store.transition(rec.id, "active", "Activated on creation")
                self._send_json(201, {"ok": True, "objective": rec.to_dict()})
                return
            if len(parts) == 4 and method == "POST":
                obj_id, action = parts[2], parts[3]
                body = self._read_json_body()
                if action == "pause":
                    rec = host.objective_store.pause(obj_id, reason=str(body.get("reason") or "Paused by user"))
                    self._send_json(200, {"ok": True, "objective": rec.to_dict()})
                    return
                if action == "resume":
                    rec = host.objective_store.resume(
                        obj_id, target_state=str(body.get("target_state") or "active")
                    )
                    self._send_json(200, {"ok": True, "objective": rec.to_dict()})
                    return
                if action == "cancel":
                    rec = host.objective_store.cancel(obj_id, reason=str(body.get("reason") or "Cancelled by user"))
                    self._send_json(200, {"ok": True, "objective": rec.to_dict()})
                    return
                if action == "evaluate":
                    res = host.evaluate_objective_now(obj_id)
                    self._send_json(200, res)
                    return
            if len(parts) == 3 and method == "PATCH":
                obj_id = parts[2]
                body = self._read_json_body()
                rec = host.objective_store.update_plan_and_monitoring(
                    obj_id,
                    plan=body.get("plan"),
                    monitoring_spec=body.get("monitoring_spec"),
                    deadline_utc=body.get("deadline_utc"),
                    next_evaluation_utc=body.get("next_evaluation_utc"),
                    expected_revision=body.get("expected_revision"),
                )
                self._send_json(200, {"ok": True, "objective": rec.to_dict()})
                return

        # /api/memory
        if len(parts) >= 2 and parts[1] == "memory":
            if method == "GET" and len(parts) == 2:
                q = self._q_str(query, "q", "").strip()
                category = self._q_str(query, "category", "").strip() or None
                include_invalid = self._q_bool(query, "include_invalid", False)
                pinned_only = self._q_bool(query, "pinned_only", False)
                limit = self._q_int(query, "limit", 50)
                if q:
                    hits = host.retriever.search(
                        query=q,
                        categories=[category] if category else None,
                        include_invalid=include_invalid,
                        limit=limit,
                    )
                    items = []
                    for hit in hits:
                        item = hit.memory.to_dict()
                        item["score"] = round(hit.score, 4)
                        item["match_reasons"] = list(hit.match_reasons)
                        item["matched_entities"] = list(hit.matched_entities)
                        items.append(item)
                else:
                    recs = host.memory_store.list_memories(
                        category=category,
                        include_invalid=include_invalid,
                        pinned_only=pinned_only,
                        limit=limit,
                    )
                    items = [r.to_dict() for r in recs]
                self._send_json(200, {"ok": True, "items": items})
                return
            if method == "POST" and len(parts) == 2:
                body = self._read_json_body()
                title = str(body.get("title") or "").strip()
                content = str(body.get("content") or "").strip()
                if not title or not content:
                    raise ValueError("Memory title and content are required.")
                rec = host.memory_store.add_memory(
                    category=str(body.get("category") or "episodic"),
                    title=title,
                    content=content,
                    provenance=str(body.get("provenance") or "explicit_fact"),
                    confidence=float(body.get("confidence", 0.9)),
                    source_ref=body.get("source_ref"),
                    metadata=body.get("metadata"),
                    pinned=bool(body.get("pinned", False)),
                )
                self._send_json(201, {"ok": True, "memory": rec.to_dict()})
                return
            if len(parts) == 3 and method == "PATCH":
                mem_id = parts[2]
                body = self._read_json_body()
                rec = host.memory_store.get_memory(mem_id)
                if rec is None:
                    self._send_json(
                        404,
                        {"ok": False, "error": {"code": "MEMORY_NOT_FOUND", "message": f"Memory not found: {mem_id}"}},
                    )
                    return
                if any(k in body for k in ("title", "content", "provenance", "confidence", "metadata")):
                    rec = host.memory_store.update_memory(
                        mem_id,
                        title=body.get("title"),
                        content=body.get("content"),
                        provenance=body.get("provenance"),
                        confidence=body.get("confidence"),
                        metadata=body.get("metadata"),
                        expected_revision=body.get("expected_revision"),
                    )
                if "pinned" in body:
                    rec = host.memory_store.pin_memory(mem_id, pinned=bool(body["pinned"]))
                if body.get("invalidate") or body.get("valid") is False:
                    rec = host.memory_store.invalidate_memory(
                        mem_id,
                        reason=str(body.get("reason") or "Invalidated by user"),
                        superseded_by=body.get("superseded_by"),
                    )
                self._send_json(200, {"ok": True, "memory": rec.to_dict()})
                return
            if len(parts) == 3 and method == "DELETE":
                mem_id = parts[2]
                deleted = host.memory_store.delete_memory(mem_id)
                if not deleted:
                    self._send_json(
                        404,
                        {"ok": False, "error": {"code": "MEMORY_NOT_FOUND", "message": f"Memory not found: {mem_id}"}},
                    )
                    return
                self._send_json(200, {"ok": True, "deleted": True, "id": mem_id})
                return

        # /api/agents & /api/agents/config
        if len(parts) >= 2 and parts[1] == "agents":
            if method == "GET" and len(parts) == 2:
                self._send_json(200, host.get_agents_info())
                return
            if method == "POST" and len(parts) == 3 and parts[2] == "config":
                body = self._read_json_body()
                self._send_json(200, host.update_agents_config(body))
                return

        # /api/approvals
        if len(parts) >= 2 and parts[1] == "approvals":
            if method == "GET" and len(parts) == 2:
                status_filter = self._q_str(query, "status", "").strip() or None
                all_items = host.approvals.list_approvals(status=status_filter)
                pending_count = len(host.approvals.list_approvals(status="pending"))
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "approvals": [a.to_dict() for a in all_items],
                        "pending_count": pending_count,
                    },
                )
                return
            if method == "POST" and len(parts) == 4:
                apr_id, action = parts[2], parts[3]
                body = self._read_json_body()
                if action == "approve":
                    rec = host.approvals.approve(
                        apr_id,
                        reviewer=str(body.get("reviewer") or "user"),
                        reason=str(body.get("reason") or ""),
                    )
                    self._send_json(200, {"ok": True, "approval": rec.to_dict()})
                    return
                if action == "reject":
                    rec = host.approvals.reject(
                        apr_id,
                        reviewer=str(body.get("reviewer") or "user"),
                        reason=str(body.get("reason") or ""),
                    )
                    self._send_json(200, {"ok": True, "approval": rec.to_dict()})
                    return
                if action == "edit":
                    new_payload = body.get("payload")
                    if new_payload is None:
                        new_payload = body.get("new_payload")
                    if not isinstance(new_payload, dict):
                        raise ValueError("Edit approval requires a 'payload' JSON object.")
                    rec = host.approvals.edit_and_void(
                        apr_id,
                        new_payload=new_payload,
                        new_target_id=body.get("target_id"),
                        ttl_minutes=int(
                            body.get("ttl_minutes") or host.config.security.approval_ttl_minutes
                        ),
                    )
                    self._send_json(
                        200,
                        {"ok": True, "voided_id": apr_id, "approval": rec.to_dict()},
                    )
                    return

        # GET /api/activity
        if method == "GET" and path == "/api/activity":
            limit = self._q_int(query, "limit", 100)
            component = self._q_str(query, "component", "").strip() or None
            status_f = self._q_str(query, "status", "").strip() or None
            self._send_json(
                200,
                host.get_activity_data(limit=limit, component=component, status=status_f),
            )
            return

        # /api/settings
        if len(parts) >= 2 and parts[1] == "settings":
            if method == "GET" and len(parts) == 2:
                self._send_json(200, host.get_sanitized_settings())
                return
            if method == "PUT" and len(parts) == 2:
                body = self._read_json_body()
                self._send_json(200, host.update_settings(body))
                return
            if method == "POST" and len(parts) == 3:
                action = parts[2]
                body = self._read_json_body()
                if action == "test-ai":
                    res = host.test_ai_connection(
                        probe_capabilities=bool(body.get("probe_capabilities", False))
                    )
                    self._send_json(200, res)
                    return
                if action == "test-hermes":
                    res = host.test_hermes_connection(
                        start_worker=bool(body.get("start", False))
                    )
                    self._send_json(200, res)
                    return
                if action == "test-outlook":
                    res = host.test_outlook_connection()
                    self._send_json(200, res)
                    return
                if action == "complete-wizard":
                    res = host.complete_first_run_wizard(body)
                    self._send_json(200, res)
                    return

        # /api/automation/pause & /api/automation/resume
        if method == "POST" and path == "/api/automation/pause":
            host.pause_automation()
            self._send_json(
                200,
                {
                    "ok": True,
                    "automation_paused": host.is_automation_paused(),
                    "scheduler": host.scheduler.health_status(),
                },
            )
            return
        if method == "POST" and path == "/api/automation/resume":
            host.resume_automation()
            self._send_json(
                200,
                {
                    "ok": True,
                    "automation_paused": host.is_automation_paused(),
                    "scheduler": host.scheduler.health_status(),
                },
            )
            return

        # /api/briefings/daily & /api/briefings/weekly
        if method == "POST" and path == "/api/briefings/daily":
            body = self._read_json_body()
            briefing = host.briefing_generator.generate_daily_briefing(
                deliver_to_inbox=bool(body.get("deliver_to_inbox", True)),
                language=str(body.get("language") or host.config.ui.language or "en"),
            )
            self._send_json(200, {"ok": True, "briefing": briefing})
            return
        if method == "POST" and path == "/api/briefings/weekly":
            body = self._read_json_body()
            briefing = host.briefing_generator.generate_weekly_briefing(
                deliver_to_inbox=bool(body.get("deliver_to_inbox", True)),
                language=str(body.get("language") or host.config.ui.language or "en"),
            )
            self._send_json(200, {"ok": True, "briefing": briefing})
            return

        # POST /api/followups/check
        if method == "POST" and path == "/api/followups/check":
            body = self._read_json_body()
            convs = body.get("conversations")
            threshold = body.get("threshold_business_hours")
            threshold_val: float | None = None
            if threshold is not None:
                if isinstance(threshold, bool):
                    raise ValueError("threshold_business_hours must be a positive number.")
                try:
                    threshold_val = float(threshold)
                except (TypeError, ValueError) as exc:
                    raise ValueError("threshold_business_hours must be a positive number.") from exc
                if threshold_val <= 0:
                    raise ValueError("threshold_business_hours must be greater than 0.")
            nudges = host.run_unanswered_followup_nudges(
                conversations=convs if isinstance(convs, list) else None,
                threshold_business_hours=threshold_val,
            )
            self._send_json(200, {"ok": True, "count": len(nudges), "nudges": nudges})
            return

        # POST /api/knowledge/ask
        if method == "POST" and path == "/api/knowledge/ask":
            body = self._read_json_body()
            question = str(body.get("question") or "").strip()
            limit = int(body.get("limit") or 8)
            ans = host.knowledge_qa.answer(question, limit=limit).to_dict()
            self._send_json(200, {"ok": True, **ans})
            return

        # /api/diagnostics/*
        if len(parts) >= 3 and parts[1] == "diagnostics":
            action = parts[2]
            if method == "GET" and action == "run":
                probe = self._q_bool(query, "probe_ai", False)
                report = host.diagnostic_center.run_all(probe_ai_network=probe).to_dict()
                self._send_json(200, report)
                return
            if method == "GET" and action == "preview":
                probe = self._q_bool(query, "probe_ai", False)
                bundle = host.diagnostic_exporter.preview_bundle(probe_ai_network=probe)
                self._send_json(
                    200,
                    {"ok": True, "filenames": sorted(bundle.keys()), "files": bundle},
                )
                return
            if method == "POST" and action == "export":
                body = self._read_json_body()
                probe = bool(body.get("probe_ai_network", False))
                download = bool(body.get("download", False)) or self._q_bool(query, "download", False)
                zip_path = host.export_diagnostics_bundle(probe_ai_network=probe)
                if download:
                    data = zip_path.read_bytes()
                    self._send_bytes(
                        200,
                        data,
                        "application/zip",
                        extra_headers=[
                            ("Content-Disposition", f'attachment; filename="{zip_path.name}"')
                        ],
                    )
                    return
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "zip_path": str(zip_path),
                        "filename": zip_path.name,
                        "size_bytes": zip_path.stat().st_size,
                        "download_url": f"/api/diagnostics/download/{zip_path.name}",
                    },
                )
                return
            if method == "GET" and action == "download" and len(parts) == 4:
                raw_name = Path(parts[3]).name
                if raw_name != parts[3] or not raw_name.endswith(".zip"):
                    raise ValueError("Invalid diagnostic archive filename.")
                diag_dir = (host.data_dir / "diagnostics").resolve()
                target = (diag_dir / raw_name).resolve()
                if target.parent != diag_dir or not target.is_file():
                    self._send_json(
                        404,
                        {"ok": False, "error": {"code": "NOT_FOUND", "message": "Archive not found."}},
                    )
                    return
                self._send_bytes(
                    200,
                    target.read_bytes(),
                    "application/zip",
                    extra_headers=[
                        ("Content-Disposition", f'attachment; filename="{target.name}"')
                    ],
                )
                return

        # /api/backup & /api/restore
        if method == "POST" and path == "/api/backup":
            body = self._read_json_body()
            label = str(body.get("label") or "manual")
            bkp_path = host.create_database_backup(label=label)
            self._send_json(
                200,
                {
                    "ok": True,
                    "backup_path": str(bkp_path),
                    "filename": bkp_path.name,
                },
            )
            return
        if method == "POST" and path == "/api/restore":
            body = self._read_json_body()
            backup_file = str(body.get("backup_file") or "").strip()
            if not backup_file:
                raise ValueError("backup_file is required.")
            host.restore_database_backup(backup_file)
            self._send_json(200, {"ok": True, "restored_from": backup_file})
            return

        self._send_json(
            404,
            {"ok": False, "error": {"code": "NOT_FOUND", "message": f"Unknown API endpoint: {method} {path}"}},
        )

    def _stream_request_sse(self, request_id: str) -> None:
        task = self._host.get_request_task(request_id)
        if task is None:
            info = self._host.get_request_status(request_id)
            if info is None:
                self._send_json(
                    404,
                    {"ok": False, "error": {"code": "REQUEST_NOT_FOUND", "message": f"Unknown request: {request_id}"}},
                )
                return
            self.send_response(200)
            self._write_security_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Connection", "close")
            self.end_headers()
            frame = f"id: 1\nevent: done\ndata: {json.dumps(info, ensure_ascii=False)}\n\n"
            self.wfile.write(frame.encode("utf-8"))
            self.wfile.flush()
            return

        self.send_response(200)
        self._write_security_headers()
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Connection", "close")
        self.end_headers()

        cursor = 0
        last_ping = time.monotonic()
        shutdown_ev = self._srv.shutdown_event

        while not shutdown_ev.is_set():
            with task.condition:
                while cursor >= len(task.events) and not task.done and not shutdown_ev.is_set():
                    task.condition.wait(timeout=0.2)
                    if cursor >= len(task.events) and not task.done and (time.monotonic() - last_ping) >= 5.0:
                        break
                batch = list(task.events[cursor:])
                is_done = task.done

            if batch:
                for ev in batch:
                    frame = (
                        f"id: {ev['seq']}\n"
                        f"event: {ev['event']}\n"
                        f"data: {json.dumps(ev['data'], ensure_ascii=False, default=str)}\n\n"
                    )
                    self.wfile.write(frame.encode("utf-8"))
                    cursor += 1
                self.wfile.flush()
                last_ping = time.monotonic()
            elif not is_done and (time.monotonic() - last_ping) >= 5.0:
                self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
                last_ping = time.monotonic()

            if is_done and cursor >= len(task.events):
                break

    def _stream_notifications_sse(self, cursor: int = 0) -> None:
        self.send_response(200)
        self._write_security_headers()
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.flush()

        for event in self._host.iter_host_notifications(
            cursor=cursor,
            stop_event=self._srv.shutdown_event,
            timeout=5.0,
        ):
            if event is None:
                self.wfile.write(b": keepalive\n\n")
            else:
                frame = (
                    f"id: {event['seq']}\n"
                    f"event: notification\n"
                    f"data: {json.dumps(event['data'], ensure_ascii=False, default=str)}\n\n"
                )
                self.wfile.write(frame.encode("utf-8"))
            self.wfile.flush()


class DashboardHttpServer:
    """Strict 127.0.0.1 localhost REST + SSE HTTP server for the Jarvis Desktop UI."""

    def __init__(
        self,
        jarvis_host: JarvisHost,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        session_token: str,
    ) -> None:
        clean_host = (host or "").strip().lower()
        if clean_host == "localhost":
            clean_host = "127.0.0.1"
        if clean_host != "127.0.0.1":
            raise ValueError(
                f"DashboardHttpServer must bind strictly to 127.0.0.1, refused {host!r}."
            )
        self.host = "127.0.0.1"
        self._requested_port = int(port)
        self.port = int(port)
        self.jarvis_host = jarvis_host
        self.session_token = session_token

        self._lock = threading.RLock()
        self._shutdown_event = threading.Event()
        self._httpd: _TrackedThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._bootstrap_codes: dict[str, float] = {}

    def issue_bootstrap_code(self, ttl_seconds: float = 60.0) -> str:
        """Issue a short-lived single-use bootstrap code for browser app launch URLs."""
        now = time.monotonic()
        code = secrets.token_urlsafe(24)
        with self._lock:
            expired = [k for k, exp in self._bootstrap_codes.items() if exp <= now]
            for k in expired:
                self._bootstrap_codes.pop(k, None)
            self._bootstrap_codes[code] = now + max(1.0, float(ttl_seconds))
        return code

    def consume_bootstrap_code(self, code: str) -> bool:
        """Consume a single-use bootstrap code, returning True once if valid and unexpired."""
        clean = (code or "").strip()
        if not clean:
            return False
        now = time.monotonic()
        with self._lock:
            expired = [k for k, exp in self._bootstrap_codes.items() if exp <= now]
            for k in expired:
                self._bootstrap_codes.pop(k, None)
            exp = self._bootstrap_codes.pop(clean, None)
        return exp is not None and now <= exp

    def launch_url(self, route_hash: str = "") -> str:
        """Build a browser launch URL carrying a single-use bootstrap code (not the session token)."""
        code = self.issue_bootstrap_code()
        clean_hash = (route_hash or "").strip().lstrip("#")
        base = f"http://{self.host}:{self.port}/?code={code}"
        return f"{base}#{clean_hash}" if clean_hash else base

    def start(self) -> None:
        with self._lock:
            if self._httpd is not None:
                return
            self._shutdown_event.clear()
            httpd = _TrackedThreadingHTTPServer(
                (self.host, self._requested_port),
                _DashboardRequestHandler,
                owner=self,
                jarvis_host=self.jarvis_host,
                session_token=self.session_token,
                shutdown_event=self._shutdown_event,
            )
            self._httpd = httpd
            self.port = int(httpd.server_address[1])
            thread = threading.Thread(
                target=httpd.serve_forever,
                kwargs={"poll_interval": 0.1},
                name="jarvis-http-server",
                daemon=True,
            )
            self._thread = thread
            thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        with self._lock:
            self._shutdown_event.set()
            httpd = self._httpd
            thread = self._thread
            self._httpd = None
            self._thread = None

        self.jarvis_host.notify_all_request_waiters()

        if httpd is not None:
            try:
                httpd.shutdown()
            except Exception:
                pass
            httpd.join_active_requests(timeout=min(2.5, float(timeout)))
            try:
                httpd.server_close()
            except Exception:
                pass

        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=max(0.2, float(timeout)))

    def is_running(self) -> bool:
        with self._lock:
            return bool(self._httpd is not None and self._thread is not None and self._thread.is_alive())

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    @property
    def dashboard_url(self) -> str:
        return f"http://{self.host}:{self.port}/?token={self.session_token}"
