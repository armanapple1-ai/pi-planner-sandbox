# Hermes Agent v0.23.6 Integration Guide

Jarvis integrates **Nous Research Hermes Agent** as an isolated, tool-free reasoning coordinator child worker while keeping all credentials, Outlook/Jira/SQL access, memory storage, policy enforcement, approvals, and action commits strictly inside Jarvis.

## 1. Exact Version Pin & Licensing

| Attribute | Verified Value |
| --- | --- |
| Upstream Project | Nous Research `hermes-agent` |
| Pinned Version | `v0.23.6` |
| Pinned Git Commit | `a6d60eda2aa6d0bf59189a79647ca8e35600a141` |
| Upstream License | **MIT License** (`Copyright (c) 2025 Nous Research`, verified in `LICENSE`) |
| Python Compatibility | `>=3.11,<3.15` (verified on Python `3.14.5`) |

### Core Dependency License Summary (from Hermes `pyproject.toml` & installed venv metadata)

Hermes `v0.23.6` pins its core runtime dependencies exactly in `pyproject.toml` for supply-chain safety (`exclude-newer = "3 days"`). All inspected core Windows dependencies use permissive/weak-copyleft open-source licenses compatible with internal enterprise deployment:

| Package | Pinned Version (Py 3.14) | License |
| --- | --- | --- |
| `openai`, `fire`, `requests`, `tzdata`, `concurrent-log-handler`, `nemo-relay` | `2.54.0`, `0.7.1`, `2.34.2`, `2025.3`, `0.9.30`, `0.11.0` | Apache-2.0 |
| `truststore`, `rich`, `tomli-w`, `ruamel.yaml`, `pydantic`, `croniter`, `PyJWT`, `urllib3`, `fastapi` | `0.10.5`, `14.3.4`, `1.2.0`, `0.18.16`, `2.14.1`, `6.2.4`, `2.15.1`, `2.8.0`, `0.133.1` | MIT |
| `python-dotenv`, `httpx`, `Jinja2`, `prompt_toolkit`, `snowballstemmer`, `Markdown`, `psutil`, `websockets`, `uvicorn` | `1.2.4`, `0.28.1`, `3.1.6`, `3.0.53`, `3.1.1`, `3.11.2`, `7.2.2`, `15.0.1`, `0.54.0` | BSD / BSD-3-Clause |
| `packaging`, `cryptography` | `26.3`, `50.0.2` | Apache-2.0 OR BSD |
| `aiohttp` | `3.14.5` | Apache-2.0 AND MIT |
| `pywin32` | `311` (in Hermes venv) | PSF |
| `Pillow` | `13.0.0` | MIT-CMU |
| `certifi` | `2026.10.19` | MPL-2.0 (weak file-level copyleft; CA bundle only) |

> **Offline Corporate Discovery (`HERMES_DISABLE_LAZY_INSTALLS=1`)**: Hermes `v0.23.6` supports optional lazy-installed extras via its `pm` module (e.g., `anthropic`, `matrix`, `voice`, `kittentts`). Jarvis **never** activates any optional extras and sets `HERMES_DISABLE_LAZY_INSTALLS=1` in the worker environment so Hermes cannot attempt PyPI/network downloads at runtime.

## 2. Isolation Architecture & Zero-Tool Proof

Implementation files:
- Supervisor: `src/jarvis/ai/hermes_worker.py` (`HermesWorkerSupervisor`)
- Worker entry point: `src/jarvis/ai/hermes_worker_entry.py`
- Coordinator adapter: `src/jarvis/ai/coordinators.py` (`HermesCoordinator`)

### Environment Isolation (`_build_isolated_env`)

Before spawning the child process, Jarvis creates a dedicated app-owned directory (`<data_dir>\hermes_isolated` or temp dir during probes) containing 7 isolated subdirectories (`hermes_home`, `localappdata`, `appdata`, `userprofile`, `xdg_config`, `xdg_data`, `xdg_cache`), strips all inherited `HERMES_*` variables and provider API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `LITELLM_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`, `GROQ_API_KEY`), and sets:

- `HERMES_HOME=<isolated_root>\hermes_home`
- `LOCALAPPDATA`, `APPDATA`, `USERPROFILE`, `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` -> isolated subdirectories
- `HERMES_SAFE_MODE=1`
- `HERMES_IGNORE_USER_CONFIG=1`
- `HERMES_IGNORE_RULES=1`
- `HERMES_DISABLE_LAZY_INSTALLS=1`
- `PYTHONUTF8=1`, `PYTHONIOENCODING=utf-8`

Jarvis **never** reads personal Hermes `.env`, `auth.json`, `config.yaml`, or session files.

### Zero-Tool Construction & Startup Gate (`_build_agent` + `ensure_started`)

Inside `hermes_worker_entry.py`, Jarvis constructs `AIAgent` with:
- `provider="custom"` (pointed strictly at Jarvis's configured LiteLLM `base_url`)
- `max_iterations=1`
- `enabled_toolsets=[]`
- `disabled_toolsets=list(TOOLSETS.keys())`
- `save_trajectories=False`, `quiet_mode=True`, `skip_context_files=True`, `load_soul_identity=False`, `skip_memory=True`, `skip_background_review=True`
- `agent._persist_disabled = True`

Before the worker is accepted as `ready`, BOTH `hermes_worker_entry.py` and `HermesWorkerSupervisor.ensure_started()` assert:
1. `attached_tools == []` (`0` tools attached), AND
2. `get_hermes_home()` resolves strictly inside `isolated_root`.

If either assertion fails, the worker is immediately terminated, state transitions to `isolation_failed`, and `HERMES_ISOLATION_FAILED` is raised — zero sensitive business data is ever sent to an unverified worker.

## 3. Worker Interfaces

### Primary Interface: Persistent JSONL RPC over stdin/stdout

`hermes_worker_entry.py` reserves the original `sys.stdout` exclusively for UTF-8 JSONL RPC frames and redirects stray library `stdout` to `sys.stderr`. Supported RPC methods:
- `probe`: Instantiates `AIAgent`, verifies `HERMES_HOME` isolation and `attached_tools == []`, returns `hermes_version`, `hermes_home`, `attached_tools: []`, `cold_init_ms`.
- `run`: Resets session state (`agent.reset_session_state()`, `agent.ephemeral_system_prompt = None`), re-verifies `attached_tools == []`, executes `agent.run_conversation(conversation_history=[])`, streams `{"id": ..., "event": "delta", "text": ...}` frames when requested, and returns response text + token usage.
- `purge`: Deletes all files inside the 7 isolated subdirectories.
- `shutdown`: Exits cleanly.

Lifecycle controls in `HermesWorkerSupervisor`:
- **Warm reuse**: One persistent worker is reused across requests (warm run latency ~75–221 ms vs ~5.4–10.8 s cold start).
- **Hard timeouts & cancellation**: Enforced per RPC (`request_timeout_seconds`, `cancel_event`); timed-out or cancelled workers are terminated cleanly so hung calls never poison subsequent requests.
- **Bounded restarts & backoff**: Controlled by `hermes.max_restarts` (default `3`) with exponential backoff.
- **Idle shutdown**: Automatically terminates idle worker after `hermes.idle_shutdown_seconds` (default `600`).
- **Artifact purge**: `purge_worker_data()` wipes isolated worker directories on shutdown or memory deletion.

### Secondary Diagnostic Interface: Official Noninteractive CLI

`HermesWorkerSupervisor.run_hermes_cli_probe(...)` invokes the documented noninteractive CLI under the same isolated environment:
```text
hermes.exe chat --query-file - --oneshot --format stream-json --safe-mode --provider custom --base-url <url> --api-key <key> --model <model> --max-turns 1 --run-budget <sec> --source tool
```
All output is scrubbed via `Redactor` before returning.

## 4. Separation of Health Checks (Hermes vs LiteLLM)

Jarvis strictly separates Hermes runtime health from corporate LiteLLM gateway health in both settings (`config.hermes` vs `config.litellm`), API endpoints (`/api/settings/test-hermes` vs `/api/settings/test-ai`), and the 28-check Diagnostic Center (`hermes_worker_health` vs `ai_endpoint_connectivity`, `ai_authentication`, `ai_model_availability`, `ai_tool_calling_support`, `ai_structured_output_support`, `ai_embedding_availability`).

## 5. Redacted Diagnostic Probe (Safe for Corporate Workstations)

Run without touching real email or corporate data:
```powershell
# Local synthetic loopback verification (zero network, zero real mail):
.\scripts\hermes-probe.ps1

# Corporate developer probe against corporate LiteLLM (API key read from env var, redacted in output):
$env:CORP_LITELLM_KEY = "<your-key>"
.\scripts\hermes-probe.ps1 -BaseUrl "https://litellm.corp.local/v1" -Model "gpt-4o-mini" -ApiKeyEnvVar "CORP_LITELLM_KEY"
```

Expected verified output includes `"ok": true`, `"isolation_verified": true`, `"hermes_home_isolated": true`, `"attached_tools": []`, `"isolated_artifacts_purged": true`, and `"zero_real_mail_touched": true`.

## 6. Opt-In Direct LiteLLM Fallback & No-Replay Rule

- When `config.litellm.allow_direct_fallback = False` (the default), a Hermes outage surfaces an explicit degraded/unavailable status (`HERMES_UNAVAILABLE` / `HERMES_ISOLATION_FAILED`) while local indexed memory search, deterministic scheduling, and pending reminders keep running uninterrupted.
- When a user or corporate operator explicitly opts in (`config.litellm.allow_direct_fallback = True`), `CoordinatorRouter` can fall back to `DirectLiteLLMCoordinator` using the exact same `Coordinator` contract, `PolicyGateway`, and `ActionLedger`.
- **No-Replay-on-Uncertain-Side-Effect Rule**: Fallback is strictly limited to read/reasoning retries before any state mutation has been committed or entered an uncertain external side-effect state. Once an `operation_id` is recorded in `action_ledger`, neither Hermes nor Direct LiteLLM may blindly replay side effects.

## 7. Troubleshooting & Rollback Procedure

- **`HERMES_UNAVAILABLE`**: Verify `%LOCALAPPDATA%\hermes\hermes-agent\run_agent.py` and venv `python.exe` exist, or configure explicit `hermes.hermes_repo_path` and `hermes.hermes_python_path` in Settings -> `config.json`.
- **`HERMES_ISOLATION_FAILED`**: Indicates either an unexpected tool remained attached or `HERMES_HOME` resolved outside `isolated_root`. Inspect `.\scripts\hermes-probe.ps1` output and verify the Hermes commit matches `a6d60eda2aa6d0bf59189a79647ca8e35600a141`.
- **Rollback Procedure**:
  1. Set `hermes.enabled = false` in `%LOCALAPPDATA%\Jarvis\config.json` (or via Dashboard Settings).
  2. Optionally set `litellm.allow_direct_fallback = true` and `coordinator_backend = "litellm"` (or `"simulation"` on non-production hosts).
  3. Restart Jarvis. All SQLite memories, reminders, objectives, approvals, and local inbox messages remain intact with zero schema changes required.
