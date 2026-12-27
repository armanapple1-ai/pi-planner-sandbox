# Corporate AI Provider Integration (LiteLLM OpenAI-Compatible)

Jarvis connects exclusively to your configured **internal corporate OpenAI-compatible LiteLLM gateway** (`src/jarvis/ai/litellm_client.py`). There is **zero automatic fallback to public cloud AI providers** (`security.allow_external_cloud_fallback = false`).

---

## 1. Supported Endpoints & Authentication

`LiteLLMClient` communicates with standard OpenAI-compatible HTTP routes under `config.litellm.base_url`:
- `GET /v1/models` — Health check & available model discovery
- `POST /v1/chat/completions` — Chat completions (both standard JSON and `stream: true` Server-Sent Events)
- `POST /v1/embeddings` — Optional vector embeddings (only used when `config.litellm.embedding_model` is non-empty)

Authentication:
- Sends `Authorization: Bearer <litellm_api_key>` when `litellm_api_key` is present in Windows DPAPI `SecretStore`.
- HTTP `401` / `403` maps immediately to structured `AI_AUTHENTICATION_FAILED` with the key scrubbed by `Redactor`.

---

## 2. TLS & Corporate Internal CA Bundle

- `litellm.verify_tls` defaults to **`true`** (never silently bypassed).
- For internal corporate HTTPS gateways signed by a private enterprise CA, set `litellm.ca_bundle_path` to the corporate root + intermediate PEM file (e.g., `C:\ProgramData\CorpPKI\corp-ca-bundle.pem`).
- `DiagnosticCenter` check `corporate_ca_tls` validates that the configured PEM path exists and is readable, and flags a warning if `verify_tls` is disabled.

---

## 3. Automatic Capability Detection (`detect_capabilities`)

Because corporate LiteLLM gateways frequently proxy heterogeneous local/private models (Qwen, Llama, DeepSeek, Mistral, GPT-4o, Gemini, etc.) with varying API support, `LiteLLMClient.detect_capabilities()` probes and records `ProviderCapabilities`:
- `chat_completions`
- `native_tool_calling`
- `structured_outputs` (`json_schema`)
- `json_mode` (`response_format: {"type": "json_object"}`)
- `embeddings`
- `streaming` (SSE)
- `models` (discovered model IDs)

These results are surfaced cleanly in Dashboard **Settings -> Test AI Connection** and Diagnostic Center checks `ai_tool_calling_support`, `ai_structured_output_support`, and `ai_embedding_availability`.

---

## 4. Non-Tool-Calling Model Fallback

Many corporate on-prem models reject OpenAI `tools` or `response_format` payloads with HTTP `400` or `422`.
- When `LiteLLMClient` detects a `400`/`422` mentioning `tool`/`function` or `response_format`/`json_object`/`json_schema`, it automatically retries with a strict JSON-only system prompt (`_JSON_FALLBACK_INSTRUCTION`) and strips unsupported request fields.
- `parse_and_validate_coordinator_output(...)` (`src/jarvis/ai/contracts.py`) validates the returned JSON strictly against the typed `CoordinatorResult` schema (`answer`, `clarification`, `proposed_action`, `failure`) and rejects malformed output (`AI_RESPONSE_INVALID`) or any unknown/disallowed `action_type` with zero state mutation.
- Verified in Scenario 29 (`tests/test_required_30_scenarios.py::test_29_handle_model_without_native_tool_calling`).

---

## 5. Model Tier Routing, Concurrency & Token Budgets

| Tier | Config Field | Intended Workloads |
| --- | --- | --- |
| Fast | `litellm.fast_model` | Short summaries, simple classification, quick drafts |
| Default | `litellm.default_model` | Standard coordinator replies, reminders, Q&A |
| Reasoning | `litellm.reasoning_model` | Multi-issue Jira dependency analysis, contradiction/risk synthesis |
| Embeddings (Optional) | `litellm.embedding_model` | Optional semantic boost for `HybridRetriever` (SQLite FTS5 works 100% when blank) |

Resource controls enforced inside `LiteLLMClient` & `CoordinatorRouter`:
- **Per-request token budget**: `litellm.token_budget_per_request` (default `8000`) + prompt truncation/compaction.
- **Bounded concurrency**: `threading.Semaphore(litellm.max_concurrency)` (default `4`) + in-flight identical-request deduplication (`_InFlightSlot`).
- **Bounded retries**: `litellm.max_retries` (default `2`) on transient network/5xx errors; never retries `401`/`403`/`404` or uncertain side-effect commits.
- **Deterministic Fast Path**: Explicit unambiguous commands, local FTS5 memory queries, and due scheduled reminders bypass the LLM completely for sub-100 ms responsiveness and zero token spend.

---

## 6. Streaming & Cancellation

- SSE streaming uses UTF-8 decoding (safe for Persian multibyte characters even when corporate proxies omit `; charset=utf-8` on `text/event-stream`).
- Streamed text is labeled **provisional** in the UI; final confirmations are generated **only** from committed SQLite / `ActionLedger` results.
- Passing `cancel_event` (e.g., clicking **Cancel** in the Dashboard) aborts streaming promptly with `REQUEST_CANCELLED`.
