# Phase 0 Feasibility & Environment Verification Report

This report records the exact Phase 0 technical feasibility findings on the build/development machine and classifies every Outlook, Hermes, AI, integration, and packaging capability using strict verification labels.

## Build / Verification Host Snapshot

| Property | Verified Value |
| --- | --- |
| Operating System | Windows 11 (`10.0.26300`, AMD64) |
| Python Runtime | Python `3.14.5` (64-bit) |
| SQLite | `3.50.4` with FTS5 enabled |
| Core Python Packages | `pywin32 312`, `jdatetime 5.2.0`, `tzdata 2026.2`, `requests 2.34.0`, `urllib3 2.7.0`, `PyInstaller 6.21.0` |
| Optional `pyodbc` | Not installed on build machine |
| Node.js | `v26.5.0` (used for `node --check` on `app.js`) |
| Hermes Agent Installed | Nous Research Hermes Agent `v0.23.6` (commit `a6d60eda2aa6d0bf59189a79647ca8e35600a141`, MIT License) under `%LOCALAPPDATA%\hermes` |
| Classic Outlook (`OUTLOOK.EXE`) | Detected by read-only `adapters.outlook.validator` (`16.0.20625.20232`, `x64`, `running=False`, `addin_registered=False`, `can_automate_com=False`); no corporate Exchange profile active on build host |
| Visual Studio / MSBuild (.NET Framework 4.8 VSTO) | Not installed on build machine |
| Inno Setup 6 (`ISCC.exe`) | Not installed on build machine |
| Corporate Network Services (LiteLLM, Exchange, Jira Server/DC, SQL Server) | Not accessible from build machine |

## Capability Classification Matrix

Every capability is classified strictly into one of five states:

- **Verified in the available environment**: Tested with real runtime execution on this machine.
- **Implemented but awaiting real Outlook verification**: Complete production code implemented and unit/simulation-tested, awaiting interactive Classic Outlook + Exchange validation on a corporate workstation.
- **Simulated only**: Exercised via deterministic mocks/sample data; real corporate backend not reachable on build machine.
- **Technically unsupported**: Blocked by Microsoft Outlook / Windows platform constraints; documented architectural mitigation implemented.
- **Blocked by an external dependency**: Requires an external build tool or corporate IT asset not present on this build machine.

| Capability | Classification | Evidence & Architectural Notes |
| --- | --- | --- |
| Hermes Agent `v0.23.6` isolated child worker (JSONL RPC over stdio) | **Verified in the available environment** | Verified via `scripts/hermes-probe.ps1`, `tests/test_ai_and_hermes.py`, and `docs/PERFORMANCE.md`: `attached_tools == []`, isolated `HERMES_HOME`, `HERMES_DISABLE_LAZY_INSTALLS=1`, warm latency ~75–221 ms, clean artifact purge. |
| Hermes Agent `v0.23.6` noninteractive CLI (`hermes chat --format stream-json --safe-mode`) | **Verified in the available environment** | Implemented in `HermesWorkerSupervisor.run_hermes_cli_probe(...)` with isolated env and `--query-file -`. |
| Windows DPAPI secret storage & current-user ACL tightening | **Verified in the available environment** | Real Win32 `crypt32.dll` `CryptProtectData`/`CryptUnprotectData` and `win32security` DACLs verified in `tests/test_core_and_storage.py`. |
| Windows Named Pipe IPC (`\\.\pipe\Jarvis_<SID>`, Owner-SID DACL) | **Verified in the available environment** | Real Win32 overlapped named pipes + 4-byte LE JSON framing verified in `tests/test_ipc_and_diagnostics.py`. |
| SQLite WAL + FTS5 + Versioned Migrations (`1 -> 2 -> 3`) + `ActionLedger` + Backup/Restore | **Verified in the available environment** | Verified across `tests/test_core_and_storage.py`, `tests/test_memory.py`, `tests/test_required_30_scenarios.py`, and 10k-record benchmarks. |
| Persian RTL + ZWNJ preservation + Jalali calendar (`jdatetime`) + `Asia/Tehran` Sat–Wed working days | **Verified in the available environment** | Verified in `tests/test_core_and_storage.py`, `tests/test_scheduling.py`, `tests/test_messaging_and_mvp.py`, `tests/test_required_30_scenarios.py`. |
| PolicyGateway (Autonomy 1–5), SHA-256 bound approvals, EN/FA Prompt Injection Defense, Executable Attachment Blocking | **Verified in the available environment** | Verified outside the LLM in `tests/test_security.py` and `tests/test_required_30_scenarios.py`. |
| Enterprise Localhost Dashboard UI + Win32 System Tray + 28-Check Diagnostic Center + Zero-Secret ZIP Exporter | **Verified in the available environment** | Verified in `tests/test_ipc_and_diagnostics.py`, `tests/test_app_and_ui.py`, and standalone `Jarvis.exe --diagnose` / `--export-diagnostics`. |
| Standalone Windows executable packaging (`release/dist/Jarvis/Jarvis.exe`) | **Verified in the available environment** | Built with PyInstaller 6.21.0 via `scripts/build.ps1` and smoke-tested (`--version`, `--diagnose`, `--export-diagnostics`). |
| Classic Outlook read-only environment & bitness validator (`adapters/outlook/validator.py`) | **Verified in the available environment** | Verified read-only detection of `OUTLOOK.EXE` (`16.0.20625.20232`, `x64`), bitness matching, process state, session ID (`1`), and HKCU add-in keys without launching Outlook. |
| Classic Outlook COM adapter (`adapters/outlook/com_adapter.py`: calendar read, local PST `Jarvis Local` / `Jarvis Inbox`, real draft creation, virtual recipient stripping, restart recovery) | **Implemented but awaiting real Outlook verification** | Full pywin32 COM implementation + mock COM tests complete; requires active corporate Classic Outlook + Exchange session for live verification. |
| Classic Outlook VSTO Add-in source (`adapters/outlook_addin/*.cs`, `JarvisRibbon.xml`, `register-addin.ps1`) | **Implemented but awaiting real Outlook verification** (and **Blocked by an external dependency** for compilation) | Complete C# source for `Forward to Jarvis`, `Reply to Jarvis`, `LocalInstructionPane`, `NamedPipeClient`, and `MixedRecipientGuard` (`ItemSend` OFF by default). Compilation requires Visual Studio 2022 + Office/SharePoint workload (.NET Framework 4.8) and corporate code-signing certificate. |
| Spoofing `SenderEmailAddress` on unsent Outlook `MailItem` via COM | **Technically unsupported** | Classic Outlook COM restricts setting `SenderEmailAddress` on unsent `MailItem`s and syncing virtual items to Exchange risks NDR bounces. Mitigation: Jarvis writes local-only `PostItem`s in a dedicated local PST store (`Jarvis Local` -> `Jarvis Inbox`) and displays native threads inside Jarvis's local Assistant Inbox UI. |
| Outlook COM automation inside Windows Session 0 (Windows Service) | **Technically unsupported** | Microsoft explicitly does not support Office/Outlook COM automation in non-interactive Session 0. Mitigation: Jarvis runs strictly in the interactive user session (Tray / `HKCU Run`) and `OutlookValidator` flags `COM_SESSION_0_BLOCKED`. |
| Automatic `ItemSend` interception as the default capture path | **Implemented but awaiting real Outlook verification** (intentionally disabled by default) | `allow_itemsend_interception = False` by default because Outlook disables misbehaving/slow add-ins and unhandled `ItemSend` paths risk accidental SMTP bounces for `@ai.invalid`. Default path is explicit local `Forward to Jarvis` / `Reply to Jarvis` actions. |
| Corporate LiteLLM HTTPS gateway + corporate CA TLS + real model latency | **Simulated only** | HTTP client, CA bundle loading, SSE streaming, capability probing, and non-tool-calling JSON fallback verified against local loopback OpenAI-compatible mock servers; corporate endpoint latency remains `UNVERIFIED`. |
| Corporate Jira Server/DC REST API (v2/v3, dynamic custom field mappings, SSO detection) | **Simulated only** | `RealJiraAdapter` tested with mocked HTTP responses; live corporate Jira Server/DC connectivity and custom field mapping IDs await corporate validation. |
| Corporate SQL Server read-only approved views (`pyodbc` + Windows Integrated Auth) | **Simulated only** (and **Blocked by an external dependency** for `pyodbc` wheel/ODBC Driver on build host) | Whitelist-only `RealSqlServerAdapter` tested with fake DB-API connectors; real corporate SQL Server execution requires `pyodbc` + ODBC Driver 17/18 on the corporate workstation. |
| PI Planner integration (`adapters/pi_planner/interface.py`) | **Simulated only** | Contract interface and stub/mock adapter implemented; real PI Planner API integration is intentionally out-of-scope for v0.1.0. |
| Compiled Windows Installer (`release/Jarvis-Setup.exe`) | **Blocked by an external dependency** | Production-ready `installer/Jarvis.iss` is complete, but Inno Setup 6 (`ISCC.exe`) is not installed on this build machine; `scripts/package.ps1` honestly skips installer compilation rather than producing a placeholder `.exe`. |

## Key Phase 0 Architectural Discoveries

1. **Offline Hermes Execution (`HERMES_DISABLE_LAZY_INSTALLS=1`)**: Hermes Agent v0.23.6 includes an on-demand package manager (`pm`) that may attempt lazy installs if optional extras are referenced. Setting `HERMES_DISABLE_LAZY_INSTALLS=1` alongside `HERMES_SAFE_MODE=1`, `HERMES_IGNORE_USER_CONFIG=1`, `HERMES_IGNORE_RULES=1`, `enabled_toolsets=[]`, and `disabled_toolsets=list(TOOLSETS.keys())` guarantees fully offline operation with zero network downloads and `attached_tools == []`.
2. **Hermes Cold-Start vs Warm-Reuse Profile**: Cold-starting the isolated Hermes v0.23.6 child process takes ~5.4–10.8 seconds (`AIAgent` import + OpenAI client initialization), while warm reuse drops Hermes worker overhead to ~75–221 ms (see `docs/PERFORMANCE.md`). Therefore, Jarvis starts Hermes asynchronously in the background and reuses one warm worker across requests.
3. **Zero-Config Isolation**: Even when the developer has a personal Hermes installation under `%LOCALAPPDATA%\hermes`, overriding `HERMES_HOME`, `LOCALAPPDATA`, `APPDATA`, `USERPROFILE`, `HOME`, `XDG_*`, and scrubbing provider API env keys prevents Jarvis from ever reading or mutating personal Hermes files.
