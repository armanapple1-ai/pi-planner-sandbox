# Jarvis Development Guide

This guide explains how to set up, develop, run, test, and extend **Project Jarvis** cleanly on Windows 10/11 (x64).

## 1. Prerequisites

Run the environment check script from the repository root:

```powershell
.\scripts\bootstrap.ps1
```

Required for local development and testing:
- Windows 10 (1809+) or Windows 11 (x64)
- Python 3.14 (x64) with `py` launcher and SQLite FTS5 enabled
- Core Python packages: `pywin32`, `jdatetime`, `tzdata`, `requests`
- Node.js (for `node --check src/jarvis/ui/static/app.js`)

Optional (required only for specific workflows):
- `PyInstaller` (`6.21.0` verified) — building standalone `release\dist\Jarvis\Jarvis.exe`
- Nous Research Hermes Agent `v0.23.6` (`a6d60eda2aa6`) — isolated real Hermes coordinator testing & local Hermes benchmarks
- `pyodbc` + ODBC Driver 17/18 for SQL Server — live corporate SQL Server adapter
- Visual Studio 2022 + Office/SharePoint workload (.NET Framework 4.8) — compiling `adapters\outlook_addin\JarvisOutlookAddIn.csproj`
- Inno Setup 6 (`ISCC.exe`) — compiling `release\Jarvis-Setup.exe`

## 2. Running Locally

### Development Mode (isolated `%LOCALAPPDATA%\Jarvis-Dev`)
```powershell
# Interactive (opens Edge --app window + Win32 tray icon):
.\scripts\run-dev.ps1

# Headless (prints JSON startup summary with authenticated URL & pipe name):
.\scripts\run-dev.ps1 -Headless
```

### Full Simulation Mode (loads `samples/` EN/FA emails, Jira issues, meetings, SQL datasets)
```powershell
.\scripts\run-simulation.ps1
# Or headless:
.\scripts\run-simulation.ps1 -Headless
```

### CLI One-Shot Utilities
```powershell
$env:PYTHONPATH = "src;."
py -m jarvis --version
py -m jarvis --data-dir "$env:LOCALAPPDATA\Jarvis-Dev" --mode simulation --diagnose
py -m jarvis --data-dir "$env:LOCALAPPDATA\Jarvis-Dev" --mode simulation --export-diagnostics .\tmp\diag.zip
py -m jarvis --data-dir "$env:LOCALAPPDATA\Jarvis-Dev" --backup .\tmp\backups
```

## 3. Coding Conventions & Design Invariants

1. **Strict Time Injection (`Clock`)**: Never call `datetime.now()` directly inside business logic that affects scheduling, reminders, TTLs, or retries; accept `clock: Clock` (`SystemClock` in production, `SimulatedClock` in tests/simulation).
2. **Never Bypass `PolicyGateway` or `ActionLedger`**:
   - Every external/high-impact action must be evaluated by `PolicyGateway` outside the LLM.
   - Every durable mutation must commit via `ActionLedger.commit_operation(...)` with an idempotent `operation_id` and revision check where applicable.
3. **Database Migrations (`src/jarvis/storage/migrations.py`)**:
   - Never mutate an already-released migration function in place to upgrade existing databases.
   - Append a new numbered tuple `(N, name, callback)` to `MIGRATIONS`, increment `SCHEMA_VERSION`, and write a migration test verifying old-data preservation and rollback on failure.
   - Migration callbacks must use **only** the supplied `sqlite3.Connection` (no `commit()`, no filesystem writes, no network calls).
4. **Persian RTL & ZWNJ Discipline**:
   - Use `detect_text_direction(text)` (whole-text script balance, not first letter) and `preserve_zwnj(text)` from `src/jarvis/core/text_utils.py`.
   - Keep Jira keys, emails, and Latin codes isolated LTR (`dir="ltr"` / `unicode-bidi: isolate`) inside RTL Persian blocks.
5. **Secrets & Redaction**:
   - Never persist secrets in `config.json` (enforced by `_strip_secret_keys`); always store credentials via `SecretStore` (Windows DPAPI).
   - Never log raw API keys, PATs, passwords, or email bodies; pass error/log text through `Redactor`.
6. **Production No-Mock Invariant**:
   - Never attach `simulation/mocks.py` adapters or `SimulatorCoordinator` when `config.mode == "production"`. Violating this must raise `PRODUCTION_MOCK_FORBIDDEN`.
7. **Windows PowerShell 5.1 Script Compatibility**:
   - All `.ps1` scripts under `scripts/` and `adapters/outlook_addin/` must run on Windows PowerShell 5.1 (no `&&`/`||`, no PowerShell 7 ternary syntax, handle native stderr cleanly under `$ErrorActionPreference = "Stop"`).
8. **Zero-Warning Test Hygiene**:
   - Always close SQLite connections, HTTP sessions, sockets, and background threads cleanly. `.\scripts\test.ps1` runs with `-W default -W error::ResourceWarning`.

## 4. Adding a New Integration Adapter

1. Define or implement the protocol contract in `adapters/contracts.py` returning `AdapterStatus(name, state, message, details)` with `state` in `{"real", "simulated", "disconnected", "unsupported", "failed"}`.
2. Add configuration fields (non-secret only!) to a dedicated dataclass in `src/jarvis/core/config.py` and wire any secrets strictly through `SecretStore` aliases in `src/jarvis/app.py`.
3. Implement the real adapter under `adapters/<service>/` (read-only by default; any write must go through `PolicyGateway` + bound approval) and a matching deterministic simulator under `simulation/mocks.py`.
4. Register the adapter in `adapters/registry.py`, guaranteeing the mock is **never** instantiated in `production` mode.
5. Add a health check in `src/jarvis/diagnostics/checks.py` and unit + isolation tests in `tests/test_adapters_and_simulation.py`.
6. Update `docs/CONFIGURATION.md`, `docs/TROUBLESHOOTING.md`, `PROJECT_STATUS.md`, and `CHANGELOG.md`.

## 5. Verification Before Committing

```powershell
.\scripts\test.ps1
.\scripts\hermes-probe.ps1
.\scripts\build.ps1
```
