# Real Corporate Environment Validation Checklist

See the [v0.2 Classic Outlook pilot and local AI handoff](OUTLOOK_V02_PILOT.md) for setup, safety checks and rollback.

Because corporate Microsoft Outlook/Exchange, internal LiteLLM gateways, corporate Jira Server/DC, and corporate SQL Server are not reachable from the development build machine, run this step-by-step checklist on a corporate Windows workstation before general rollout.

> **Safety Rule**: Perform initial validation with a non-production test mailbox or synthetic test emails first, with `outlook.allow_itemsend_interception = false`, `jira.read_only = true`, and `security.autonomy_level = 3`.

---

## Step 1: Pre-Flight Environment & Outlook Validator (Read-Only)

Run without launching Outlook:
```powershell
.\scripts\bootstrap.ps1
$env:PYTHONPATH = "src;."
py -m adapters.outlook.validator
```
Verify:
- [ ] Windows 10/11 x64 interactive desktop session (`interactive_session == true`, `session_id != 0`)
- [ ] Record exact `outlook_version` and `outlook_bitness` (`x64` or `x86`)
- [ ] Note whether `bitness_compatible` is `true` (if Outlook is `x86`, plan to compile VSTO add-in as `Release|x86`)

---

## Step 2: Compile, Sign & Register Classic Outlook VSTO Add-in

On a corporate developer machine with Visual Studio 2022 (`Office/SharePoint development` + `.NET Framework 4.8`):
1. Build `adapters\outlook_addin\JarvisOutlookAddIn.csproj` matching `outlook_bitness` (`Release|x64` or `Release|x86`).
2. Sign `JarvisOutlookAddIn.vsto` and DLLs with your corporate code-signing certificate.
3. Register per-user in HKCU:
   ```powershell
   .\adapters\outlook_addin\register-addin.ps1 -ManifestPath "file:///C:/path/to/JarvisOutlookAddIn.vsto|vstolocal"
   ```
4. Start Classic Outlook and verify:
   - [ ] `Jarvis.OutlookAddIn` appears under **File -> Options -> Add-ins -> Active Application Add-ins** (`LoadBehavior = 3`, NOT in `Disabled Items`)
   - [ ] **Forward to Jarvis** and **Reply to Jarvis** buttons appear on Explorer (`TabMail`) and Read Inspector (`TabReadMessage`)
   - [ ] Host setting `outlook.allow_itemsend_interception` remains false during baseline testing.

---

## Step 3: Local PST Separation & Safe Local Capture Verification

1. Attach a dedicated local PST data file named **`Jarvis Local`** in Outlook (separate from the corporate Exchange mailbox).
2. Start Jarvis (`Jarvis.exe --tray` or `.\scripts\run-dev.ps1 -Mode production`) and confirm Named Pipe `\\.\pipe\Jarvis_<UserSID>` is listening (`local_ipc_connectivity: ok`).
3. Select a synthetic test email in Outlook, click **Forward to Jarvis**, enter `"Remember this and remind me tomorrow at 10"`, and click Submit:
   - [ ] Outlook UI never freezes during capture
   - [ ] Pane shows `"Queued"` only after durable SQLite commit
   - [ ] Zero items appear in Exchange **Outbox**, **Sent Items**, or **Drafts**
   - [ ] Zero SMTP bounce / NDR arrives for `jarvis@ai.invalid`
   - [ ] Jarvis confirmation appears in Local Assistant Inbox (and optional local PST `Jarvis Local -> Jarvis Inbox` as a `PostItem` if enabled)
4. Test mixed-recipient protection:
   - [ ] Attempting a mixed recipient payload (`jarvis@ai.invalid` + real colleague) is blocked, strips `jarvis@ai.invalid`, and requires explicit user confirmation before creating a real-only draft
5. Test Outlook crash/restart recovery:
   - [ ] Close and reopen Classic Outlook while Jarvis stays running; verify Jarvis reconnects cleanly without crashing

---

## Step 4: Corporate LiteLLM Gateway & Corporate CA TLS Verification

1. Configure `litellm.base_url`, `litellm.default_model` / `fast_model` / `reasoning_model`, `litellm.ca_bundle_path` (corporate internal CA PEM), `litellm.verify_tls = true`, and save `litellm_api_key` in Dashboard **Settings** (DPAPI).
2. Click **Test AI Connection** (with capability probing):
   - [ ] TLS handshake succeeds with corporate CA (no `verify_tls = false` workaround)
   - [ ] `GET /v1/models` returns expected internal models
   - [ ] Capability flags recorded accurately (`native_tool_calling`, `structured_outputs`, `json_mode`, `streaming`, `embeddings`)
   - [ ] If a corporate model lacks native tool calling, confirm structured JSON fallback completes cleanly
   - [ ] Confirm `config.json` contains **zero** plaintext API keys

---

## Step 5: Isolated Hermes v0.23.6 Worker Verification (Zero Real Mail)

Run the redacted probe against the corporate LiteLLM endpoint using a temporary env var:
```powershell
$env:CORP_LITELLM_KEY = "<corporate-litellm-api-key>"
.\scripts\hermes-probe.ps1 -BaseUrl "https://litellm.corp.local/v1" -Model "<default-model>" -ApiKeyEnvVar "CORP_LITELLM_KEY"
Remove-Item Env:CORP_LITELLM_KEY
```
Verify:
- [ ] `"ok": true`, `"hermes_version": "v0.23.6"`, `"isolation_verified": true`, `"hermes_home_isolated": true`
- [ ] `"attached_tools": []` (`0` tools)
- [ ] Warm run 2 reuses the agent (`"warm_run_2_reused_agent": true`)
- [ ] `"isolated_artifacts_purged": true` and zero secrets appear in stdout
- [ ] Corporate firewall/offline check: confirm zero outbound internet/PyPI requests occur (`HERMES_DISABLE_LAZY_INSTALLS=1`)

---

## Step 6: Corporate Jira Server/DC Validation (Read-Only)

1. Query `GET https://<jira-host>/rest/api/2/field` with your PAT to discover corporate `customfield_*` IDs and populate `jira.custom_field_mappings` in Settings (zero hardcoded IDs).
2. Save `jira_token` in DPAPI SecretStore, set `jira.read_only = true`, `jira.verify_tls = true`, and configure `jira.ca_bundle_path`.
3. Verify:
   - [ ] Diagnostic check `jira_connectivity` reports `ok` (not an SSO HTML redirect)
   - [ ] Single-issue lookup and predecessor/successor link traversal return live corporate data
   - [ ] Any write attempt (`modify_jira_issue` / `create_jira_issue`) is rejected unless explicitly approved in Approval Center and read-only guard allows it

---

## Step 7: Corporate SQL Server Approved Views Validation

1. Install `pyodbc` and confirm `ODBC Driver 17 for SQL Server` (or `18`) is present.
2. Configure `sql_server.server`, `sql_server.database`, `sql_server.use_windows_auth = true`, and verify `sql_server.approved_views` matches granted views (`Jira_All_Issues`, `Jira_History`, `Jira_Linked_Issues`, `Jira_Sprints`, `Jira_Resource`, `Jira_Worklog`, `Jira_Predecessor_Successors`).
3. Verify:
   - [ ] Diagnostic check `sql_connectivity` reports `ok`
   - [ ] Registered parameterized query (`issues_by_sprint` / `team_capacity_summary`) succeeds within `query_timeout_seconds` and respects `max_rows`
   - [ ] Any arbitrary SQL string or unapproved view fails closed with `SQL_QUERY_REJECTED`

---

## Step 8: Corporate Performance Benchmark & Diagnostics Export Audit

1. Run the reproducible Section 15 benchmark in Corporate Mode:
   ```powershell
   .\scripts\benchmark.ps1 -CorporateMode -MemoryCount 10000 -WarmIterations 30 -ColdRuns 5 -OutputMd docs\PERFORMANCE.md
   ```
2. Export a sanitized diagnostics bundle and inspect every file inside:
   ```powershell
   .\scripts\diagnose.ps1 -Mode production -ExportZip .\tmp\corp-diag-check.zip
   ```
   - [ ] All 28 checks report expected production statuses
   - [ ] Zero API keys, PATs, passwords, real email bodies, attachments, or real email addresses appear anywhere inside the ZIP

---

## Step 9: Compile & Sign `Jarvis-Setup.exe` (When Inno Setup 6 Is Available)

On the corporate packaging host with Inno Setup 6 (`ISCC.exe`):
1. Stage signed VSTO binaries under `release\outlook_addin\` (optional).
2. Configure Inno Setup `SignTool` in `installer\Jarvis.iss`.
3. Run `.\scripts\package.ps1` and verify:
   - [ ] `release\Jarvis-Setup.exe` compiles cleanly and passes `Get-AuthenticodeSignature`
   - [ ] Fresh install, upgrade over existing `%LOCALAPPDATA%\Jarvis\jarvis.db` (confirm pre-upgrade backup created), repair, and uninstall (confirm data preservation when choosing **No**) all succeed without admin privileges.
