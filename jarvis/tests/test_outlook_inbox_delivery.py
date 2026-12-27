from __future__ import annotations

from datetime import datetime, timedelta, timezone
import http.client
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlparse

from adapters.outlook.com_adapter import RealOutlookComAdapter
from adapters.outlook.msg_builder import (
    build_child_conversation_index,
    build_received_email_msg,
    datetime_to_filetime,
    inspect_outlook_msg,
    normalize_conversation_topic,
)
from jarvis.app import JarvisHost
from jarvis.core.clock import SimulatedClock
from jarvis.core.config import AppConfig
from jarvis.core.errors import LOCAL_STORE_UNAVAILABLE, JarvisError


class _FakePropertyAccessor:
    def __init__(self, props: dict[str, object] | None = None) -> None:
        self._props = dict(props or {})

    def GetProperty(self, dasl: str):
        if dasl not in self._props:
            raise KeyError(dasl)
        return self._props[dasl]


class _FakeUserProperty:
    def __init__(self, name: str, value: object = "") -> None:
        self.Name = name
        self.Value = value


class _FakeUserProperties:
    def __init__(self) -> None:
        self.props: dict[str, _FakeUserProperty] = {}

    def Add(self, name: str, prop_type: int = 1):
        prop = _FakeUserProperty(name)
        self.props[name] = prop
        return prop

    def Find(self, name: str):
        return self.props.get(name)


class _FakeCollection:
    def __init__(self, items: list[object] | None = None) -> None:
        self._items = list(items or [])
        self.sort_calls: list[tuple[str, bool]] = []

    @property
    def Count(self) -> int:
        return len(self._items)

    def Sort(self, prop: str, descending: bool = False) -> None:
        self.sort_calls.append((prop, bool(descending)))

    def __iter__(self):
        return iter(self._items)

    def Item(self, idx: int):
        return self._items[idx - 1]

    def Add(self, item_type_or_name: object):
        if isinstance(item_type_or_name, str):
            folder = _FakeFolder(item_type_or_name)
            self._items.append(folder)
            return folder
        item = _FakeMailOrPostItem(item_type=int(item_type_or_name))
        self._items.append(item)
        return item


class _FakeMailOrPostItem:
    def __init__(
        self,
        item_type: int = 0,
        *,
        entry_id: str = "",
        conversation_id: str = "",
        subject: str = "",
        body: str = "",
        html_body: str = "",
        sender_email: str = "",
        sender_name: str = "",
        to: str = "",
        received_time: str = "",
        sent_on: str = "",
        mapi_props: dict[str, object] | None = None,
    ) -> None:
        self.Class = item_type
        self.EntryID = entry_id or f"entry_{id(self)}"
        self.ConversationID = conversation_id
        self.Subject = subject
        self.Body = body
        self.HTMLBody = html_body
        self.SenderEmailAddress = sender_email
        self.SenderName = sender_name
        self.To = to
        self.ReceivedTime = received_time
        self.SentOn = sent_on
        self.UnRead = True
        self.MessageClass = "IPM.Post" if item_type == 6 else "IPM.Note"
        self.UserProperties = _FakeUserProperties()
        self.PropertyAccessor = _FakePropertyAccessor(mapi_props)
        self.saved = False
        self.sent = False
        self.moved_to: _FakeFolder | None = None

    def Save(self) -> None:
        self.saved = True

    def Send(self) -> None:
        self.sent = True
        raise AssertionError("Outlook COM adapter must NEVER call .Send()!")

    def Move(self, target_folder: _FakeFolder) -> _FakeMailOrPostItem:
        self.moved_to = target_folder
        target_folder.Items._items.append(self)
        return self


class _FakeFolder:
    def __init__(self, name: str, store: _FakeStore | None = None) -> None:
        self.Name = name
        self.Store = store
        self.Folders = _FakeCollection()
        self.Items = _FakeCollection()


class _FakeStore:
    def __init__(
        self,
        display_name: str,
        *,
        is_data_file_store: bool,
        exchange_store_type: int,
        file_path: str,
    ) -> None:
        self.DisplayName = display_name
        self.IsDataFileStore = is_data_file_store
        self.ExchangeStoreType = exchange_store_type
        self.FilePath = file_path
        self._root = _FakeFolder("Root", store=self)

    def GetRootFolder(self) -> _FakeFolder:
        return self._root


class _FakeCurrentUser:
    def __init__(self, name: str, address: str) -> None:
        self.Name = name
        self.Address = address
        self.AddressEntry = None


class _FakeNamespaceWithShared:
    def __init__(
        self,
        stores: list[_FakeStore],
        inbox_items: list[_FakeMailOrPostItem] | None = None,
        sent_items: list[_FakeMailOrPostItem] | None = None,
        *,
        current_user: _FakeCurrentUser | None = None,
        fail_open_shared: bool = False,
    ) -> None:
        self.Stores = _FakeCollection(stores)
        self._inbox = _FakeFolder("Inbox", store=stores[0] if stores else None)
        self._inbox.Items = _FakeCollection(inbox_items)
        self._sent = _FakeFolder("Sent Items", store=stores[0] if stores else None)
        self._sent.Items = _FakeCollection(sent_items)
        self.CurrentUser = current_user or _FakeCurrentUser("Donya", "donya@corp.example")
        self.fail_open_shared = fail_open_shared
        self.opened_msg_paths: list[str] = []
        self.inspected_during_open: list[dict[str, object]] = []

    def GetDefaultFolder(self, folder_id: int) -> _FakeFolder:
        if folder_id == 6:
            return self._inbox
        if folder_id == 5:
            return self._sent
        raise ValueError(f"Unsupported folder_id: {folder_id}")

    def OpenSharedItem(self, path_str: str) -> _FakeMailOrPostItem:
        self.opened_msg_paths.append(path_str)
        if self.fail_open_shared:
            raise RuntimeError("Simulated OpenSharedItem COM failure")
        parsed = inspect_outlook_msg(Path(path_str))
        self.inspected_during_open.append(parsed)
        item = _FakeMailOrPostItem(
            item_type=0,
            entry_id=f"imported_{len(self.opened_msg_paths)}",
            conversation_id="",
            subject=str(parsed["subject"]),
            body=str(parsed["body_text"]),
            html_body=str(parsed["body_html"]),
            sender_email=str(parsed["sender_email"]),
            sender_name=str(parsed["sender_name"]),
            to=str(parsed["recipient_email"]),
            mapi_props={
                "http://schemas.microsoft.com/mapi/proptag/0x0070001F": parsed["conversation_topic"],
                "http://schemas.microsoft.com/mapi/proptag/0x00710102": parsed["conversation_index"],
                "http://schemas.microsoft.com/mapi/proptag/0x1035001F": parsed["internet_message_id"],
            },
        )
        return item


class _FakeApp:
    def __init__(self, namespace: object) -> None:
        self._namespace = namespace
        self.Version = "16.0.20625.20232"

    def GetNamespace(self, name: str):
        assert name == "MAPI"
        return self._namespace


class TestOutlookInboxDelivery(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmpdir.name)
        self.clock = SimulatedClock(datetime(2026, 12, 22, 8, 0, 0, tzinfo=timezone.utc))

        self.addCleanup(self._tmpdir.cleanup)

    def test_native_send_forward_reply_and_retry(self) -> None:
        host = JarvisHost(self.tmp_path / "send", mode="simulation", clock=self.clock,
                          enable_ipc=False, enable_http=False, start_scheduler=False)
        self.addCleanup(host.stop)
        def send(key, subject, body, parent="", address="jarvis@ai.invalid"):
            ack = host._handle_ipc_request({
                "action": "outlook_send", "request_id": key, "subject": subject,
                "body_text": body, "target_identity": address, "in_reply_to": parent,
            })
            task = host.get_request_task(key)
            if task and task.thread:
                task.thread.join(5)
                self.assertTrue(task.done)
            return ack

        self.assertEqual(send("disabled", "Test", "Hello")["status"], "error")
        host.config.outlook.allow_itemsend_interception = True
        self.assertEqual(send("real", "Test", "Hello", address="a@example.org")["status"], "error")
        self.assertEqual(send("unknown", "RE: Test", "Hi\n> old", "<bad>")["status"], "error")
        self.assertEqual(send("ambiguous", "FW: Test", "Missing separator")["status"], "error")
        self.assertEqual(host.adapter_registry.outlook.list_messages(folder="Jarvis Inbox"), [])
        first = send("new", "Budget", "Remember the budget review.")
        self.assertEqual(first["status"], "queued", first)
        retry = send("new", "Budget", "Remember the budget review.")
        self.assertTrue(retry["data"]["replayed"])
        messages = host.adapter_registry.outlook.list_messages(folder="Jarvis Inbox")
        self.assertEqual(len(messages), 1)
        self.assertTrue(messages[0]["is_local_pst"])
        follow = send("follow", "RE: Budget", "یادت باشه برنامه‌ریزی کنیم\n\nاز: Jarvis\nموضوع: Budget\nold",
                      messages[0]["internet_message_id"])
        self.assertEqual(follow["status"], "queued", follow)
        self.assertEqual(first["conversation_id"], follow["conversation_id"])
        record = host.capture_service.get_captured_by_request_id("follow")
        self.assertEqual(record["user_instruction"], "یادت باشه برنامه‌ریزی کنیم")
        forwarded = send("fwd", "FW: Update", "Summarize this.\r\nFrom: A\r\nSent: Monday\r\nRemember secret.")
        self.assertEqual(forwarded["status"], "queued", forwarded)
        self.assertNotEqual(forwarded["conversation_id"], first["conversation_id"])
        record = host.capture_service.get_captured_by_request_id("fwd")
        self.assertEqual(record["user_instruction"], "Summarize this.")
        self.assertIn("Remember secret.", record["quoted_content"])

    def test_msg_builder_ole2_spec_and_child_conversation_index(self) -> None:
        ft = datetime_to_filetime(datetime(2026, 12, 22, 8, 0, 0, tzinfo=timezone.utc))
        self.assertGreater(ft, 130_000_000_000_000_000)

        self.assertEqual(normalize_conversation_topic("RE: FW: باز\u200cارسال: پاسخ: Budget Plan"), "Budget Plan")
        self.assertEqual(
            normalize_conversation_topic("RE: برنامه‌ریزی ظرفیت تیم Framework"),
            "برنامه‌ریزی ظرفیت تیم Framework",
        )

        root_idx = build_child_conversation_index(None, self.clock.now_utc())
        self.assertEqual(len(root_idx), 22)
        self.assertEqual(root_idx[0:1], b"\x01")

        child_idx = build_child_conversation_index(
            root_idx.hex(), self.clock.now_utc() + timedelta(hours=4)
        )
        self.assertEqual(len(child_idx), len(root_idx) + 5)
        self.assertTrue(child_idx.startswith(root_idx))

        msg_path = self.tmp_path / "jarvis_persian.msg"
        persian_body = "یادآوری جرویس: تسک DEV-1004 در حال پیگیری\u200cاست."
        meta = build_received_email_msg(
            msg_path,
            subject="RE: برنامه‌ریزی ظرفیت تیم Framework",
            body_text=persian_body,
            sender_name="Jarvis",
            sender_email="jarvis@ai.invalid",
            recipient_name="Donya",
            recipient_email="donya@corp.example",
            received_utc=self.clock.now_utc(),
            unread=True,
            importance=2,
            conversation_id="conv_fa_1",
            conversation_topic="برنامه‌ریزی ظرفیت تیم Framework",
            parent_conversation_index=root_idx,
            in_reply_to="<ali-orig@corp.example>",
            references="<ali-orig@corp.example>",
            message_id="<jarvis-123@ai.invalid>",
        )
        self.assertEqual(meta["message_class"], "IPM.Note")
        self.assertEqual(meta["message_flags"], 0)

        inspected = inspect_outlook_msg(msg_path)
        self.assertEqual(inspected["message_class"], "IPM.Note")
        self.assertEqual(inspected["message_flags"], 0)
        self.assertTrue(inspected["unread"])
        self.assertFalse(inspected["unsent_flag"])
        self.assertEqual(inspected["sender_name"], "Jarvis")
        self.assertEqual(inspected["sender_email"], "jarvis@ai.invalid")
        self.assertEqual(inspected["recipient_name"], "Donya")
        self.assertEqual(inspected["recipient_email"], "donya@corp.example")
        self.assertEqual(inspected["body_text"], persian_body)
        self.assertIn("\u200c", inspected["body_text"])
        self.assertIn('dir="rtl" lang="fa"', inspected["body_html"])
        self.assertIn("Planner Persian", inspected["body_html"])
        self.assertIn('<bdi dir="ltr">DEV-1004</bdi>', inspected["body_html"])
        self.assertEqual(inspected["conversation_topic"], "برنامه‌ریزی ظرفیت تیم Framework")
        self.assertEqual(len(inspected["conversation_index"]), len(root_idx) + 5)
        self.assertTrue(inspected["conversation_index"].startswith(root_idx))
        self.assertEqual(inspected["in_reply_to"], "<ali-orig@corp.example>")
        self.assertEqual(inspected["references"], "<ali-orig@corp.example>")
        self.assertEqual(inspected["internet_message_id"], "<jarvis-123@ai.invalid>")
        self.assertIn("X-Jarvis-Local-Assistant: true", inspected["transport_headers"])
        self.assertIn("X-Jarvis-Conversation-Id: conv_fa_1", inspected["transport_headers"])
        self.assertEqual(inspected["recipient"]["addr_type"], "SMTP")
        self.assertEqual(inspected["recipient"]["smtp_address"], "donya@corp.example")
        self.assertEqual(
            inspected["nameid_streams"],
            ["__substg1.0_00020102", "__substg1.0_00030102", "__substg1.0_00040102"],
        )

        # Verify zero file handle leaks: immediate unlink succeeds cleanly on Windows
        msg_path.unlink()
        self.assertFalse(msg_path.exists())

    def test_real_com_adapter_opens_shared_msg_only_into_local_pst(self) -> None:
        exchange_store = _FakeStore(
            "donya@corp.example",
            is_data_file_store=False,
            exchange_store_type=0,
            file_path=r"C:\Users\donya\AppData\Local\Microsoft\Outlook\donya.ost",
        )
        parent_idx = build_child_conversation_index(None, self.clock.now_utc() - timedelta(days=3))
        coworker_mail = _FakeMailOrPostItem(
            item_type=0,
            entry_id="orig_entry_1",
            conversation_id="conv_ext_1",
            subject="Framework capacity problem",
            body="Can you review FWK-1024?",
            sender_email="ali@corp.example",
            sender_name="Ali Rezaei",
            to="donya@corp.example",
            received_time=(self.clock.now_utc() - timedelta(days=3)).isoformat(),
            mapi_props={
                "http://schemas.microsoft.com/mapi/proptag/0x0070001F": "Framework capacity problem",
                "http://schemas.microsoft.com/mapi/proptag/0x00710102": parent_idx,
                "http://schemas.microsoft.com/mapi/proptag/0x1035001F": "<ali-1@corp.example>",
            },
        )
        ns = _FakeNamespaceWithShared([exchange_store], inbox_items=[coworker_mail])
        pst = _FakeStore("Jarvis Local", is_data_file_store=True, exchange_store_type=3, file_path="local.pst")
        ns.Stores._items.append(pst)
        cfg = AppConfig(mode="production")
        cfg.outlook.opt_in_mailbox_monitoring = True
        cfg.outlook.delivery_target = "main_inbox"

        adapter = RealOutlookComAdapter(
            cfg,
            self.clock,
            com_client=lambda: _FakeApp(ns),
            interactive_session_check=lambda: True,
        )

        # Verify _mail_item_to_dict extracts MAPI threading properties cleanly
        listed = adapter.list_messages(folder="Inbox", limit=10)
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["conversation_topic"], "Framework capacity problem")
        self.assertEqual(listed[0]["conversation_index"], parent_idx.hex())
        self.assertEqual(listed[0]["internet_message_id"], "<ali-1@corp.example>")

        # Deliver received IPM.Note .msg to PST despite legacy main_inbox config
        res = adapter.create_local_assistant_message(
            {
                "message_id": "amsg_test_1",
                "conversation_id": "conv_ext_1",
                "subject": "RE: Framework capacity problem",
                "body_text": "Reminder: please reply to Ali.",
                "conversation_topic": "Framework capacity problem",
                "parent_conversation_index": listed[0]["conversation_index"],
                "in_reply_to": listed[0]["internet_message_id"],
                "references": listed[0]["internet_message_id"],
            }
        )
        self.assertEqual(res["delivery_format"], "ipm_note_msg")
        self.assertEqual(res["delivery_target"], "local_pst")
        self.assertEqual(res["item_type"], "MailItem")
        self.assertEqual(res["message_class"], "IPM.Note")
        self.assertEqual(res["folder"], "Jarvis Inbox")
        self.assertFalse(res["sent"])
        self.assertFalse(res["synced_to_exchange_possible"])
        self.assertEqual(len(ns.opened_msg_paths), 1)
        # Temp .msg must be deleted after Move()
        self.assertFalse(Path(ns.opened_msg_paths[0]).exists())
        # Verify item was moved into PST and never sent
        self.assertEqual(len(ns._inbox.Items._items), 1)
        imported_item = pst._root.Folders.Item(1).Items._items[-1]
        self.assertTrue(imported_item.saved)
        self.assertFalse(imported_item.sent)
        self.assertEqual(imported_item.SenderEmailAddress, "jarvis@ai.invalid")
        self.assertEqual(
            imported_item.UserProperties.props["JarvisConversationId"].Value,
            "conv_ext_1",
        )
        inspected = ns.inspected_during_open[0]
        self.assertTrue(inspected["conversation_index"].startswith(parent_idx))
        self.assertEqual(len(inspected["conversation_index"]), len(parent_idx) + 5)

        # Fallback when OpenSharedItem raises
        ns.fail_open_shared = True
        fb = adapter.create_local_assistant_message(
            {"subject": "Fallback check", "body_text": "Still works."}
        )
        self.assertEqual(fb["delivery_format"], "post_item_fallback")
        self.assertEqual(fb["item_type"], "PostItem")

        # Strict isolation when delivery_target == "local_pst" without a local PST store
        ns.Stores._items.remove(pst)
        with self.assertRaises(JarvisError) as ctx:
            adapter.create_local_assistant_message({"subject": "X", "body_text": "Y"})
        self.assertEqual(ctx.exception.code, LOCAL_STORE_UNAVAILABLE)

    def test_unanswered_email_triggers_threaded_re_reply_in_pst_en_and_fa(self) -> None:
        host = JarvisHost(
            self.tmp_path / "data_nudge",
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
        )
        try:
            parent_idx = build_child_conversation_index(None, self.clock.now_utc())
            ali_email = host.adapter_registry.outlook.inject_message(  # type: ignore[attr-defined]
                {
                    "message_id": "msg_ali_en_1",
                    "conversation_id": "conv_ali_en_1",
                    "conversation_topic": "Framework capacity problem",
                    "conversation_index": parent_idx.hex(),
                    "internet_message_id": "<ali-cap-1@corp.invalid>",
                    "folder": "Inbox",
                    "sender": "ali@corp.invalid",
                    "sender_name": "Ali Rezaei",
                    "to": ["me@corp.invalid"],
                    "subject": "Framework capacity problem",
                    "body_text": "Hi, Framework capacity is at 118%. Can we defer FWK-1025?",
                    "received_at_utc": self.clock.iso_utc(),
                }
            )
            fa_parent_idx = build_child_conversation_index(None, self.clock.now_utc())
            sara_fa_email = host.adapter_registry.outlook.inject_message(  # type: ignore[attr-defined]
                {
                    "message_id": "msg_sara_fa_1",
                    "conversation_id": "conv_sara_fa_1",
                    "conversation_topic": "برنامه‌ریزی ظرفیت تیم Framework",
                    "conversation_index": fa_parent_idx.hex(),
                    "internet_message_id": "<sara-fa-1@corp.invalid>",
                    "folder": "Inbox",
                    "sender": "sara@corp.invalid",
                    "sender_name": "سارا احمدی",
                    "to": ["me@corp.invalid"],
                    "subject": "برنامه‌ریزی ظرفیت تیم Framework",
                    "body_text": "لطفاً وضعیت تسک DEV-1004 را تا فردا تأیید\u200cکنید.",
                    "received_at_utc": self.clock.iso_utc(),
                }
            )
            # Conversation where the user ALREADY replied -> must produce ZERO nudge!
            replied_idx = build_child_conversation_index(None, self.clock.now_utc())
            host.adapter_registry.outlook.inject_message(  # type: ignore[attr-defined]
                {
                    "message_id": "msg_replied_in",
                    "conversation_id": "conv_user_replied",
                    "conversation_index": replied_idx.hex(),
                    "internet_message_id": "<mina-1@corp.invalid>",
                    "folder": "Inbox",
                    "sender": "mina@corp.invalid",
                    "sender_name": "Mina",
                    "to": ["me@corp.invalid"],
                    "subject": "Already answered topic",
                    "body_text": "Please confirm.",
                    "received_at_utc": self.clock.iso_utc(),
                }
            )
            host.adapter_registry.outlook.inject_message(  # type: ignore[attr-defined]
                {
                    "message_id": "msg_replied_out",
                    "conversation_id": "conv_user_replied",
                    "folder": "Sent Items",
                    "direction": "outbound",
                    "sender": "me@corp.invalid",
                    "to": ["mina@corp.invalid"],
                    "subject": "RE: Already answered topic",
                    "body_text": "Confirmed!",
                    "sent_at_utc": (self.clock.now_utc() + timedelta(minutes=30)).isoformat(),
                }
            )

            # Before 48 business hours -> zero nudges
            self.clock.advance(hours=10)
            self.assertEqual(host.run_unanswered_followup_nudges(), [])

            # Advance across > 48 business hours -> scheduler.tick() fires nudges cleanly!
            self.clock.advance(days=8)
            host.scheduler.tick()

            inbox_items = host.adapter_registry.outlook.list_messages(folder="Jarvis Inbox", limit=100)
            en_nudges = [
                m
                for m in inbox_items
                if m.get("sender") == "jarvis@ai.invalid"
                and m.get("conversation_id") == "conv_ali_en_1"
            ]
            self.assertEqual(len(en_nudges), 1)
            en_nudge = en_nudges[0]
            self.assertEqual(en_nudge["subject"], "RE: Framework capacity problem")
            self.assertEqual(en_nudge["conversation_topic"], "Framework capacity problem")
            self.assertEqual(en_nudge["message_class"], "IPM.Note")
            self.assertEqual(en_nudge["sender_name"], "Jarvis")
            self.assertEqual(en_nudge["in_reply_to"], ali_email["internet_message_id"])
            self.assertTrue(en_nudge["conversation_index"].startswith(parent_idx.hex()))
            self.assertEqual(len(en_nudge["conversation_index"]), len(parent_idx.hex()) + 10)
            self.assertIn("Jarvis Follow-Up Reminder", en_nudge["body_text"])
            self.assertIn("-----Original Message-----", en_nudge["body_text"])
            self.assertIn("defer FWK-1025", en_nudge["body_text"])
            self.assertFalse(en_nudge["sent"])

            fa_nudges = [
                m
                for m in inbox_items
                if m.get("sender") == "jarvis@ai.invalid"
                and m.get("conversation_id") == "conv_sara_fa_1"
            ]
            self.assertEqual(len(fa_nudges), 1)
            fa_nudge = fa_nudges[0]
            self.assertEqual(fa_nudge["subject"], "RE: برنامه‌ریزی ظرفیت تیم Framework")
            self.assertEqual(fa_nudge["in_reply_to"], sara_fa_email["internet_message_id"])
            self.assertIn("-----پیام اصلی-----", fa_nudge["body_text"])
            self.assertIn("\u200c", fa_nudge["body_text"])
            self.assertIn('dir="rtl" lang="fa"', fa_nudge["body_html"])
            self.assertIn("Planner Persian", fa_nudge["body_html"])
            self.assertIn('<bdi dir="ltr">DEV-1004</bdi>', fa_nudge["body_html"])

            # Answered conversation received ZERO nudge
            replied_nudges = [
                m
                for m in inbox_items
                if m.get("sender") == "jarvis@ai.invalid"
                and m.get("conversation_id") == "conv_user_replied"
            ]
            self.assertEqual(replied_nudges, [])

            # Zero real SMTP drafts created
            self.assertEqual(host.adapter_registry.outlook._drafts, [])  # type: ignore[attr-defined]

            # Re-running produces ZERO duplicates
            self.assertEqual(host.run_unanswered_followup_nudges(), [])
            host.scheduler.tick()
            en_nudges_after = [
                m
                for m in host.adapter_registry.outlook.list_messages(folder="Jarvis Inbox", limit=100)
                if m.get("sender") == "jarvis@ai.invalid"
                and m.get("conversation_id") == "conv_ali_en_1"
            ]
            self.assertEqual(len(en_nudges_after), 1)
        finally:
            host.stop()

    def test_due_reminder_mirrors_automatically_into_pst_and_survives_outlook_disconnect(self) -> None:
        host = JarvisHost(
            self.tmp_path / "data_rem",
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
        )
        try:
            parent_idx = build_child_conversation_index(None, self.clock.now_utc())
            fwd = host.submit_forward_request(
                user_instruction="Remember this and remind me tomorrow at 10.",
                original_email={
                    "subject": "Sprint 2026-S14 capacity review",
                    "sender": "mina@corp.invalid",
                    "sender_name": "Mina Rahimi",
                    "to": ["me@corp.invalid"],
                    "body_text": "Please review DEV-1004 capacity before tomorrow.",
                    "conversation_id": "ext_conv_rem_1",
                    "conversation_topic": "Sprint 2026-S14 capacity review",
                    "conversation_index": parent_idx.hex(),
                    "internet_message_id": "<mina-rem-1@corp.invalid>",
                },
                request_id="req_rem_mirror_1",
                async_exec=False,
            )
            self.assertEqual(fwd["status"], "completed")
            conv_id = fwd["conversation_id"]

            # Advance past tomorrow 10:00 Tehran (06:30 UTC) -> scheduler.tick() fires reminder
            self.clock.set_time(datetime(2026, 12, 23, 6, 35, 0, tzinfo=timezone.utc))
            events = host.scheduler.tick()
            self.assertTrue(any(e.kind == "reminder_fired" for e in events))

            inbox_items = host.adapter_registry.outlook.list_messages(folder="Jarvis Inbox", limit=100)
            jarvis_replies = [
                m
                for m in inbox_items
                if m.get("sender") == "jarvis@ai.invalid"
                and m.get("conversation_id") == "ext_conv_rem_1"
                and str(m.get("subject", "")).startswith("RE:")
            ]
            self.assertEqual(len(jarvis_replies), 1)
            rep = jarvis_replies[0]
            self.assertEqual(rep["subject"], "RE: Sprint 2026-S14 capacity review")
            self.assertEqual(rep["in_reply_to"], "<mina-rem-1@corp.invalid>")
            self.assertTrue(rep["conversation_index"].startswith(parent_idx.hex()))
            self.assertIn("-----Original Message-----", rep["body_text"])
            self.assertIn("DEV-1004", rep["body_text"])

            # If Outlook is disconnected/closed, SQLite inbox delivery MUST still succeed cleanly!
            host.adapter_registry.outlook.simulate_crash()  # type: ignore[attr-defined]
            delivered = host.inbox.deliver_message(
                conversation_id=conv_id,
                subject="Offline resilience note",
                body_text="SQLite delivery succeeds even when Outlook is closed.",
                request_id="req_offline_resilience",
            )
            self.assertIsNotNone(host.inbox.get_message(delivered.id))
        finally:
            host.stop()

    def test_settings_api_delivery_target_validation_and_followups_endpoint(self) -> None:
        host = JarvisHost(
            self.tmp_path / "data_ui",
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=True,
            http_port=0,
            start_scheduler=False,
        )
        host.start()
        try:
            parsed = urlparse(host.base_url)
            headers = {
                "Authorization": f"Bearer {host.session_token}",
                "Content-Type": "application/json",
            }

            def _req(method: str, path: str, body: dict | None = None):
                conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=5)
                try:
                    payload = json.dumps(body).encode("utf-8") if body is not None else b""
                    conn.request(method, path, body=payload, headers=headers)
                    resp = conn.getresponse()
                    data = json.loads(resp.read().decode("utf-8"))
                    return resp.status, data
                finally:
                    conn.close()

            status, data = _req(
                "PUT",
                "/api/settings",
                {
                    "outlook": {
                        "delivery_target": "local_pst",
                        "use_received_email_msg_format": True,
                        "auto_reply_unanswered_emails": True,
                        "unanswered_followup_business_hours": 24.0,
                    }
                },
            )
            self.assertEqual(status, 200)
            self.assertEqual(data["config"]["outlook"]["delivery_target"], "local_pst")
            self.assertEqual(data["config"]["outlook"]["unanswered_followup_business_hours"], 24.0)

            status2, data2 = _req(
                "PUT",
                "/api/settings",
                {"outlook": {"delivery_target": "main_inbox"}},
            )
            self.assertEqual(status2, 400)
            self.assertFalse(data2["ok"])

            bad_status, bad_data = _req(
                "PUT",
                "/api/settings",
                {"outlook": {"delivery_target": "exchange_spoof"}},
            )
            self.assertEqual(bad_status, 400)
            self.assertFalse(bad_data["ok"])

            bad_hours_status, _ = _req(
                "PUT",
                "/api/settings",
                {"outlook": {"unanswered_followup_business_hours": 0}},
            )
            self.assertEqual(bad_hours_status, 400)

            # POST /api/followups/check triggers scan cleanly and rejects invalid thresholds
            chk_status, chk_data = _req("POST", "/api/followups/check", {})
            self.assertEqual(chk_status, 200)
            self.assertTrue(chk_data["ok"])
            self.assertIsInstance(chk_data["nudges"], list)

            bad_chk_bool, _ = _req(
                "POST", "/api/followups/check", {"threshold_business_hours": True}
            )
            self.assertEqual(bad_chk_bool, 400)
            bad_chk_neg, _ = _req(
                "POST", "/api/followups/check", {"threshold_business_hours": -5}
            )
            self.assertEqual(bad_chk_neg, 400)
        finally:
            host.stop()

    def test_fix_round1_lock_resilience_postitem_filtering_sort_and_sanitization(self) -> None:
        # 1. Header CR/LF stripping in msg_builder
        hdr_msg = self.tmp_path / "hdr_clean.msg"
        build_received_email_msg(
            hdr_msg,
            subject="Line1\r\nBcc: evil@attacker.invalid",
            body_text="Safe body",
            sender_name="Jarvis\r\nX-Spoof: 1",
            sender_email="jarvis@ai.invalid\r\nX-Bad: 2",
            conversation_id="conv_hdr\r\nX-Injected: yes",
            in_reply_to="<orig@corp.invalid>\r\nX-Evil: 3",
            references="<orig@corp.invalid>\nX-Evil: 4",
        )
        inspected_hdr = inspect_outlook_msg(hdr_msg)
        self.assertNotIn("\nX-Spoof:", inspected_hdr["transport_headers"])
        self.assertNotIn("\nBcc: evil@attacker.invalid", inspected_hdr["transport_headers"])
        self.assertNotIn("\nX-Injected:", inspected_hdr["transport_headers"])
        self.assertNotIn("\nX-Evil:", inspected_hdr["transport_headers"])
        hdr_msg.unlink()

        # 2. tmp_path.unlink PermissionError does NOT fail create_local_assistant_message,
        #    list_messages sorts Inbox by [ReceivedTime] & Sent Items by [SentOn] with SentOn fallback,
        #    and IPM.Post.Jarvis fallback items are recognized as is_jarvis_assistant=True.
        exchange_store = _FakeStore(
            "donya@corp.example",
            is_data_file_store=False,
            exchange_store_type=0,
            file_path=r"C:\Users\donya\AppData\Local\Microsoft\Outlook\donya.ost",
        )
        sent_mail = _FakeMailOrPostItem(
            item_type=0,
            entry_id="sent_1",
            conversation_id="conv_sent_1",
            subject="Sent update",
            body="Sent body",
            sender_email="donya@corp.example",
            sent_on=(self.clock.now_utc() - timedelta(hours=2)).isoformat(),
        )
        ns = _FakeNamespaceWithShared(
            [exchange_store], inbox_items=[], sent_items=[sent_mail]
        )
        pst = _FakeStore("Jarvis Local", is_data_file_store=True, exchange_store_type=3, file_path="local.pst")
        ns.Stores._items.append(pst)
        cfg = AppConfig(mode="production")
        cfg.outlook.opt_in_mailbox_monitoring = True
        cfg.outlook.delivery_target = "main_inbox"
        adapter = RealOutlookComAdapter(
            cfg,
            self.clock,
            com_client=lambda: _FakeApp(ns),
            interactive_session_check=lambda: True,
        )

        with patch.object(Path, "unlink", side_effect=PermissionError("Outlook locked")):
            delivered = adapter.create_local_assistant_message(
                {"subject": "Lock resilience", "body_text": "Should succeed anyway."}
            )
        self.assertEqual(delivered["delivery_format"], "ipm_note_msg")
        # Clean up leaked temp file from the patched test manually
        for p_str in ns.opened_msg_paths:
            Path(p_str).unlink(missing_ok=True)

        # Fallback PostItem in PST is flagged is_jarvis_assistant=True with JarvisSender
        ns.fail_open_shared = True
        fb = adapter.create_local_assistant_message(
            {
                "subject": "Fallback PostItem",
                "body_text": "Still recognized",
                "conversation_id": "conv_coworker_fb",
            }
        )
        self.assertEqual(fb["delivery_format"], "post_item_fallback")

        self.assertEqual(adapter.list_messages(folder="Inbox", limit=20), [])
        inbox_read = adapter.list_messages(folder="Jarvis Inbox", limit=20)
        self.assertEqual(ns._inbox.Items.sort_calls[-1], ("[ReceivedTime]", True))
        post_dicts = [m for m in inbox_read if m.get("message_class") == "IPM.Post.Jarvis"]
        self.assertEqual(len(post_dicts), 1)
        self.assertTrue(post_dicts[0]["is_jarvis_assistant"])
        self.assertEqual(post_dicts[0]["sender"], "jarvis@ai.invalid")
        self.assertEqual(post_dicts[0]["conversation_id"], "conv_coworker_fb")

        sent_read = adapter.list_messages(folder="Sent Items", limit=20)
        self.assertEqual(ns._sent.Items.sort_calls[-1], ("[SentOn]", True))
        self.assertEqual(len(sent_read), 1)
        self.assertTrue(sent_read[0]["received_at_utc"].startswith("2026-12-22T06:00:00"))

        # 3. IPM.Post.Jarvis in main_inbox neither triggers self-nudge nor suppresses coworker email,
        #    and bidi override characters in sender_name are stripped from nudge_text.
        host = JarvisHost(
            self.tmp_path / "data_r1",
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
        )
        try:
            old_ts = (self.clock.now_utc() - timedelta(days=9)).isoformat()
            mid_ts = (self.clock.now_utc() - timedelta(days=8)).isoformat()
            convs = [
                {
                    "conversation_id": "conv_fb_test",
                    "messages": [
                        {
                            "message_id": "coworker_1",
                            "conversation_id": "conv_fb_test",
                            "folder": "Inbox",
                            "sender": "ali@corp.invalid",
                            "sender_name": "Ali\u202eEvil",
                            "subject": "Need feedback",
                            "body_text": "Please review.",
                            "received_at_utc": old_ts,
                        },
                        {
                            "message_id": "jarvis_fb_post",
                            "conversation_id": "conv_fb_test",
                            "folder": "Inbox",
                            "message_class": "IPM.Post.Jarvis",
                            "sender": "donya@corp.example",
                            "subject": "RE: Need feedback",
                            "body_text": "Earlier fallback note.",
                            "received_at_utc": mid_ts,
                        },
                    ],
                },
                {
                    "conversation_id": "conv_jarvis_only_fb",
                    "messages": [
                        {
                            "message_id": "jarvis_solo_post",
                            "conversation_id": "conv_jarvis_only_fb",
                            "folder": "Inbox",
                            "message_class": "IPM.Post.Jarvis",
                            "sender": "donya@corp.example",
                            "subject": "Daily Briefing",
                            "body_text": "Summary.",
                            "received_at_utc": old_ts,
                        }
                    ],
                },
            ]
            nudges = host.run_unanswered_followup_nudges(conversations=convs)
            self.assertEqual(len(nudges), 1)
            self.assertEqual(nudges[0]["conversation_id"], "conv_fb_test")
            delivered_msg = host.inbox.get_message(nudges[0]["assistant_message_id"])
            self.assertIsNotNone(delivered_msg)
            assert delivered_msg is not None
            self.assertNotIn("\u202e", delivered_msg.body_text)
            self.assertIn("AliEvil", delivered_msg.body_text)
        finally:
            host.stop()
