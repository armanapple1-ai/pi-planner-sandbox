# Local Corporate AI Coding Agent Handoff Runbook (10-Step Maintenance Protocol)

See the [v0.2 Classic Outlook pilot and local AI handoff](OUTLOOK_V02_PILOT.md) for setup, safety checks and rollback.

This runbook is written directly for the **local AI coding agent** operating inside the corporate network with access to real Classic Outlook, corporate Exchange, internal LiteLLM, Jira Server/DC, SQL Server, Visual Studio, and Inno Setup 6.

Follow these **10 steps in order** whenever investigating an incident, adapting an integration, or shipping a corporate fix.

---

## Step 1: Read Project Ground Truth First

Before editing any code, inspect:
1. `AGENTS.md` (invariants, architecture boundaries, non-negotiable security rules)
2. `PROJECT_STATUS.md` (what is verified vs awaiting corporate validation)
3. `docs/ARCHITECTURE.md` and `docs/KNOWN_LIMITATIONS.md`
4. `docs/TROUBLESHOOTING.md` (structured error codes)
5. `git status` and `git log --oneline -n 10`

Never assume a corporate feature has already been verified live unless `PROJECT_STATUS.md` marks it **Real environment verified**.

---

## Step 2: Capture Baseline Diagnostics & Environment State (Read-Only)

Never start by modifying production databases or Outlook settings. Run read-only checks first:
```powershell
.\scripts\bootstrap.ps1
.\scripts\diagnose.ps1 -ExportZip .\tmp\baseline-diagnostics.zip
$env:PYTHONPATH = "src;."
py -m adapters.outlook.validator
```
Inspect `diagnostic_report.json` inside the sanitized ZIP (guaranteed zero secrets) to pinpoint which of the 28 checks reported `error`, `degraded`, or `warning`, along with its exact `error_code` and `correlation_id`.

---

## Step 3: Back Up Existing User Data Before Any Live Experiment

Before testing any change against a real user's `%LOCALAPPDATA%\Jarvis` directory:
```powershell
.\scripts\backup.ps1 -DataDir "$env:LOCALAPPDATA\Jarvis" -Destination "$env:LOCALAPPDATA\Jarvis\backups"
```
Better yet, run all development and debugging against an isolated data directory (`--data-dir "$env:LOCALAPPDATA\Jarvis-Dev"` or `.\scripts\run-dev.ps1`) so live memories, reminders, objectives, and approvals are untouched.

---

## Step 4: Isolate the Failure Domain

Use the strict component separation built into Jarvis to avoid misdiagnosing root causes:
- **Hermes runtime vs Corporate LiteLLM**: Run `.\scripts\hermes-probe.ps1` (synthetic loopback first, then with `-BaseUrl` pointing at corporate LiteLLM). Never disable `hermes.isolation_strict` or relax `attached_tools == []` to "fix" an error.
- **Classic Outlook COM vs VSTO Add-in Named Pipe**: Check `adapters.outlook.validator` (`bitness_compatible`, `session_id`, `addin_disabled`, `LoadBehavior`) separately from `local_ipc_connectivity` (`\\.\pipe\Jarvis_<UserSID>`).
- **Jira / SQL Server vs Coordinator**: Test `RealJiraAdapter` / `RealSqlServerAdapter` directly in read-only mode. Check for corporate SSO HTML redirects (`JIRA_UNAVAILABLE`), missing `custom_field_mappings`, or missing `pyodbc`/ODBC Driver 17/18.
- **Policy / Approval blocks**: If `POLICY_DENIED`, `APPROVAL_REQUIRED`, or `APPROVAL_VOIDED` appears, inspect `audit_log` — these are intentional safety boundaries, not bugs to bypass.

---

## Step 5: Reproduce With a Failing Automated Test First (TDD)

Write a focused failing test under `tests/` using `SimulatedClock`, `tempfile.TemporaryDirectory`, and controlled mocks/loopback HTTP servers reproducing the exact corporate behavior (e.g., corporate proxy response, specific Jira custom field shape, Outlook COM error code, Persian phrasing edge case):
```powershell
$env:PYTHONPATH = "src;."
py -W default -W error::ResourceWarning -m unittest tests.<module> -v
```
Confirm the test fails for the expected reason before editing production code.

---

## Step 6: Implement the Minimal, Boundary-Respecting Fix

Respect every architectural invariant:
- **Zero plaintext secrets**: Never store tokens/passwords in `config.json` or logs; always use `SecretStore` (DPAPI) and `Redactor`.
- **Zero mocks in production**: Never fall back to `simulation/mocks.py` or `SimulatorCoordinator` when `config.mode == "production"`.
- **Zero LLM policy bypass**: Never move autonomy, approval, or untrusted-source checks into prompts; enforce strictly in `PolicyGateway` + `ActionLedger`.
- **Zero hardcoded Jira custom field IDs**: Map corporate fields exclusively via `config.jira.custom_field_mappings`.
- **Safe Outlook capture**: Keep `allow_itemsend_interception = false` by default unless corporate Outlook crash/disable resilience has been explicitly signed off; never write virtual items into Exchange stores.
- **SQLite migrations**: If a schema change is required, append a new numbered migration in `src/jarvis/storage/migrations.py`, increment `SCHEMA_VERSION`, and test old-data preservation + failure rollback. Never edit migrations `1`, `2`, or `3` in place.

---

## Step 7: Run Full Regression Suite & Isolated Hermes Probe

Verify zero regressions and zero `ResourceWarning`s across all 137+ tests and JS syntax checks:
```powershell
.\scripts\test.ps1 -ReportPath release\TEST_REPORT.md
.\scripts\hermes-probe.ps1
```
Both commands must exit `0` cleanly.

---

## Step 8: Rebuild Standalone Executable & Corporate Add-in / Installer

```powershell
.\scripts\build.ps1
.\release\dist\Jarvis\Jarvis.exe --version
.\release\dist\Jarvis\Jarvis.exe --data-dir "$env:TEMP\jarvis-verify" --mode simulation --diagnose
```
If C# VSTO files under `adapters\outlook_addin\` changed, recompile `JarvisOutlookAddIn.csproj` in Visual Studio (`Release|x64` or `Release|x86`), re-sign, and stage into `release\outlook_addin\`.
If Inno Setup 6 (`ISCC.exe`) is installed, run `.\scripts\package.ps1` to produce `release\Jarvis-Setup.exe`, `release\Jarvis-Source.zip`, `release\Jarvis-Diagnostics.zip`, `release\SHA256SUMS.txt`, and `release\RELEASE_MANIFEST.json`.

---

## Step 9: Validate in the Corporate Environment & Re-Benchmark

Run the relevant checks from `docs/REAL_ENVIRONMENT_VALIDATION.md` and, if performance-sensitive paths changed, update corporate benchmark numbers with:
```powershell
.\scripts\benchmark.ps1 -CorporateMode -OutputMd docs\PERFORMANCE.md
```
Never overwrite or conflate Simulation, Real Local Hermes, and Corporate Production numbers.

---

## Step 10: Update Documentation & Status Truthfully Before Committing

Update:
1. `PROJECT_STATUS.md` — promote items from `Implemented` / `Simulation tested` to `Real environment verified` **only** with verified command evidence.
2. `docs/KNOWN_LIMITATIONS.md` — remove resolved limitations and record any newly discovered corporate constraints.
3. `docs/TROUBLESHOOTING.md` & `docs/CONFIGURATION.md` — document any new error codes or config keys.
4. `CHANGELOG.md` — record user-visible fixes, schema version changes, and verification results.

Verify `git status` contains zero `.db`, `.env`, `secrets.dpapi.json`, or unredacted corporate logs before committing.
