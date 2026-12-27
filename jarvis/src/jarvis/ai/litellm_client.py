from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
import hashlib
import json
import threading
import time
from typing import Any

import requests

from jarvis.ai.contracts import REQUEST_CANCELLED
from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import (
    AI_AUTHENTICATION_FAILED,
    AI_MODEL_UNAVAILABLE,
    AI_RESPONSE_INVALID,
    JarvisError,
)
from jarvis.security.redaction import Redactor

_JSON_FALLBACK_INSTRUCTION = (
    "Native tool calling is unavailable on this model. Respond with a single valid JSON object only."
)


@dataclass
class ProviderCapabilities:
    chat_completions: bool
    native_tool_calling: bool
    structured_outputs: bool
    json_mode: bool
    embeddings: bool
    streaming: bool
    models: list[str]


class _InFlightSlot:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: dict[str, Any] | None = None
        self.error: BaseException | None = None


def _normalize_usage(raw_usage: Any) -> dict[str, int]:
    if not isinstance(raw_usage, dict):
        return {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}
    in_tok = int(raw_usage.get("prompt_tokens") or raw_usage.get("input_tokens") or 0)
    out_tok = int(raw_usage.get("completion_tokens") or raw_usage.get("output_tokens") or 0)
    tot_tok = int(raw_usage.get("total_tokens") or (in_tok + out_tok))
    return {"input_tokens": in_tok, "output_tokens": out_tok, "total_tokens": tot_tok}


def _dedup_key(payload: dict[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _body_mentions_tools_unsupported(status_code: int, body_text: str) -> bool:
    if status_code not in (400, 422):
        return False
    lower = body_text.lower()
    return "tool" in lower or "function" in lower


def _body_mentions_response_format_unsupported(status_code: int, body_text: str) -> bool:
    if status_code not in (400, 422):
        return False
    lower = body_text.lower()
    return "response_format" in lower or "json_object" in lower or "json_schema" in lower


def _append_system_note(messages: list[dict[str, Any]], note: str) -> list[dict[str, Any]]:
    copied = [dict(m) for m in messages]
    if copied and copied[0].get("role") == "system":
        copied[0]["content"] = f"{copied[0].get('content', '')}\n\n{note}".strip()
        return copied
    return [{"role": "system", "content": note}, *copied]


class LiteLLMClient:
    """OpenAI-compatible LiteLLM HTTP client with TLS defaults, capability detection, and streaming."""

    def __init__(
        self,
        config: AppConfig,
        secret_store: SecretStore,
        *,
        session: requests.Session | None = None,
    ) -> None:
        self.config = config
        self.secret_store = secret_store
        self._owns_session = session is None
        self._external_session = session
        self._thread_local = threading.local()
        self._sessions_lock = threading.Lock()
        self._sessions: list[requests.Session] = []
        self._closed = False
        self._semaphore = threading.Semaphore(max(1, int(config.litellm.max_concurrency)))
        self._inflight_lock = threading.Lock()
        self._inflight: dict[str, _InFlightSlot] = {}
        self._redactor = Redactor()

    def _get_session(self) -> requests.Session:
        if not self._owns_session and self._external_session is not None:
            return self._external_session
        with self._sessions_lock:
            if self._closed:
                raise JarvisError(
                    component="ai.litellm",
                    code=AI_MODEL_UNAVAILABLE,
                    technical_message="LiteLLMClient has already been closed.",
                    user_message="The AI client is closed.",
                )
            sess = getattr(self._thread_local, "session", None)
            if sess is None:
                sess = requests.Session()
                self._sessions.append(sess)
                self._thread_local.session = sess
            return sess

    def _base_url(self) -> str:
        return self.config.litellm.base_url.rstrip("/")

    def _verify_tls(self) -> bool | str:
        if not self.config.litellm.verify_tls:
            return False
        ca_bundle = (self.config.litellm.ca_bundle_path or "").strip()
        return ca_bundle if ca_bundle else True

    def _get_api_key(self) -> str:
        return (self.secret_store.get_secret("litellm_api_key") or "").strip()

    def _headers(self, api_key: str) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        return headers

    def _redact(self, text: str, api_key: str) -> str:
        secrets = (api_key,) if api_key else ()
        return self._redactor.redact_text(text, known_secrets=secrets)

    def _raise_for_status(
        self, resp: requests.Response, api_key: str, *, model: str = ""
    ) -> None:
        status = resp.status_code
        if 200 <= status < 300:
            return
        safe_body = self._redact((resp.text or "")[:500], api_key)
        if status in (401, 403):
            raise JarvisError(
                component="ai.litellm",
                code=AI_AUTHENTICATION_FAILED,
                technical_message=f"LiteLLM returned HTTP {status}: {safe_body}",
                user_message="Authentication to the configured AI gateway failed.",
                likely_causes=["Missing, expired, or invalid LiteLLM API key."],
                suggested_actions=["Update the LiteLLM API key in Settings and retry."],
            )
        if status == 404:
            raise JarvisError(
                component="ai.litellm",
                code=AI_MODEL_UNAVAILABLE,
                technical_message=f"Model '{model}' unavailable (HTTP 404): {safe_body}",
                user_message=f"The configured AI model '{model}' is unavailable.",
                likely_causes=["The model name is not registered on the LiteLLM proxy."],
                suggested_actions=["Refresh discovered models and pick an available model."],
            )
        raise JarvisError(
            component="ai.litellm",
            code="AI_PROVIDER_ERROR",
            technical_message=f"LiteLLM returned HTTP {status}: {safe_body}",
            user_message="The AI gateway returned an error.",
            likely_causes=["Temporary gateway overload or incompatible request option."],
            suggested_actions=["Retry the request or inspect gateway health."],
        )

    def select_model(self, tier: str = "auto", complexity: str = "simple") -> str:
        cfg = self.config.litellm
        normalized_tier = (tier or "auto").strip().lower()
        if normalized_tier == "fast":
            return cfg.fast_model or cfg.default_model
        if normalized_tier == "reasoning":
            return cfg.reasoning_model or cfg.default_model
        if normalized_tier == "default":
            return cfg.default_model
        comp = (complexity or "simple").strip().lower()
        if comp in ("complex", "high", "reasoning"):
            return cfg.reasoning_model or cfg.default_model
        if comp in ("simple", "fast", "low"):
            return cfg.fast_model or cfg.default_model
        return cfg.default_model

    def discover_models(self, *, timeout: float | None = None) -> list[str]:
        api_key = self._get_api_key()
        url = f"{self._base_url()}/models"
        eff_timeout = float(timeout if timeout is not None else self.config.litellm.timeout_seconds)
        with self._semaphore:
            try:
                with self._get_session().get(
                    url,
                    headers=self._headers(api_key),
                    timeout=eff_timeout,
                    verify=self._verify_tls(),
                ) as resp:
                    self._raise_for_status(resp, api_key)
                    try:
                        data = resp.json()
                    except (ValueError, json.JSONDecodeError) as exc:
                        safe_msg = self._redact(str(exc), api_key)
                        raise JarvisError(
                            component="ai.litellm",
                            code=AI_RESPONSE_INVALID,
                            technical_message=f"Model discovery returned invalid JSON: {safe_msg}",
                            user_message="The AI gateway returned an invalid model list.",
                        ) from exc
            except JarvisError:
                raise
            except requests.RequestException as exc:
                safe_msg = self._redact(str(exc), api_key)
                raise JarvisError(
                    component="ai.litellm",
                    code="AI_PROVIDER_UNAVAILABLE",
                    technical_message=f"Model discovery failed: {safe_msg}",
                    user_message="Could not reach the configured AI gateway.",
                    likely_causes=["LiteLLM server is stopped or unreachable."],
                    suggested_actions=["Verify base_url and network connectivity."],
                ) from exc

        items = data.get("data") if isinstance(data, dict) else None
        if items is None and isinstance(data, dict):
            items = data.get("models")
        models: list[str] = []
        if isinstance(items, list):
            for entry in items:
                if isinstance(entry, dict) and entry.get("id"):
                    models.append(str(entry["id"]))
                elif isinstance(entry, str) and entry.strip():
                    models.append(entry.strip())
        return models

    def _post_with_retries(
        self,
        url: str,
        payload: dict[str, Any],
        api_key: str,
        *,
        timeout: float,
        stream: bool = False,
        cancel_event: threading.Event | None = None,
    ) -> requests.Response:
        max_retries = max(0, int(self.config.litellm.max_retries))
        last_exc: Exception | None = None
        for attempt in range(max_retries + 1):
            if cancel_event is not None and cancel_event.is_set():
                raise JarvisError(
                    component="ai.litellm",
                    code=REQUEST_CANCELLED,
                    technical_message="LiteLLM request cancelled before dispatch.",
                    user_message="The AI request was cancelled.",
                )
            try:
                resp = self._get_session().post(
                    url,
                    headers=self._headers(api_key),
                    json=payload,
                    timeout=timeout,
                    verify=self._verify_tls(),
                    stream=stream,
                )
            except (requests.Timeout, requests.ConnectionError) as exc:
                last_exc = exc
                if attempt < max_retries:
                    delay = min(4.0, 0.2 * (2**attempt))
                    if cancel_event is not None and cancel_event.wait(delay):
                        raise JarvisError(
                            component="ai.litellm",
                            code=REQUEST_CANCELLED,
                            technical_message="LiteLLM request cancelled during retry backoff.",
                            user_message="The AI request was cancelled.",
                        ) from exc
                    if cancel_event is None:
                        time.sleep(delay)
                    continue
                safe_msg = self._redact(str(exc), api_key)
                raise JarvisError(
                    component="ai.litellm",
                    code="AI_PROVIDER_UNAVAILABLE",
                    technical_message=f"LiteLLM request failed after retries: {safe_msg}",
                    user_message="The AI gateway did not respond in time.",
                ) from exc

            if resp.status_code == 429 or 500 <= resp.status_code <= 599:
                if attempt < max_retries:
                    resp.close()
                    delay = min(4.0, 0.2 * (2**attempt))
                    if cancel_event is not None and cancel_event.wait(delay):
                        raise JarvisError(
                            component="ai.litellm",
                            code=REQUEST_CANCELLED,
                            technical_message="LiteLLM request cancelled during retry backoff.",
                            user_message="The AI request was cancelled.",
                        )
                    if cancel_event is None:
                        time.sleep(delay)
                    continue
            return resp

        safe_msg = self._redact(str(last_exc), api_key)
        raise JarvisError(
            component="ai.litellm",
            code="AI_PROVIDER_UNAVAILABLE",
            technical_message=f"LiteLLM request failed: {safe_msg}",
            user_message="The AI gateway is unavailable.",
        )

    def _consume_sse(
        self,
        resp: requests.Response,
        *,
        model: str,
        stream_callback: Callable[[str], None] | None,
        cancel_event: threading.Event | None,
        fallback_used: str | None,
    ) -> dict[str, Any]:
        chunks: list[str] = []
        usage = {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}
        finish_reason = ""
        resolved_model = model
        resp.encoding = "utf-8"
        # chunk_size=1 avoids requests' 512-byte buffering so short SSE deltas stream incrementally.
        for raw_line in resp.iter_lines(chunk_size=1, decode_unicode=False):
            if cancel_event is not None and cancel_event.is_set():
                raise JarvisError(
                    component="ai.litellm",
                    code=REQUEST_CANCELLED,
                    technical_message="LiteLLM stream cancelled by caller.",
                    user_message="The AI request was cancelled.",
                )
            if not raw_line:
                continue
            if isinstance(raw_line, bytes):
                line = raw_line.decode("utf-8", errors="replace").strip()
            else:
                line = str(raw_line).strip()
            if not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if data_str == "[DONE]":
                break
            event = json.loads(data_str)
            if not isinstance(event, dict):
                continue
            if event.get("model"):
                resolved_model = str(event["model"])
            if event.get("usage"):
                usage = _normalize_usage(event["usage"])
            choices = event.get("choices") or []
            if choices and isinstance(choices[0], dict):
                choice = choices[0]
                if choice.get("finish_reason"):
                    finish_reason = str(choice["finish_reason"])
                delta = choice.get("delta")
                # Emit ONLY display-safe text content; never tool_calls or reasoning_content.
                if isinstance(delta, dict):
                    content_piece = delta.get("content")
                    if isinstance(content_piece, str) and content_piece:
                        chunks.append(content_piece)
                        if stream_callback is not None:
                            stream_callback(content_piece)
        return {
            "content": "".join(chunks),
            "model": resolved_model,
            "usage": usage,
            "tool_calls": [],
            "finish_reason": finish_reason,
            "fallback_used": fallback_used,
            "streamed": True,
            "raw": {},
        }

    def chat_completion(
        self,
        messages: list[dict[str, Any]],
        model: str | None = None,
        tools: list[dict[str, Any]] | None = None,
        json_mode: bool = False,
        stream: bool = False,
        stream_callback: Callable[[str], None] | None = None,
        timeout: float | None = None,
        cancel_event: threading.Event | None = None,
        max_tokens: int | None = None,
    ) -> dict[str, Any]:
        selected_model = model or self.config.litellm.default_model
        eff_timeout = float(timeout if timeout is not None else self.config.litellm.timeout_seconds)
        payload: dict[str, Any] = {
            "model": selected_model,
            "messages": [dict(m) for m in messages],
            "temperature": self.config.litellm.temperature,
            "stream": bool(stream),
        }
        if max_tokens is not None:
            payload["max_tokens"] = int(max_tokens)
        if tools:
            payload["tools"] = list(tools)
        if json_mode:
            payload["response_format"] = {"type": "json_object"}

        use_dedup = not stream and stream_callback is None and cancel_event is None
        slot: _InFlightSlot | None = None
        is_owner = False
        key = _dedup_key(payload) if use_dedup else ""

        if use_dedup:
            with self._inflight_lock:
                existing = self._inflight.get(key)
                if existing is not None:
                    slot = existing
                else:
                    slot = _InFlightSlot()
                    self._inflight[key] = slot
                    is_owner = True
            if not is_owner:
                slot.event.wait(timeout=eff_timeout + 5.0)
                if slot.error is not None:
                    raise slot.error
                if slot.result is not None:
                    return dict(slot.result)

        try:
            result = self._execute_chat_completion(
                payload=payload,
                selected_model=selected_model,
                tools=tools,
                stream=bool(stream),
                stream_callback=stream_callback,
                timeout=eff_timeout,
                cancel_event=cancel_event,
            )
            if use_dedup and slot is not None:
                slot.result = dict(result)
            return result
        except BaseException as exc:
            if use_dedup and slot is not None:
                slot.error = exc
            raise
        finally:
            if use_dedup and is_owner and slot is not None:
                with self._inflight_lock:
                    self._inflight.pop(key, None)
                slot.event.set()

    def _execute_chat_completion(
        self,
        *,
        payload: dict[str, Any],
        selected_model: str,
        tools: list[dict[str, Any]] | None,
        stream: bool,
        stream_callback: Callable[[str], None] | None,
        timeout: float,
        cancel_event: threading.Event | None,
    ) -> dict[str, Any]:
        api_key = self._get_api_key()
        url = f"{self._base_url()}/chat/completions"
        fallback_used: str | None = None

        with self._semaphore:
            cur_payload = dict(payload)
            while True:
                with self._post_with_retries(
                    url,
                    cur_payload,
                    api_key,
                    timeout=timeout,
                    stream=stream,
                    cancel_event=cancel_event,
                ) as resp:
                    if (
                        tools
                        and "tools" in cur_payload
                        and fallback_used is None
                        and resp.status_code in (400, 422)
                        and _body_mentions_tools_unsupported(resp.status_code, resp.text or "")
                    ):
                        # Automatically fall back to validated structured JSON output.
                        cur_payload.pop("tools", None)
                        cur_payload["response_format"] = {"type": "json_object"}
                        cur_payload["messages"] = _append_system_note(
                            cur_payload["messages"], _JSON_FALLBACK_INSTRUCTION
                        )
                        fallback_used = "structured_json"
                        continue

                    if (
                        "response_format" in cur_payload
                        and resp.status_code in (400, 422)
                        and _body_mentions_response_format_unsupported(
                            resp.status_code, resp.text or ""
                        )
                    ):
                        cur_payload.pop("response_format", None)
                        cur_payload["messages"] = _append_system_note(
                            cur_payload["messages"], _JSON_FALLBACK_INSTRUCTION
                        )
                        if fallback_used is None:
                            fallback_used = "prompt_json"
                        continue

                    self._raise_for_status(resp, api_key, model=selected_model)

                    if stream:
                        try:
                            return self._consume_sse(
                                resp,
                                model=selected_model,
                                stream_callback=stream_callback,
                                cancel_event=cancel_event,
                                fallback_used=fallback_used,
                            )
                        except JarvisError:
                            raise
                        except requests.RequestException as exc:
                            safe_msg = self._redact(str(exc), api_key)
                            raise JarvisError(
                                component="ai.litellm",
                                code=AI_MODEL_UNAVAILABLE,
                                technical_message=f"LiteLLM stream failed: {safe_msg}",
                                user_message="The AI response stream was interrupted.",
                            ) from exc
                        except (ValueError, json.JSONDecodeError) as exc:
                            safe_msg = self._redact(str(exc), api_key)
                            raise JarvisError(
                                component="ai.litellm",
                                code=AI_RESPONSE_INVALID,
                                technical_message=f"LiteLLM stream returned invalid JSON: {safe_msg}",
                                user_message="The AI gateway returned an invalid stream response.",
                            ) from exc

                    try:
                        body = resp.json()
                    except (ValueError, json.JSONDecodeError) as exc:
                        safe_msg = self._redact(str(exc), api_key)
                        raise JarvisError(
                            component="ai.litellm",
                            code=AI_RESPONSE_INVALID,
                            technical_message=f"LiteLLM returned non-JSON response: {safe_msg}",
                            user_message="The AI gateway returned an invalid response.",
                        ) from exc
                    if not isinstance(body, dict):
                        raise JarvisError(
                            component="ai.litellm",
                            code=AI_RESPONSE_INVALID,
                            technical_message="LiteLLM JSON response body was not an object.",
                            user_message="The AI gateway returned an invalid response.",
                        )
                    choices = body.get("choices") or []
                    first = choices[0] if choices and isinstance(choices[0], dict) else {}
                    message = first.get("message") if isinstance(first.get("message"), dict) else {}
                    content = message.get("content")
                    if not isinstance(content, str):
                        content = ""
                    return {
                        "content": content,
                        "model": str(body.get("model") or selected_model),
                        "usage": _normalize_usage(body.get("usage")),
                        "tool_calls": list(message.get("tool_calls") or []),
                        "finish_reason": str(first.get("finish_reason") or ""),
                        "fallback_used": fallback_used,
                        "streamed": False,
                        "raw": body,
                    }

    def embed(self, text: str, *, timeout: float | None = None) -> list[float] | None:
        embed_model = (self.config.litellm.embedding_model or "").strip()
        if not embed_model:
            return None
        api_key = self._get_api_key()
        url = f"{self._base_url()}/embeddings"
        eff_timeout = float(timeout if timeout is not None else self.config.litellm.timeout_seconds)
        with self._semaphore:
            try:
                with self._get_session().post(
                    url,
                    headers=self._headers(api_key),
                    json={"model": embed_model, "input": text},
                    timeout=eff_timeout,
                    verify=self._verify_tls(),
                ) as resp:
                    if resp.status_code in (400, 404, 422, 501):
                        return None
                    self._raise_for_status(resp, api_key, model=embed_model)
                    try:
                        data = resp.json()
                    except (ValueError, json.JSONDecodeError) as exc:
                        safe_msg = self._redact(str(exc), api_key)
                        raise JarvisError(
                            component="ai.litellm",
                            code=AI_RESPONSE_INVALID,
                            technical_message=f"LiteLLM embeddings returned invalid JSON: {safe_msg}",
                            user_message="The AI gateway returned an invalid embeddings response.",
                        ) from exc
            except JarvisError:
                raise
            except requests.RequestException:
                return None

        items = data.get("data") if isinstance(data, dict) else None
        if isinstance(items, list) and items and isinstance(items[0], dict):
            vec = items[0].get("embedding")
            if isinstance(vec, list):
                return [float(v) for v in vec]
        return None

    def detect_capabilities(self, model: str | None = None) -> ProviderCapabilities:
        models = self.discover_models()
        target_model = model or self.config.litellm.default_model or (models[0] if models else "")
        api_key = self._get_api_key()
        url = f"{self._base_url()}/chat/completions"
        probe_timeout = min(10.0, float(self.config.litellm.timeout_seconds))

        def _probe_chat(extra: dict[str, Any], stream: bool = False) -> bool:
            payload: dict[str, Any] = {
                "model": target_model,
                "messages": [{"role": "user", "content": "ping"}],
                "max_tokens": 8,
                "stream": stream,
            }
            payload.update(extra)
            try:
                with self._get_session().post(
                    url,
                    headers=self._headers(api_key),
                    json=payload,
                    timeout=probe_timeout,
                    verify=self._verify_tls(),
                    stream=stream,
                ) as resp:
                    if resp.status_code in (401, 403):
                        self._raise_for_status(resp, api_key, model=target_model)
                    if not (200 <= resp.status_code < 300):
                        return False
                    if stream:
                        resp.encoding = "utf-8"
                        ctype = (resp.headers.get("Content-Type") or "").lower()
                        for raw_line in resp.iter_lines(decode_unicode=False):
                            if not raw_line:
                                continue
                            line = (
                                raw_line.decode("utf-8", errors="replace")
                                if isinstance(raw_line, bytes)
                                else str(raw_line)
                            )
                            if line.strip().startswith("data:"):
                                return True
                        return "text/event-stream" in ctype
                    return True
            except JarvisError:
                raise
            except requests.RequestException:
                return False

        chat_ok = _probe_chat({})
        tools_ok = _probe_chat(
            {
                "tools": [
                    {
                        "type": "function",
                        "function": {
                            "name": "jarvis_probe_noop",
                            "description": "Capability probe",
                            "parameters": {"type": "object", "properties": {}},
                        },
                    }
                ]
            }
        )
        json_mode_ok = _probe_chat({"response_format": {"type": "json_object"}})
        structured_ok = _probe_chat(
            {
                "response_format": {
                    "type": "json_schema",
                    "json_schema": {
                        "name": "probe",
                        "schema": {
                            "type": "object",
                            "properties": {"ok": {"type": "boolean"}},
                            "required": ["ok"],
                        },
                    },
                }
            }
        )
        streaming_ok = _probe_chat({}, stream=True)
        embeddings_ok = self.embed("ping", timeout=probe_timeout) is not None

        return ProviderCapabilities(
            chat_completions=chat_ok,
            native_tool_calling=tools_ok,
            structured_outputs=structured_ok,
            json_mode=json_mode_ok,
            embeddings=embeddings_ok,
            streaming=streaming_ok,
            models=models,
        )

    def health_check(self) -> dict[str, Any]:
        t0 = time.perf_counter()
        try:
            models = self.discover_models(
                timeout=min(5.0, float(self.config.litellm.timeout_seconds))
            )
            return {
                "component": "litellm",
                "state": "ready",
                "base_url": self._base_url(),
                "models_count": len(models),
                "models": models,
                "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
                "error_code": "",
            }
        except JarvisError as exc:
            state = "auth_failed" if exc.code == AI_AUTHENTICATION_FAILED else "unavailable"
            return {
                "component": "litellm",
                "state": state,
                "base_url": self._base_url(),
                "models_count": 0,
                "models": [],
                "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
                "error_code": exc.code,
            }

    def close(self) -> None:
        if self._owns_session:
            with self._sessions_lock:
                self._closed = True
                sessions = list(self._sessions)
                self._sessions.clear()
            for sess in sessions:
                sess.close()

    def __enter__(self) -> LiteLLMClient:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()
