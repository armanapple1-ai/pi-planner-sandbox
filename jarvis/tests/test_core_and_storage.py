from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
import unittest
from datetime import date, datetime, timezone
from pathlib import Path
from unittest import mock

from jarvis import APP_NAME, __version__
from jarvis.core import errors
from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import SimulatedClock, SystemClock
from jarvis.core.config import AppConfig, ConfigManager
from jarvis.core.crypto import (
    SecretStore,
    decrypt_field,
    encrypt_field,
    restrict_path_to_current_user,
)
from jarvis.core.errors import JarvisError, REVISION_CONFLICT
from jarvis.core.models import (
    ActivityEvent,
    AssistantMessage,
    AttachmentMeta,
    CapturedEmail,
    ConversationRecord,
    ObjectiveRecord,
    ReminderRecord,
)
from jarvis.core.text_utils import (
    detect_text_direction,
    extract_jira_keys,
    new_id,
    normalize_persian_digits,
    preserve_zwnj,
    to_persian_digits,
)
from jarvis.storage.backup import create_backup, restore_backup
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.ledger import ActionLedger
from jarvis.storage.migrations import MIGRATIONS, SCHEMA_VERSION


EXPECTED_ERROR_CODES = (
    "OUTLOOK_COM_UNAVAILABLE",
    "OUTLOOK_ADDIN_DISABLED",
    "OUTLOOK_ARCHITECTURE_MISMATCH",
    "LOCAL_STORE_UNAVAILABLE",
    "VIRTUAL_RECIPIENT_UNRESOLVED",
    "AI_AUTHENTICATION_FAILED",
    "AI_MODEL_UNAVAILABLE",
    "AI_TOOL_CALL_UNSUPPORTED",
    "AI_RESPONSE_INVALID",
    "DATABASE_LOCKED",
    "SCHEDULER_UNAVAILABLE",
    "JIRA_AUTHENTICATION_FAILED",
    "HERMES_UNAVAILABLE",
    "HERMES_ISOLATION_FAILED",
    "POLICY_DENIED",
    "APPROVAL_REQUIRED",
    "APPROVAL_VOIDED",
    "REVISION_CONFLICT",
    "PRODUCTION_MOCK_FORBIDDEN",
    "PERSISTENCE_FAILED",
    "SQL_QUERY_REJECTED",
)


class TestCoreAndStorage(unittest.TestCase):
    def test_package_metadata_and_error_contract(self) -> None:
        self.assertEqual(APP_NAME, "Jarvis")
        self.assertEqual(__version__, "0.2.0")
        for code_name in EXPECTED_ERROR_CODES:
            self.assertEqual(getattr(errors, code_name), code_name)

        err = JarvisError(
            component="storage",
            code=REVISION_CONFLICT,
            technical_message="rev 1 != rev 2",
            user_message="Item changed elsewhere.",
            likely_causes=["Concurrent edit"],
            suggested_actions=["Reload and retry"],
        )
        payload = err.to_dict()
        self.assertEqual(payload["component"], "storage")
        self.assertEqual(payload["code"], REVISION_CONFLICT)
        self.assertEqual(payload["technical_message"], "rev 1 != rev 2")
        self.assertEqual(payload["user_message"], "Item changed elsewhere.")
        self.assertEqual(payload["likely_causes"], ["Concurrent edit"])
        self.assertEqual(payload["suggested_actions"], ["Reload and retry"])
        self.assertTrue(payload["correlation_id"])
        self.assertTrue(payload["timestamp"])
        # Returned lists must be defensive copies.
        payload["likely_causes"].append("mutated")
        self.assertEqual(err.likely_causes, ["Concurrent edit"])

    def test_dpapi_secret_roundtrip_and_no_plaintext_in_config(self) -> None:
        secret_value = "sk-jarvis-super-secret-987654321"
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            secret_store = SecretStore(data_dir)
            cfg_manager = ConfigManager(data_dir, secret_store)

            secret_store.set_secret("litellm_api_key", secret_value)
            cfg = AppConfig()
            cfg.mode = "production"
            cfg.litellm.default_model = "gpt-4o"
            cfg_manager.save(cfg)

            loaded_cfg = cfg_manager.load()
            self.assertEqual(loaded_cfg.mode, "production")
            self.assertEqual(loaded_cfg.litellm.default_model, "gpt-4o")
            self.assertEqual(
                loaded_cfg.virtual_identity.email, "jarvis@ai.invalid"
            )
            self.assertIn(
                "memory@ai.invalid",
                loaded_cfg.virtual_identity.optional_identities,
            )
            self.assertIn(
                "Jira_All_Issues", loaded_cfg.sql_server.approved_views
            )
            self.assertEqual(
                loaded_cfg.calendar.working_days, [5, 6, 0, 1, 2]
            )
            self.assertEqual(secret_store.get_secret("litellm_api_key"), secret_value)
            self.assertEqual(secret_store.list_keys(), ["litellm_api_key"])
            self.assertIn(secret_value, secret_store.known_secret_values())

            raw_config = (data_dir / "config.json").read_text(encoding="utf-8")
            raw_secrets = (data_dir / "secrets.dpapi.json").read_text(encoding="utf-8")
            self.assertNotIn(secret_value, raw_config)
            self.assertNotIn(secret_value, raw_secrets)
            # Accidental secret keys inside dict payload are stripped on save.
            dirty = loaded_cfg.to_dict()
            dirty["litellm"]["api_key"] = secret_value
            cfg_manager.save(AppConfig.from_dict(dirty))
            self.assertNotIn(
                secret_value, (data_dir / "config.json").read_text(encoding="utf-8")
            )

            # Field-level DPAPI encryption roundtrip.
            token = encrypt_field("sensitive-note-مهم")
            self.assertTrue(token.startswith("dpapi:"))
            self.assertNotIn("sensitive-note", token)
            self.assertEqual(decrypt_field(token), "sensitive-note-مهم")
            self.assertEqual(decrypt_field("plain-legacy-value"), "plain-legacy-value")

            self.assertTrue(secret_store.delete_secret("litellm_api_key"))
            self.assertFalse(secret_store.delete_secret("litellm_api_key"))
            self.assertIsNone(secret_store.get_secret("litellm_api_key"))
            self.assertIsInstance(restrict_path_to_current_user(data_dir), bool)

    def test_simulated_clock_tehran_timezone(self) -> None:
        initial = datetime(2026, 12, 22, 6, 30, 0, tzinfo=timezone.utc)
        clock = SimulatedClock(initial)

        self.assertEqual(clock.now_utc(), initial)
        local = clock.now_local()
        self.assertEqual(local.hour, 10)
        self.assertEqual(local.minute, 0)
        self.assertEqual(local.utcoffset().total_seconds(), 3.5 * 3600)
        self.assertEqual(clock.iso_utc(), "2026-12-22T06:30:00+00:00")

        advanced = clock.advance(hours=2, minutes=15, seconds=30)
        self.assertEqual(
            advanced, datetime(2026, 12, 22, 8, 45, 30, tzinfo=timezone.utc)
        )
        self.assertEqual(clock.now_local().hour, 12)
        self.assertEqual(clock.now_local().minute, 15)

        reset_dt = datetime(2026, 12, 23, 0, 0, 0)  # naive treated as UTC
        clock.set_time(reset_dt)
        self.assertEqual(clock.now_utc().tzinfo, timezone.utc)
        self.assertEqual(clock.now_local().hour, 3)
        self.assertEqual(clock.now_local().minute, 30)

        sys_clock = SystemClock()
        self.assertIsNotNone(sys_clock.now_utc().tzinfo)
        self.assertEqual(sys_clock.now_local("Asia/Tehran").utcoffset().total_seconds(), 3.5 * 3600)
        self.assertTrue(sys_clock.iso_utc().endswith("+00:00"))

    def test_jalali_and_configurable_working_days(self) -> None:
        # 2026-12-22 is Tuesday (weekday=1), 1405/10/01.
        # Add 2 working days with holiday on Wednesday 2026-12-23:
        # Thu 24 & Fri 25 are weekend, so +1 -> Sat 26, +2 -> Sun 27.
        cal = BusinessCalendar(holidays=frozenset({"2026-12-23"}))

        greg = date(2026, 12, 22)
        jalali = cal.gregorian_to_jalali(greg)
        self.assertEqual(jalali, (1405, 10, 1))
        self.assertEqual(cal.jalali_to_gregorian(*jalali), greg)

        start = datetime(2026, 12, 22, 10, 0, tzinfo=cal.tzinfo())
        self.assertTrue(cal.is_working_day(date(2026, 12, 22)))
        self.assertFalse(cal.is_working_day(date(2026, 12, 23)))  # holiday
        self.assertFalse(cal.is_working_day(date(2026, 12, 24)))  # Thursday
        self.assertFalse(cal.is_working_day(date(2026, 12, 25)))  # Friday
        self.assertTrue(cal.is_working_day(date(2026, 12, 26)))   # Saturday

        result = cal.add_working_days(start, 2)
        self.assertEqual(result.date(), date(2026, 12, 27))
        self.assertEqual((result.hour, result.minute), (10, 0))
        self.assertEqual(cal.add_working_days(result, -2).date(), date(2026, 12, 22))
        self.assertEqual(cal.add_working_days(start, 0), start)

        # Working hours between Tue 10:00 and Sat 12:00 (Wed holiday, Thu/Fri weekend):
        # Tue 10:00..17:00 = 7h, Sat 08:00..12:00 = 4h -> 11h.
        sat_noon = datetime(2026, 12, 26, 12, 0, tzinfo=cal.tzinfo())
        self.assertAlmostEqual(cal.working_hours_between(start, sat_noon), 11.0)
        self.assertEqual(
            cal.next_weekday(start, target_weekday=1, strictly_future=True).date(),
            date(2026, 12, 29),
        )
        self.assertEqual(
            cal.next_weekday(start, target_weekday=1, strictly_future=False).date(),
            date(2026, 12, 22),
        )
        self.assertEqual(cal.format_jalali(start, include_time=True), "1405/10/01 10:00")
        self.assertEqual(
            cal.format_jalali(start, include_time=False, persian_digits=True),
            "۱۴۰۵/۱۰/۰۱",
        )

    def test_persian_direction_and_zwnj_and_jira_keys(self) -> None:
        self.assertEqual(
            detect_text_direction("DEV-1004 بررسی ظرفیت تیم Framework"), "rtl"
        )
        self.assertEqual(
            detect_text_direction("Check DEV-1004 capacity"), "ltr"
        )
        self.assertEqual(detect_text_direction("۱۴۰۵/۱۰/۰۱ DEV-123"), "ltr")

        zwnj_text = "من  می‌خواهم\tگزارش   بفرستم"
        preserved = preserve_zwnj(zwnj_text)
        self.assertIn("می\u200cخواهم", preserved)
        self.assertEqual(preserved, "من می\u200cخواهم گزارش بفرستم")

        self.assertEqual(normalize_persian_digits("۱۴۰۵/۱۰/۰۱ و ٠٩١٢"), "1405/10/01 و 0912")
        self.assertEqual(
            to_persian_digits("Issue DEV-1004 due in 3 days", preserve_codes=True),
            "Issue DEV-1004 due in ۳ days",
        )
        self.assertEqual(
            to_persian_digits("1405/10/01", preserve_codes=False),
            "۱۴۰۵/۱۰/۰۱",
        )

        self.assertEqual(
            extract_jira_keys("See DEV-1004, CORE_2-99, and DEV-1004 again."),
            ["DEV-1004", "CORE_2-99"],
        )
        id_a = new_id("msg")
        id_b = new_id("msg")
        self.assertTrue(id_a.startswith("msg_"))
        self.assertNotEqual(id_a, id_b)

        # Ensure lightweight shared models instantiate cleanly.
        att = AttachmentMeta(filename="spec.pdf", size_bytes=120, content_type="application/pdf")
        email = CapturedEmail(
            id="e1",
            request_id="r1",
            conversation_id="c1",
            direction="outbound",
            sender="a@example.com",
            recipients=["jarvis@ai.invalid"],
            subject="Hi",
            user_instruction="Remember",
            quoted_content="",
            body_text="Remember",
            attachments=[att],
        )
        self.assertEqual(email.attachments[0].filename, "spec.pdf")
        self.assertEqual(ConversationRecord(id="c1", subject="Hi").status, "open")
        self.assertTrue(
            AssistantMessage(
                id="m1",
                conversation_id="c1",
                display_name="Jarvis",
                sender_address="jarvis@ai.invalid",
                subject="Re: Hi",
                body_text="Noted",
            ).unread
        )
        self.assertEqual(
            ReminderRecord(
                id="rem1",
                conversation_id="c1",
                title="Ping",
                body="Ping body",
                due_at_utc="2026-12-23T06:30:00+00:00",
            ).status,
            "scheduled",
        )
        self.assertEqual(
            ObjectiveRecord(
                id="obj1",
                title="Track DEV-1",
                original_instruction="Track DEV-1",
            ).state,
            "active",
        )
        self.assertEqual(
            ActivityEvent(
                id="act1",
                component="core",
                event_type="init",
                summary="Started",
            ).status,
            "ok",
        )

    def test_database_v1_to_v2_migration_preserves_data_and_repeat_startup(self) -> None:
        self.assertEqual(SCHEMA_VERSION, 3)
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "jarvis.db"
            backup_dir = Path(tmp) / "backups"

            db_v1 = JarvisDatabase(db_path, target_version=1, backup_dir=backup_dir)
            try:
                self.assertEqual(db_v1.schema_version(), 1)
                with db_v1.transaction() as conn:
                    conn.execute(
                        "INSERT INTO conversations(id, subject, status, revision, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        ("conv_1", "Capacity Plan", "open", 1, "2026-12-22T06:30:00+00:00", "2026-12-22T06:30:00+00:00"),
                    )
                    conn.execute(
                        "INSERT INTO memories(id, category, title, content, provenance, confidence, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        ("mem_1", "fact", "Team Cap", "Team has 5 devs", "user", 0.95, "2026-12-22T06:30:00+00:00", "2026-12-22T06:30:00+00:00"),
                    )
                    conn.execute(
                        "INSERT INTO assistant_messages(id, conversation_id, display_name, sender_address, subject, body_text, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?)",
                        ("amsg_1", "conv_1", "Jarvis", "jarvis@ai.invalid", "Capacity Summary", "Saved five developer capacity note.", "2026-12-22T06:30:00+00:00"),
                    )
            finally:
                db_v1.close()

            db_v2 = JarvisDatabase(db_path, target_version=2, backup_dir=backup_dir)
            try:
                self.assertEqual(db_v2.schema_version(), 2)
                self.assertEqual(db_v2.integrity_check(), (True, "ok"))
                # Pre-migration backup should have been created when upgrading v1 -> v2.
                self.assertTrue(list(backup_dir.glob("*.db")))

                conn = db_v2.connect()
                self.assertEqual(
                    conn.execute("SELECT subject FROM conversations WHERE id='conv_1'").fetchone()["subject"],
                    "Capacity Plan",
                )
                self.assertEqual(
                    conn.execute("SELECT content FROM memories WHERE id='mem_1'").fetchone()["content"],
                    "Team has 5 devs",
                )
                self.assertEqual(
                    conn.execute("SELECT subject FROM assistant_messages WHERE id='amsg_1'").fetchone()["subject"],
                    "Capacity Summary",
                )
                # messages_fts backfilled from v1 assistant_messages.
                fts_rows = conn.execute(
                    "SELECT message_id FROM messages_fts WHERE messages_fts MATCH 'capacity'"
                ).fetchall()
                self.assertEqual([r["message_id"] for r in fts_rows], ["amsg_1"])
                # New v2 tables exist.
                tables = {
                    r["name"]
                    for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
                }
                self.assertIn("preferences", tables)
                self.assertIn("briefings", tables)
            finally:
                db_v2.close()

            # Upgrade v2 -> v3 adds memory/entity secondary indexes while preserving data.
            db_v3 = JarvisDatabase(db_path, backup_dir=backup_dir)
            try:
                self.assertEqual(db_v3.schema_version(), 3)
                self.assertEqual(db_v3.integrity_check(), (True, "ok"))
                indexes = {
                    r["name"]
                    for r in db_v3.connect()
                    .execute("SELECT name FROM sqlite_master WHERE type='index'")
                    .fetchall()
                }
                for expected_idx in (
                    "idx_entities_external_key",
                    "idx_entities_type_key",
                    "idx_entities_canonical_nocase",
                    "idx_entity_links_src",
                    "idx_entity_links_dst",
                    "idx_memory_entities_entity",
                ):
                    self.assertIn(expected_idx, indexes)
                self.assertEqual(
                    db_v3.connect()
                    .execute("SELECT content FROM memories WHERE id='mem_1'")
                    .fetchone()["content"],
                    "Team has 5 devs",
                )
            finally:
                db_v3.close()

            # Repeat startup must be idempotent.
            db_repeat = JarvisDatabase(db_path, backup_dir=backup_dir)
            try:
                self.assertEqual(db_repeat.schema_version(), 3)
                self.assertEqual(db_repeat.integrity_check(), (True, "ok"))
                fts_count = db_repeat.connect().execute("SELECT COUNT(*) FROM messages_fts").fetchone()[0]
                self.assertEqual(fts_count, 1)
            finally:
                db_repeat.close()

    def test_database_migration_failure_rolls_back_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "jarvis.db"
            backup_dir = Path(tmp) / "backups"

            db = JarvisDatabase(db_path, backup_dir=backup_dir)
            try:
                with db.transaction() as conn:
                    conn.execute(
                        "INSERT INTO conversations(id, subject, status, revision, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        ("conv_safe", "Do Not Lose", "open", 1, "2026-12-22T06:30:00+00:00", "2026-12-22T06:30:00+00:00"),
                    )
            finally:
                db.close()

            next_version = SCHEMA_VERSION + 1

            def bad_migration(conn: sqlite3.Connection) -> None:
                conn.execute("CREATE TABLE temp_should_rollback (id TEXT PRIMARY KEY)")
                conn.execute("INSERT INTO temp_should_rollback(id) VALUES ('x')")
                raise RuntimeError(f"boom during migration {next_version}")

            bad_list = list(MIGRATIONS) + [(next_version, "broken_migration", bad_migration)]
            with self.assertRaisesRegex(RuntimeError, f"boom during migration {next_version}"):
                JarvisDatabase(db_path, target_version=next_version, migrations=bad_list, backup_dir=backup_dir)

            reopened = JarvisDatabase(db_path, backup_dir=backup_dir)
            try:
                self.assertEqual(reopened.schema_version(), SCHEMA_VERSION)
                self.assertEqual(reopened.integrity_check(), (True, "ok"))
                conn = reopened.connect()
                self.assertEqual(
                    conn.execute("SELECT subject FROM conversations WHERE id='conv_safe'").fetchone()["subject"],
                    "Do Not Lose",
                )
                self.assertIsNone(
                    conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table' AND name='temp_should_rollback'"
                    ).fetchone()
                )
            finally:
                reopened.close()

    def test_backup_and_restore_database(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "jarvis.db"
            backup_dir = Path(tmp) / "backups"

            db = JarvisDatabase(db_path, backup_dir=backup_dir)
            try:
                with db.transaction() as conn:
                    conn.execute(
                        "INSERT INTO conversations(id, subject, status, revision, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        ("conv_orig", "Original Subject", "open", 1, "2026-12-22T06:30:00+00:00", "2026-12-22T06:30:00+00:00"),
                    )
            finally:
                db.close()

            backup_file = create_backup(db_path, backup_dir, label="unit")
            self.assertTrue(backup_file.exists())
            manifest_file = backup_file.with_suffix(backup_file.suffix + ".manifest.json")
            self.assertTrue(manifest_file.exists())
            manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
            self.assertTrue(manifest["integrity_ok"])
            self.assertEqual(manifest["schema_version"], SCHEMA_VERSION)

            # Mutate the live DB.
            db_mut = JarvisDatabase(db_path, backup_dir=backup_dir)
            try:
                with db_mut.transaction() as conn:
                    conn.execute("UPDATE conversations SET subject='Mutated' WHERE id='conv_orig'")
            finally:
                db_mut.close()

            restore_backup(backup_file, db_path)

            db_restored = JarvisDatabase(db_path, backup_dir=backup_dir)
            try:
                subject = db_restored.connect().execute(
                    "SELECT subject FROM conversations WHERE id='conv_orig'"
                ).fetchone()["subject"]
                self.assertEqual(subject, "Original Subject")
                self.assertEqual(db_restored.integrity_check(), (True, "ok"))
            finally:
                db_restored.close()

            # Tampered backup must be rejected.
            backup_file.write_bytes(backup_file.read_bytes() + b"corrupt")
            with self.assertRaises(JarvisError):
                restore_backup(backup_file, db_path)

            # Malformed or non-object manifest JSON must raise JarvisError (not JSONDecodeError).
            manifest_file.write_text("{broken json", encoding="utf-8")
            with self.assertRaises(JarvisError):
                restore_backup(backup_file, db_path)

            manifest_file.write_text("[1, 2, 3]", encoding="utf-8")
            with self.assertRaises(JarvisError):
                restore_backup(backup_file, db_path)

    def test_action_ledger_atomic_commit_replay_and_revision_conflict(self) -> None:
        clock = SimulatedClock(datetime(2026, 12, 22, 6, 30, 0, tzinfo=timezone.utc))
        with tempfile.TemporaryDirectory() as tmp:
            db = JarvisDatabase(Path(tmp) / "jarvis.db", clock=clock)
            try:
                with db.transaction() as conn:
                    conn.execute(
                        "INSERT INTO conversations(id, subject, status, revision, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        ("conv_1", "Initial", "open", 1, clock.iso_utc(), clock.iso_utc()),
                    )

                ledger = ActionLedger(db, clock)
                runs = {"count": 0}

                def commit_update(conn: sqlite3.Connection) -> dict[str, object]:
                    runs["count"] += 1
                    conn.execute(
                        "UPDATE conversations SET subject=?, revision=revision+1, updated_at=? WHERE id=?",
                        ("Updated", clock.iso_utc(), "conv_1"),
                    )
                    return {"subject": "Updated", "revision": 2}

                def get_rev(conn: sqlite3.Connection) -> int | None:
                    row = conn.execute(
                        "SELECT revision FROM conversations WHERE id='conv_1'"
                    ).fetchone()
                    return int(row["revision"]) if row else None

                first = ledger.commit_operation(
                    operation_id="op_1",
                    request_id="req_1",
                    action_type="update_conversation",
                    target_id="conv_1",
                    payload={"subject": "Updated"},
                    commit_fn=commit_update,
                    expected_revision=1,
                    revision_check_fn=get_rev,
                )
                self.assertFalse(first.replayed)
                self.assertEqual(first.status, "committed")
                self.assertEqual(first.outcome, {"subject": "Updated", "revision": 2})
                self.assertEqual(runs["count"], 1)

                # Replaying same operation_id must NOT re-execute commit_fn.
                replay = ledger.commit_operation(
                    operation_id="op_1",
                    request_id="req_1",
                    action_type="update_conversation",
                    target_id="conv_1",
                    payload={"subject": "Updated"},
                    commit_fn=commit_update,
                    expected_revision=1,
                    revision_check_fn=get_rev,
                )
                self.assertTrue(replay.replayed)
                self.assertEqual(replay.outcome, {"subject": "Updated", "revision": 2})
                self.assertEqual(runs["count"], 1)

                # Mismatched expected_revision raises REVISION_CONFLICT and rolls back.
                with self.assertRaises(JarvisError) as ctx:
                    ledger.commit_operation(
                        operation_id="op_2",
                        request_id="req_2",
                        action_type="update_conversation",
                        target_id="conv_1",
                        payload={"subject": "Stale"},
                        commit_fn=commit_update,
                        expected_revision=1,
                        revision_check_fn=get_rev,
                    )
                self.assertEqual(ctx.exception.code, REVISION_CONFLICT)
                self.assertEqual(runs["count"], 1)
                self.assertIsNone(
                    db.connect()
                    .execute("SELECT operation_id FROM action_ledger WHERE operation_id='op_2'")
                    .fetchone()
                )

                # Failure inside commit_fn rolls back both target row and ledger row.
                def failing_commit(conn: sqlite3.Connection) -> None:
                    conn.execute("UPDATE conversations SET subject='Partial' WHERE id='conv_1'")
                    raise ValueError("write failed mid-flight")

                with self.assertRaisesRegex(ValueError, "write failed mid-flight"):
                    ledger.commit_operation(
                        operation_id="op_3",
                        request_id="req_3",
                        action_type="update_conversation",
                        target_id="conv_1",
                        payload={"subject": "Partial"},
                        commit_fn=failing_commit,
                    )
                self.assertEqual(
                    db.connect().execute("SELECT subject FROM conversations WHERE id='conv_1'").fetchone()["subject"],
                    "Updated",
                )
                self.assertIsNone(
                    db.connect().execute("SELECT operation_id FROM action_ledger WHERE operation_id='op_3'").fetchone()
                )

                # Uncertain side effect + reconciliation lifecycle.
                unc = ledger.record_uncertain(
                    operation_id="op_ext",
                    request_id="req_ext",
                    action_type="jira_comment",
                    target_id="DEV-123",
                    payload={"comment": "hello"},
                    detail="HTTP timeout after request sent",
                )
                self.assertEqual(unc.status, "uncertain")
                rec = ledger.reconcile("op_ext", "committed", outcome={"comment_id": "42"})
                self.assertEqual(rec.status, "committed")
                self.assertEqual(rec.outcome, {"comment_id": "42"})
            finally:
                db.close()

    def test_database_concurrent_transactions_are_serialized(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = JarvisDatabase(Path(tmp) / "jarvis.db")
            try:
                errors_seen: list[BaseException] = []
                lock = threading.Lock()
                barrier = threading.Barrier(8)

                def worker(worker_id: int) -> None:
                    try:
                        barrier.wait(timeout=5.0)
                        for step in range(25):
                            with db.transaction() as outer:
                                conv_id = f"conv_{worker_id}_{step}"
                                outer.execute(
                                    "INSERT INTO conversations(id, subject, status, revision, created_at, updated_at) "
                                    "VALUES (?, ?, ?, ?, ?, ?)",
                                    (conv_id, f"S-{worker_id}-{step}", "open", 1, "2026-12-22T06:30:00+00:00", "2026-12-22T06:30:00+00:00"),
                                )
                                # Nested transaction on the same thread must use savepoint cleanly.
                                with db.transaction() as inner:
                                    inner.execute(
                                        "UPDATE conversations SET revision=2 WHERE id=?",
                                        (conv_id,),
                                    )
                    except BaseException as exc:
                        with lock:
                            errors_seen.append(exc)

                threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join(timeout=15.0)
                    self.assertFalse(thread.is_alive())

                self.assertEqual(errors_seen, [])
                count = db.connect().execute("SELECT COUNT(*) FROM conversations WHERE revision=2").fetchone()[0]
                self.assertEqual(count, 200)
                self.assertEqual(db.integrity_check(), (True, "ok"))
            finally:
                db.close()

    def test_restore_backup_preserves_sidecars_when_replace_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "jarvis.db"
            backup_dir = Path(tmp) / "backups"

            db = JarvisDatabase(db_path, backup_dir=backup_dir)
            try:
                with db.transaction() as conn:
                    conn.execute(
                        "INSERT INTO conversations(id, subject, status, revision, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        ("conv_1", "Original", "open", 1, "2026-12-22T06:30:00+00:00", "2026-12-22T06:30:00+00:00"),
                    )
            finally:
                db.close()

            backup_file = create_backup(db_path, backup_dir, label="sidecar")
            wal_file = db_path.with_name(db_path.name + "-wal")
            shm_file = db_path.with_name(db_path.name + "-shm")
            journal_file = db_path.with_name(db_path.name + "-journal")
            wal_file.write_bytes(b"wal-sentinel")
            shm_file.write_bytes(b"shm-sentinel")
            journal_file.write_bytes(b"journal-sentinel")

            real_replace = os.replace

            def fail_target_replace(src: os.PathLike[str] | str, dst: os.PathLike[str] | str) -> None:
                if Path(dst) == db_path:
                    raise PermissionError("target db locked")
                real_replace(src, dst)

            with mock.patch("jarvis.storage.backup.os.replace", side_effect=fail_target_replace):
                with self.assertRaises(PermissionError):
                    restore_backup(backup_file, db_path)

            self.assertEqual(wal_file.read_bytes(), b"wal-sentinel")
            self.assertEqual(shm_file.read_bytes(), b"shm-sentinel")
            self.assertEqual(journal_file.read_bytes(), b"journal-sentinel")

    def test_action_ledger_guards_payload_mismatch_non_committed_and_overwrite(self) -> None:
        clock = SimulatedClock(datetime(2026, 12, 22, 6, 30, 0, tzinfo=timezone.utc))
        with tempfile.TemporaryDirectory() as tmp:
            db = JarvisDatabase(Path(tmp) / "jarvis.db", clock=clock)
            try:
                ledger = ActionLedger(db, clock)
                runs = {"count": 0}

                def commit_noop(conn: sqlite3.Connection) -> dict[str, str]:
                    runs["count"] += 1
                    return {"status": "done"}

                ledger.commit_operation(
                    operation_id="op_committed",
                    request_id="req_1",
                    action_type="test_op",
                    target_id="t1",
                    payload={"value": 1},
                    commit_fn=commit_noop,
                )
                self.assertEqual(runs["count"], 1)

                # Replaying with different payload must raise REVISION_CONFLICT.
                with self.assertRaises(JarvisError) as mismatch_ctx:
                    ledger.commit_operation(
                        operation_id="op_committed",
                        request_id="req_1",
                        action_type="test_op",
                        target_id="t1",
                        payload={"value": 2},
                        commit_fn=commit_noop,
                    )
                self.assertEqual(mismatch_ctx.exception.code, REVISION_CONFLICT)
                self.assertEqual(mismatch_ctx.exception.component, "storage.ledger")
                self.assertEqual(runs["count"], 1)

                # record_uncertain must refuse to overwrite a committed operation.
                with self.assertRaises(JarvisError) as overwrite_ctx:
                    ledger.record_uncertain(
                        operation_id="op_committed",
                        request_id="req_1",
                        action_type="test_op",
                        target_id="t1",
                        payload={"value": 1},
                        detail="late timeout",
                    )
                self.assertEqual(overwrite_ctx.exception.code, REVISION_CONFLICT)
                self.assertEqual(ledger.get_operation("op_committed").status, "committed")

                # Existing failed and in_flight rows must raise JarvisError (not IntegrityError).
                for bad_status in ("in_flight", "failed", "uncertain"):
                    op_id = f"op_{bad_status}"
                    with db.transaction() as conn:
                        conn.execute(
                            """
                            INSERT INTO action_ledger (
                                operation_id, request_id, action_type, target_id,
                                expected_revision, payload_hash, status, outcome_json,
                                error_code, created_at, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                op_id,
                                f"req_{bad_status}",
                                "test_op",
                                "t1",
                                None,
                                "deadbeef",
                                bad_status,
                                None,
                                "",
                                clock.iso_utc(),
                                clock.iso_utc(),
                            ),
                        )
                    with self.assertRaises(JarvisError) as bad_ctx:
                        ledger.commit_operation(
                            operation_id=op_id,
                            request_id=f"req_{bad_status}",
                            action_type="test_op",
                            target_id="t1",
                            payload={"value": 1},
                            commit_fn=commit_noop,
                        )
                    self.assertEqual(bad_ctx.exception.code, REVISION_CONFLICT)
                self.assertEqual(runs["count"], 1)
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main()
