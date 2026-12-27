# Jarvis Architecture

Project Jarvis is a **standalone, local-first Windows desktop AI assistant** for Classic Microsoft Outlook designed around a **modular monolith** architecture with strict process/trust isolation, deterministic local persistence, and zero cloud fallback.

## 1. Stack Simplification Decision (Section 14)

Rather than shipping a heavy multi-runtime stack (Electron + Node.js server + separate Python microservice + Redis/Postgres + 6 separate AI agent processes), Jarvis uses a single cohesive Windows stack:

| Concern | Chosen Architecture | Rationale |
| --- | --- | --- |
| Core host & orchestration | Python 3.14 modular monolith (`src/jarvis/`) compiled via PyInstaller 6.x to `Jarvis.exe` | Single executable, zero runtime install for end users, native SQLite/FTS5, direct Win32 ctypes/pywin32 access, deterministic `unittest` suite. |
| Desktop shell & UI | Native Win32 System Tray (`src/jarvis/ui/tray.py`) + authenticated loopback `127.0.0.1` HTTP/SSE server (`src/jarvis/ui/server.py`) rendered in an isolated Microsoft Edge `--app` window (`src/jarvis/ui/desktop_window.py`) | Eliminates 200+ MB Electron runtime while providing native RTL Persian + LTR English rendering, zero public ports, and per-launch cryptographic session token auth. |
| AI Coordinator | One warm isolated **Nous Research Hermes Agent v0.23.6** child worker (`src/jarvis/ai/hermes_worker.py`) + opt-in `DirectLiteLLMCoordinator` fallback | Separates untrusted third-party agent runtime from host credentials/database while reusing a single warm process (~75 ms warm overhead vs ~5–10 s cold start) and avoiding multi-agent process sprawl. |
| Specialist roles | Scoped prompt packs & action allowlists (`src/jarvis/ai/specialists.py`: `coordinator`, `memory`, `secretary`, `scrum`, `analyst`, `critic`) inside one coordinator | Delivers role specialization with bounded permissions without spawning 6 idle OS processes. |
| Outlook integration | Out-of-process C# (.NET Framework 4.8) VSTO add-in (`adapters/outlook_addin/`) talking over a current-user-SID Named Pipe (`\\.\pipe\Jarvis_<SID>`) + Python `pywin32` COM adapter (`adapters/outlook/com_adapter.py`) | Avoids Outlook UI-thread blocking, decouples x86/x64 add-in capture from 64-bit host, and isolates local assistant messages in a local PST store rather than Exchange. |
| Persistence & search | Local SQLite 3.50.4 (WAL mode, `PRAGMA foreign_keys = ON`) with built-in FTS5 (`memories_fts`, `messages_fts`), entity graph tables, and atomic `action_ledger` | Zero external database server, sub-65 ms 10k-record hybrid search with zero AI/network calls, transactional versioned migrations (`SCHEMA_VERSION = 3`). |

## 2. High-Level Component Diagram

```text
+-------------------------------------------------------------------+
| Microsoft Outlook Classic (Interactive User Session != 0)         |
|  - VSTO Add-in (Forward to Jarvis / Reply to Jarvis / Guard)      |
|  - Local PST Store ("Jarvis Local" -> "Jarvis Inbox")             |
+-------------------------------+-----------------------------------+
                                | 4-byte LE length-prefixed UTF-8 JSON
                                | Named Pipe \\.\pipe\Jarvis_<UserSID> (Owner-SID DACL)
                                v
+-------------------------------------------------------------------+
| JarvisHost Process (src/jarvis/app.py / Jarvis.exe)               |
|                                                                   |
|  [Win32 System Tray]   [Loopback HTTP+SSE 127.0.0.1 + Token+CSP]  |
|                                                                   |
|  [Messaging Pipeline: src/jarvis/messaging/]                      |
|    VirtualIdentityRegistry -> CaptureService -> PromptDefense     |
|    -> HybridRetriever -> CoordinatorRouter -> PolicyGateway       |
|    -> LocalAssistantInbox -> NotificationDispatcher               |
|                                                                   |
|  [Security Boundary (OUTSIDE LLM): src/jarvis/security/]          |
|    AutonomyLevel (1..5) | ApprovalManager (SHA-256 bound)         |
|    PolicyGateway | PromptDefense (EN/FA) | Redactor               |
|                                                                   |
|  [Persistent Core: src/jarvis/storage/, memory/, scheduling/]     |
|    SQLite WAL + FTS5 + EntityGraph + ActionLedger (idempotent)    |
|    NaturalLanguageScheduler (EN/FA, Jalali, Sat-Wed)              |
|    PersistentScheduler + 12-state ObjectiveStore                  |
|                                                                   |
|  [Proactive Intelligence: src/jarvis/intelligence/]               |
|    Commitments | FollowUps | Contradictions | MeetingPrep         |
|    Risks | Briefings | PersonalKnowledgeQA | Preferences          |
|                                                                   |
|  [Adapters: adapters/]         [Diagnostics: jarvis/diagnostics/] |
|    Outlook COM | Jira REST       28-check DiagnosticCenter        |
|    SQL Server  | PI Planner      Zero-secret DiagnosticExporter   |
|    (Simulation mocks strictly forbidden in production mode)       |
+---------------+-------------------------------+-------------------+
                | JSONL RPC over stdin/stdout   | HTTPS + Corporate CA (TLS on)
                v                               v
+----------------------------------+  +-----------------------------+
| Isolated Hermes v0.23.6 Worker   |  | Corporate LiteLLM Gateway   |
| (hermes_worker_entry.py)         |  | (OpenAI-compatible /v1/*)   |
| - Dedicated isolated HERMES_HOME |  | - Zero cloud fallback       |
| - attached_tools == [] (0 tools) |  | - Optional direct fallback  |
| - Zero Outlook/Jira/SQL/DB creds |  +-----------------------------+
+----------------------------------+
```

## 3. Component Boundaries & Directory Map

- `src/jarvis/core/`: Domain models (`models.py`), structured `JarvisError` codes (`errors.py`), injectable `Clock`/`SimulatedClock` (`clock.py`), Windows DPAPI `SecretStore` & ACL helper (`crypto.py`), non-secret `AppConfig`/`ConfigManager` (`config.py`), `Asia/Tehran` + Jalali + Saturday–Wednesday `BusinessCalendar` (`calendar_utils.py`), and Persian RTL/ZWNJ text utilities (`text_utils.py`).
- `src/jarvis/storage/`: `JarvisDatabase` WAL/transaction manager (`database.py`), permanent numbered schema migrations `1 -> 2 -> 3` (`migrations.py`), atomic idempotent `ActionLedger` (`ledger.py`), and online SQLite backup/restore with SHA-256 manifests (`backup.py`).
- `src/jarvis/security/`: Autonomy Levels 1–5 (`autonomy.py`), SHA-256 payload-bound single-use `ApprovalManager` (`approvals.py`), `PolicyGateway` (`policy_gateway.py`), EN/FA `PromptDefense` & executable attachment blocker (`prompt_defense.py`), and `Redactor` (`redaction.py`).
- `src/jarvis/memory/`: 5-category `MemoryStore` (`store.py`), `EntityGraph` (`graph.py`), and zero-embedding-capable `HybridRetriever` (`retrieval.py`).
- `src/jarvis/scheduling/`: EN/FA + Jalali `NaturalLanguageScheduler` (`nl_parser.py`), deterministic `ConditionEvaluator` (`conditions.py`), 12-state `ObjectiveStore` (`objectives.py`), and restart-safe `PersistentScheduler` (`scheduler.py`).
- `src/jarvis/ai/`: Typed `CoordinatorRequest`/`CoordinatorResult` contracts (`contracts.py`), OpenAI-compatible `LiteLLMClient` (`litellm_client.py`), `HermesWorkerSupervisor` (`hermes_worker.py`), standalone `hermes_worker_entry.py`, `HermesCoordinator`/`DirectLiteLLMCoordinator`/`SimulatorCoordinator`/`CoordinatorRouter` (`coordinators.py`), and role prompt packs (`specialists.py`, `prompts.py`).
- `src/jarvis/messaging/`: Virtual identities (`identities.py`), safe local `CaptureService` (`capture.py`), `LocalAssistantInbox` (`inbox.py`), deduplicated `NotificationDispatcher` (`notifications.py`), and end-to-end `JarvisPipeline` (`pipeline.py`).
- `src/jarvis/intelligence/`: 8 proactive intelligence services (`commitments.py`, `followups.py`, `contradictions.py`, `meeting_prep.py`, `risks.py`, `briefings.py`, `knowledge_qa.py`, `preferences.py`).
- `src/jarvis/ipc/`: Current-user-SID Windows Named Pipe server/client (`named_pipe.py`) and 4-byte length-prefixed framing protocol (`protocol.py`).
- `src/jarvis/diagnostics/`: 28-check `DiagnosticCenter` (`checks.py`) and strictly sanitized ZIP `DiagnosticExporter` (`exporter.py`).
- `src/jarvis/ui/`: Authenticated loopback REST/SSE server (`server.py`), Win32 tray host (`tray.py`), Edge app launcher (`desktop_window.py`), and enterprise RTL/LTR dashboard (`static/index.html`, `styles.css`, `app.js`).
- `adapters/`: Real Outlook COM & read-only validator (`adapters/outlook/`), C# VSTO add-in source (`adapters/outlook_addin/`), read-only Jira REST (`adapters/jira/`), approved-view SQL Server (`adapters/sqlserver/`), PI Planner stub contract (`adapters/pi_planner/`), and `AdapterRegistry` (`adapters/registry.py`).
- `simulation/` & `samples/`: Deterministic simulation bundle, mock adapters, scenario driver, and EN/FA sample datasets (strictly forbidden in `production` mode).

## 4. IPC, HTTP & Execution Guarantees

1. **Named Pipe Security**: `NamedPipeServer` binds exclusively to `\\.\pipe\Jarvis_<UserSID>` with an explicit Win32 DACL granting `GENERIC_READ | GENERIC_WRITE` solely to the current Windows user SID (`FILE_FLAG_FIRST_PIPE_INSTANCE`), enforcing a 4 MiB frame cap (`MAX_FRAME_BYTES = 4 * 1024 * 1024`) and an explicit action allowlist (`ping`, `forward_to_jarvis`, `reply_to_jarvis`, `status`, `mixed_recipient_check`).
2. **Localhost UI Security**: `DashboardHttpServer` binds strictly to `127.0.0.1`, requires a per-process 256-bit `secrets.token_urlsafe(32)` session token (via header `X-Jarvis-Token` or `HttpOnly` cookie set on authenticated bootstrap), and emits `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and `Content-Security-Policy`.
3. **Atomic ActionLedger Execution**: Every state mutation executes inside `ActionLedger.commit_operation(...)` with a unique `operation_id`, `request_id`, `payload_hash`, and optional `expected_revision`. Replays return the cached committed outcome without re-running side effects; stale revisions fail cleanly with `REVISION_CONFLICT`.
4. **Non-Blocking Startup & Responsiveness**: `JarvisHost.start()` launches Hermes asynchronously (`start_hermes_async`) when enabled so app startup, 10k-record local FTS5 memory searches, and due reminder notifications never block on Hermes cold initialization or slow corporate LLM/Jira calls.
