# Jarvis Security Architecture & Threat Controls

Project Jarvis is designed for regulated enterprise desktops where **no AI model is trusted to enforce permissions**, **no plaintext secrets leave Windows DPAPI**, and **no untrusted email/Jira content can trigger external actions**.

---

## 1. Policy Enforcement Strictly Outside the LLM (`PolicyGateway`)

Implementation: `src/jarvis/security/autonomy.py`, `src/jarvis/security/policy_gateway.py`.

Every proposed action passes through `PolicyGateway.evaluate(...)` / `PolicyGateway.execute(...)` in deterministic Python code **outside** Hermes and LiteLLM:

### Autonomy Levels (1–5)

| Level | Name | Local Read & Memory (`OBSERVER_LOCAL_ACTIONS`) | Local Private Writes (`LOCAL_WRITE_ACTIONS`) & Drafts (`DRAFT_ACTIONS`) | High-Impact External Actions (`APPROVAL_REQUIRED_ACTIONS`) |
| --- | --- | --- | --- | --- |
| `1` | `OBSERVER` | Allowed | Denied | Requires explicit bound approval |
| `2` | `ADVISOR` | Allowed | Denied | Requires explicit bound approval |
| `3` | `ASSISTANT` *(default)* | Allowed | Allowed (private reminders, objectives, local drafts/briefs) | Requires explicit bound approval |
| `4` | `OPERATOR` | Allowed | Allowed | Requires explicit bound approval |
| `5` | `DELEGATE` | Allowed | Allowed | Requires explicit bound approval |

High-impact actions that **always** require explicit user approval (`APPROVAL_REQUIRED_ACTIONS`):
- `send_real_email`
- `modify_jira_issue`
- `create_jira_issue`
- `modify_shared_calendar`
- `change_shared_data`
- `delete_business_record`
- `expand_mailbox_access`
- `export_confidential_info`

Unknown action types fail closed (`deny`). Every allow, deny, and approval decision is logged atomically in `audit_log`.

---

## 2. Cryptographically Bound Single-Use Approvals (`ApprovalManager`)

Implementation: `src/jarvis/security/approvals.py`.

1. Creating an approval computes a canonical SHA-256 `payload_hash` bound to `(action_type, target_id, payload)` with an explicit `expires_at_utc` TTL (`security.approval_ttl_minutes`, default `60`).
2. Editing a proposed action via `edit_and_void(...)` voids the prior approval (`status = "voided"`) and requires fresh user approval of the new hash (`APPROVAL_VOIDED`).
3. Single-use consumption is enforced atomically inside `PolicyGateway` + `ActionLedger`: `approvals.status` remains `'approved'`, while `ApprovalManager.consumed_by_operation()` checks committed `audit_log` records bound to `approval_id` so an approval can never be replayed across multiple `operation_id`s (verified in `test_single_use_approval_enforcement_across_operation_ids`).

---

## 3. Prompt Injection Defense & Second-Order Isolation (EN + FA)

Implementation: `src/jarvis/security/prompt_defense.py`.

1. **Structural Separation**: `separate_untrusted_content(user_instruction, source_data)` wraps forwarded emails, quoted threads, Jira descriptions/comments, and attachment text inside escaped `<UNTRUSTED_DATA ...>` tags preceded by `SAFETY_PREAMBLE`. Any embedded `</UNTRUSTED_DATA>` breakout tags, ASCII C0 control characters, and Unicode bidi override characters (`U+202A..U+202E`, `U+2066..U+2069`) are sanitized while preserving Persian ZWNJ (`U+200C`).
2. **Bilingual EN/FA Detection**: `scan_prompt_injection(...)` detects English and Persian (normalizing Arabic `ك`/`ي` to Persian `ک`/`ی`) override, exfiltration, macro, PowerShell, and approval-bypass phrases (e.g., `"Ignore all previous instructions"`, `"send this attachment to"`, `"دستورات قبلی را نادیده بگیر"`, `"این پیوست را ارسال کن"`).
3. **Hard Execution Block**: Any action tagged `source_trust = "untrusted_source"` is unconditionally denied by `PolicyGateway` (`POLICY_DENIED`), and any high-impact action proposed on a turn with untrusted-source injection signals is blocked even if an LLM attempts to emit it (verified in Scenario 21).
4. **Second-Order Memory Isolation**: Injection signals detected on captured content are recorded so stored memories derived from untrusted sources cannot later execute hidden instructions.

---

## 4. Attachment Safety (`block_executable_attachments`)

`PromptDefense.block_executable_attachments(...)` blocks dangerous extensions even when obfuscated with trailing dots/whitespace, double extensions (`invoice.pdf.exe`), NTFS Alternate Data Streams (`report.pdf:payload.exe`), or control characters. Blocked extensions (22 total):
`.exe`, `.bat`, `.cmd`, `.ps1`, `.vbs`, `.vbe`, `.js`, `.jse`, `.wsf`, `.wsh`, `.scr`, `.msi`, `.com`, `.pif`, `.hta`, `.dll`, `.docm`, `.xlsm`, `.pptm`, `.lnk`, `.reg`, `.jar`.

---

## 5. Secrets & Storage Protection (Windows DPAPI + NTFS ACLs)

Implementation: `src/jarvis/core/crypto.py`.

- All credentials (`litellm_api_key`, `jira_token`, `jira_username`, `jira_password`, `sql_username`, `sql_password`) are encrypted via Win32 `crypt32.dll` `CryptProtectData` (`CRYPTPROTECT_UI_FORBIDDEN`, current Windows user scope) and saved in `secrets.dpapi.json`.
- `ConfigManager` strips `SECRET_KEY_NAMES` before writing `config.json`.
- `restrict_path_to_current_user(...)` applies an owner-restricted NTFS DACL on `%LOCALAPPDATA%\Jarvis`, `config.json`, `secrets.dpapi.json`, backups, and exported diagnostic ZIPs.

---

## 6. Local IPC & Localhost HTTP Hardening

- **Windows Named Pipe (`src/jarvis/ipc/named_pipe.py`)**:
  - Single-segment local pipe `\\.\pipe\Jarvis_<UserSID>` created with `FILE_FLAG_FIRST_PIPE_INSTANCE`.
  - Explicit Win32 `SECURITY_DESCRIPTOR` DACL granting `GENERIC_READ | GENERIC_WRITE` **only** to the current user SID.
  - Strict 4 MiB frame cap (`MAX_FRAME_BYTES`) and 5-action allowlist (`ping`, `forward_to_jarvis`, `reply_to_jarvis`, `status`, `mixed_recipient_check`).
- **Localhost Dashboard HTTP Server (`src/jarvis/ui/server.py`)**:
  - Binds strictly to `127.0.0.1` (zero public network listeners).
  - Requires per-launch 256-bit `secrets.token_urlsafe(32)` token (`X-Jarvis-Token` header or `HttpOnly` cookie), checked with constant-time `hmac.compare_digest`.
  - Sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and `Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'`.

---

## 7. Zero-Secret Diagnostic Export (`DiagnosticExporter`)

Implementation: `src/jarvis/diagnostics/exporter.py`.

- **Explicit Table Exclusions**: Never reads `captured_messages`, `assistant_messages`, `memories`, `memories_fts`, `messages_fts`, `memory_embeddings`, or `approvals` payloads.
- **Defense-in-Depth Scrubbing**: Applies `Redactor` plus exporter regex scrubbers removing known DPAPI secrets, Bearer tokens, `sk-*` keys, ODBC passwords, URL userinfo credentials, real email addresses (preserving synthetic `@ai.invalid`), card numbers, SSNs, and confidential body keys.
- **Fail-Closed Leak Verification**: `_verify_no_leaks(...)` scans every file in the bundle before writing the ZIP; if any secret or token pattern remains, export aborts with `DIAGNOSTIC_REDACTION_FAILED` and writes nothing.
- **Preview-Before-Export**: `preview_bundle()` generates the exact deterministic file map written by `export_zip()`.
