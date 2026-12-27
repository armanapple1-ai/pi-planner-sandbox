# Project Jarvis — Local-First Enterprise AI Assistant for Classic Microsoft Outlook

See the [v0.2 Classic Outlook pilot and local AI handoff](docs/OUTLOOK_V02_PILOT.md) for setup, safety checks and rollback.

**Jarvis** (`v0.2.0`) is a standalone, local-first Windows desktop autonomous AI assistant built for Classic Microsoft Outlook and corporate enterprise workflows. It combines a safe virtual email identity (`jarvis@ai.invalid`), an isolated **Nous Research Hermes Agent v0.23.6** reasoning worker, OpenAI-compatible corporate **LiteLLM** integration, persistent SQLite + FTS5 hybrid memory, English + Persian/Jalali natural-language scheduling, proactive intelligence, and strict security boundaries enforced outside the LLM.

---

## Core Architecture & Safety Guarantees

- **Safe Virtual Identity & Local Capture**: Default workflow uses explicit **Forward to Jarvis** / **Reply to Jarvis** actions (`adapters/outlook_addin/`) over a current-user-SID Windows Named Pipe (`\\.\pipe\Jarvis_<UserSID>`). Never sends virtual mail over SMTP, never creates mailbox drafts for captures, keeps `ItemSend` interception **off** by default, blocks mixed virtual+real recipients, and shows `"Queued"` only after durable SQLite commit.
- **Isolated Hermes Agent v0.23.6 Coordinator**: Runs pinned Hermes Agent `v0.23.6` (`a6d60eda2aa6d0bf59189a79647ca8e35600a141`, MIT License) in a dedicated child worker with isolated `HERMES_HOME`, `HERMES_DISABLE_LAZY_INSTALLS=1`, and verified **`attached_tools == []`** (`0` tools). Hermes never receives Outlook, Jira, SQL, or database credentials.
- **Policy Enforcement Outside the LLM**: `PolicyGateway` enforces Autonomy Levels 1–5 (`OBSERVER`..`DELEGATE`), SHA-256 payload-bound single-use approvals (`ApprovalManager`), bilingual EN/FA prompt-injection defense (`PromptDefense`), executable/ADS attachment blocking, and atomic idempotent commits (`ActionLedger`).
- **Local-First Enterprise Privacy**: Windows DPAPI secret storage (`secrets.dpapi.json`), owner-only NTFS ACLs, zero plaintext secrets in `config.json`, zero cloud AI fallback, zero telemetry, configurable corporate CA bundles with TLS verification enabled by default, and a fail-closed zero-secret diagnostic ZIP exporter.
- **Persian RTL, Jalali Calendar & Working Days**: Whole-text RTL/LTR direction detection, Persian ZWNJ preservation, Gregorian + Jalali (`jdatetime`) dates, `Asia/Tehran` timezone (`tzdata`), and configurable Saturday–Wednesday working days with holidays.
- **Strict Simulation vs Production Separation**: Full deterministic Simulation Mode (`samples/` EN/FA emails, Jira issues, meetings, SQL datasets) for zero-risk local demos and testing; Production Mode strictly forbids simulated adapters or `SimulatorCoordinator` (`PRODUCTION_MOCK_FORBIDDEN`).

---

## Quick Start

### 1. Verify Environment
```powershell
.\scripts\bootstrap.ps1
```

### 2. Run Full Verification Suite (137 Tests + JS Syntax Check, 0 Warnings)
```powershell
.\scripts\test.ps1
```

### 3. Run Isolated Hermes v0.23.6 Probe (Zero Real Mail, Zero Attached Tools)
```powershell
.\scripts\hermes-probe.ps1
```

### 4. Launch Jarvis in Simulation Mode
```powershell
# Interactive desktop window (Edge --app) + Win32 System Tray:
.\scripts\run-simulation.ps1

# Headless (prints authenticated localhost dashboard URL & pipe name):
.\scripts\run-simulation.ps1 -Headless
```

### 5. Build Standalone `Jarvis.exe` & Release Artifacts
```powershell
.\scripts\build.ps1
.\release\dist\Jarvis\Jarvis.exe --version
.\release\dist\Jarvis\Jarvis.exe --data-dir "$env:TEMP\jarvis-smoke" --mode simulation --diagnose

# Full packaging (Jarvis.exe, Jarvis-Source.zip, zero-secret Jarvis-Diagnostics.zip, SHA256SUMS.txt, and Jarvis-Setup.exe when ISCC.exe is installed):
.\scripts\package.ps1
```

---

## Simulation Mode vs Production Mode

| Dimension | Simulation Mode (`--mode simulation`) | Production Mode (`--mode production`) |
| --- | --- | --- |
| Outlook / Jira / SQL / PI Planner | Deterministic `simulation/mocks.py` backed by `samples/*.json` | Real adapters (`adapters/outlook/`, `adapters/jira/`, `adapters/sqlserver/`); simulated adapters raise `PRODUCTION_MOCK_FORBIDDEN` |
| Coordinator Backend | `SimulatorCoordinator` (or Hermes/LiteLLM when configured) | `HermesCoordinator` (default) or opt-in `DirectLiteLLMCoordinator`; `SimulatorCoordinator` strictly forbidden |
| Network Calls | Zero external network required | Corporate internal endpoints only (LiteLLM, Jira, SQL Server); zero public cloud fallback |
| Purpose | Offline demos, regression testing, onboarding, safe UI exploration | Real corporate workstation operation after completing `docs/REAL_ENVIRONMENT_VALIDATION.md` |

---

## PowerShell 5.1 Lifecycle Scripts (`scripts/`)

| Script | Purpose |
| --- | --- |
| `scripts/bootstrap.ps1` | Verifies Python 3.14, SQLite FTS5, core packages, PyInstaller, Node.js, Hermes v0.23.6, Outlook validator, optional `pyodbc`, ISCC, and MSBuild. |
| `scripts/build.ps1` | Compiles all Python sources, runs `node --check` on `app.js`, validates `JarvisRibbon.xml`, and builds `release\dist\Jarvis\Jarvis.exe` via PyInstaller. |
| `scripts/test.ps1` | Runs `py -W default -W error::ResourceWarning -m unittest discover -s tests -v` and `node --check`; optional `-ReportPath release\TEST_REPORT.md`. |
| `scripts/run-dev.ps1` | Launches Jarvis in development mode under `%LOCALAPPDATA%\Jarvis-Dev`. |
| `scripts/run-simulation.ps1` | Launches Jarvis in Simulation Mode with EN/FA sample datasets and prints the authenticated dashboard URL. |
| `scripts/diagnose.ps1` | Runs the 28-check Diagnostic Center and optionally exports a sanitized ZIP (`-ExportZip`). |
| `scripts/hermes-probe.ps1` | Runs an isolated, redacted Hermes v0.23.6 probe without real mail (supports corporate `-BaseUrl` / `-ApiKeyEnvVar`). |
| `scripts/benchmark.ps1` | Runs reproducible Section 15 benchmarks (`-IncludeHermesLocal` / `-CorporateMode`). |
| `scripts/backup.ps1` | Creates an online SQLite backup + `.manifest.json` SHA-256 verification manifest. |
| `scripts/restore.ps1` | Verifies backup checksum & integrity and restores `jarvis.db` safely. |
| `scripts/package.ps1` | Builds & smoke-tests `Jarvis.exe`, creates `Jarvis-Source.zip` & zero-secret `Jarvis-Diagnostics.zip`, compiles `Jarvis-Setup.exe` if Inno Setup 6 (`ISCC.exe`) is present (otherwise logs `SKIPPED`), and writes `SHA256SUMS.txt` + `RELEASE_MANIFEST.json`. |

---

## Documentation Index

- **Status & History**: [PROJECT_STATUS.md](PROJECT_STATUS.md) · [CHANGELOG.md](CHANGELOG.md) · [AGENTS.md](AGENTS.md)
- **Architecture & Feasibility**: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/PHASE0_FEASIBILITY.md](docs/PHASE0_FEASIBILITY.md) · [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) · [docs/SECURITY.md](docs/SECURITY.md)
- **AI & Corporate Integrations**: [docs/HERMES_INTEGRATION.md](docs/HERMES_INTEGRATION.md) · [docs/AI_PROVIDER_INTEGRATION.md](docs/AI_PROVIDER_INTEGRATION.md) · [docs/OUTLOOK_INTEGRATION.md](docs/OUTLOOK_INTEGRATION.md) · [docs/CONFIGURATION.md](docs/CONFIGURATION.md)
- **Build, Install & Operations**: [docs/DEVELOPMENT_GUIDE.md](docs/DEVELOPMENT_GUIDE.md) · [docs/BUILD.md](docs/BUILD.md) · [docs/INSTALLATION.md](docs/INSTALLATION.md) · [installer/README.md](installer/README.md) · [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)
- **Verification, Benchmarks & Handoff**: [docs/TESTING.md](docs/TESTING.md) · [docs/PERFORMANCE.md](docs/PERFORMANCE.md) · [docs/REAL_ENVIRONMENT_VALIDATION.md](docs/REAL_ENVIRONMENT_VALIDATION.md) · [docs/LOCAL_AI_HANDOFF.md](docs/LOCAL_AI_HANDOFF.md) · [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md)
- **Release Evidence**: [release/TEST_REPORT.md](release/TEST_REPORT.md) · [release/SHA256SUMS.txt](release/SHA256SUMS.txt) · [release/RELEASE_MANIFEST.json](release/RELEASE_MANIFEST.json)
