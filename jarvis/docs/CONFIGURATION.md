# Jarvis Configuration Reference

Jarvis splits configuration strictly into:
1. **Non-secret settings** stored atomically in `%LOCALAPPDATA%\Jarvis\config.json` (`src/jarvis/core/config.py`, `ConfigManager`).
2. **DPAPI-encrypted secrets** stored in `%LOCALAPPDATA%\Jarvis\secrets.dpapi.json` (`src/jarvis/core/crypto.py`, `SecretStore`) bound to the current Windows user SID via `crypt32.dll` `CryptProtectData`.

`ConfigManager.save()` strips every secret key name (`SECRET_KEY_NAMES`) before writing `config.json`, guaranteeing zero plaintext credentials ever touch `config.json`.

---

## 1. Top-Level Configuration (`AppConfig`)

| Key | Default | Allowed Values / Notes |
| --- | --- | --- |
| `mode` | `"simulation"` | `"simulation"` or `"production"`. In `"production"`, simulated adapters and `SimulatorCoordinator` are strictly forbidden (`PRODUCTION_MOCK_FORBIDDEN`). |
| `coordinator_backend` | `"auto"` | `"auto"`, `"hermes"`, `"litellm"`, or `"simulator"` (`"simulator"` rejected in `"production"` mode). |

---

## 2. Configuration Sections

### `virtual_identity`
| Key | Default | Description |
| --- | --- | --- |
| `display_name` | `"Jarvis"` | Primary virtual assistant display name. |
| `email` | `"jarvis@ai.invalid"` | Primary virtual email identity (RFC 2606 `.invalid` TLD prevents accidental external routing). |
| `optional_identities` | `memory@`, `scrum@`, `secretary@`, `analyst@`, `critic@ai.invalid` | Role-scoped virtual identities mapped to specialist prompt packs & allowlists. |

### `outlook`
| Key | Default | Description |
| --- | --- | --- |
| `default_capture_mode` | `"local_action"` | Default safe capture mode (`Forward to Jarvis` / `Reply to Jarvis`). |
| `allow_itemsend_interception` | `false` | Enables native Send capture for a single virtual recipient. The loaded add-in always guards virtual recipients. See [pilot prerequisites](OUTLOOK_V02_PILOT.md). |
| `register_outlook_contact` | `false` | Never creates an Outlook contact for `jarvis@ai.invalid` by default. |
| `local_store_name` | `"Jarvis Local"` | Dedicated local PST store name when `delivery_target = "local_pst"` (isolated from Exchange). |
| `opt_in_mailbox_monitoring` | `false` | Explicit opt-in before Jarvis monitors additional Outlook folders. |
| `monitored_folders` | `[]` | List of mailbox folder names/paths when `opt_in_mailbox_monitoring` is enabled. |
| `delivery_target` | `"local_pst"` | Only supported target. Legacy main_inbox values load as local_pst. Missing PST leaves the response in the Local Assistant Inbox. |
| `use_received_email_msg_format` | `true` | Imports received `IPM.Note` `.msg` items via `OpenSharedItem` (`From: Jarvis <jarvis@ai.invalid>`, unread, HTML/Persian RTL); falls back to `PostItem` if unavailable. |
| `auto_reply_unanswered_emails` | `true` | Automatically delivers a threaded `RE:` nudge from `Jarvis <jarvis@ai.invalid>` onto unanswered emails in Outlook Inbox (zero SMTP send). |
| `unanswered_followup_business_hours` | `48.0` | Business-hours threshold before an unanswered email triggers a threaded Jarvis nudge. |

### `litellm`
| Key | Default | Description |
| --- | --- | --- |
| `base_url` | `"http://127.0.0.1:4000/v1"` | Corporate OpenAI-compatible LiteLLM gateway URL. |
| `default_model` | `"gpt-4o-mini"` | Default model name exposed by LiteLLM. |
| `fast_model` | `"gpt-4o-mini"` | Model tier for quick summaries/classification. |
| `reasoning_model` | `"gpt-4o"` | Model tier for multi-step dependency/risk analysis. |
| `embedding_model` | `""` | Optional embedding model; hybrid FTS5 retrieval works 100% without embeddings when empty. |
| `temperature` | `0.2` | Sampling temperature. |
| `context_limit` | `16000` | Prompt context window cap. |
| `timeout_seconds` | `30.0` | HTTP request timeout. |
| `max_retries` | `2` | Bounded transient retries. |
| `max_concurrency` | `4` | Client concurrency semaphore cap. |
| `token_budget_per_request` | `8000` | Per-request token cap. |
| `ca_bundle_path` | `""` | Path to corporate internal CA PEM bundle (used when `verify_tls = true`). |
| `verify_tls` | `true` | TLS certificate verification enabled by default. |
| `allow_direct_fallback` | `false` | Opt-in Direct LiteLLM fallback when Hermes worker is unavailable. |

### Required Hermes skill for production

Every production Hermes worker request includes the Markdown body of **Persian Writing** as writing guidance in its system message. The host checks these locations for one installed skill before each request.

- `%LOCALAPPDATA%\hermes\skills\persian-writing\SKILL.md`
- `%USERPROFILE%\.hermes\skills\persian-writing\SKILL.md`

One optional category folder is supported under either skills directory. The folder name is case-insensitive and accepts spaces, underscores or hyphens. Use one regular UTF-8 file up to 64 KiB with instructions in the body. YAML front matter is skipped. Do not put credentials in the skill. Production sends its guidance to the configured internal model. The isolated worker has no access to the personal Hermes profile through this integration and no attached tools.

Run `.\scripts\hermes-probe.ps1 -CheckPersianWriting -TimeoutSeconds 60` for the local check. The ordinary simulation probe does not load personal skills. The worker health field `persian_writing_sha256` identifies the last loaded file. It does not measure adherence to the writing rules.

### `hermes`
| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable isolated Hermes Agent v0.23.6 coordinator worker. |
| `hermes_executable` | `""` | Optional override for `hermes.exe` (auto-discovered under `%LOCALAPPDATA%\hermes\bin\hermes.exe`). |
| `hermes_repo_path` | `""` | Optional override for Hermes repo (auto-discovered under `%LOCALAPPDATA%\hermes\hermes-agent`). |
| `hermes_python_path` | `""` | Optional override for Hermes venv Python (auto-discovered under `%LOCALAPPDATA%\hermes\installs\*\environments\*\venv\Scripts\python.exe`). |
| `startup_timeout_seconds` | `25.0` | Cold startup + isolation probe timeout. |
| `request_timeout_seconds` | `30.0` | Hard per-request RPC timeout. |
| `idle_shutdown_seconds` | `600` | Auto-stop warm worker after idle period (`0` disables idle shutdown). |
| `max_restarts` | `3` | Bounded consecutive crash restarts before transitioning to `unavailable`. |
| `max_steps` | `4` | Coordinator step limit. |
| `isolation_strict` | `true` | Enforces zero-tool + isolated `HERMES_HOME` startup gate (`HERMES_ISOLATION_FAILED` on violation). |

### `calendar` (Working Calendar & Jalali Configuration)
| Key | Default | Description |
| --- | --- | --- |
| `timezone` | `"Asia/Tehran"` | IANA timezone name (resolved via bundled `tzdata`). |
| `working_days` | `[5, 6, 0, 1, 2]` | Python weekday integers (`0=Mon .. 6=Sun`). Default `[5, 6, 0, 1, 2]` = **Saturday–Wednesday** (Thursday `3` & Friday `4` weekend). |
| `work_start_hour` | `8` | Local working day start hour (24h). |
| `work_end_hour` | `17` | Local working day end hour (24h). |
| `holidays` | `[]` | ISO `YYYY-MM-DD` dates excluded from working-day calculations (e.g., `["2026-03-21", "2026-03-22"]`). |
| `default_calendar` | `"gregorian"` | `"gregorian"` or `"jalali"` (`jdatetime` supports both regardless of display default). |

### `jira` (Dynamic Custom Field Mapping — Zero Hardcoded IDs)
| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `false` | Enable real corporate Jira Server/DC REST adapter. |
| `base_url` | `""` | Base URL, e.g., `"https://jira.corp.local"`. |
| `api_version` | `"2"` | Jira REST API version (`"2"` for Server/DC, `"3"` for Cloud). |
| `auth_type` | `"pat"` | `"pat"` (Bearer Personal Access Token) or `"basic"` (`jira_username` + `jira_password`). |
| `ca_bundle_path` | `""` | Corporate CA PEM path. |
| `verify_tls` | `true` | TLS verification enabled by default. |
| `read_only` | `true` | Hard read-only guard rejecting Jira write attempts unless explicitly authorized. |
| `project_mappings` | `{}` | Optional logical name -> Jira project key map. |
| `custom_field_mappings` | All 12 keys `""` | Logical field -> corporate `customfield_NNNNN` ID map (see below). |
| `link_type_mappings` | `{"predecessor": "is blocked by", "successor": "blocks"}` | Issue link outward/inward names for dependency graphs. |
| `status_mappings` | `{"closed": ["Done", "Closed", "Resolved"]}` | Status names considered closed for predecessor conditions. |

**Custom Jira Field Mapping Guide (Zero Hardcoded IDs)**:
Jarvis contains **zero** hardcoded `customfield_*` IDs in source code. Query your corporate Jira instance (`GET /rest/api/2/field` with your PAT) and map your organization's IDs into `jira.custom_field_mappings`:
```json
"custom_field_mappings": {
  "basket": "customfield_10101",
  "dev_stage": "customfield_10102",
  "analysis_stage": "customfield_10103",
  "ux_stage": "customfield_10104",
  "test_stage": "customfield_10105",
  "dev_time": "customfield_10106",
  "analysis_time": "customfield_10107",
  "ux_time": "customfield_10108",
  "test_time": "customfield_10109",
  "related_teams": "customfield_10110",
  "candidate": "customfield_10111",
  "production_group": "customfield_10112"
}
```

### `sql_server` (Approved Views Only)
| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `false` | Enable read-only SQL Server adapter (`pyodbc`). |
| `server` | `""` | Corporate SQL Server hostname/instance. |
| `database` | `""` | Target reporting database name. |
| `use_windows_auth` | `true` | Uses Windows Integrated Security (`Trusted_Connection=yes`) by default. |
| `driver` | `"ODBC Driver 17 for SQL Server"` | Installed ODBC driver name. |
| `query_timeout_seconds` | `15` | Per-query timeout. |
| `max_rows` | `500` | Maximum rows returned (`SELECT TOP (?)`). |
| `approved_views` | `["Jira_All_Issues", "Jira_History", "Jira_Linked_Issues", "Jira_Sprints", "Jira_Resource", "Jira_Worklog", "Jira_Predecessor_Successors"]` | Whitelist of allowed views; raw SQL and unapproved views fail closed with `SQL_QUERY_REJECTED`. |

### `pi_planner`, `security`, `ui`
- `pi_planner`: `enabled` (`false`), `base_url` (`""`), `adapter_mode` (`"stub"`).
- `security`: `autonomy_level` (`3` = `ASSISTANT` default; levels 1–5 enforced in `PolicyGateway`), `encrypt_sensitive_fields` (`true`), `telemetry_enabled` (`false`), `allow_external_cloud_fallback` (`false`), `retention_days` (`365`), `approval_ttl_minutes` (`60`).
- `ui`: `theme` (`"light"`), `language` (`"en"` or `"fa"`), `minimize_to_tray` (`true`), `start_with_windows` (`false`), `first_run_completed` (`false`), `notifications_enabled` (`true`).

---

## 3. Windows DPAPI Secret Store Keys (`secrets.dpapi.json`)

Managed via Dashboard **Settings** (or `SecretStore.set_secret(key, value)`):

| Secret Key | Purpose |
| --- | --- |
| `litellm_api_key` | Bearer API key for corporate LiteLLM OpenAI-compatible endpoint |
| `jira_token` | Jira Server/DC Personal Access Token (PAT) |
| `jira_username` | Jira username when `jira.auth_type = "basic"` |
| `jira_password` | Jira password when `jira.auth_type = "basic"` |
| `sql_username` | SQL login username when `sql_server.use_windows_auth = false` |
| `sql_password` | SQL login password when `sql_server.use_windows_auth = false` |

DPAPI blobs can only be decrypted by the same Windows user account on the same host (or roaming DPAPI domain profile). Never copy `secrets.dpapi.json` across users or attach it to bug reports.
