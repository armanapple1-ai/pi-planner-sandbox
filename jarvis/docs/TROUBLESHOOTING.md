# Jarvis Troubleshooting & Error Code Reference

See the [v0.2 Classic Outlook pilot and local AI handoff](OUTLOOK_V02_PILOT.md) for setup, safety checks and rollback.

Every Jarvis failure raises a structured `JarvisError` (`src/jarvis/core/errors.py`) containing `component`, `code`, `technical_message`, `user_message`, `likely_causes`, `suggested_actions`, `correlation_id`, and UTC `timestamp`.

## First Diagnostic Step

Run the 28-check Diagnostic Center before investigating individual errors:
```powershell
.\scripts\diagnose.ps1
# Or with standalone Jarvis.exe:
.\release\dist\Jarvis\Jarvis.exe --diagnose
```
To share sanitized diagnostics with support or the local corporate AI coding agent (guaranteed zero secrets, zero email bodies, zero attachments):
```powershell
.\scripts\diagnose.ps1 -ExportZip .\tmp\jarvis-diag.zip
```

---

## Structured Error Code Reference (`src/jarvis/core/errors.py` & Subsystems)

### Outlook & Local Capture

| Error Code | Component | Likely Causes | Corrective Actions |
| --- | --- | --- | --- |
| `OUTLOOK_COM_UNAVAILABLE` | `adapters.outlook` | Classic Outlook (`OUTLOOK.EXE`) is not installed, not running, crashed, or Jarvis was launched inside non-interactive Windows Session 0. | Launch Classic Outlook in the interactive desktop session; run `py -m adapters.outlook.validator`; use Simulation Mode on hosts without Outlook. |
| `OUTLOOK_ADDIN_DISABLED` | `adapters.outlook` | Outlook moved `Jarvis.OutlookAddIn` to `DisabledItems` or set `LoadBehavior = 0` after a slow load or crash. | In Classic Outlook go to **File -> Options -> Add-ins -> Manage: Disabled Items -> Go** and re-enable `Jarvis.OutlookAddIn`; re-run `adapters\outlook_addin\register-addin.ps1` to restore `LoadBehavior=3`. |
| `OUTLOOK_ARCHITECTURE_MISMATCH` | `adapters.outlook` | 32-bit (`x86`) Classic Outlook is installed alongside 64-bit (`x64`) Jarvis Python runtime. | Build the C# VSTO add-in targeting `Release|x86` so out-of-process Named Pipe capture works, or align Outlook/Jarvis bitness for in-proc COM calls. |
| `LOCAL_STORE_UNAVAILABLE` | `adapters.outlook` | Dedicated local PST store (`Jarvis Local`) is missing, detached, or read-only in the current Outlook profile. | Create/attach a local PST data file named `Jarvis Local` in Outlook (never point Jarvis local items to an Exchange store), or read Jarvis replies inside Jarvis's built-in Local Assistant Inbox UI. |
| `VIRTUAL_RECIPIENT_UNRESOLVED` | `messaging.identities` | Target virtual identity is not registered in `config.virtual_identity` or contains invalid format. | Verify `jarvis@ai.invalid` and optional identities (`memory@`, `scrum@`, `secretary@`, `analyst@`, `critic@ai.invalid`) in Settings. |

### Hermes Agent & Corporate LiteLLM AI

| Error Code | Component | Likely Causes | Corrective Actions |
| --- | --- | --- | --- |
| `HERMES_UNAVAILABLE` | `ai.hermes` | Hermes v0.23.6 is not installed under `%LOCALAPPDATA%\hermes`, explicit paths are wrong, Hermes is disabled in config, or `max_restarts` was exceeded. | Run `.\scripts\hermes-probe.ps1`; verify `hermes.hermes_repo_path` and `hermes.hermes_python_path`; or opt in to Direct LiteLLM (`litellm.allow_direct_fallback = true`). |
| `HERMES_ISOLATION_FAILED` | `ai.hermes` | Startup gate detected non-empty `attached_tools` or `HERMES_HOME` resolved outside `isolated_root`. | Do **not** disable `isolation_strict`; verify Hermes commit is pinned to `a6d60eda2aa6d0bf59189a79647ca8e35600a141` (`v0.23.6`) and run `.\scripts\hermes-probe.ps1`. |
| `HERMES_TIMEOUT` | `ai.hermes` | Hermes worker exceeded `hermes.startup_timeout_seconds` (cold start) or `hermes.request_timeout_seconds` (slow upstream LLM). | Increase timeouts in `config.hermes` if corporate LLM inference exceeds 30s; verify LiteLLM gateway latency independently via Test AI Connection. |
| `AI_AUTHENTICATION_FAILED` | `ai.litellm` / `ai.hermes` | Corporate LiteLLM returned HTTP `401` or `403` due to missing, expired, or invalid `litellm_api_key`. | Update `litellm_api_key` in Dashboard Settings (stored via Windows DPAPI) and click **Test AI Connection**. |
| `AI_MODEL_UNAVAILABLE` | `ai.litellm` | Configured `default_model` / `fast_model` / `reasoning_model` is not exposed by `/v1/models` (HTTP `404`), or endpoint is unreachable/TLS failed. | Run Test AI Connection to list available models; configure `litellm.ca_bundle_path` if corporate HTTPS uses an internal CA root. |
| `AI_TOOL_CALL_UNSUPPORTED` | `ai.litellm` | Corporate model rejected OpenAI `tools` parameter (`400`/`422`). | Jarvis automatically falls back to strict single-JSON-object structured output mode (`_JSON_FALLBACK_INSTRUCTION`); inspect Diagnostic check `ai_tool_calling_support`. |
| `AI_RESPONSE_INVALID` | `ai.contracts` | Model returned malformed JSON, non-JSON HTML (e.g., proxy/SSO login page), or an unknown/disallowed `action_type`. | No state mutation is committed. Check `litellm.base_url` / corporate proxy rules and verify the model follows JSON schema instructions. |
| `REQUEST_CANCELLED` | `ai.contracts` / `app` | User cancelled an in-flight request or host shut down during streaming. | Normal cancellation; verify partial provisional output is never treated as a committed action. |

### Security, Approvals & Mode Isolation

| Error Code | Component | Likely Causes | Corrective Actions |
| --- | --- | --- | --- |
| `POLICY_DENIED` | `security.policy_gateway` | Action was derived from `untrusted_source` (e.g. prompt injection in forwarded email), exceeded configured `AutonomyLevel`, attempted a blocked write in read-only Jira mode, or was an unknown action type. | Inspect `audit_log` in Dashboard Activity/Approvals. Never elevate autonomy to work around an untrusted-source block; restate legitimate instructions directly in your own top-level user instruction. |
| `APPROVAL_REQUIRED` | `security.policy_gateway` | High-impact action (`send_real_email`, `modify_jira_issue`, `create_jira_issue`, `modify_shared_calendar`, `delete_business_record`, `expand_mailbox_access`, `export_confidential_info`) needs explicit approval. | Review the evidence and exact payload in **Approval Center**, then approve or reject before `expires_at_utc`. |
| `APPROVAL_VOIDED` | `security.approvals` | Approval expired, was already consumed (single-use), or the action payload/target changed after approval (SHA-256 hash mismatch). | Re-review the modified payload in Approval Center and grant a fresh approval. |
| `PRODUCTION_MOCK_FORBIDDEN` | `app` / `adapters.registry` / `ai.coordinators` | Code or config attempted to attach `SimulatorCoordinator` or simulated adapters while `mode == "production"`. | Set `coordinator_backend` to `"auto"`, `"hermes"`, or `"litellm"`, or switch `mode` explicitly to `"simulation"` for testing. |

### Storage, Scheduling, IPC & Corporate Adapters

| Error Code | Component | Likely Causes | Corrective Actions |
| --- | --- | --- | --- |
| `DATABASE_LOCKED` | `storage.database` | Another process or long transaction held a SQLite write lock past `busy_timeout = 5000 ms`. | Ensure only one Jarvis instance uses `--data-dir`; retry the operation. |
| `PERSISTENCE_FAILED` | `storage.backup` / `messaging.capture` | Disk full, permission denied on `%LOCALAPPDATA%\Jarvis`, missing `.manifest.json`, or SHA-256 checksum mismatch during restore. | Free disk space, verify current-user NTFS permissions via `file_permissions` diagnostic check, and restore from a verified backup pair (`.db` + `.db.manifest.json`). User capture input is preserved intact on failure. |
| `REVISION_CONFLICT` | `storage.ledger` | Concurrent edit incremented a reminder/objective revision before an action committed. | Reload the latest record state and retry with the updated `revision`. |
| `SCHEDULER_UNAVAILABLE` | `scheduling.scheduler` | Background scheduler thread is stopped or paused. | Check System Tray (**Resume Automation**) and `scheduler_health` diagnostic check. |
| `JIRA_AUTHENTICATION_FAILED` | `adapters.jira` | Corporate Jira returned HTTP `401`/`403` (invalid PAT/Basic creds or SSO cookie challenge). | Rotate `jira_token` in Settings, verify `jira.auth_type` (`pat` vs `basic`), and check corporate CA path. |
| `SQL_QUERY_REJECTED` | `adapters.sqlserver` | Attempted to run raw SQL, target a view outside `sql_server.approved_views`, or pass unexpected/missing parameters. | Use only registered query names in `APPROVED_REGISTERED_QUERIES` targeting approved views. |
| `IPC_FRAME_TOO_LARGE` / `IPC_INVALID_FRAME` / `IPC_PIPE_ERROR` / `IPC_TIMEOUT` | `ipc.named_pipe` / `ipc.protocol` | Named pipe client sent >4 MiB payload, invalid 4-byte LE framing, non-local pipe path, or Jarvis host was not running when add-in connected. | Ensure Jarvis host is running under the **same Windows user account** as Outlook (`\\.\pipe\Jarvis_<UserSID>`); verify `local_ipc_connectivity` diagnostic check. |
| `DIAGNOSTIC_REDACTION_FAILED` | `diagnostics.exporter` | Defense-in-depth leak scanner caught a residual credential pattern before writing the diagnostic ZIP. | Export is aborted automatically to protect secrets; inspect logs locally and report the unredacted pattern format so `Redactor` rules can be tightened. |

## Classic Outlook Send

If the editor stays open, check the local conversation before retrying. An unchanged retry in the same editor reuses the request ID where Outlook keeps the same mail object. For missing headers or an unknown parent, use the ribbon on the original item. For a missing PST copy check the Local Assistant Inbox, the PST name, the interactive session and .msg import. Run `py scripts/check_outlook_send.py` to separate pipe problems from Outlook event problems.

## HERMES_PERSIAN_WRITING_REQUIRED

Run `.\scripts\hermes-probe.ps1 -CheckPersianWriting -TimeoutSeconds 60` under the same Windows account as Jarvis. Check for one supported Persian Writing folder, readable SKILL.md, UTF-8 encoding, a nonempty body and a size at most 64 KiB. Linked files, junctions and ambiguous installs are rejected. Verify the approved copy with the skill owner before resolving duplicate installations. Retry after correcting the skill. No worker restart is needed.
