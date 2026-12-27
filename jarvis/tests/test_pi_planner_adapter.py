from __future__ import annotations

from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.parse import parse_qs, unquote, urlsplit
import zipfile

from adapters.contracts import AdapterStatus
from adapters.pi_planner.client import RealPIPlannerAdapter
from adapters.pi_planner.interface import StubPIPlannerAdapter
from jarvis.app import JarvisHost
from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import SimulatedClock
from jarvis.core.config import AppConfig
from jarvis.core.errors import POLICY_DENIED, JarvisError
from jarvis.intelligence.briefings import BriefingGenerator
from jarvis.intelligence.followups import FollowUpMonitor
from jarvis.intelligence.risks import RiskAnalyzer
from jarvis.memory.store import MemoryStore
from jarvis.messaging.inbox import LocalAssistantInbox
from jarvis.scheduling.objectives import ObjectiveStore
from jarvis.security.policy_gateway import ActionLedger
from jarvis.storage.database import JarvisDatabase


class _StubBridgeServer:
    """Loopback HTTP server mimicking PI Planner /api/local-bridge/* endpoints."""

    def __init__(
        self,
        *,
        token: str,
        label: str = "A",
        fresh: bool = True,
        capacity_pct: float = 118.5,
        basket: str = "2603",
        fetched_at_utc: str = "2026-12-23T07:00:00+00:00",
        stale_reason: str = "Last refresh was 30.0 hours ago (limit 24 hours).",
    ) -> None:
        self.token = token
        self.label = label
        self.fresh = fresh
        self.capacity_pct = capacity_pct
        self.basket = basket
        self.fetched_at_utc = fetched_at_utc
        self.stale_reason = stale_reason
        self.requests: list[dict[str, object]] = []
        self._lock = threading.Lock()
        self._stopped = False

        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

            def _send(self, code: int, payload: dict[str, object]) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:  # noqa: N802
                auth = self.headers.get("Authorization", "")
                origin = self.headers.get("Origin")
                referer = self.headers.get("Referer")
                parsed = urlsplit(self.path)
                with outer._lock:
                    outer.requests.append(
                        {
                            "path": parsed.path,
                            "query": parse_qs(parsed.query),
                            "auth": auth,
                            "origin": origin,
                            "referer": referer,
                        }
                    )
                if origin or referer:
                    self._send(403, {"error": "Origin/Referer rejected"})
                    return
                if auth != f"Bearer {outer.token}":
                    self._send(
                        401,
                        {"error": f"Unauthorized token: {auth.removeprefix('Bearer ').strip()}"},
                    )
                    return

                freshness: dict[str, object] = {
                    "fetched_at_utc": outer.fetched_at_utc,
                    "fresh": outer.fresh,
                }
                if not outer.fresh:
                    freshness["stale_reason"] = outer.stale_reason

                if parsed.path == "/api/local-bridge/status":
                    self._send(
                        200,
                        {
                            "ok": True,
                            "version": f"5.1-{outer.label}",
                            "databaseId": f"db-{outer.label}",
                            "baskets": [outer.basket],
                            "activeBasket": outer.basket,
                            "teamCount": 2,
                            "storyCount": 14,
                            "dependencyCount": 3,
                            "refreshed": {f"Framework|{outer.basket}": outer.fetched_at_utc},
                            **freshness,
                        },
                    )
                    return

                if parsed.path == "/api/local-bridge/teams":
                    self._send(
                        200,
                        {
                            "teams": [
                                {
                                    "id": "Framework",
                                    "name": "Framework",
                                    "group": "Core",
                                    "line": outer.label,
                                    "baskets_saved": [outer.basket],
                                    "capacity_hours": 160.0,
                                    "active_basket": outer.basket,
                                    "refreshed_at_utc": outer.fetched_at_utc,
                                    **freshness,
                                },
                                {
                                    "id": "Platform",
                                    "name": "Platform",
                                    "group": "Core",
                                    "line": outer.label,
                                    "baskets_saved": [outer.basket],
                                    "capacity_hours": 120.0,
                                    "active_basket": outer.basket,
                                    "refreshed_at_utc": outer.fetched_at_utc,
                                    **freshness,
                                },
                            ],
                            **freshness,
                        },
                    )
                    return

                if parsed.path == "/api/local-bridge/capacity":
                    qs = parse_qs(parsed.query)
                    req_basket = (qs.get("basket") or qs.get("pi_name") or [outer.basket])[0]
                    self._send(
                        200,
                        {
                            "supported": True,
                            "pi_name": req_basket,
                            "basket": req_basket,
                            "teams": {
                                "Framework": {
                                    "available": 160.0,
                                    "committed": round(160.0 * outer.capacity_pct / 100.0, 2),
                                    "capacity_pct": outer.capacity_pct,
                                    "story_count": 6,
                                    "missing_dev_time": 0,
                                    "sprints": [],
                                    **freshness,
                                },
                                "Platform": {
                                    "available": 120.0,
                                    "committed": 96.0,
                                    "capacity_pct": 80.0,
                                    "story_count": 4,
                                    "missing_dev_time": 0,
                                    "sprints": [],
                                    **freshness,
                                },
                            },
                            **freshness,
                        },
                    )
                    return

                if parsed.path.startswith("/api/local-bridge/stories/") and parsed.path.endswith(
                    "/dependencies"
                ):
                    raw_key = parsed.path[len("/api/local-bridge/stories/") : -len("/dependencies")]
                    key = unquote(raw_key).upper()
                    if key == "DEV-101":
                        self._send(
                            200,
                            {
                                "story_key": "DEV-101",
                                "found": True,
                                "story": {
                                    "key": "DEV-101",
                                    "summary": f"Gateway upgrade ({outer.label})",
                                    "team": "Framework",
                                    "basket": outer.basket,
                                    "status": "In Progress",
                                    "dev_stage": "Dev",
                                    "dev_time": 40.0,
                                },
                                "dependencies": [
                                    {
                                        "key": "DEV-102",
                                        "relation": "predecessor",
                                        "direction": "outgoing",
                                        "team": "Platform",
                                        "summary": "Auth token schema",
                                        "status": "Open",
                                        "dev_stage": "Analysis",
                                        "basket": outer.basket,
                                        **freshness,
                                    }
                                ],
                                **freshness,
                            },
                        )
                        return
                    self._send(
                        200,
                        {
                            "story_key": key,
                            "found": False,
                            "story": None,
                            "dependencies": [],
                            **freshness,
                        },
                    )
                    return

                if parsed.path == "/api/local-bridge/stories":
                    qs = parse_qs(parsed.query)
                    q = (qs.get("q") or [""])[0].upper()
                    stories = [
                        {
                            "key": "DEV-101",
                            "summary": f"Gateway upgrade ({outer.label})",
                            "team": "Framework",
                            "basket": outer.basket,
                            "status": "In Progress",
                            "dev_stage": "Dev",
                            "dev_time": 40.0,
                            "type": "Story",
                            **freshness,
                        },
                        {
                            "key": "DEV-102",
                            "summary": "Auth token schema",
                            "team": "Platform",
                            "basket": outer.basket,
                            "status": "Open",
                            "dev_stage": "Analysis",
                            "dev_time": 24.0,
                            "type": "Story",
                            **freshness,
                        },
                    ]
                    filtered = [
                        s
                        for s in stories
                        if not q or q in s["key"].upper() or q in s["summary"].upper()
                    ]
                    self._send(200, {"stories": filtered, **freshness})
                    return

                self._send(404, {"error": "not found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = int(self.server.server_address[1])
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(timeout=3.0)


class _UnavailableAdapter:
    def __init__(self, name: str, state: str = "disconnected") -> None:
        self._name = name
        self._state = state

    def status(self) -> AdapterStatus:
        return AdapterStatus(name=self._name, state=self._state, message="unavailable")


class _SqlWithFrameworkAdapter:
    def status(self) -> AdapterStatus:
        return AdapterStatus(name="sqlserver", state="real", message="ok")

    def execute_registered_query(
        self, query_name: str, params: dict[str, object] | None = None
    ) -> list[dict[str, object]]:
        if query_name == "team_capacity_summary" and (params or {}).get("team") == "Framework":
            return [
                {
                    "team": "Framework",
                    "sprint": "2026-S14",
                    "available_hours": 160,
                    "committed_hours": 192,
                    "capacity_pct": 120.0,
                }
            ]
        return []


class _SimpleRegistry:
    def __init__(self, pi_planner: object, *, sqlserver: object | None = None) -> None:
        self.outlook = _UnavailableAdapter("outlook")
        self.jira = _UnavailableAdapter("jira")
        self.sqlserver = sqlserver if sqlserver is not None else _UnavailableAdapter("sqlserver")
        self.pi_planner = pi_planner


class TestRealPIPlannerAdapter(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="jarvis_pi_adapter_")
        self.data_dir = Path(self._tmpdir.name) / "jarvis_data"
        self.clock = SimulatedClock(
            datetime(2026, 12, 23, 8, 0, tzinfo=timezone.utc),
            tz_name="Asia/Tehran",
        )

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_real_adapter_refuses_non_loopback_url(self) -> None:
        cfg = AppConfig()
        bad_urls = (
            "https://remote.example",
            "http://10.0.0.5:30",
            "http://127.0.0.1.evil.com:30",
            "http://user:pass@127.0.0.1:30",
            "http://127.0.0.1",
            "https://127.0.0.1:30",
        )
        for bad_url in bad_urls:
            with self.subTest(bad_url=bad_url):
                with self.assertRaises(JarvisError) as ctx:
                    RealPIPlannerAdapter(cfg, self.clock, base_url=bad_url, token="tok")
                self.assertEqual(ctx.exception.code, POLICY_DENIED)

        server = _StubBridgeServer(token="secret-a", label="A")
        self.addCleanup(server.stop)
        adapter = RealPIPlannerAdapter(cfg, self.clock, base_url=server.base_url, token="secret-a")
        self.addCleanup(adapter.close)
        with self.assertRaises(JarvisError) as ctx:
            adapter.update_connection("https://remote.example", "tok")
        self.assertEqual(ctx.exception.code, POLICY_DENIED)
        # Previous valid connection remains intact.
        self.assertEqual(adapter.status().state, "real")

    def test_real_adapter_status_teams_capacity_dependencies_and_hot_update(self) -> None:
        server_a = _StubBridgeServer(token="tok-alpha-999", label="A", fresh=True)
        server_b = _StubBridgeServer(token="tok-beta-888", label="B", fresh=False)
        self.addCleanup(server_a.stop)
        self.addCleanup(server_b.stop)

        adapter = RealPIPlannerAdapter(
            AppConfig(),
            self.clock,
            base_url=server_a.base_url,
            token="tok-alpha-999",
        )
        self.addCleanup(adapter.close)

        self.assertFalse(adapter._session.trust_env)

        st_a = adapter.status()
        self.assertEqual(st_a.state, "real")
        self.assertEqual(st_a.details["version"], "5.1-A")
        self.assertTrue(st_a.details["fresh"])
        self.assertIn("latency_ms", st_a.details)
        self.assertEqual(st_a.details["storyCount"], 14)

        teams = adapter.list_teams()
        self.assertEqual([t["name"] for t in teams], ["Framework", "Platform"])
        self.assertEqual(teams[0]["line"], "A")
        self.assertTrue(teams[0]["fresh"])
        self.assertEqual(teams[0]["fetched_at_utc"], "2026-12-23T07:00:00+00:00")

        cap = adapter.get_pi_capacity("2603")
        self.assertTrue(cap["supported"])
        self.assertEqual(cap["basket"], "2603")
        self.assertEqual(cap["teams"]["Framework"]["capacity_pct"], 118.5)
        self.assertTrue(cap["fresh"])
        self.assertEqual(cap["fetched_at_utc"], "2026-12-23T07:00:00+00:00")

        deps = adapter.get_story_dependencies("DEV-101")
        self.assertEqual(len(deps), 1)
        self.assertEqual(deps[0]["key"], "DEV-102")
        self.assertEqual(deps[0]["relation"], "predecessor")
        self.assertTrue(deps[0]["fresh"])

        stories = adapter.search_stories("DEV-101")
        self.assertEqual(len(stories), 1)
        self.assertEqual(stories[0]["summary"], "Gateway upgrade (A)")
        self.assertTrue(stories[0]["fresh"])

        # Ensure zero Origin/Referer headers were sent.
        for req in server_a.requests:
            self.assertIsNone(req["origin"])
            self.assertIsNone(req["referer"])

        # Hot-update to server B
        adapter.update_connection(server_b.base_url, "tok-beta-888")
        st_b = adapter.status()
        self.assertEqual(st_b.state, "real")
        self.assertEqual(st_b.details["version"], "5.1-B")
        self.assertFalse(st_b.details["fresh"])
        self.assertEqual(adapter.list_teams()[0]["line"], "B")

        # Unauthorized check must never leak raw bearer token
        adapter.update_connection(server_b.base_url, "wrong-secret-token-xyz")
        unauth = adapter.status()
        self.assertEqual(unauth.state, "disconnected")
        self.assertNotIn("wrong-secret-token-xyz", json.dumps(unauth.to_dict()))

        # Stopped server returns disconnected
        server_b.stop()
        adapter.update_connection(server_b.base_url, "tok-beta-888")
        down = adapter.status()
        self.assertEqual(down.state, "disconnected")
        self.assertNotIn("tok-beta-888", json.dumps(down.to_dict()))

    def test_registry_simulation_stays_synthetic_and_production_hot_switches(self) -> None:
        bridge_token = "ephemeral-bridge-token-not-for-disk-42"
        server = _StubBridgeServer(token=bridge_token, label="LIVE", fresh=True)
        self.addCleanup(server.stop)

        with JarvisHost(
            self.data_dir / "host_switch",
            mode="simulation",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
            pi_planner_bridge={"base_url": server.base_url, "token": bridge_token},
        ) as host:
            self.assertEqual(host.adapter_registry.pi_planner.status().state, "simulated")
            host.update_settings({"mode": "production"})
            self.assertIsInstance(host.adapter_registry.pi_planner, RealPIPlannerAdapter)
            self.assertEqual(host.adapter_registry.pi_planner.status().state, "real")
            self.assertIs(host.knowledge_qa.adapter_registry, host.adapter_registry)
            self.assertIs(host.pipeline.adapter_registry, host.adapter_registry)

            overview = host.get_overview_data()
            self.assertEqual(overview["pi_planner"]["state"], "real")
            self.assertNotIn(bridge_token, json.dumps(overview))

            config_text = host.config_manager.path.read_text(encoding="utf-8")
            self.assertNotIn(bridge_token, config_text)
            self.assertNotIn(bridge_token, host.secret_store.known_secret_values())

        # Standalone production host without bridge stays StubPIPlannerAdapter
        with JarvisHost(
            self.data_dir / "host_standalone",
            mode="production",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
        ) as standalone:
            self.assertIsInstance(standalone.adapter_registry.pi_planner, StubPIPlannerAdapter)
            self.assertEqual(standalone.adapter_registry.pi_planner.status().state, "unsupported")
            standalone.update_pi_planner_bridge(server.base_url, bridge_token)
            self.assertIsInstance(standalone.adapter_registry.pi_planner, RealPIPlannerAdapter)
            self.assertEqual(standalone.adapter_registry.pi_planner.status().state, "real")

    def test_risk_analyzer_and_briefing_use_pi_planner_capacity_and_staleness_caveat(self) -> None:
        server = _StubBridgeServer(
            token="tok-risk-123",
            label="R",
            fresh=False,
            capacity_pct=118.5,
            basket="2603",
        )
        self.addCleanup(server.stop)
        adapter = RealPIPlannerAdapter(
            AppConfig(),
            self.clock,
            base_url=server.base_url,
            token="tok-risk-123",
        )
        self.addCleanup(adapter.close)

        db_path = self.data_dir / "risk.db"
        db = JarvisDatabase(db_path, clock=self.clock)
        try:
            mem = MemoryStore(db, self.clock)
            mem.add_commitment(
                responsible_person="Ali",
                deliverable="Complete DEV-101 review",
                deadline_utc="2026-12-25T10:00:00+00:00",
                source_ref="mail-1",
                status="open",
            )

            # 1. Without sqlserver: emits high-severity PI Planner capacity + dependency risks with stale caveat
            reg = _SimpleRegistry(adapter)
            analyzer = RiskAnalyzer(reg, mem, self.clock)
            findings = analyzer.analyze_delivery_risks(capacity_threshold_pct=100.0)
            cap_findings = [f for f in findings if f.category == "capacity"]
            self.assertEqual(len(cap_findings), 1)
            self.assertEqual(cap_findings[0].severity, "high")
            self.assertIn("pi_planner:capacity:Framework:2603", cap_findings[0].evidence_refs)
            self.assertIn("stale", cap_findings[0].explanation.lower())

            dep_findings = [f for f in findings if f.category == "dependency"]
            self.assertTrue(any("DEV-101" in f.title for f in dep_findings))
            self.assertTrue(
                any("pi_planner:story:DEV-101" in f.evidence_refs for f in dep_findings)
            )

            # 2. With sqlserver reporting Framework: deduplicates Framework capacity finding
            dedup_analyzer = RiskAnalyzer(
                _SimpleRegistry(adapter, sqlserver=_SqlWithFrameworkAdapter()), mem, self.clock
            )
            dedup_findings = dedup_analyzer.analyze_delivery_risks(capacity_threshold_pct=100.0)
            fwk_caps = [
                f for f in dedup_findings if f.category == "capacity" and "Framework" in f.title
            ]
            self.assertEqual(len(fwk_caps), 1)
            self.assertIn("sql:Jira_Resource:Framework:2026-S14", fwk_caps[0].evidence_refs)

            # 3. Briefings include pi_planner section in summary and body (EN & FA)
            cal = BusinessCalendar(tz_name="Asia/Tehran")
            ledger = ActionLedger(db, self.clock)
            obj_store = ObjectiveStore(db, ledger, self.clock)
            inbox = LocalAssistantInbox(db, self.clock)
            followups = FollowUpMonitor(db, cal, obj_store, self.clock)
            briefings = BriefingGenerator(
                db, cal, mem, obj_store, reg, inbox, analyzer, followups, self.clock
            )
            daily_en = briefings.generate_daily_briefing(deliver_to_inbox=False, language="en")
            self.assertIn("pi_planner", daily_en["summary"])
            self.assertEqual(daily_en["summary"]["pi_planner"]["basket"], "2603")
            self.assertFalse(daily_en["summary"]["pi_planner"]["fresh"])

            weekly_en = briefings.generate_weekly_briefing(deliver_to_inbox=False, language="en")
            self.assertIn("pi_planner", weekly_en["summary"])
            self.assertFalse(weekly_en["summary"]["pi_planner"]["fresh"])

            daily_fa_subject, daily_fa_body = briefings._format_daily(
                "daily:2026-12-23", daily_en["summary"], "fa"
            )
            self.assertIn("PI Planner", daily_fa_body)
            self.assertIn("۲۶۰۳", daily_fa_body)
            self.assertIn("قدیمی", daily_fa_body)
            self.assertTrue(daily_fa_subject)
        finally:
            db.close()

    def test_knowledge_qa_and_pipeline_inject_read_only_pi_planner_context_with_zero_hermes_tools(
        self,
    ) -> None:
        bridge_token = "bridge-diag-secret-token-776655"
        live_server = _StubBridgeServer(token=bridge_token, label="QA", fresh=True)
        stale_server = _StubBridgeServer(token=bridge_token, label="STALE", fresh=False)
        self.addCleanup(live_server.stop)
        self.addCleanup(stale_server.stop)

        with JarvisHost(
            self.data_dir / "host_qa",
            mode="production",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
            pi_planner_bridge={"base_url": live_server.base_url, "token": bridge_token},
        ) as host:
            # 1. Knowledge QA retrieves DEV-101 story & dependency context in EN and FA
            ans_en = host.knowledge_qa.answer("What is blocking DEV-101?")
            self.assertEqual(ans_en.language, "en")
            self.assertIn("DEV-101", ans_en.answer_text)
            self.assertIn("DEV-102", ans_en.answer_text)
            self.assertTrue(any(c["source_ref"] == "pi_planner:story:DEV-101" for c in ans_en.citations))

            ans_fa = host.knowledge_qa.answer("وابستگی‌های DEV-101 چیست؟")
            self.assertEqual(ans_fa.language, "fa")
            self.assertIn("DEV-101", ans_fa.answer_text)
            self.assertIn("DEV-102", ans_fa.answer_text)
            self.assertTrue(any(c["source_ref"] == "pi_planner:story:DEV-101" for c in ans_fa.citations))

            # 2. Pipeline injects sanitized read-only PI Planner facts into source_data
            captured_requests: list[object] = []
            orig_coordinate = host.coordinator_router.coordinate

            def spy_coordinate(req):
                captured_requests.append(req)
                from jarvis.ai.contracts import CoordinatorResult

                return CoordinatorResult(
                    kind="answer",
                    request_id=req.request_id,
                    answer_text="Checked DEV-101 context.",
                )

            host.coordinator_router.coordinate = spy_coordinate  # type: ignore[method-assign]
            try:
                host.pipeline.process_forward_to_jarvis(
                    user_instruction="Summarize blockers and capacity for DEV-101",
                )
            finally:
                host.coordinator_router.coordinate = orig_coordinate  # type: ignore[method-assign]

            self.assertEqual(len(captured_requests), 1)
            src = captured_requests[0].source_data  # type: ignore[attr-defined]
            self.assertIn("pi_planner", src)
            self.assertEqual(src["pi_planner"]["stories"][0]["key"], "DEV-101")
            self.assertIn("capacity", src["pi_planner"])

            # Hermes keeps zero attached tools and mandatory Persian Writing in production
            hermes_status = host.hermes_supervisor.health_status()
            self.assertEqual(hermes_status["attached_tools_count"], 0)
            self.assertEqual(hermes_status["attached_tools"], [])

            # 3. Diagnostics check "pi_planner_connectivity": ok when live & fresh
            report_live = host.diagnostic_center.run_all(probe_ai_network=False)
            check_live = {c.name: c for c in report_live.checks}["pi_planner_connectivity"]
            self.assertEqual(check_live.status, "ok")

            # Plant bare bridge token in jarvis.log to verify exporter redacts it strictly
            host.log_path.parent.mkdir(parents=True, exist_ok=True)
            host.log_path.write_text(
                f"ERROR raw bridge failure token={bridge_token} bare={bridge_token}\n",
                encoding="utf-8",
            )
            preview = host.diagnostic_exporter.preview_bundle(probe_ai_network=False)
            for fname, content in preview.items():
                self.assertNotIn(bridge_token, content, f"Bridge token leaked in {fname}")
            dest_zip = host.export_diagnostics_bundle(probe_ai_network=False)
            with zipfile.ZipFile(dest_zip, "r") as zf:
                for member in zf.namelist():
                    self.assertNotIn(
                        bridge_token,
                        zf.read(member).decode("utf-8", errors="replace"),
                        f"Bridge token leaked in ZIP member {member}",
                    )

            # Warning when stale
            host.update_pi_planner_bridge(stale_server.base_url, bridge_token)
            report_stale = host.diagnostic_center.run_all(probe_ai_network=False)
            check_stale = {c.name: c for c in report_stale.checks}["pi_planner_connectivity"]
            self.assertEqual(check_stale.status, "warning")

            # Warning when disconnected
            stale_server.stop()
            report_down = host.diagnostic_center.run_all(probe_ai_network=False)
            check_down = {c.name: c for c in report_down.checks}["pi_planner_connectivity"]
            self.assertEqual(check_down.status, "warning")

        # Standalone StubPIPlannerAdapter reports "skipped"
        with JarvisHost(
            self.data_dir / "host_stub",
            mode="production",
            clock=self.clock,
            enable_ipc=False,
            enable_http=False,
            start_scheduler=False,
        ) as stub_host:
            report_stub = stub_host.diagnostic_center.run_all(probe_ai_network=False)
            check_stub = {c.name: c for c in report_stub.checks}["pi_planner_connectivity"]
            self.assertEqual(check_stub.status, "skipped")
