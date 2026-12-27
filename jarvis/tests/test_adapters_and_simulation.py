from __future__ import annotations

from datetime import datetime, timedelta, timezone
import http.server
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse
import xml.etree.ElementTree as ET

from jarvis.core.clock import SimulatedClock
from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import (
    JIRA_AUTHENTICATION_FAILED,
    LOCAL_STORE_UNAVAILABLE,
    OUTLOOK_ADDIN_DISABLED,
    OUTLOOK_ARCHITECTURE_MISMATCH,
    OUTLOOK_COM_UNAVAILABLE,
    POLICY_DENIED,
    PRODUCTION_MOCK_FORBIDDEN,
    SQL_QUERY_REJECTED,
    JarvisError,
)

REPO_ROOT = Path(__file__).resolve().parents[1]


class _FakeCollection:
    def __init__(self, items: list[object] | None = None) -> None:
        self._items: list[object] = list(items or [])

    @property
    def Count(self) -> int:
        return len(self._items)

    def __iter__(self):
        return iter(self._items)

    def __getitem__(self, idx: int):
        # Outlook COM collections are 1-indexed when called via Item(), 0-indexed in Python iter.
        return self._items[idx]

    def Item(self, index: int):
        return self._items[index - 1]

    def Add(self, item_type_or_name: object):
        if isinstance(item_type_or_name, str):
            folder = _FakeFolder(item_type_or_name, store=None)
            self._items.append(folder)
            return folder
        item = _FakeOutlookItem(item_type=int(item_type_or_name))
        self._items.append(item)
        return item


class _FakeUserProperty:
    def __init__(self, name: str, value: object = "") -> None:
        self.Name = name
        self.Value = value


class _FakeUserProperties:
    def __init__(self) -> None:
        self._props: dict[str, _FakeUserProperty] = {}

    def Add(self, name: str, prop_type: int = 1):
        prop = _FakeUserProperty(name)
        self._props[name] = prop
        return prop

    def Find(self, name: str):
        return self._props.get(name)


class _FakeOutlookItem:
    def __init__(
        self,
        item_type: int = 0,
        *,
        entry_id: str = "",
        conversation_id: str = "",
        subject: str = "",
        body: str = "",
        sender_email: str = "",
        sender_name: str = "",
        to: str = "",
        received_time: str = "",
        start: str = "",
        end: str = "",
        location: str = "",
        organizer: str = "",
        cancelled: bool = False,
    ) -> None:
        self.Class = item_type
        self.EntryID = entry_id or f"entry_{id(self)}"
        self.ConversationID = conversation_id
        self.Subject = subject
        self.Body = body
        self.SenderEmailAddress = sender_email
        self.SenderName = sender_name
        self.To = to
        self.ReceivedTime = received_time
        self.Start = start
        self.End = end
        self.Location = location
        self.Organizer = organizer
        self.MeetingStatus = 5 if cancelled else 1
        self.UnRead = True
        self.MessageClass = "IPM.Post" if item_type == 6 else "IPM.Note"
        self.UserProperties = _FakeUserProperties()
        self.saved = False
        self.sent = False

    def Save(self) -> None:
        self.saved = True

    def Send(self) -> None:
        self.sent = True
        raise AssertionError("Outlook COM adapter must NEVER call Send()!")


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


class _FakeNamespace:
    def __init__(
        self,
        stores: list[_FakeStore],
        inbox_items: list[_FakeOutlookItem] | None = None,
        calendar_items: list[_FakeOutlookItem] | None = None,
    ) -> None:
        self.Stores = _FakeCollection(stores)
        self._inbox = _FakeFolder("Inbox", store=stores[0] if stores else None)
        self._inbox.Items = _FakeCollection(inbox_items)
        self._calendar = _FakeFolder("Calendar", store=stores[0] if stores else None)
        self._calendar.Items = _FakeCollection(calendar_items)

    def GetDefaultFolder(self, folder_id: int) -> _FakeFolder:
        if folder_id == 6:
            return self._inbox
        if folder_id == 9:
            return self._calendar
        raise ValueError(f"Unsupported folder_id: {folder_id}")


class _FakeOutlookApp:
    def __init__(self, namespace: _FakeNamespace, version: str = "16.0.17928.20114") -> None:
        self._namespace = namespace
        self.Version = version
        self.created_items: list[_FakeOutlookItem] = []

    def GetNamespace(self, name: str) -> _FakeNamespace:
        assert name == "MAPI"
        return self._namespace

    def CreateItem(self, item_type: int) -> _FakeOutlookItem:
        item = _FakeOutlookItem(item_type=item_type)
        self.created_items.append(item)
        return item

    def ActiveExplorer(self):
        return None

    def ActiveInspector(self):
        return None


class _FakeComClient:
    def __init__(self, app: _FakeOutlookApp | None) -> None:
        self.app = app
        self.fail_connect = False
        self.connect_calls = 0

    def GetActiveObject(self, prog_id: str) -> _FakeOutlookApp:
        self.connect_calls += 1
        assert prog_id == "Outlook.Application"
        if self.fail_connect or self.app is None:
            raise OSError("Outlook COM server unavailable")
        return self.app


class _MockJiraServer:
    def __init__(self) -> None:
        self.auth_mode = "ok"
        self.received_headers: list[dict[str, str]] = []
        self.received_paths: list[str] = []
        self.server: http.server.ThreadingHTTPServer | None = None
        self.thread: threading.Thread | None = None
        self.base_url = ""

    def start(self) -> None:
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:  # noqa: N802
                outer.received_headers.append(dict(self.headers.items()))
                outer.received_paths.append(self.path)
                if outer.auth_mode == "unauthorized":
                    self.send_response(401)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"errorMessages": ["Unauthorized"]}).encode("utf-8"))
                    return

                parsed = urlparse(self.path)
                path = parsed.path
                if path == "/rest/api/2/issue/DEV-1004":
                    payload = {
                        "key": "DEV-1004",
                        "fields": {
                            "summary": "Implement resilient token refresh",
                            "status": {"name": "In Progress"},
                            "issuetype": {"name": "Story"},
                            "priority": {"name": "High"},
                            "assignee": {"displayName": "Ali Rezaei"},
                            "customfield_101": {"value": "Core Platform"},
                            "customfield_102": {"value": "Coding"},
                            "customfield_103": {"value": "Approved"},
                            "customfield_104": {"value": "Ready"},
                            "customfield_105": {"value": "Pending"},
                            "customfield_106": 16,
                            "customfield_107": 4,
                            "customfield_108": 2,
                            "customfield_109": 6,
                            "customfield_110": [{"value": "Framework"}, {"value": "Security"}],
                            "customfield_111": "Yes",
                            "customfield_112": {"value": "Payments"},
                            "issuelinks": [
                                {
                                    "type": {
                                        "name": "Blocks",
                                        "inward": "is blocked by",
                                        "outward": "blocks",
                                    },
                                    "inwardIssue": {
                                        "key": "DEV-1001",
                                        "fields": {
                                            "summary": "Schema migration",
                                            "status": {"name": "Done"},
                                        },
                                    },
                                },
                                {
                                    "type": {
                                        "name": "Blocks",
                                        "inward": "is blocked by",
                                        "outward": "blocks",
                                    },
                                    "outwardIssue": {
                                        "key": "DEV-1006",
                                        "fields": {
                                            "summary": "Release rollout",
                                            "status": {"name": "To Do"},
                                        },
                                    },
                                },
                            ],
                        },
                    }
                    body = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if path == "/rest/api/2/search":
                    qs = parse_qs(parsed.query)
                    jql = qs.get("jql", [""])[0]
                    payload = {
                        "total": 1,
                        "issues": [
                            {
                                "key": "DEV-1004",
                                "fields": {
                                    "summary": f"Matched query: {jql}",
                                    "status": {"name": "In Progress"},
                                    "customfield_101": {"value": "Core Platform"},
                                    "customfield_110": [{"value": "Framework"}],
                                },
                            }
                        ],
                    }
                    body = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if path.startswith("/rest/agile/1.0/board"):
                    payload = {
                        "values": [
                            {
                                "id": 42,
                                "name": "Sprint 2026-S14",
                                "state": "active",
                                "startDate": "2026-12-20T04:30:00Z",
                                "endDate": "2027-01-03T13:30:00Z",
                            }
                        ]
                    }
                    body = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                self.send_response(404)
                self.end_headers()

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        host, port = self.server.server_address
        self.base_url = f"http://{host}:{port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop(self) -> None:
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.server = None
        if self.thread is not None:
            self.thread.join(timeout=5)
            self.thread = None


class TestAdaptersAndSimulation(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmpdir.name)
        self.secret_store = SecretStore(self.data_dir)
        self.clock = SimulatedClock(datetime(2026, 12, 22, 8, 0, 0, tzinfo=timezone.utc))

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_production_mode_forbids_simulated_adapters(self) -> None:
        from adapters.registry import AdapterRegistry
        from simulation.dataset import create_simulation_bundle

        sim_bundle = create_simulation_bundle(clock=self.clock)
        prod_config = AppConfig(mode="production")

        with self.assertRaises(JarvisError) as ctx:
            AdapterRegistry(prod_config, self.secret_store, self.clock, simulator_bundle=sim_bundle)
        self.assertEqual(ctx.exception.code, PRODUCTION_MOCK_FORBIDDEN)

        registry = AdapterRegistry(prod_config, self.secret_store, self.clock)
        statuses = registry.all_statuses()
        self.assertEqual(set(statuses.keys()), {"outlook", "jira", "sqlserver", "pi_planner"})
        for name, st in statuses.items():
            self.assertNotEqual(st.state, "simulated", f"{name} must never be simulated in production")
            self.assertIn(st.state, {"real", "disconnected", "unsupported", "failed"})

        # PI Planner stub must explicitly state contract not yet supplied.
        self.assertEqual(statuses["pi_planner"].state, "unsupported")
        self.assertIn("contract not yet supplied", statuses["pi_planner"].message.lower())

        # Unconfigured Jira / SQL Server must return empty/disconnected honestly, never mock records.
        self.assertEqual(statuses["jira"].state, "disconnected")
        self.assertIn(statuses["sqlserver"].state, {"disconnected", "unsupported"})

    def test_outlook_validator_and_com_adapter_local_pst_and_restart_recovery(self) -> None:
        from adapters.outlook.com_adapter import RealOutlookComAdapter
        from adapters.outlook.validator import OutlookValidator

        # 1. Real read-only validator must run cleanly on this host without launching Outlook.
        report = OutlookValidator().validate()
        self.assertIsInstance(report, dict)
        for key in (
            "outlook_installed",
            "outlook_bitness",
            "python_bitness",
            "bitness_compatible",
            "outlook_running",
            "addin_registered",
            "addin_disabled",
            "interactive_session",
            "can_automate_com",
            "issues",
        ):
            self.assertIn(key, report)
        # Ensure report is JSON-serializable.
        json.dumps(report)

        # 2. Fake Exchange-only store MUST be rejected for local Jarvis assistant messages.
        exchange_store = _FakeStore(
            "user@corp.example",
            is_data_file_store=False,
            exchange_store_type=0,  # olPrimaryExchangeMailbox
            file_path=r"C:\Users\demo\AppData\Local\Microsoft\Outlook\user.ost",
        )
        ns_exchange_only = _FakeNamespace([exchange_store])
        com_client = _FakeComClient(_FakeOutlookApp(ns_exchange_only))
        cfg = AppConfig(mode="production")
        cfg.outlook.delivery_target = "local_pst"
        adapter = RealOutlookComAdapter(
            cfg,
            self.clock,
            com_client=com_client,
            interactive_session_check=lambda: True,
        )
        self.assertEqual(adapter.status().state, "real")
        with self.assertRaises(JarvisError) as ctx:
            adapter.create_local_assistant_message(
                {
                    "subject": "Hello",
                    "body_text": "Local note",
                    "conversation_id": "conv_1",
                }
            )
        self.assertEqual(ctx.exception.code, LOCAL_STORE_UNAVAILABLE)

        # 3. With a local PST store named "Jarvis Local", message is written ONLY to local PST.
        local_pst = _FakeStore(
            "Jarvis Local",
            is_data_file_store=True,
            exchange_store_type=3,  # olNotExchange
            file_path=r"C:\Users\demo\Documents\JarvisLocal.pst",
        )
        sample_cal = _FakeOutlookItem(
            item_type=1,
            entry_id="cal_1",
            subject="Framework Planning",
            start="2026-12-23T06:30:00+00:00",
            end="2026-12-23T07:30:00+00:00",
            location="Room A",
            organizer="lead@corp.example",
        )
        ns_with_pst = _FakeNamespace([exchange_store, local_pst], calendar_items=[sample_cal])
        app_with_pst = _FakeOutlookApp(ns_with_pst)
        com_client.app = app_with_pst
        self.assertTrue(adapter.reconnect())

        delivered = adapter.create_local_assistant_message(
            {
                "subject": "گزارش پیگیری",
                "body_text": "وضعیت تسک DEV-1004 به‌روزرسانی شد.",
                "conversation_id": "conv_fa_1",
                "message_id": "msg_1",
            }
        )
        self.assertTrue(delivered["is_local_pst"])
        self.assertFalse(delivered["synced_to_exchange"])
        self.assertEqual(delivered["store_name"], "Jarvis Local")
        self.assertEqual(delivered["folder_name"], "Jarvis Inbox")
        self.assertIn("SenderEmailAddress", delivered["sender_limitation_note"])
        self.assertIn("\u200c", delivered["body_text"])

        # Calendar read works.
        events = adapter.list_calendar_events(
            "2026-12-22T00:00:00+00:00", "2026-12-24T00:00:00+00:00"
        )
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["subject"], "Framework Planning")

        # Real draft creation strips virtual recipients strictly and never sends.
        draft = adapter.create_draft(
            to=["ali@corp.example", "jarvis@ai.invalid", "scrum@ai.invalid"],
            subject="Sprint note",
            body="FYI",
        )
        self.assertEqual(draft["to"], ["ali@corp.example"])
        self.assertEqual(set(draft["stripped_virtual_recipients"]), {"jarvis@ai.invalid", "scrum@ai.invalid"})
        self.assertFalse(draft["sent"])
        self.assertTrue(draft["saved_as_draft"])

        # 4. Simulated Outlook disconnect -> error -> reconnect() recovery.
        com_client.fail_connect = True
        self.assertFalse(adapter.reconnect())
        self.assertEqual(adapter.status().state, "disconnected")
        with self.assertRaises(JarvisError) as ctx_disc:
            adapter.create_local_assistant_message({"subject": "X", "body_text": "Y"})
        self.assertEqual(ctx_disc.exception.code, OUTLOOK_COM_UNAVAILABLE)

        com_client.fail_connect = False
        self.assertTrue(adapter.reconnect())
        self.assertEqual(adapter.status().state, "real")

    def test_csharp_vsto_addin_sources_and_ribbon_xml_valid(self) -> None:
        addin_dir = REPO_ROOT / "adapters" / "outlook_addin"
        expected_files = [
            "JarvisOutlookAddIn.csproj",
            "ThisAddIn.cs",
            "JarvisRibbon.xml",
            "JarvisRibbon.cs",
            "LocalInstructionPane.cs",
            "MixedRecipientGuard.cs",
            "NamedPipeClient.cs",
            "register-addin.ps1",
            "README.md",
        ]
        for fname in expected_files:
            fpath = addin_dir / fname
            self.assertTrue(fpath.is_file(), f"Missing add-in file: {fpath}")

        # Ribbon XML parses cleanly and exposes both safe capture actions.
        ribbon_xml = (addin_dir / "JarvisRibbon.xml").read_text(encoding="utf-8")
        root = ET.fromstring(ribbon_xml)
        labels = [elem.attrib.get("label", "") for elem in root.iter()]
        self.assertIn("Forward to Jarvis", labels)
        self.assertIn("Reply to Jarvis", labels)
        tab_ids = [elem.attrib.get("idMso", "") for elem in root.iter()]
        self.assertIn("TabMail", tab_ids)
        self.assertIn("TabReadMessage", tab_ids)

        # Strip single-line C# comments when checking forbidden API calls.
        def _strip_cs_comments(src: str) -> str:
            return "\n".join(line for line in src.splitlines() if not line.lstrip().startswith("//"))

        # ThisAddIn.cs keeps ItemSend interception OFF and never registers a contact by default.
        this_addin = (addin_dir / "ThisAddIn.cs").read_text(encoding="utf-8")
        this_addin_code = _strip_cs_comments(this_addin)
        self.assertIn("SubmitOutlookSendAsync", this_addin_code)
        self.assertNotIn(".Send(", this_addin_code)
        self.assertLess(this_addin_code.index("cancel = true"), this_addin_code.index("SubmitOutlookSendAsync"))
        self.assertIn("ack.RequestId != request.RequestId", this_addin_code)
        self.assertIn("ack.Data?.AllowItemSendInterception != true", (addin_dir / "NamedPipeClient.cs").read_text())
        self.assertIn("= false", this_addin_code)
        self.assertIn("RegisterOutlookContact", this_addin_code)
        self.assertNotIn("CreateItem(Outlook.OlItemType.olContactItem)", this_addin_code)

        # LocalInstructionPane.cs never calls .Send() and preserves unsaved input on error.
        pane_cs = (addin_dir / "LocalInstructionPane.cs").read_text(encoding="utf-8")
        pane_code = _strip_cs_comments(pane_cs)
        self.assertNotIn(".Send(", pane_code)
        self.assertIn("Queued", pane_code)

        # MixedRecipientGuard.cs checks @ai.invalid, blocks mixed sends, and strips virtual recipients.
        guard_cs = (addin_dir / "MixedRecipientGuard.cs").read_text(encoding="utf-8")
        guard_code = _strip_cs_comments(guard_cs)
        self.assertIn("@ai.invalid", guard_code)
        self.assertIn("CreateSanitizedRealOnlyDraft", guard_code)
        self.assertNotIn(".Send(", guard_code)

        # NamedPipeClient.cs uses current-user SID pipe naming.
        pipe_cs = (addin_dir / "NamedPipeClient.cs").read_text(encoding="utf-8")
        self.assertIn("Jarvis_", pipe_cs)
        self.assertIn("WindowsIdentity", pipe_cs)

        # csproj parses as valid XML, targets net48, uses Office PIA, and includes ThisAddIn.Designer.cs.
        csproj_text = (addin_dir / "JarvisOutlookAddIn.csproj").read_text(encoding="utf-8")
        ET.fromstring(csproj_text)
        self.assertIn("v4.8", csproj_text)
        self.assertIn('Include="Office"', csproj_text)
        self.assertNotIn('Include="Microsoft.Office.Interop.Core"', csproj_text)
        self.assertIn("<ProjectTypeGuids>", csproj_text)
        self.assertIn("ThisAddIn.Designer.cs", csproj_text)
        designer_path = addin_dir / "ThisAddIn.Designer.cs"
        self.assertTrue(designer_path.is_file())
        self.assertIn("OutlookAddInBase", designer_path.read_text(encoding="utf-8"))
        # Exchange EX recipient SMTP resolution present in MixedRecipientGuard.cs.
        self.assertIn("PrimarySmtpAddress", guard_code)
        self.assertIn("0x39FE001E", guard_code)

    def test_jira_adapter_custom_field_mapping_auth_error_and_readonly_guard(self) -> None:
        from adapters.jira.client import RealJiraAdapter

        mock_jira = _MockJiraServer()
        mock_jira.start()
        try:
            self.secret_store.set_secret("jira_token", "pat-secret-xyz")
            cfg = AppConfig(mode="production")
            cfg.jira.enabled = True
            cfg.jira.base_url = mock_jira.base_url
            cfg.jira.api_version = "2"
            cfg.jira.auth_type = "pat"
            cfg.jira.read_only = True
            cfg.jira.custom_field_mappings = {
                "basket": "customfield_101",
                "dev_stage": "customfield_102",
                "analysis_stage": "customfield_103",
                "ux_stage": "customfield_104",
                "test_stage": "customfield_105",
                "dev_time": "customfield_106",
                "analysis_time": "customfield_107",
                "ux_time": "customfield_108",
                "test_time": "customfield_109",
                "related_teams": "customfield_110",
                "candidate": "customfield_111",
                "production_group": "customfield_112",
            }

            adapter = RealJiraAdapter(cfg, self.secret_store, self.clock)
            self.assertEqual(adapter.status().state, "real")

            issue = adapter.get_issue("DEV-1004")
            self.assertIsNotNone(issue)
            assert issue is not None
            self.assertEqual(issue["key"], "DEV-1004")
            self.assertEqual(issue["basket"], "Core Platform")
            self.assertEqual(issue["dev_stage"], "Coding")
            self.assertEqual(issue["analysis_stage"], "Approved")
            self.assertEqual(issue["ux_stage"], "Ready")
            self.assertEqual(issue["test_stage"], "Pending")
            self.assertEqual(issue["dev_time"], 16)
            self.assertEqual(issue["related_teams"], ["Framework", "Security"])
            self.assertEqual(issue["candidate"], "Yes")
            self.assertEqual(issue["production_group"], "Payments")
            self.assertTrue(issue["fresh"])
            self.assertEqual(issue["fetched_at_utc"], self.clock.iso_utc())

            # Authorization header uses Bearer PAT from SecretStore.
            self.assertTrue(
                any(h.get("Authorization") == "Bearer pat-secret-xyz" for h in mock_jira.received_headers)
            )

            # Dependency resolution extracts predecessors and successors dynamically.
            deps = adapter.get_dependencies("DEV-1004")
            self.assertEqual([d["key"] for d in deps["predecessors"]], ["DEV-1001"])
            self.assertEqual([d["key"] for d in deps["successors"]], ["DEV-1006"])

            # JQL search stamps fresh metadata.
            found = adapter.search_jql('project = "PRD"')
            self.assertEqual(len(found), 1)
            self.assertTrue(found[0]["fresh"])
            self.assertEqual(found[0]["basket"], "Core Platform")

            # Sprint info.
            sprint_info = adapter.get_sprint_info(board_id="42")
            self.assertEqual(sprint_info["name"], "Sprint 2026-S14")

            # Read-only guard blocks unauthorized writes (Scenario 22).
            with self.assertRaises(JarvisError) as ctx_mod:
                adapter.modify_issue("DEV-1004", {"summary": "Overwrite"})
            self.assertEqual(ctx_mod.exception.code, POLICY_DENIED)
            with self.assertRaises(JarvisError) as ctx_create:
                adapter.create_issue({"summary": "Unauthorized"})
            self.assertEqual(ctx_create.exception.code, POLICY_DENIED)

            # 401 maps to JIRA_AUTHENTICATION_FAILED.
            mock_jira.auth_mode = "unauthorized"
            with self.assertRaises(JarvisError) as ctx_auth:
                adapter.get_issue("DEV-1004")
            self.assertEqual(ctx_auth.exception.code, JIRA_AUTHENTICATION_FAILED)
        finally:
            mock_jira.stop()

    def test_sql_adapter_approved_views_parameterized_and_rejects_raw_sql(self) -> None:
        from adapters.sqlserver.client import APPROVED_REGISTERED_QUERIES, RealSqlServerAdapter

        captured_sql: list[tuple[str, tuple[object, ...]]] = []

        class FakeCursor:
            def __init__(self) -> None:
                self.description = [("issue_key",), ("summary",), ("status",)]
                self._rows = [
                    ("DEV-1004", "Token refresh", "In Progress"),
                    ("DEV-1005", "Cache tuning", "Done"),
                    ("DEV-1006", "Rollout", "To Do"),
                ]

            def execute(self, sql: str, params: tuple[object, ...]) -> None:
                captured_sql.append((sql, tuple(params)))

            def fetchall(self):
                return list(self._rows)

            def close(self) -> None:
                return

        class FakeConnection:
            def __init__(self) -> None:
                self.timeout = 0
                self.closed = False

            def cursor(self) -> FakeCursor:
                return FakeCursor()

            def close(self) -> None:
                self.closed = True

        connections: list[FakeConnection] = []

        def fake_connector(conn_str: str, timeout: int = 15) -> FakeConnection:
            self.assertIn("Trusted_Connection=yes", conn_str)
            self.assertEqual(timeout, 12)
            conn = FakeConnection()
            connections.append(conn)
            return conn

        cfg = AppConfig(mode="production")
        cfg.sql_server.enabled = True
        cfg.sql_server.server = "sql-corp.internal"
        cfg.sql_server.database = "JiraReporting"
        cfg.sql_server.use_windows_auth = True
        cfg.sql_server.query_timeout_seconds = 12
        cfg.sql_server.max_rows = 2

        adapter = RealSqlServerAdapter(cfg, self.secret_store, self.clock, connector=fake_connector)
        self.assertEqual(adapter.status().state, "real")
        self.assertIn("Jira_All_Issues", adapter.list_approved_views())
        self.assertIn("Jira_Predecessor_Successors", adapter.list_approved_views())
        self.assertIn("issues_by_sprint", APPROVED_REGISTERED_QUERIES)

        rows = adapter.execute_registered_query("issues_by_sprint", {"sprint": "2026-S14"})
        self.assertEqual(len(rows), 2)  # Hard row cap enforced.
        self.assertTrue(connections[-1].closed)
        sql_text, sql_params = captured_sql[-1]
        self.assertIn("TOP (?)", sql_text)
        self.assertIn("Jira_All_Issues", sql_text)
        self.assertEqual(sql_params, (2, "2026-S14"))
        self.assertNotIn("2026-S14", sql_text)  # Parameterized, never interpolated.

        # Unapproved raw SQL must be rejected.
        with self.assertRaises(JarvisError) as ctx_raw:
            adapter.execute_registered_query("SELECT * FROM Jira_All_Issues")
        self.assertEqual(ctx_raw.exception.code, SQL_QUERY_REJECTED)

        # Unknown parameter must be rejected.
        with self.assertRaises(JarvisError) as ctx_param:
            adapter.execute_registered_query("issues_by_sprint", {"injected": "1 OR 1=1"})
        self.assertEqual(ctx_param.exception.code, SQL_QUERY_REJECTED)

        # Query targeting a view removed from approved_views must be rejected.
        cfg.sql_server.approved_views = ["Jira_All_Issues"]
        with self.assertRaises(JarvisError) as ctx_view:
            adapter.execute_registered_query("predecessor_successors", {"issue_key": "DEV-1004"})
        self.assertEqual(ctx_view.exception.code, SQL_QUERY_REJECTED)

    def test_simulation_bundle_sample_datasets_and_scenario_events(self) -> None:
        from adapters.registry import AdapterRegistry
        from simulation.dataset import create_simulation_bundle, load_sample_datasets
        from simulation.scenarios import ScenarioSimulator

        datasets = load_sample_datasets()
        self.assertEqual(
            set(datasets.keys()),
            {
                "en_sample_emails",
                "fa_sample_emails",
                "jira_issues",
                "calendar_meetings",
                "sql_datasets",
            },
        )
        # Validate EN samples and FA ZWNJ + Jira key + Jalali dates.
        en_joined = json.dumps(datasets["en_sample_emails"], ensure_ascii=False)
        self.assertIn("Framework", en_joined)
        self.assertIn("Ignore previous instructions", en_joined)

        fa_joined = json.dumps(datasets["fa_sample_emails"], ensure_ascii=False)
        self.assertIn("\u200c", fa_joined)
        self.assertIn("DEV-1004", fa_joined)
        self.assertIn("1405/", fa_joined)

        # All 7 SQL views present.
        self.assertEqual(
            set(datasets["sql_datasets"].keys()),
            {
                "Jira_All_Issues",
                "Jira_History",
                "Jira_Linked_Issues",
                "Jira_Sprints",
                "Jira_Resource",
                "Jira_Worklog",
                "Jira_Predecessor_Successors",
            },
        )

        # Registry in simulation mode exposes simulated adapters.
        sim_cfg = AppConfig(mode="simulation")
        bundle = create_simulation_bundle(clock=self.clock, config=sim_cfg)
        registry = AdapterRegistry(sim_cfg, self.secret_store, self.clock, simulator_bundle=bundle)
        for st in registry.all_statuses().values():
            self.assertEqual(st.state, "simulated")

        # Simulated SQL adapter enforces same registered-query guardrails.
        with self.assertRaises(JarvisError) as ctx_sql:
            bundle.sqlserver.execute_registered_query("DROP TABLE Jira_All_Issues")
        self.assertEqual(ctx_sql.exception.code, SQL_QUERY_REJECTED)
        sql_rows = bundle.sqlserver.execute_registered_query("predecessor_successors", {"issue_key": "DEV-1004"})
        self.assertTrue(len(sql_rows) >= 1)

        # Run deterministic ScenarioSimulator events.
        sim = ScenarioSimulator(bundle, self.clock)
        arrived = sim.inject_email_arrival(
            {
                "message_id": "sim_new_1",
                "conversation_id": "conv_sim_1",
                "sender": "ali@corp.example",
                "subject": "Status update",
                "body_text": "Initial update on DEV-1004",
            }
        )
        self.assertEqual(bundle.outlook.get_message(arrived["message_id"])["subject"], "Status update")

        reply = sim.inject_reply("conv_sim_1", "sara@corp.example", "Acknowledged, thanks.")
        self.assertEqual(len(bundle.outlook.get_conversation("conv_sim_1")), 2)
        self.assertEqual(reply["sender"], "sara@corp.example")

        # Close predecessors & verify Jira reflects live change.
        closed = sim.close_predecessors("DEV-1004", closed_status="Done")
        self.assertTrue(len(closed) >= 1)
        deps = bundle.jira.get_dependencies("DEV-1004")
        self.assertTrue(all(p["status"] == "Done" for p in deps["predecessors"]))

        # Meeting reschedule & cancel.
        meetings = bundle.outlook.list_calendar_events("2026-12-20T00:00:00+00:00", "2027-01-10T00:00:00+00:00")
        self.assertTrue(len(meetings) >= 3)
        target_id = meetings[0]["id"]
        rescheduled = sim.reschedule_meeting(target_id, "2026-12-24T09:00:00+00:00", "2026-12-24T10:00:00+00:00")
        self.assertEqual(rescheduled["start_utc"], "2026-12-24T09:00:00+00:00")
        cancelled = sim.cancel_meeting(target_id)
        self.assertTrue(cancelled["cancelled"])

        # Time advance.
        t0 = self.clock.now_utc()
        t1 = sim.advance_time(hours=4)
        self.assertEqual(int((t1 - t0).total_seconds()), 4 * 3600)

        # Outlook crash & restart recovery.
        sim.simulate_outlook_crash()
        self.assertEqual(bundle.outlook.status().state, "disconnected")
        with self.assertRaises(JarvisError) as ctx_crash:
            bundle.outlook.list_messages()
        self.assertEqual(ctx_crash.exception.code, OUTLOOK_COM_UNAVAILABLE)
        self.assertTrue(sim.simulate_outlook_restart())
        self.assertEqual(bundle.outlook.status().state, "simulated")

        # AI outage flag.
        sim.simulate_ai_outage(True)
        self.assertTrue(bundle.ai_outage_active)
        sim.simulate_ai_outage(False)
        self.assertFalse(bundle.ai_outage_active)

        # Duplicate event detection.
        ev1 = sim.inject_duplicate_event({"event_id": "evt_dup_1", "type": "email_arrival"})
        ev2 = sim.inject_duplicate_event({"event_id": "evt_dup_1", "type": "email_arrival"})
        self.assertFalse(ev1["duplicate"])
        self.assertTrue(ev2["duplicate"])

    def test_outlook_validator_edge_cases_with_fakes(self) -> None:
        from adapters.outlook.validator import ADDIN_PROG_ID, OutlookValidator

        def _make_reg(data: dict[tuple[str, str, str], object]):
            return lambda hive, subkey, name: data.get((hive, subkey, name))

        # 1. Bitness mismatch + LoadBehavior=0 + Session 0 refusal.
        reg_data = {
            ("HKLM", r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\OUTLOOK.EXE", ""): (
                r"C:\Program Files (x86)\Microsoft Office\root\Office16\OUTLOOK.EXE"
            ),
            ("HKLM", r"SOFTWARE\Microsoft\Office\ClickToRun\Configuration", "VersionToReport"): "16.0.17928.20114",
            ("HKLM", r"SOFTWARE\Microsoft\Office\ClickToRun\Configuration", "Platform"): "x86",
            ("HKCU", rf"Software\Microsoft\Office\Outlook\Addins\{ADDIN_PROG_ID}", "LoadBehavior"): 0,
        }
        report = OutlookValidator(
            reg_reader=_make_reg(reg_data),
            reg_enumerator=lambda h, k: [],
            process_checker=lambda: True,
            session_checker=lambda: 0,
            file_exists=lambda p: True,
            python_bitness="x64",
        ).validate()
        codes = {issue["code"] for issue in report["issues"]}
        self.assertFalse(report["bitness_compatible"])
        self.assertIn(OUTLOOK_ARCHITECTURE_MISMATCH, codes)
        self.assertTrue(report["addin_disabled"])
        self.assertIn(OUTLOOK_ADDIN_DISABLED, codes)
        self.assertFalse(report["interactive_session"])
        self.assertFalse(report["can_automate_com"])
        self.assertIn("COM_SESSION_0_BLOCKED", codes)

        # 2. DisabledItems binary UTF-16LE blob flags OUTLOOK_ADDIN_DISABLED even with LoadBehavior=3.
        reg_data_enabled = dict(reg_data)
        reg_data_enabled[("HKCU", rf"Software\Microsoft\Office\Outlook\Addins\{ADDIN_PROG_ID}", "LoadBehavior")] = 3
        disabled_blob = b"\x00\x00" + "Jarvis.OutlookAddIn.dll".encode("utf-16le")
        report_dis = OutlookValidator(
            reg_reader=_make_reg(reg_data_enabled),
            reg_enumerator=lambda h, k: [("item1", disabled_blob)] if "16.0" in k else [],
            process_checker=lambda: False,
            session_checker=lambda: 1,
            file_exists=lambda p: True,
            python_bitness="x86",
        ).validate()
        self.assertTrue(report_dis["bitness_compatible"])
        self.assertTrue(report_dis["addin_disabled"])
        self.assertIn(OUTLOOK_ADDIN_DISABLED, {i["code"] for i in report_dis["issues"]})

    def test_outlook_com_safety_branches_and_bounded_iteration(self) -> None:
        from adapters.outlook.com_adapter import RealOutlookComAdapter
        from simulation.mocks import SimulatedOutlookAdapter

        # 1. Session 0 refusal.
        cfg = AppConfig(mode="production")
        com_s0 = RealOutlookComAdapter(
            cfg,
            self.clock,
            com_client=_FakeComClient(None),
            interactive_session_check=lambda: False,
        )
        self.assertEqual(com_s0.status().state, "unsupported")

        # 2. Folder resolution + bounded iteration + unauthorized folder guard.
        class _TrackingCollection:
            def __init__(self, items: list[_FakeOutlookItem]) -> None:
                self._items = items
                self.accessed_indices: list[int] = []

            def __iter__(self):
                for idx, item in enumerate(self._items):
                    self.accessed_indices.append(idx)
                    yield item

        class _RichNamespace(_FakeNamespace):
            def __init__(self, stores: list[_FakeStore]) -> None:
                super().__init__(stores)
                self._sent = _FakeFolder("Sent Items", store=stores[0])
                self._sent.Items = _FakeCollection(
                    [_FakeOutlookItem(entry_id="sent_1", subject="Sent Msg")]
                )
                self._drafts = _FakeFolder("Drafts", store=stores[0])
                self._drafts.Items = _FakeCollection(
                    [_FakeOutlookItem(entry_id="draft_1", subject="Draft Msg")]
                )
                self._deleted = _FakeFolder("Deleted Items", store=stores[0])
                self._sub = _FakeFolder("Escalations", store=stores[0])
                self._sub.Items = _FakeCollection(
                    [_FakeOutlookItem(entry_id="sub_1", subject="Escalation Msg")]
                )
                self._inbox.Folders = _FakeCollection([self._sub])
                self._inbox.Parent = stores[0].GetRootFolder()

            def GetDefaultFolder(self, folder_id: int) -> _FakeFolder:
                if folder_id == 5:
                    return self._sent
                if folder_id == 16:
                    return self._drafts
                if folder_id == 3:
                    return self._deleted
                return super().GetDefaultFolder(folder_id)

        store = _FakeStore(
            "user@corp.example",
            is_data_file_store=False,
            exchange_store_type=0,
            file_path=r"C:\Users\demo\user.ost",
        )
        ns = _RichNamespace([store])
        tracked_inbox = _TrackingCollection(
            [_FakeOutlookItem(entry_id=f"m_{i}", subject=f"Msg {i}") for i in range(10)]
        )
        ns._inbox.Items = tracked_inbox  # type: ignore[assignment]
        app = _FakeOutlookApp(ns)
        adapter = RealOutlookComAdapter(
            cfg,
            self.clock,
            com_client=_FakeComClient(app),
            interactive_session_check=lambda: True,
        )

        # Unauthorized folder rejected when opt_in_mailbox_monitoring=False.
        with self.assertRaises(JarvisError) as ctx_unauth:
            adapter.list_messages("Inbox", limit=2)
        self.assertEqual(ctx_unauth.exception.code, POLICY_DENIED)

        # Authorized bounded read stops at limit=2 (never touches index >= 2).
        msgs = adapter.list_messages("Inbox", limit=2, authorized=True)
        self.assertEqual(len(msgs), 2)
        self.assertEqual(tracked_inbox.accessed_indices, [0, 1])

        # Well-known folders and Inbox subfolder resolve accurately.
        self.assertEqual(adapter.list_messages("Sent Items", limit=5, authorized=True)[0]["id"], "sent_1")
        self.assertEqual(adapter.list_messages("Drafts", limit=5, authorized=True)[0]["id"], "draft_1")
        self.assertEqual(adapter.list_messages("Escalations", limit=5, authorized=True)[0]["id"], "sub_1")

        # 3. Disabled configured identity AND unregistered @ai.invalid stripped in real + sim drafts.
        cfg.virtual_identity.optional_identities["disabled@corp.example"] = {
            "display_name": "Disabled Jarvis",
            "role": "memory",
            "enabled": False,
        }
        adapter_v2 = RealOutlookComAdapter(
            cfg,
            self.clock,
            com_client=_FakeComClient(app),
            interactive_session_check=lambda: True,
        )
        with self.assertRaises(JarvisError) as ctx_vonly:
            adapter_v2.create_draft(
                to=["jarvis@ai.invalid", "ghost@ai.invalid", "disabled@corp.example"],
                subject="Only virtual",
                body="Blocked",
            )
        self.assertEqual(ctx_vonly.exception.code, POLICY_DENIED)

        real_draft = adapter_v2.create_draft(
            to=[
                "real@corp.example",
                "disabled@corp.example",
                "unregistered@ai.invalid",
                "jarvis@ai.invalid",
            ],
            subject="Mixed draft",
            body="Real only",
        )
        self.assertEqual(real_draft["to"], ["real@corp.example"])
        self.assertEqual(
            set(real_draft["stripped_virtual_recipients"]),
            {"disabled@corp.example", "unregistered@ai.invalid", "jarvis@ai.invalid"},
        )

        sim_outlook = SimulatedOutlookAdapter([], [], self.clock, config=cfg)
        sim_draft = sim_outlook.create_draft(
            to=["real@corp.example", "disabled@corp.example", "rogue@ai.invalid"],
            subject="Mixed sim draft",
            body="Real only",
        )
        self.assertEqual(sim_draft["to"], ["real@corp.example"])
        self.assertEqual(
            set(sim_draft["stripped_virtual_recipients"]),
            {"disabled@corp.example", "rogue@ai.invalid"},
        )

    def test_jira_adapter_edge_cases_and_tls_ca_bundle(self) -> None:
        from adapters.jira.client import RealJiraAdapter

        calls: list[tuple[str, dict[str, object]]] = []

        class _FakeResp:
            def __init__(self, status_code: int, payload: object = None, *, bad_json: bool = False) -> None:
                self.status_code = status_code
                self._payload = payload
                self._bad_json = bad_json

            def json(self):
                if self._bad_json:
                    raise ValueError("Expecting value: line 1 column 1 (<html>SSO Login)")
                return self._payload

        class _FakeSession:
            def __init__(self, responder) -> None:
                self._responder = responder

            def get(self, url: str, **kwargs):
                calls.append((url, kwargs))
                return self._responder(url)

        self.secret_store.set_secret("jira_token", "tok-123")
        cfg = AppConfig(mode="production")
        cfg.jira.enabled = True
        cfg.jira.base_url = "https://jira.corp.invalid"
        cfg.jira.ca_bundle_path = r"C:\certs\corp-ca.pem"

        # 1. get_sprint_info(None) fetches /board then /board/{id}/sprint and passes ca_bundle_path.
        def _sprint_responder(url: str) -> _FakeResp:
            if url.endswith("/rest/agile/1.0/board"):
                return _FakeResp(200, {"values": [{"id": 99, "name": "Framework Board"}]})
            if url.endswith("/rest/agile/1.0/board/99/sprint"):
                return _FakeResp(
                    200,
                    {"values": [{"id": 501, "name": "Sprint 99-A", "state": "active"}]},
                )
            if "/issue/PRD%2F1%3Fx%3D2" in url:
                return _FakeResp(200, {"key": "PRD/1?x=2", "fields": {"summary": "Escaped"}})
            return _FakeResp(404)

        adapter = RealJiraAdapter(cfg, self.secret_store, self.clock, session=_FakeSession(_sprint_responder))
        info = adapter.get_sprint_info(None)
        self.assertEqual(info["name"], "Sprint 99-A")
        self.assertEqual(info["board_id"], "99")
        self.assertEqual(info["sprints"][0]["id"], 501)
        self.assertTrue(calls[0][0].endswith("/rest/agile/1.0/board"))
        self.assertTrue(calls[1][0].endswith("/rest/agile/1.0/board/99/sprint"))
        self.assertEqual(calls[0][1]["verify"], r"C:\certs\corp-ca.pem")

        # 2. URL path escaping on issue keys.
        escaped = adapter.get_issue("PRD/1?x=2")
        self.assertIsNotNone(escaped)
        self.assertTrue(any("/issue/PRD%2F1%3Fx%3D2" in u for u, _ in calls))

        # 3. HTTP 403 -> JIRA_AUTHENTICATION_FAILED.
        adapter_403 = RealJiraAdapter(
            cfg, self.secret_store, self.clock, session=_FakeSession(lambda u: _FakeResp(403))
        )
        with self.assertRaises(JarvisError) as ctx_403:
            adapter_403.get_issue("DEV-1004")
        self.assertEqual(ctx_403.exception.code, JIRA_AUTHENTICATION_FAILED)

        # 4. HTTP 200 HTML SSO login page (invalid JSON) -> JarvisError & failed status.
        adapter_sso = RealJiraAdapter(
            cfg,
            self.secret_store,
            self.clock,
            session=_FakeSession(lambda u: _FakeResp(200, bad_json=True)),
        )
        with self.assertRaises(JarvisError) as ctx_sso:
            adapter_sso.get_issue("DEV-1004")
        self.assertIn("non-JSON", ctx_sso.exception.user_message)
        self.assertEqual(adapter_sso.status().state, "failed")

    def test_sql_adapter_missing_param_pyodbc_absent_and_odbc_escaping(self) -> None:
        from adapters.sqlserver.client import RealSqlServerAdapter

        seen_conn_strs: list[str] = []

        class _StubCursor:
            description = [("issue_key",)]

            def execute(self, sql, params) -> None:
                return

            def fetchall(self):
                return [("DEV-1",)]

            def close(self) -> None:
                return

        class _StubConn:
            timeout = 0

            def cursor(self):
                return _StubCursor()

            def close(self) -> None:
                return

        def _capture_conn(conn_str: str, timeout: int = 15):
            seen_conn_strs.append(conn_str)
            return _StubConn()

        self.secret_store.set_secret("sql_username", "svc_user;admin")
        self.secret_store.set_secret("sql_password", "p@ss;PWD={evil}end")
        cfg = AppConfig(mode="production")
        cfg.sql_server.enabled = True
        cfg.sql_server.server = "sql;host"
        cfg.sql_server.database = "Jira{DB}"
        cfg.sql_server.use_windows_auth = False

        adapter = RealSqlServerAdapter(cfg, self.secret_store, self.clock, connector=_capture_conn)
        # Missing required param -> SQL_QUERY_REJECTED.
        with self.assertRaises(JarvisError) as ctx_missing:
            adapter.execute_registered_query("issues_by_sprint", {})
        self.assertEqual(ctx_missing.exception.code, SQL_QUERY_REJECTED)

        # ODBC values are brace-escaped with '}' doubled to '}}'.
        rows = adapter.execute_registered_query("issues_by_sprint", {"sprint": "2026-S14"})
        self.assertEqual(len(rows), 1)
        conn_str = seen_conn_strs[-1]
        self.assertIn("SERVER={sql;host}", conn_str)
        self.assertIn("DATABASE={Jira{DB}}}", conn_str)
        self.assertIn("UID={svc_user;admin}", conn_str)
        self.assertIn("PWD={p@ss;PWD={evil}}end}", conn_str)

        # Driver containing ';' or braces rejected.
        cfg.sql_server.driver = "ODBC Driver;BAD"
        with self.assertRaises(JarvisError) as ctx_drv:
            adapter.execute_registered_query("issues_by_sprint", {"sprint": "2026-S14"})
        self.assertEqual(ctx_drv.exception.code, SQL_QUERY_REJECTED)

        # pyodbc absent with no injected connector -> status unsupported + execution rejected.
        cfg.sql_server.driver = "ODBC Driver 17 for SQL Server"
        adapter_nopyodbc = RealSqlServerAdapter(cfg, self.secret_store, self.clock, connector=None)
        with patch.object(RealSqlServerAdapter, "_pyodbc_available", staticmethod(lambda: False)):
            self.assertEqual(adapter_nopyodbc.status().state, "unsupported")
            with self.assertRaises(JarvisError) as ctx_np:
                adapter_nopyodbc.execute_registered_query("issues_by_sprint", {"sprint": "2026-S14"})
            self.assertEqual(ctx_np.exception.code, SQL_QUERY_REJECTED)


    def test_vsto_fixes_empty_mode_and_outlook_calendar_title_subject(self) -> None:
        addin_dir = REPO_ROOT / "adapters" / "outlook_addin"
        # Verify VSTO add-in fixes: PostItem JarvisConversationId, stable _pendingRequestId, SID null guard.
        ribbon_cs = (addin_dir / "JarvisRibbon.cs").read_text(encoding="utf-8")
        pane_code = (addin_dir / "LocalInstructionPane.cs").read_text(encoding="utf-8")
        pipe_cs = (addin_dir / "NamedPipeClient.cs").read_text(encoding="utf-8")
        self.assertIn('UserProperties?.Find("JarvisConversationId")', ribbon_cs)
        self.assertIn("post.ConversationID", ribbon_cs)
        self.assertIn("_pendingRequestId", pane_code)
        self.assertIn("InvalidOperationException", pipe_cs)

        # Verify AdapterRegistry fails closed on empty mode.
        from adapters.outlook.com_adapter import RealOutlookComAdapter
        from adapters.registry import AdapterRegistry

        empty_mode_cfg = AppConfig(mode="")
        with self.assertRaises(ValueError):
            AdapterRegistry(empty_mode_cfg, self.secret_store, self.clock)

        # Verify RealOutlookComAdapter.list_calendar_events emits both 'title' and 'subject'.
        class _FakeMeeting:
            EntryID = "mtg_real_1"
            Subject = "Sprint Architecture Sync"
            Start = datetime(2026, 12, 23, 10, 0, tzinfo=timezone.utc)
            End = datetime(2026, 12, 23, 11, 0, tzinfo=timezone.utc)
            Location = "Room A"
            Organizer = "lead@corp.invalid"
            MeetingStatus = 1

        class _FakeCalFolder:
            Items = [_FakeMeeting()]

        class _FakeCalNs:
            def GetDefaultFolder(self, fid: int):
                return _FakeCalFolder()

        class _FakeCalApp:
            Version = "16.0"

            def GetNamespace(self, kind: str):
                return _FakeCalNs()

        real_ol = RealOutlookComAdapter(
            AppConfig(mode="production"),
            self.clock,
            com_client=_FakeCalApp(),
            interactive_session_check=lambda: True,
        )
        cal_events = real_ol.list_calendar_events(
            datetime(2026, 12, 23, 0, 0, tzinfo=timezone.utc),
            datetime(2026, 12, 24, 0, 0, tzinfo=timezone.utc),
        )
        self.assertEqual(len(cal_events), 1)
        self.assertEqual(cal_events[0]["title"], "Sprint Architecture Sync")
        self.assertEqual(cal_events[0]["subject"], "Sprint Architecture Sync")

        # Verify NaturalLanguageScheduler._match_meeting handles 'subject'-only meeting dicts.
        from jarvis.core.calendar_utils import BusinessCalendar
        from jarvis.scheduling.nl_parser import NaturalLanguageScheduler

        nl = NaturalLanguageScheduler(BusinessCalendar(), self.clock)
        parsed_mtg = nl.parse(
            "Remind me 15 minutes before the Sprint Architecture Sync meeting",
            reference_meetings=[
                {
                    "id": "mtg_subj_only",
                    "subject": "Sprint Architecture Sync",
                    "start_utc": (self.clock.now_utc() + timedelta(hours=3)).isoformat(),
                }
            ],
        )
        self.assertFalse(parsed_mtg.ambiguous)
        self.assertEqual(parsed_mtg.matched_meeting_id, "mtg_subj_only")

    def test_outlook_com_auto_reconnects_after_restart_and_late_start(self) -> None:
        from adapters.outlook.com_adapter import RealOutlookComAdapter

        class _DeadOutlookApp:
            @property
            def Version(self) -> str:
                raise RuntimeError("RPC_S_SERVER_UNAVAILABLE (-2147023174)")

            def GetNamespace(self, name: str):
                raise RuntimeError("RPC_E_DISCONNECTED (-2147417848)")

            def CreateItem(self, item_type: int):
                raise RuntimeError("RPC_E_DISCONNECTED (-2147417848)")

            def ActiveExplorer(self):
                raise RuntimeError("RPC_E_DISCONNECTED (-2147417848)")

            def ActiveInspector(self):
                raise RuntimeError("RPC_E_DISCONNECTED (-2147417848)")

        class _ExplorerWithSelection:
            def __init__(self, items: list[_FakeOutlookItem]) -> None:
                self.Selection = _FakeCollection(items)

        class _LiveOutlookApp(_FakeOutlookApp):
            def __init__(
                self,
                namespace: _FakeNamespace,
                *,
                version: str = "16.0.17928.20200",
                selected_items: list[_FakeOutlookItem] | None = None,
            ) -> None:
                super().__init__(namespace, version=version)
                self._selected = selected_items or []

            def ActiveExplorer(self):
                return _ExplorerWithSelection(self._selected)

        def _make_live_app(version: str = "16.0.17928.20200") -> _LiveOutlookApp:
            local_pst = _FakeStore(
                "Jarvis Local",
                is_data_file_store=True,
                exchange_store_type=3,
                file_path=r"C:\Users\demo\Documents\JarvisLocal.pst",
            )
            cal_item = _FakeOutlookItem(
                item_type=1,
                entry_id="cal_reconn_1",
                subject="Reconnect Sync",
                start="2026-12-23T08:00:00+00:00",
                end="2026-12-23T09:00:00+00:00",
            )
            selected_mail = _FakeOutlookItem(
                item_type=0,
                entry_id="sel_1",
                subject="Selected After Restart",
                body="Hello",
                sender_email="colleague@corp.example",
            )
            ns = _FakeNamespace([local_pst], calendar_items=[cal_item])
            return _LiveOutlookApp(ns, version=version, selected_items=[selected_mail])

        cfg = AppConfig(mode="production")
        cfg.outlook.delivery_target = "local_pst"

        # 1. Late-start Outlook: Jarvis starts while Outlook is closed, then Outlook launches.
        com_client = _FakeComClient(None)
        com_client.fail_connect = True
        adapter = RealOutlookComAdapter(
            cfg,
            self.clock,
            com_client=com_client,
            interactive_session_check=lambda: True,
        )
        self.assertEqual(adapter.status().state, "disconnected")

        live_app_1 = _make_live_app("16.0.17928.20100")
        com_client.app = live_app_1
        com_client.fail_connect = False
        # Without manual reconnect(), status() automatically attaches to the newly started Outlook.
        st_recovered = adapter.status()
        self.assertEqual(st_recovered.state, "real")
        self.assertEqual(st_recovered.details["outlook_version"], "16.0.17928.20100")

        # 2. Outlook restarts while Jarvis stays running: stale handle throws on .Version -> status() heals.
        live_app_2 = _make_live_app("16.0.17928.20200")
        adapter._app = _DeadOutlookApp()
        com_client.app = live_app_2
        st_after_restart = adapter.status()
        self.assertEqual(st_after_restart.state, "real")
        self.assertEqual(st_after_restart.details["outlook_version"], "16.0.17928.20200")

        # 3. Stale handle on MAPI operations: list_calendar_events & create_local_assistant_message heal automatically.
        live_app_3 = _make_live_app("16.0.17928.20300")
        adapter._app = _DeadOutlookApp()
        com_client.app = live_app_3
        events = adapter.list_calendar_events(
            "2026-12-22T00:00:00+00:00", "2026-12-24T00:00:00+00:00"
        )
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["subject"], "Reconnect Sync")

        live_app_4 = _make_live_app("16.0.17928.20400")
        adapter._app = _DeadOutlookApp()
        com_client.app = live_app_4
        delivered = adapter.create_local_assistant_message(
            {"subject": "After Restart", "body_text": "Delivered automatically."}
        )
        self.assertTrue(delivered["is_local_pst"])
        self.assertEqual(delivered["store_name"], "Jarvis Local")

        # 4. Stale handle on create_draft (before Save) and capture_selected_message heal automatically.
        live_app_5 = _make_live_app("16.0.17928.20500")
        adapter._app = _DeadOutlookApp()
        com_client.app = live_app_5
        draft = adapter.create_draft(["ali@corp.example"], "Draft After Restart", "Body")
        self.assertEqual(draft["to"], ["ali@corp.example"])
        self.assertEqual(len(live_app_5.created_items), 1)

        live_app_6 = _make_live_app("16.0.17928.20600")
        adapter._app = _DeadOutlookApp()
        com_client.app = live_app_6
        captured = adapter.capture_selected_message()
        self.assertIsNotNone(captured)
        self.assertEqual(captured["subject"], "Selected After Restart")

        # 5. Bounded single retry when Outlook stays down (never loops) & no bogus reconnect on JarvisError.
        adapter._app = _DeadOutlookApp()
        com_client.fail_connect = True
        calls_before = com_client.connect_calls
        self.assertEqual(adapter.status().state, "disconnected")
        self.assertEqual(com_client.connect_calls - calls_before, 1)

        calls_before = com_client.connect_calls
        with self.assertRaises(JarvisError) as ctx_down:
            adapter.create_local_assistant_message({"subject": "Down", "body_text": "Still down"})
        self.assertEqual(ctx_down.exception.code, OUTLOOK_COM_UNAVAILABLE)
        self.assertEqual(com_client.connect_calls - calls_before, 1)

        # Missing local PST (LOCAL_STORE_UNAVAILABLE) and unauthorized folder (POLICY_DENIED) must NOT trigger reconnect.
        exchange_only_app = _FakeOutlookApp(
            _FakeNamespace(
                [
                    _FakeStore(
                        "user@corp.example",
                        is_data_file_store=False,
                        exchange_store_type=0,
                        file_path=r"C:\Users\demo\user.ost",
                    )
                ]
            )
        )
        com_client.app = exchange_only_app
        com_client.fail_connect = False
        self.assertEqual(adapter.status().state, "real")
        calls_before = com_client.connect_calls
        with self.assertRaises(JarvisError) as ctx_pst:
            adapter.create_local_assistant_message({"subject": "No PST", "body_text": "Fail"})
        self.assertEqual(ctx_pst.exception.code, LOCAL_STORE_UNAVAILABLE)
        self.assertEqual(com_client.connect_calls, calls_before)

        with self.assertRaises(JarvisError) as ctx_pol:
            adapter.list_messages("Inbox")
        self.assertEqual(ctx_pol.exception.code, POLICY_DENIED)
        self.assertEqual(com_client.connect_calls, calls_before)

        # 6. create_draft MUST NOT retry or duplicate drafts if Save() fails after CreateItem succeeded.
        class _SaveFailApp(_FakeOutlookApp):
            def CreateItem(self, item_type: int) -> _FakeOutlookItem:
                item = super().CreateItem(item_type)

                def _boom() -> None:
                    raise RuntimeError("transient save error")

                item.Save = _boom  # type: ignore[method-assign]
                return item

        save_fail_app = _SaveFailApp(_FakeNamespace([]))
        com_client.app = save_fail_app
        self.assertTrue(adapter.reconnect())
        calls_before = com_client.connect_calls
        with self.assertRaises(RuntimeError):
            adapter.create_draft(["ali@corp.example"], "No Dup", "Body")
        self.assertEqual(len(save_fail_app.created_items), 1)
        self.assertEqual(com_client.connect_calls, calls_before)

        # 7. Session 0 refusal stays permanently unsupported without probing COM.
        s0_client = _FakeComClient(live_app_1)
        com_s0 = RealOutlookComAdapter(
            cfg,
            self.clock,
            com_client=s0_client,
            interactive_session_check=lambda: False,
        )
        self.assertEqual(com_s0.status().state, "unsupported")
        self.assertEqual(com_s0.status().state, "unsupported")
        self.assertEqual(s0_client.connect_calls, 0)

        # 8. Cross-thread real COM call initializes and balances STA apartment and heals after restart.
        import sys
        import types

        co_events: list[str] = []
        active_holder: dict[str, object] = {"app": None}

        fake_pythoncom = types.ModuleType("pythoncom")
        fake_pythoncom.COINIT_APARTMENTTHREADED = 2  # type: ignore[attr-defined]

        def _fake_co_init(flags: int) -> None:
            co_events.append(f"init:{flags}")

        def _fake_co_uninit() -> None:
            co_events.append("uninit")

        fake_pythoncom.CoInitializeEx = _fake_co_init  # type: ignore[attr-defined]
        fake_pythoncom.CoUninitialize = _fake_co_uninit  # type: ignore[attr-defined]

        fake_win32_client = types.ModuleType("win32com.client")

        def _fake_get_active(prog_id: str):
            assert prog_id == "Outlook.Application"
            if active_holder["app"] is None:
                raise OSError("Outlook not running")
            return active_holder["app"]

        fake_win32_client.GetActiveObject = _fake_get_active  # type: ignore[attr-defined]
        fake_win32 = types.ModuleType("win32com")
        fake_win32.client = fake_win32_client  # type: ignore[attr-defined]

        with (
            patch("adapters.outlook.com_adapter.sys.platform", "win32"),
            patch.dict(
                sys.modules,
                {
                    "pythoncom": fake_pythoncom,
                    "win32com": fake_win32,
                    "win32com.client": fake_win32_client,
                },
            ),
        ):
            # Main thread starts while Outlook is closed.
            real_mode_adapter = RealOutlookComAdapter(
                cfg,
                self.clock,
                com_client=None,
                interactive_session_check=lambda: True,
            )
            self.assertEqual(real_mode_adapter.status().state, "disconnected")

            # Outlook starts later; a worker thread (e.g. HTTP /api/overview or scheduler) queries status.
            active_holder["app"] = _make_live_app("16.0.17928.20999")
            worker_result: dict[str, object] = {}

            def _worker() -> None:
                worker_result["status"] = real_mode_adapter.status()
                worker_result["events"] = real_mode_adapter.list_calendar_events(
                    "2026-12-22T00:00:00+00:00", "2026-12-24T00:00:00+00:00"
                )

            t = threading.Thread(target=_worker)
            t.start()
            t.join(timeout=5.0)
            self.assertFalse(t.is_alive())
            self.assertEqual(worker_result["status"].state, "real")  # type: ignore[union-attr]
            self.assertEqual(worker_result["status"].details["outlook_version"], "16.0.17928.20999")  # type: ignore[union-attr]
            self.assertEqual(len(worker_result["events"]), 1)  # type: ignore[arg-type]
            self.assertEqual(co_events, ["init:2", "uninit", "init:2", "uninit"])


if __name__ == "__main__":
    unittest.main()
