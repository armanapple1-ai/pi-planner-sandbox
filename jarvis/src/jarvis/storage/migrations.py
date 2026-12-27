from __future__ import annotations

from collections.abc import Callable
import sqlite3

SCHEMA_VERSION = 3

Migration = tuple[int, str, Callable[[sqlite3.Connection], None]]


def _migration_1_baseline_schema(conn: sqlite3.Connection) -> None:
    """Create baseline Jarvis schema (version 1). Uses only supplied connection."""
    statements = (
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            subject TEXT,
            external_conversation_id TEXT,
            virtual_identity TEXT,
            status TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            created_at TEXT,
            updated_at TEXT,
            metadata_json TEXT
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS captured_messages (
            id TEXT PRIMARY KEY,
            request_id TEXT UNIQUE,
            conversation_id TEXT NOT NULL,
            direction TEXT NOT NULL,
            sender TEXT,
            recipients_json TEXT,
            subject TEXT,
            user_instruction TEXT,
            quoted_content TEXT,
            body_text TEXT,
            body_html TEXT,
            original_timestamp TEXT,
            outlook_message_id TEXT,
            jira_keys_json TEXT,
            attachments_json TEXT,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            metadata_json TEXT
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS assistant_messages (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            request_id TEXT,
            display_name TEXT NOT NULL,
            sender_address TEXT NOT NULL,
            subject TEXT NOT NULL,
            body_text TEXT NOT NULL,
            body_html TEXT,
            unread INTEGER NOT NULL DEFAULT 1,
            provisional INTEGER NOT NULL DEFAULT 0,
            source_message_id TEXT,
            record_links_json TEXT,
            attachments_json TEXT,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS memories (
            id TEXT PRIMARY KEY,
            category TEXT NOT NULL,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            provenance TEXT NOT NULL,
            confidence REAL NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0,
            valid INTEGER NOT NULL DEFAULT 1,
            superseded_by TEXT,
            source_ref TEXT,
            metadata_json TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts
        USING fts5(memory_id UNINDEXED, title, content, category UNINDEXED)
        """,
        """
        CREATE TABLE IF NOT EXISTS memory_embeddings (
            memory_id TEXT PRIMARY KEY,
            model TEXT NOT NULL,
            vector_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS entities (
            id TEXT PRIMARY KEY,
            entity_type TEXT NOT NULL,
            canonical_name TEXT NOT NULL,
            external_key TEXT,
            metadata_json TEXT,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS entity_links (
            id TEXT PRIMARY KEY,
            src_entity_id TEXT NOT NULL,
            rel_type TEXT NOT NULL,
            dst_entity_id TEXT NOT NULL,
            source_ref TEXT,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS memory_entities (
            memory_id TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            role TEXT NOT NULL,
            PRIMARY KEY(memory_id, entity_id, role)
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS objectives (
            id TEXT PRIMARY KEY,
            conversation_id TEXT,
            title TEXT NOT NULL,
            original_instruction TEXT NOT NULL,
            desired_outcome TEXT,
            success_criteria TEXT,
            state TEXT NOT NULL,
            entities_json TEXT,
            source_refs_json TEXT,
            plan_json TEXT,
            dependencies_json TEXT,
            deadline_utc TEXT,
            monitoring_spec_json TEXT,
            next_evaluation_utc TEXT,
            last_evaluation_outcome TEXT,
            confidence REAL,
            permissions_json TEXT,
            budget_json TEXT,
            retry_count INTEGER NOT NULL DEFAULT 0,
            revision INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS reminders (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            objective_id TEXT,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            due_at_utc TEXT NOT NULL,
            superseded_due_at_utc TEXT,
            status TEXT NOT NULL,
            source_ref TEXT,
            meeting_id TEXT,
            dedup_key TEXT UNIQUE,
            recurrence_json TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            fired_at_utc TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS notifications (
            id TEXT PRIMARY KEY,
            dedup_key TEXT UNIQUE,
            conversation_id TEXT,
            reminder_id TEXT,
            objective_id TEXT,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            severity TEXT NOT NULL DEFAULT 'info',
            read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS approvals (
            id TEXT PRIMARY KEY,
            action_type TEXT NOT NULL,
            target_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            evidence_json TEXT,
            status TEXT NOT NULL,
            expires_at_utc TEXT NOT NULL,
            reviewer TEXT,
            decision_reason TEXT,
            superseded_by TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS action_ledger (
            operation_id TEXT PRIMARY KEY,
            request_id TEXT NOT NULL,
            action_type TEXT NOT NULL,
            target_id TEXT,
            expected_revision INTEGER,
            payload_hash TEXT NOT NULL,
            status TEXT NOT NULL,
            outcome_json TEXT,
            error_code TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS audit_log (
            id TEXT PRIMARY KEY,
            correlation_id TEXT,
            actor TEXT,
            action_type TEXT NOT NULL,
            target_id TEXT,
            decision TEXT NOT NULL,
            autonomy_level INTEGER,
            approval_id TEXT,
            detail_json TEXT,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS activity_log (
            id TEXT PRIMARY KEY,
            request_id TEXT,
            component TEXT NOT NULL,
            event_type TEXT NOT NULL,
            summary TEXT NOT NULL,
            duration_ms REAL,
            model_used TEXT,
            tokens_in INTEGER DEFAULT 0,
            tokens_out INTEGER DEFAULT 0,
            status TEXT NOT NULL,
            error_code TEXT,
            detail_json TEXT,
            created_at TEXT NOT NULL
        )
        """,
    )
    for sql in statements:
        conn.execute(sql)


def _migration_2_preferences_briefings_messages_fts(conn: sqlite3.Connection) -> None:
    """Add preferences, briefings, and messages_fts with assistant_messages backfill."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS preferences (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            source TEXT NOT NULL,
            editable INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS briefings (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            period_key TEXT UNIQUE,
            assistant_message_id TEXT,
            summary_json TEXT,
            created_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
        USING fts5(message_id UNINDEXED, subject, body_text)
        """
    )
    conn.execute(
        """
        INSERT INTO messages_fts (message_id, subject, body_text)
        SELECT id, subject, body_text
        FROM assistant_messages
        WHERE id NOT IN (SELECT message_id FROM messages_fts)
        """
    )


def _migration_3_memory_graph_indexes(conn: sqlite3.Connection) -> None:
    """Add secondary indexes for entity lookup and 1-hop graph expansion."""
    statements = (
        "CREATE INDEX IF NOT EXISTS idx_entities_external_key ON entities(external_key)",
        "CREATE INDEX IF NOT EXISTS idx_entities_type_key ON entities(entity_type, external_key)",
        "CREATE INDEX IF NOT EXISTS idx_entities_canonical_nocase ON entities(canonical_name COLLATE NOCASE)",
        "CREATE INDEX IF NOT EXISTS idx_entity_links_src ON entity_links(src_entity_id)",
        "CREATE INDEX IF NOT EXISTS idx_entity_links_dst ON entity_links(dst_entity_id)",
        "CREATE INDEX IF NOT EXISTS idx_memory_entities_entity ON memory_entities(entity_id, memory_id)",
    )
    for sql in statements:
        conn.execute(sql)


MIGRATIONS: list[Migration] = [
    (1, "baseline_schema", _migration_1_baseline_schema),
    (
        2,
        "add_preferences_and_briefings_and_fts_messages",
        _migration_2_preferences_briefings_messages_fts,
    ),
    (
        3,
        "add_memory_graph_indexes",
        _migration_3_memory_graph_indexes,
    ),
]
