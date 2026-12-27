# Project Jarvis — Honest Implementation & Verification Status

- **Version:** `0.2.0` (source pilot)
- **Branch:** `main`
- **Database Schema Version:** `SCHEMA_VERSION = 3` (SQLite `3.50.4`, WAL + FTS5)
- **Automated Test Suite:** **152 / 152 tests PASS** (`.\scripts\test.ps1` with `-W default -W error::ResourceWarning` + `node --check src/jarvis/ui/static/app.js`; zero warnings — see `release/TEST_REPORT.md`)
- **Performance Benchmarks:** Simulation (`11/11 PASS`) & Real Local Hermes v0.23.6 (`7/7 PASS`, cold-start gap honestly documented) — Corporate Production: **`UNVERIFIED`** (see `docs/PERFORMANCE.md`)

## v0.2 Outlook pilot

[Setup and local AI handoff](docs/OUTLOOK_V02_PILOT.md). The actual C# pipe client captured a synthetic English/Persian forward over Win32 IPC and received a durable acknowledgment from the simulation host. The subsequent local response was verified. The standalone Hermes probe returned isolation_verified=true and attached_tools=[]. The handlers compiled with Roslyn against Office interop assemblies using a substitute base class. The VSTO designer, manifest, registration, actual Send cancellation and corporate mailbox behavior remain unverified. Earlier executable, benchmark and deployment evidence below refers to v0.1.0.

Production Hermes now requires Persian Writing. A temporary skill and the real isolated Hermes worker verified that changed instructions reach the loopback model on the second turn. The corporate skill and resulting writing quality remain unverified. Run the new `-CheckPersianWriting` probe on the workstation.

## Status Legend

- **Real environment verified**: Verified against real Windows/Hermes runtime on this build machine.
- **Simulation tested**: Fully implemented and verified end-to-end with deterministic mocks, sample datasets, or local loopback HTTP servers.
- **Implemented**: Production code/spec complete and syntax/structure tested; awaiting external corporate runtime or build tool.
- **Blocked**: Cannot be executed/compiled on this build machine due to missing external tool or unreachable corporate service.
- **Known limitation**: Platform or architectural boundary with documented mitigation (see `docs/KNOWN_LIMITATIONS.md`).

---

## Feature-by-Feature Verification Matrix

| Capability / Subsystem | Status | Verified Evidence / Corporate Validation Needed |
| --- | --- | --- |
| Core Config, DPAPI `SecretStore`, Owner-Only NTFS ACLs | **Real environment verified** | Real Win32 `crypt32.dll` DPAPI + `win32security` DACLs verified (`tests/test_core_and_storage.py`). |
| SQLite WAL Storage, Migrations `1 -> 2 -> 3`, `ActionLedger`, Backup/Restore | **Real environment verified** | Verified with rollback, checksum verification, idempotency, and revision conflict tests (`test_core_and_storage.py`, Scenario 26). |
| Persian RTL, ZWNJ Preservation, Jalali Dates (`jdatetime`), `Asia/Tehran` Sat–Wed Working Calendar | **Real environment verified** | Verified across `test_core_and_storage.py`, `test_scheduling.py`, `test_messaging_and_mvp.py`, Scenarios 23–25. |
| Security `PolicyGateway` (Autonomy 1–5), SHA-256 Bound Single-Use Approvals, EN/FA Prompt Defense, Executable/ADS Attachment Blocking, `Redactor` | **Real environment verified** | Verified strictly outside the LLM (`tests/test_security.py`, Scenarios 20–22, 28). |
| Persistent 5-Category Memory, `EntityGraph`, Zero-Embedding FTS5 `HybridRetriever`, Hard Delete | **Real environment verified** | Verified at unit scale and 10,000-memory EN/FA benchmark (`18.65–31.59 ms` p50; `tests/test_memory.py`, Scenario 27, `docs/PERFORMANCE.md`). |
| EN/FA Natural-Language Scheduling, Condition Evaluator, 12-State Objectives, Restart-Safe `PersistentScheduler` | **Real environment verified** | Verified including restart recovery with Hermes stopped & LiteLLM disconnected (`tests/test_scheduling.py`, `tests/test_messaging_and_mvp.py`, Scenarios 3–12). |
| Isolated **Hermes Agent `v0.23.6`** (`a6d60eda2aa6`) Child Worker (JSONL RPC + CLI probe, `attached_tools == []`, isolated `HERMES_HOME`, warm reuse, purge) | **Real environment verified** (local loopback LLM) | Verified via `.\scripts\hermes-probe.ps1` (`isolation_verified: true`, `attached_tools: []`, warm reuse ~75 ms), `test_ai_and_hermes.py`, and `docs/PERFORMANCE.md`. Cold start (`8.4–10.8 s`) mitigated via async startup + warm reuse. Live corporate LiteLLM endpoint awaits corporate validation. |
| Corporate LiteLLM OpenAI-Compatible Client (TLS CA bundle, capability detection, SSE streaming, non-tool-calling fallback, opt-in direct fallback) | **Simulation tested** | Verified against loopback `127.0.0.1` OpenAI-compatible mock server (`test_ai_and_hermes.py`, Scenario 29). Live corporate LiteLLM gateway + internal CA TLS await corporate workstation verification (`docs/REAL_ENVIRONMENT_VALIDATION.md`). |
| Virtual Identities (`jarvis@ai.invalid` + 5 optional roles), Safe Local Capture, Mixed-Recipient Guard, Local Assistant Inbox, Phase 1 MVP Pipeline | **Simulation tested** | Full EN + FA MVP pipeline, idempotent replay, prompt-injection rejection, and mixed-recipient blocking verified (`tests/test_messaging_and_mvp.py`, Scenarios 1–8, 15, 20–21). |
| Proactive Intelligence Engine (all 8 services: Commitments, Follow-ups, Contradictions, Meeting Prep, Risks, Briefings, Personal Knowledge Q&A, Preferences) | **Simulation tested** | Verified across `tests/test_intelligence.py` and Scenarios 13–14. |
| Windows Named Pipe IPC (`\\.\pipe\Jarvis_<UserSID>`, Owner-SID DACL, 4-byte LE JSON framing) | **Real environment verified** | Real Win32 overlapped named pipes tested end-to-end (`tests/test_ipc_and_diagnostics.py`, `tests/test_app_and_ui.py`). |
| 28-Check Diagnostic Center & Fail-Closed Zero-Secret ZIP Exporter | **Real environment verified** | Verified in `tests/test_ipc_and_diagnostics.py`, Scenario 28, and standalone `Jarvis.exe --diagnose` / `--export-diagnostics` producing verified zero-secret `release/Jarvis-Diagnostics.zip`. |
| Enterprise Localhost Dashboard UI (RTL/LTR, Token Auth, CSP, SSE Streaming + Cancel) & Win32 System Tray | **Real environment verified** (headless/loopback HTTP + Win32 tray API) | Verified in `tests/test_app_and_ui.py` and `node --check src/jarvis/ui/static/app.js`. |
| Classic Outlook Read-Only Environment & Bitness Validator (`adapters/outlook/validator.py`) | **Real environment verified** | Verified read-only detection of `OUTLOOK.EXE` (`16.0.20625.20232`, `x64`, `running=False`, `session_id=1`) without launching Outlook. |
| Classic Outlook COM Adapter (`adapters/outlook/com_adapter.py`, `adapters/outlook/msg_builder.py`: calendar read, MS-OXMSG received `IPM.Note` `.msg` delivery to dedicated Local PST `Jarvis Local`, threaded `RE:` nudges, real drafts, restart recovery) | **Implemented** / **Simulation tested** | Real Win32 OLE2 `.msg` binary generation/readback + mock `OpenSharedItem` COM + end-to-end threaded EN/FA tests complete (`test_adapters_and_simulation.py`, `test_outlook_inbox_delivery.py`, Scenarios 18–19); live corporate Outlook/Exchange session verification pending. |
| Classic Outlook C# VSTO Add-in (`adapters/outlook_addin/`) | **Implemented** / **Blocked** (compilation) | Complete C# (.NET 4.8) source, valid `JarvisRibbon.xml`, and `register-addin.ps1` verified structurally (`test_adapters_and_simulation.py`). Compiling binary `.vsto`/`.dll` requires Visual Studio 2022 + Office/SharePoint workload (not installed on build host). |
| Corporate Jira Server/DC REST Adapter (`adapters/jira/client.py`, dynamic custom field mappings, read-only guard) | **Implemented** / **Simulation tested** | Verified with mocked HTTP responses (`test_adapters_and_simulation.py`, Scenario 22); live corporate Jira Server/DC & custom field IDs pending corporate validation. |
| Corporate SQL Server Adapter (`adapters/sqlserver/client.py`, approved-view whitelist, Windows Auth) | **Implemented** / **Simulation tested** / **Known limitation** (`pyodbc` optional) | Verified with fake DB-API connectors (`test_adapters_and_simulation.py`); `pyodbc` + ODBC Driver 17/18 + live corporate SQL Server pending corporate validation. |
| PI Planner Integration (`adapters/pi_planner/interface.py`) | **Implemented** (stub/contract) | Clean interface + simulation mock implemented; real API integration deferred beyond `v0.1.0`. |
| Standalone Windows Executable (`release/dist/Jarvis/Jarvis.exe`) | **Real environment verified** | Built with PyInstaller `6.21.0` via `.\scripts\build.ps1` and smoke-tested (`--version`, `--diagnose`, `--export-diagnostics`). |
| Windows Installer (`release/Jarvis-Setup.exe` via `installer/Jarvis.iss`) | **Implemented** / **Blocked** (`ISCC.exe` absent) | Production-ready `installer/Jarvis.iss` + `scripts/package.ps1` ready. **NOT built** on this machine because Inno Setup 6 (`ISCC.exe`) is not installed (`SKIPPED: Inno Setup 6 (ISCC.exe) not installed`; no placeholder `.exe` created). |
| Outlook `SenderEmailAddress` COM write & Windows Session 0 COM | **Known limitation** | Mitigated via MS-OXMSG received `.msg` (`OpenSharedItem`) with `PostItem` fallback (isolated `local_pst` only) and interactive desktop session execution. |
| Computer Powered Off / Logged Out Reminder Firing | **Known limitation** | Missed reminders fire cleanly (once each) upon restart; documented in `docs/KNOWN_LIMITATIONS.md`. |
