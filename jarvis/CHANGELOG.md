# Changelog

All notable changes to **Project Jarvis** are documented in this file.

## 0.2.0 source pilot — 2026-12-24

- Required Persian Writing for production Hermes requests. Added a local two-turn verification probe and fixed stale system instructions after a skill or role change.
- Added optional Classic Outlook Send capture for new messages, forwards and replies to one enabled virtual address. The loaded add-in cancels virtual and mixed submissions. The host checks consent before receiving draft content and again before capture.
- Restricted all Outlook copies to the dedicated PST, including for legacy main_inbox profiles. Responses remain available locally when Outlook is unavailable. Native Send captures text only. See [pilot guide](docs/OUTLOOK_V02_PILOT.md) for Exchange draft risks and fallback instructions.
- Kept schema version 3. No migration. 152 tests passed in 180.503 seconds. The loopback skill probe passed with a temporary fixture. Dashboard syntax, 18 focused tests and C# to Python named-pipe smoke test passed. Corporate VSTO build and Outlook validation are pending.

## [Historical enhancement, delivery policy superseded by v0.2] — 2026-12-23 (Outlook Main Inbox Delivery & Threaded Unanswered-Email Nudges)

### Added
- **Native Windows OLE2 `.msg` Received-Email Builder (`adapters/outlook/msg_builder.py`)**:
  - Builds spec-compliant Microsoft Outlook `IPM.Note` compound files (`PR_MESSAGE_FLAGS = 0` for unread received, strictly no `MSGFLAG_UNSENT`, `From: Jarvis <jarvis@ai.invalid>`, UTF-16LE Persian+ZWNJ body, UTF-8 RTL/LTR HTML, recipient storage, `PR_TRANSPORT_MESSAGE_HEADERS_W`, `PR_CONVERSATION_TOPIC_W`, MS-OXOMSG 2.2.1.3 child `PR_CONVERSATION_INDEX`, `PR_IN_REPLY_TO_ID_W`, `PR_INTERNET_REFERENCES_W`) plus `inspect_outlook_msg()` for binary verification.
- **Main Outlook Inbox Delivery & Configurable Isolation (`adapters/outlook/com_adapter.py`, `simulation/mocks.py`, `src/jarvis/core/config.py`)**:
  - Added `outlook.delivery_target` (`"main_inbox"` default, or `"local_pst"`), `use_received_email_msg_format` (`true`), `auto_reply_unanswered_emails` (`true`), and `unanswered_followup_business_hours` (`48.0`), with Settings UI controls and `PUT /api/settings` validation.
  - `RealOutlookComAdapter` extracts MAPI `conversation_topic`, `conversation_index`, `internet_message_id`, and `body_html`, imports `.msg` via `namespace.OpenSharedItem(...)` into `olFolderInbox` (or `"Jarvis Inbox"` in `"local_pst"` mode) without ever calling `.Send()`, and falls back to `PostItem` if `OpenSharedItem` is unavailable.
- **Automatic Outlook Mirror & Threaded Unanswered-Email Follow-Up Replies (`src/jarvis/messaging/inbox.py`, `pipeline.py`, `intelligence/followups.py`, `app.py`, `ui/server.py`)**:
  - `LocalAssistantInbox` delivery hook automatically mirrors committed final Jarvis messages (confirmations, due reminders, briefings, nudges) to Outlook while isolating SQLite from Outlook disconnect errors.
  - Added `format_threaded_reply_body()`, `FollowUpMonitor.build_unanswered_reply_payload()`, `JarvisHost.run_unanswered_followup_nudges()` (also wired into `scheduler.tick()` and `POST /api/followups/check`) to reply directly onto unanswered emails (`RE: <Original Subject>`, quoted last email below, EN & Persian RTL) without sending SMTP mail.
- **Tests (`tests/test_outlook_inbox_delivery.py`)**:
  - Added 5 end-to-end tests covering real OLE2 `.msg` binary inspection, `OpenSharedItem` COM double + `local_pst` enforcement, EN/FA unanswered-email threaded `RE:` nudges + deduplication + reply suppression, due reminder mirroring + offline resilience, and Settings API validation.

## [0.1.0] — 2026-12-23 (Initial Pre-Corporate Validation Release on `feat/jarvis-v1`)

### Added
- **Core Foundation & Storage (`src/jarvis/core/`, `src/jarvis/storage/`)**:
  - Domain models, structured `JarvisError` codes, injectable `Clock`/`SimulatedClock`, Windows DPAPI `SecretStore` with owner-only NTFS ACLs, atomic non-secret `ConfigManager`, `Asia/Tehran` + Jalali (`jdatetime`) + Saturday–Wednesday `BusinessCalendar`, and whole-text Persian RTL / ZWNJ utilities.
  - SQLite WAL database (`SCHEMA_VERSION = 3`) with permanent migrations (`1 -> 2 -> 3`), automatic pre-migration backup, idempotent revision-checked `ActionLedger`, and SHA-256 manifest-verified online backup/restore.
- **Security & Governance (`src/jarvis/security/`)**:
  - `PolicyGateway` enforcing Autonomy Levels 1–5 strictly outside the LLM, SHA-256 payload-bound single-use `ApprovalManager` (edit voids approval), bilingual EN/FA `PromptDefense` with `<UNTRUSTED_DATA>` structural separation, 22-extension executable/ADS attachment blocker, and `Redactor`.
- **Memory & Hybrid Retrieval (`src/jarvis/memory/`)**:
  - 5-category `MemoryStore` (`episodic`, `semantic`, `commitment`, `decision`, `procedural`), `EntityGraph` with secondary indexes, zero-embedding FTS5 `HybridRetriever` (plus optional vector boost), and verified hard delete across tables/FTS5/graph/embeddings.
- **Scheduling & Autonomous Objectives (`src/jarvis/scheduling/`)**:
  - EN + FA + Jalali `NaturalLanguageScheduler`, deterministic `ConditionEvaluator` (including combined predecessor/successor conditions + stale-Jira guard), 12-state `ObjectiveStore`, and crash/restart-safe `PersistentScheduler`.
- **AI Coordinator & Isolated Hermes v0.23.6 Worker (`src/jarvis/ai/`)**:
  - OpenAI-compatible `LiteLLMClient` (corporate CA TLS, capability probing, UTF-8 Persian SSE streaming, non-tool-calling JSON fallback, zero cloud fallback).
  - Isolated Nous Research **Hermes Agent `v0.23.6`** (`a6d60eda2aa6d0bf59189a79647ca8e35600a141`, MIT License) child worker (`HermesWorkerSupervisor` + `hermes_worker_entry.py`) with isolated `HERMES_HOME`, `HERMES_DISABLE_LAZY_INSTALLS=1`, verified `attached_tools == []`, warm reuse, hard timeout/cancellation, bounded restarts, and artifact purge.
  - Unified `CoordinatorRouter` with scoped specialist roles (`coordinator`, `memory`, `secretary`, `scrum`, `analyst`, `critic`), opt-in Direct LiteLLM fallback, and strict production rejection of `SimulatorCoordinator`.
- **Virtual Identity, Safe Capture & MVP Pipeline (`src/jarvis/messaging/`)**:
  - `jarvis@ai.invalid` + 5 optional specialist identities, durable local `CaptureService` (`Forward to Jarvis` / `Reply to Jarvis`), mixed-recipient blocking, `LocalAssistantInbox`, deduplicated `NotificationDispatcher`, and end-to-end EN/FA `JarvisPipeline`.
- **Corporate Adapters & Simulation Mode (`adapters/`, `simulation/`, `samples/`)**:
  - Read-only `OutlookValidator`, `RealOutlookComAdapter` (local PST `PostItem`, virtual-recipient stripping, restart recovery), C# (.NET 4.8) Classic Outlook VSTO Add-in source + `JarvisRibbon.xml` + `register-addin.ps1`.
  - Read-only `RealJiraAdapter` (dynamic `custom_field_mappings`, zero hardcoded IDs), whitelist-only `RealSqlServerAdapter` (approved views + parameterized queries), `PIPlannerAdapter` contract, and deterministic `SimulationBundle` + `samples/*.json`.
- **Proactive Intelligence (`src/jarvis/intelligence/`)**:
  - All 8 services: `CommitmentDetector`, `FollowUpMonitor`, `ContradictionDetector`, `MeetingPrepGenerator`, `RiskAnalyzer`, `BriefingGenerator`, `PersonalKnowledgeQA`, and `PreferenceLearner`.
- **IPC, Diagnostics, Desktop Host & Enterprise UI (`src/jarvis/ipc/`, `diagnostics/`, `ui/`, `app.py`)**:
  - Current-user-SID Windows Named Pipe (`\\.\pipe\Jarvis_<UserSID>`) with 4-byte LE JSON framing and 4 MiB frame cap.
  - 28-check `DiagnosticCenter` and fail-closed zero-secret `DiagnosticExporter` ZIP generator.
  - `JarvisHost`, native Win32 `SystemTrayHost` (7 menu items), authenticated `127.0.0.1` HTTP/SSE server (token auth + CSP), isolated Edge `--app` launcher, and bilingual RTL/LTR Enterprise Dashboard.
- **Verification, Benchmarks, Packaging & Documentation**:
  - 12 test modules (`137` tests covering all 30 mandatory scenarios + concurrency & streaming cancellation resilience), reproducible Section 15 benchmark runner (`docs/PERFORMANCE.md`), 11 Windows PowerShell 5.1 lifecycle scripts (`scripts/`), PyInstaller `installer/Jarvis.spec`, Inno Setup 6 `installer/Jarvis.iss`, and complete 21-document documentation suite.

### Verified on Build Machine (Windows 11 x64, Python 3.14.5, SQLite 3.50.4, PyInstaller 6.21.0)
- `.\scripts\test.ps1`: **137/137 tests PASS** (`-W default -W error::ResourceWarning`, zero warnings) + `node --check src/jarvis/ui/static/app.js` PASS.
- `.\scripts\hermes-probe.ps1`: **PASS** (`hermes_version: v0.23.6`, `isolation_verified: true`, `hermes_home_isolated: true`, `attached_tools: []`, warm run 2 latency `74.66 ms`, `isolated_artifacts_purged: true`, zero real mail touched).
- `docs/PERFORMANCE.md`: Simulation `11/11 PASS`; Real Local Hermes v0.23.6 `7/7 PASS` (cold-start gap `10,766.46 ms` honestly documented & mitigated via async startup + warm reuse).
- `.\scripts\build.ps1` & `.\scripts\package.ps1`: Built & smoke-tested real standalone `release/dist/Jarvis/Jarvis.exe` (`--version`, `--diagnose`, `--export-diagnostics`), generated clean `release/Jarvis-Source.zip`, verified zero-secret `release/Jarvis-Diagnostics.zip`, and generated `release/SHA256SUMS.txt` + `release/RELEASE_MANIFEST.json`.

### Remaining Corporate Validation & Packaging Items
- `release/Jarvis-Setup.exe`: **SKIPPED** on build host because Inno Setup 6 (`ISCC.exe`) is not installed (ready to compile via `.\scripts\package.ps1` on a host with Inno Setup 6).
- `adapters/outlook_addin/`: Shipped as verified C# source; requires Visual Studio 2022 (Office/SharePoint workload, `.NET Framework 4.8`) and corporate code-signing certificate.
- Live corporate Outlook/Exchange, internal LiteLLM + corporate CA, Jira Server/DC custom field mappings, SQL Server (`pyodbc` + ODBC Driver 17/18), and corporate benchmarks remain to be executed via `docs/REAL_ENVIRONMENT_VALIDATION.md`.
