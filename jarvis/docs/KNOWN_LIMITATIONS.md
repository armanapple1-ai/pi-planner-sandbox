# Jarvis Known Limitations & Environmental Boundaries

This document provides an honest, complete catalog of current limitations, unverified corporate dependencies, and platform constraints in Jarvis `v0.2.0`.

---

## 1. Corporate Integrations Not Yet Verified Live on Build Host

The following subsystems are **implemented and tested with deterministic mocks / loopback HTTP servers**, but could not be verified against live corporate infrastructure from the build machine (see `docs/REAL_ENVIRONMENT_VALIDATION.md`):

1. **Classic Microsoft Outlook + Corporate Exchange**:
   - Read-only `adapters.outlook.validator` verified `OUTLOOK.EXE` (`16.0.20625.20232`, `x64`) is present on the build machine, but Outlook is not running and no corporate Exchange mailbox/profile is configured.
   - Live COM session attachment, local PST `"Jarvis Local"` `PostItem` creation, calendar sync, and live VSTO Named Pipe capture await corporate workstation validation.
2. **Corporate LiteLLM Gateway & Internal CA TLS**:
   - Client HTTP/SSE streaming, capability probing, CA bundle passing, and non-tool-calling fallback are verified against local `127.0.0.1` mock endpoints, not against the live corporate LiteLLM gateway or corporate proxy/TLS chain.
   - All corporate production latencies in `docs/PERFORMANCE.md` Section 3 are honestly marked **`UNVERIFIED`**.
3. **Corporate Jira Server / Data Center**:
   - `RealJiraAdapter` is verified against mocked HTTP responses; live corporate Jira Server/DC REST connectivity, SSO behavior, and corporate `customfield_*` mappings remain to be populated and verified on the corporate network.
4. **Corporate SQL Server & Optional `pyodbc` Dependency**:
   - `pyodbc` is **not installed** on the build host (`bootstrap.ps1` reports `[OPTIONAL-MISSING]`).
   - `RealSqlServerAdapter` approved-view whitelist, parameter binding, row capping, and ODBC connection-string escaping are verified via fake DB-API connectors; live corporate SQL Server execution requires installing `pyodbc` + `ODBC Driver 17/18 for SQL Server` on the corporate host.
5. **PI Planner Adapter (`adapters/pi_planner/interface.py`)**:
   - Implemented as a clean adapter contract and simulation stub (`adapter_mode = "stub"`). Live PI Planner integration is intentionally deferred beyond `v0.1.0`.

---

## 2. External Build / Packaging Tool Dependencies Absent on Build Host

1. **Windows Installer (`release\Jarvis-Setup.exe`) Requires Inno Setup 6 (`ISCC.exe`)**:
   - Complete `installer\Jarvis.iss` is included and `.\scripts\package.ps1` compiles it automatically when `ISCC.exe` is present.
   - Because `ISCC.exe` is **not installed** on this build machine, `release\Jarvis-Setup.exe` was **not** built (and no fake/placeholder `.exe` was created). The real standalone PyInstaller executable `release\dist\Jarvis\Jarvis.exe` **is** built and smoke-tested.
2. **Classic Outlook C# VSTO Add-in (`adapters\outlook_addin\`) Is Source-Only**:
   - Visual Studio 2022 (`Office/SharePoint development` workload + `.NET Framework 4.8 Developer Pack`) and MSBuild are **not installed** on this build machine.
   - Complete C# source, `.csproj`, valid `JarvisRibbon.xml`, and `register-addin.ps1` are shipped ready for compilation (`Release|x64` or `Release|x86` matching corporate Outlook) and corporate code signing.
3. **Code Signing Certificates**:
   - Neither `Jarvis.exe` nor the VSTO add-in is Authenticode-signed by this repository. Corporate IT deployment under AppLocker/WDAC/SmartScreen/Outlook Trust policies requires signing with a corporate certificate (see `docs/BUILD.md`).

---

## 3. Platform & Architectural Constraints

1. **Outlook COM `SenderEmailAddress` Write Restriction -> Received `.msg` (`OpenSharedItem`) & Local PST Fallback**:
   - Classic Outlook COM does not allow setting `SenderEmailAddress` directly on unsent `MailItem`s created via `CreateItem(olMailItem)`.
   - Received .msg import targets the dedicated local PST only. PostItem fallback requires ribbon Reply.
   - Note: Live `OpenSharedItem` behavior against a corporate Exchange/Outlook profile still awaits corporate workstation validation (currently verified with real OLE2 `.msg` binary readback + fake `OpenSharedItem` COM doubles).
2. **Windows Session 0 Restriction for Outlook COM**:
   - Microsoft does not support Outlook COM inside Windows Services (Session 0). Jarvis runs strictly in the user's interactive desktop session; `OutlookValidator` blocks COM in Session 0 (`COM_SESSION_0_BLOCKED`).
3. **Outlook `ItemSend` Interception Disabled by Default**:
   - Native Send requires the loaded add-in. Outlook may autosave drafts to Exchange. Without the add-in Outlook may transmit virtual mail. Use the ribbon when unsure. Text only, 4 MiB serialized frame limit. Inline replies may stay open. No automatic PST replay after outages. See [pilot](OUTLOOK_V02_PILOT.md).
4. **Computer Powered Off / User Logged Out Recovery Semantics**:
   - Because Jarvis runs as a local per-user desktop process (not a remote cloud server), reminders or scheduled evaluations due while the PC is powered off, asleep, or logged out **cannot fire until the user signs back in and Jarvis restarts**.
   - Upon restart, `PersistentScheduler` recovers missed due reminders cleanly and fires each missed notification **exactly once** (verified in Scenario 8 and `tests/test_scheduling.py`).
5. **Hermes Agent `v0.23.6` Cold-Start Latency**:
   - Measured cold launch of the isolated Hermes v0.23.6 worker + first `run_conversation` takes `8.4–10.8 s` (`docs/PERFORMANCE.md` Section 2.3 & Section 4 gap report), exceeding the 3 s interactive reminder target if launched synchronously.
   - Mitigation implemented: Jarvis starts Hermes asynchronously in the background (`start_hermes_async=True`), reuses one warm worker across requests (dropping Hermes worker overhead to ~75–221 ms), and keeps deterministic commands, 10k-record local FTS5 search, and due reminders completely independent of Hermes startup.
6. **Optional Embedding Model**:
   - Hybrid retrieval (`HybridRetriever`) works 100% locally with SQLite FTS5 BM25 + entity graph + recency/confidence/pinned scoring when `litellm.embedding_model` is blank; semantic vector cosine similarity activates only when a corporate embedding model is configured and supported.
7. **Desktop App Window Console Mode**:
   - `installer/Jarvis.spec` currently sets `console=True` so CLI commands (`Jarvis.exe --version`, `--diagnose`, `--export-diagnostics`, `--backup`, `--restore`) emit clean stdout in PowerShell. Corporate IT distributions wanting a zero-console GUI-only tray binary can build a companion `console=False` launcher target.

## Persian Writing

The mandatory skill applies to production Hermes generation. Deterministic templates, local commands, simulation and an explicitly selected direct LiteLLM backend do not run the Hermes skill. Only inline SKILL.md instructions are loaded. Linked references, scripts and tools are excluded. The loopback check verifies instruction delivery. A workstation review is still needed to evaluate Persian prose quality.
