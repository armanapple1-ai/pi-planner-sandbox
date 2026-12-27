# Jarvis SQLite Database Schema & Upgrade Contract

Jarvis stores all local state in a single transactional SQLite database (`%LOCALAPPDATA%\Jarvis\jarvis.db`, verified on SQLite `3.50.4` with FTS5) managed by `src/jarvis/storage/database.py`, `migrations.py`, `ledger.py`, and `backup.py`.

## 1. Runtime PRAGMAs & Safety Settings

Configured on every connection in `JarvisDatabase._open_connection()`:
- `PRAGMA foreign_keys = ON;`
- `PRAGMA busy_timeout = 5000;`
- `PRAGMA journal_mode = WAL;` (file-backed databases)
- Outer writes execute inside `BEGIN IMMEDIATE;` transactions with nested `SAVEPOINT` support (`JarvisDatabase.transaction()`), converting SQLite lock contention into structured `DATABASE_LOCKED` errors.

---

## 2. Schema Version & Permanent Migration History (`SCHEMA_VERSION = 3`)

Defined in `src/jarvis/storage/migrations.py`:

| Version | Migration Name | Changes |
| --- | --- | --- |
| `1` | `baseline_schema` | Creates `schema_migrations`, `conversations`, `captured_messages`, `assistant_messages`, `memories`, `memories_fts` (FTS5), `memory_embeddings`, `entities`, `entity_links`, `memory_entities`, `objectives`, `reminders`, `notifications`, `approvals`, `action_ledger`, `audit_log`, `activity_log`. |
| `2` | `add_preferences_and_briefings_and_fts_messages` | Creates `preferences`, `briefings`, and `messages_fts` (FTS5), backfilling all existing `assistant_messages` rows into `messages_fts`. |
| `3` | `add_memory_graph_indexes` | Adds 6 secondary indexes (`idx_entities_external_key`, `idx_entities_type_key`, `idx_entities_canonical_nocase`, `idx_entity_links_src`, `idx_entity_links_dst`, `idx_memory_entities_entity`) for fast 1-hop entity graph expansion at 10k+ memories. |

### Migration Safety Rules
1. Before applying pending migrations to an existing file-backed database, `JarvisDatabase._apply_migrations()` creates a verified online SQLite backup (`pre_migration_v<from>_to_v<to>`) in `<data_dir>\backups\`.
2. Each migration runs atomically inside a transaction using **only** the supplied `sqlite3.Connection` (no explicit `commit()`, no filesystem/network calls).
3. If any migration raises an error, SQLite rolls back the transaction cleanly, leaving the previous schema version and user data untouched (tested in `tests/test_core_and_storage.py` and Scenario 26).
4. Future schema changes **must** append migration `4`, `5`, ... and increment `SCHEMA_VERSION` rather than modifying existing migrations.

---

## 3. Table Catalog (19 Tables + 2 FTS5 Virtual Tables)

### Messaging & Capture
- **`conversations`**: Thread registry (`id`, `subject`, `external_conversation_id`, `virtual_identity`, `status`, `revision`, `created_at`, `updated_at`, `metadata_json`).
- **`captured_messages`**: Durable intake queue for `Forward to Jarvis` / `Reply to Jarvis` (`id`, `request_id UNIQUE`, `conversation_id`, `direction`, `sender`, `recipients_json`, `subject`, `user_instruction`, `quoted_content`, `body_text`, `body_html`, `original_timestamp`, `outlook_message_id`, `jira_keys_json`, `attachments_json`, `status`, `created_at`, `metadata_json`).
- **`assistant_messages`**: Local-only Jarvis replies displayed in the Local Assistant Inbox (`id`, `conversation_id`, `request_id`, `display_name`, `sender_address`, `subject`, `body_text`, `body_html`, `unread`, `provisional`, `source_message_id`, `record_links_json`, `attachments_json`, `created_at`).
- **`messages_fts`** *(FTS5 virtual table)*: Full-text index over `(message_id UNINDEXED, subject, body_text)`.

### Persistent Memory & Entity Graph
- **`memories`**: Multi-category memory records (`id`, `category` ∈ `{episodic, semantic, commitment, decision, procedural}`, `title`, `content`, `provenance` ∈ `{explicit_fact, ai_interpretation, prediction, assumption, user_confirmed}`, `confidence`, `pinned`, `valid`, `superseded_by`, `source_ref`, `metadata_json`, `revision`, `created_at`, `updated_at`).
- **`memories_fts`** *(FTS5 virtual table)*: Full-text index over `(memory_id UNINDEXED, title, content, category UNINDEXED)`. Hard-deleted simultaneously on `MemoryStore.delete_memory()`.
- **`memory_embeddings`**: Optional vector cache (`memory_id PK`, `model`, `vector_json`, `updated_at`).
- **`entities`**: Graph nodes (`id`, `entity_type`, `canonical_name`, `external_key`, `metadata_json`, `created_at`).
- **`entity_links`**: Directed relationships (`id`, `src_entity_id`, `rel_type`, `dst_entity_id`, `source_ref`, `created_at`).
- **`memory_entities`**: Join table `(memory_id, entity_id, role)` with composite PK.

### Scheduling, Objectives & Notifications
- **`objectives`**: Autonomous 12-state objectives (`id`, `conversation_id`, `title`, `original_instruction`, `desired_outcome`, `success_criteria`, `state`, `entities_json`, `source_refs_json`, `plan_json`, `dependencies_json`, `deadline_utc`, `monitoring_spec_json`, `next_evaluation_utc`, `last_evaluation_outcome`, `confidence`, `permissions_json`, `budget_json`, `retry_count`, `revision`, `created_at`, `updated_at`).
- **`reminders`**: Durable reminders (`id`, `conversation_id`, `objective_id`, `title`, `body`, `due_at_utc`, `superseded_due_at_utc`, `status`, `source_ref`, `meeting_id`, `dedup_key UNIQUE`, `recurrence_json`, `revision`, `fired_at_utc`, `created_at`, `updated_at`).
- **`notifications`**: Deduplicated local notifications (`id`, `dedup_key UNIQUE`, `conversation_id`, `reminder_id`, `objective_id`, `title`, `body`, `severity`, `read`, `created_at`).

### Security, Reliability & Observability
- **`approvals`**: Bound single-use approvals (`id`, `action_type`, `target_id`, `payload_json`, `payload_hash`, `evidence_json`, `status`, `expires_at_utc`, `reviewer`, `decision_reason`, `superseded_by`, `created_at`, `updated_at`).
- **`action_ledger`**: Atomic idempotency & revision ledger (`operation_id PK`, `request_id`, `action_type`, `target_id`, `expected_revision`, `payload_hash`, `status`, `outcome_json`, `error_code`, `created_at`, `updated_at`).
- **`audit_log`**: Immutable policy enforcement trail (`id`, `correlation_id`, `actor`, `action_type`, `target_id`, `decision`, `autonomy_level`, `approval_id`, `detail_json`, `created_at`).
- **`activity_log`**: Structured telemetry (`id`, `request_id`, `component`, `event_type`, `summary`, `duration_ms`, `model_used`, `tokens_in`, `tokens_out`, `status`, `error_code`, `detail_json`, `created_at`).
- **`preferences`**: Learned & user-editable preferences (`key PK`, `value_json`, `source`, `editable`, `updated_at`).
- **`briefings`**: Generated morning/end-of-day/weekly briefings (`id`, `kind`, `period_key UNIQUE`, `assistant_message_id`, `summary_json`, `created_at`).
- **`schema_migrations`**: Applied migration log (`version PK`, `name`, `applied_at`).

---

## 4. Backup, Restore & Verification Contract (`src/jarvis/storage/backup.py`)

- **Backup** (`.\scripts\backup.ps1` or `Jarvis.exe --backup <dir>`):
  1. Uses SQLite's online `Connection.backup()` API (safe while WAL mode is active).
  2. Runs `PRAGMA integrity_check` and computes SHA-256 of the backup `.db`.
  3. Writes `<backup>.db` + `<backup>.db.manifest.json` (`sha256`, `size_bytes`, `schema_version`, `integrity_ok`, `created_at`) with owner-only NTFS ACLs.
- **Restore** (`.\scripts\restore.ps1 -BackupPath <file>` or `Jarvis.exe --restore <file>`):
  1. Verifies `<backup>.db.manifest.json` exists and SHA-256 matches the `.db` file byte-for-byte.
  2. Verifies `PRAGMA integrity_check == "ok"` in a staging copy before replacing `jarvis.db`.
  3. Stops the scheduler under `JarvisDatabase._lock`, replaces `jarvis.db`, removes stale `-wal`/`-shm` sidecars, reopens, and runs `_apply_migrations()` automatically (so restoring an older v1/v2 backup upgrades cleanly to `SCHEMA_VERSION = 3`).
  4. On any verification failure, aborts with `PERSISTENCE_FAILED` and leaves the live database intact.
