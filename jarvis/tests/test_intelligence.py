from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import unittest

from adapters.contracts import AdapterStatus
from adapters.registry import AdapterRegistry
from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import SimulatedClock
from jarvis.core.config import AppConfig
from jarvis.core.crypto import SecretStore
from jarvis.core.errors import JarvisError, POLICY_DENIED
from jarvis.intelligence import (
    ALLOWED_PREFERENCE_KEYS,
    BriefingGenerator,
    CommitmentDetector,
    ContradictionDetector,
    DetectedCommitment,
    FORBIDDEN_PERMISSION_KEYS,
    FollowUpCandidate,
    FollowUpMonitor,
    KnowledgeAnswer,
    MeetingPrepBrief,
    MeetingPrepGenerator,
    PersonalKnowledgeQA,
    PreferenceLearner,
    RiskAnalyzer,
    RiskFinding,
)
from jarvis.memory.graph import EntityGraph
from jarvis.memory.retrieval import HybridRetriever
from jarvis.memory.store import MemoryStore
from jarvis.messaging.inbox import LocalAssistantInbox
from jarvis.scheduling.nl_parser import NaturalLanguageScheduler
from jarvis.scheduling.objectives import ObjectiveStore
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.ledger import ActionLedger
from simulation.dataset import create_simulation_bundle


class _DisconnectedJira:
    def __init__(self, clock: SimulatedClock) -> None:
        self._clock = clock

    def status(self) -> AdapterStatus:
        return AdapterStatus(
            name="jira",
            state="disconnected",
            message="Jira is offline for test.",
            checked_at_utc=self._clock.iso_utc(),
        )

    def get_issue(self, issue_key: str) -> dict | None:
        raise AssertionError("Should not call get_issue when disconnected")

    def search_jql(self, jql: str, max_results: int = 50) -> list[dict]:
        raise AssertionError("Should not call search_jql when disconnected")

    def get_dependencies(self, issue_key: str) -> dict[str, list[dict]]:
        raise AssertionError("Should not call get_dependencies when disconnected")

    def get_sprint_info(self, board_id: str | None = None) -> dict:
        raise AssertionError("Should not call get_sprint_info when disconnected")


class _DisconnectedSql:
    def __init__(self, clock: SimulatedClock) -> None:
        self._clock = clock

    def status(self) -> AdapterStatus:
        return AdapterStatus(
            name="sqlserver",
            state="disconnected",
            message="SQL Server is offline for test.",
            checked_at_utc=self._clock.iso_utc(),
        )

    def list_approved_views(self) -> list[str]:
        return []

    def execute_registered_query(self, query_name: str, params: dict | None = None) -> list[dict]:
        raise AssertionError("Should not call execute_registered_query when disconnected")


class _DegradedRegistry:
    def __init__(self, outlook, jira, sqlserver, pi_planner) -> None:
        self.outlook = outlook
        self.jira = jira
        self.sqlserver = sqlserver
        self.pi_planner = pi_planner


class TestIntelligence(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmpdir.cleanup)
        self.data_dir = Path(self._tmpdir.name)
        # 2026-12-22 is Tuesday (working day under Sat-Wed Tehran calendar).
        self.clock = SimulatedClock(
            datetime(2026, 12, 22, 8, 0, 0, tzinfo=timezone.utc)
        )
        self.calendar = BusinessCalendar(tz_name="Asia/Tehran")
        self.db = JarvisDatabase(self.data_dir / "jarvis.db", clock=self.clock)
        self.addCleanup(self.db.close)
        self.ledger = ActionLedger(self.db, self.clock)
        self.graph = EntityGraph(self.db, self.clock)
        self.memory_store = MemoryStore(self.db, self.clock, graph=self.graph)
        self.retriever = HybridRetriever(self.db, self.clock, graph=self.graph)
        self.nl_scheduler = NaturalLanguageScheduler(self.calendar, self.clock)
        self.objective_store = ObjectiveStore(self.db, self.ledger, self.clock)
        self.inbox = LocalAssistantInbox(self.db, self.clock)
        self.config = AppConfig(mode="simulation")
        self.secrets = SecretStore(self.data_dir)
        self.sim_bundle = create_simulation_bundle(clock=self.clock, config=self.config)
        self.registry = AdapterRegistry(
            self.config, self.secrets, self.clock, simulator_bundle=self.sim_bundle
        )

    def test_commitment_detection_en_and_fa_and_evidence_required_for_completion(self) -> None:
        detector = CommitmentDetector(self.memory_store, self.nl_scheduler, self.clock)

        outbound_en = {
            "message_id": "email-out-1",
            "sender": "me@corp.invalid",
            "sender_name": "Me",
            "to": ["ali@corp.invalid"],
            "subject": "Status update",
            "body_text": (
                "I will send the report tomorrow.\n"
                "We will resolve this by the end of the sprint."
            ),
        }
        inbound_en = {
            "message_id": "email-in-1",
            "sender": "ali@corp.invalid",
            "sender_name": "Ali Rezaei",
            "to": ["me@corp.invalid"],
            "subject": "Test report",
            "body_text": (
                "Ali will provide the test report by Wednesday.\n"
                "Please provide an answer before Wednesday.\n"
                "I will investigate and get back to you."
            ),
        }
        inbound_fa = {
            "message_id": "email-fa-1",
            "sender": "ali@corp.invalid",
            "sender_name": "علی رضایی",
            "to": ["me@corp.invalid"],
            "subject": "گزارش تست",
            "body_text": (
                "گزارش تست را تا چهارشنبه ارسال می‌کنم.\n"
                "علی گزارش تست را تا فردا می‌دهد."
            ),
        }

        en_out_hits = detector.detect_from_email(outbound_en, user_email="me@corp.invalid")
        self.assertGreaterEqual(len(en_out_hits), 2)
        self.assertTrue(all(isinstance(c, DetectedCommitment) for c in en_out_hits))
        self.assertTrue(all(c.direction == "by_me" for c in en_out_hits))
        self.assertTrue(any(c.deadline_utc for c in en_out_hits))

        en_in_hits = detector.detect_from_email(inbound_en, user_email="me@corp.invalid")
        self.assertGreaterEqual(len(en_in_hits), 3)
        directions = {c.direction for c in en_in_hits}
        self.assertIn("to_me", directions)
        self.assertIn("by_me", directions)
        self.assertTrue(any("Ali" in c.responsible_person for c in en_in_hits))
        self.assertTrue(any("investigate" in c.deliverable.lower() for c in en_in_hits))

        fa_hits = detector.detect_from_email(inbound_fa, user_email="me@corp.invalid")
        self.assertGreaterEqual(len(fa_hits), 2)
        self.assertTrue(all(c.direction == "to_me" for c in fa_hits))
        # ZWNJ preserved in Persian text
        self.assertTrue(any("\u200c" in c.evidence_snippet for c in fa_hits))
        self.assertTrue(any(c.deadline_utc for c in fa_hits))

        recorded = detector.record_commitments(outbound_en, user_email="me@corp.invalid")
        self.assertGreaterEqual(len(recorded), 2)
        first = recorded[0]
        self.assertEqual(first.category, "commitment")
        self.assertEqual(first.metadata["status"], "open")
        self.assertIsNone(first.metadata["evidence_of_completion"])

        # Refuse completion with empty/whitespace evidence
        for bad_evidence in ("", "   \n\t  "):
            with self.assertRaises(JarvisError) as ctx:
                detector.mark_completed(first.id, bad_evidence)
            self.assertEqual(ctx.exception.code, "EVIDENCE_REQUIRED")

        still_open = self.memory_store.get_memory(first.id)
        self.assertIsNotNone(still_open)
        assert still_open is not None
        self.assertEqual(still_open.metadata["status"], "open")
        self.assertIsNone(still_open.metadata["evidence_of_completion"])

        # Succeed with concrete supporting evidence
        completed = detector.mark_completed(
            first.id, "Sent report attachment via email-out-2 at 2026-12-23T09:00:00Z"
        )
        self.assertEqual(completed.metadata["status"], "completed")
        self.assertIn("email-out-2", completed.metadata["evidence_of_completion"])

    def test_forgotten_followups_and_auto_cancel_on_reply(self) -> None:
        monitor = FollowUpMonitor(self.db, self.calendar, self.objective_store, self.clock)
        # Sent Sunday 2026-12-13T04:30:00Z (08:00 Tehran) -> by Tue 2026-12-22T08:00:00Z (11:30 Tehran)
        # working days: Sun(9), Mon(9), Tue(9), Wed(9), [Thu/Fri off], Sat(9), Sun(9), Mon(9), Tue(3.5) = 66.5h > 48h
        sent_at = "2026-12-13T04:30:00+00:00"
        obj = monitor.track_conversation(
            conversation_id="conv-tls-renewal",
            subject="Staging TLS certificate renewal approval for DEV-1005",
            sent_at_utc=sent_at,
            expected_responder="devops.desk@example.invalid",
            threshold_business_hours=48.0,
            source_ref="en_msg_005",
            importance="high",
        )
        self.assertEqual(obj.state, "waiting_for_event")
        self.assertEqual(obj.monitoring_spec["type"], "unanswered_email")

        conversations = [
            {
                "conversation_id": "conv-tls-renewal",
                "subject": "Staging TLS certificate renewal approval for DEV-1005",
                "expected_responder": "devops.desk@example.invalid",
                "importance": "high",
                "messages": [
                    {
                        "message_id": "m1",
                        "sender": "me@corp.invalid",
                        "to": ["devops.desk@example.invalid"],
                        "subject": "Staging TLS certificate renewal approval for DEV-1005",
                        "body_text": "Please approve renewal for DEV-1005.",
                        "sent_at_utc": sent_at,
                        "tags": ["blocker"],
                    }
                ],
            },
            {
                "conversation_id": "conv-already-replied",
                "subject": "Question about Sprint 2026-S14",
                "messages": [
                    {
                        "message_id": "m2",
                        "sender": "me@corp.invalid",
                        "to": ["ali@corp.invalid"],
                        "subject": "Question about Sprint 2026-S14",
                        "body_text": "Any updates?",
                        "sent_at_utc": sent_at,
                    },
                    {
                        "message_id": "m3",
                        "sender": "ali@corp.invalid",
                        "to": ["me@corp.invalid"],
                        "subject": "Re: Question about Sprint 2026-S14",
                        "body_text": "All good.",
                        "received_at_utc": "2026-12-14T06:00:00+00:00",
                    },
                ],
            },
            {
                "conversation_id": "conv-too-recent",
                "subject": "Recent ping",
                "messages": [
                    {
                        "message_id": "m4",
                        "sender": "me@corp.invalid",
                        "to": ["mina@corp.invalid"],
                        "subject": "Recent ping",
                        "body_text": "Checking in.",
                        "sent_at_utc": "2026-12-22T06:00:00+00:00",
                    }
                ],
            },
        ]

        candidates = monitor.scan_forgotten_followups(
            conversations, threshold_business_hours=48.0, user_email="me@corp.invalid"
        )
        self.assertEqual(len(candidates), 1)
        cand = candidates[0]
        self.assertIsInstance(cand, FollowUpCandidate)
        self.assertEqual(cand.conversation_id, "conv-tls-renewal")
        self.assertEqual(cand.expected_responder, "devops.desk@example.invalid")
        self.assertGreater(cand.elapsed_business_hours, 48.0)
        self.assertEqual(cand.importance, "high")
        self.assertIn("DEV-1005", cand.related_jira_keys)

        # Reply arrives -> auto-completes/cancels monitoring objective cleanly
        updated = monitor.record_reply_arrival(
            conversation_id="conv-tls-renewal",
            reply_from="devops.desk@example.invalid",
            reply_subject="Re: Staging TLS certificate renewal approval for DEV-1005",
        )
        self.assertEqual(len(updated), 1)
        self.assertIn(updated[0].state, {"completed", "cancelled"})
        persisted = self.objective_store.get_objective(obj.id)
        self.assertIsNotNone(persisted)
        assert persisted is not None
        self.assertEqual(persisted.state, updated[0].state)
        self.assertIn("devops.desk@example.invalid", persisted.last_evaluation_outcome)

        # Idempotent re-arrival produces no further transitions
        self.assertEqual(
            monitor.record_reply_arrival("conv-tls-renewal", "devops.desk@example.invalid"),
            [],
        )

    def test_contradiction_detection_cites_both_sources(self) -> None:
        decision = self.memory_store.add_decision(
            decision_text="Freeze Framework API changes for Sprint 14",
            decision_date="2026-12-15",
            participants=["Omid Farhadi", "Ali Rezaei"],
            reasoning="Stability before payments rollout",
            related_projects=["Framework"],
            supporting_refs=["email-dec-1"],
            entities=[("team", "Framework", None)],
        )
        detector = ContradictionDetector(self.memory_store, self.retriever, self.clock)

        findings = detector.check_against_decisions(
            statement="Re-enable and modify Framework API changes now",
            source_ref="email-new-2",
            entity_keys=["Framework"],
        )
        self.assertGreaterEqual(len(findings), 1)
        finding = findings[0]
        self.assertEqual(finding.conflicting_decision_id, decision.id)
        self.assertEqual(finding.conflicting_source_ref, "email-dec-1")
        self.assertEqual(finding.new_source_ref, "email-new-2")
        self.assertIn("email-dec-1", finding.explanation)
        self.assertIn("email-new-2", finding.explanation)
        self.assertGreater(finding.confidence, 0.5)

        # Non-contradictory statement with same polarity should not trigger
        aligned = detector.check_against_decisions(
            statement="Keep Framework API changes frozen for Sprint 14",
            source_ref="email-aligned-3",
            entity_keys=["Framework"],
        )
        self.assertEqual(aligned, [])

        # Persian contradiction check
        fa_dec = self.memory_store.add_decision(
            decision_text="تأیید طرح کشینگ ردیس برای سرویس توکن",
            decision_date="2026-12-16",
            participants=["امید فرهادی"],
            supporting_refs=["email-fa-dec-1"],
        )
        fa_findings = detector.check_against_decisions(
            statement="لغو و تغییر طرح کشینگ ردیس برای سرویس توکن",
            source_ref="email-fa-new-2",
        )
        self.assertTrue(any(f.conflicting_decision_id == fa_dec.id for f in fa_findings))
        matched_fa = next(f for f in fa_findings if f.conflicting_decision_id == fa_dec.id)
        self.assertIn("email-fa-dec-1", matched_fa.explanation)
        self.assertIn("email-fa-new-2", matched_fa.explanation)

    def test_meeting_prep_generation_and_degraded_adapters(self) -> None:
        self.memory_store.add_commitment(
            responsible_person="Ali Rezaei",
            deliverable="Send integration test report for DEV-1004",
            deadline_utc="2026-12-23T11:30:00+00:00",
            source_ref="en_msg_003",
            direction="to_me",
            status="open",
            entities=[("jira_issue", "DEV-1004", "DEV-1004")],
        )
        self.memory_store.add_decision(
            decision_text="Use Redis cluster for DEV-1004 session caching",
            decision_date="2026-12-15",
            participants=["Omid Farhadi", "Mina Rahimi"],
            supporting_refs=["email-dec-redis"],
            entities=[("jira_issue", "DEV-1004", "DEV-1004")],
        )

        # Mark one issue stale to verify stale_warnings
        self.sim_bundle.jira.set_issue_fresh("DEV-1004", False)

        meeting = {
            "id": "mtg_framework_planning",
            "subject": "Framework Planning Meeting",
            "start_utc": "2026-12-23T06:30:00+00:00",
            "attendees": ["mina.rahimi@example.invalid", "ali.rezaei@example.invalid"],
            "related_jira_keys": ["FWK-1024", "DEV-1004", "DEV-1006"],
        }

        gen = MeetingPrepGenerator(
            self.memory_store, self.retriever, self.registry, self.clock
        )
        brief = gen.prepare_for_meeting(meeting)
        self.assertIsInstance(brief, MeetingPrepBrief)
        self.assertEqual(brief.meeting_id, "mtg_framework_planning")
        self.assertTrue(brief.relevant_emails)
        self.assertTrue(brief.outstanding_commitments)
        self.assertTrue(brief.prior_decisions)
        self.assertTrue(brief.related_jira_issues)
        self.assertTrue(brief.blockers)
        self.assertTrue(brief.capacity_concerns)
        self.assertTrue(brief.discussion_points)
        self.assertTrue(brief.decision_questions)
        self.assertTrue(any("DEV-1004" in w for w in brief.stale_warnings))
        self.assertIn("Framework Planning Meeting", brief.markdown_summary)
        self.assertIn("DEV-1004", brief.markdown_summary)

        # Degraded mode: Jira and SQL disconnected
        degraded_reg = _DegradedRegistry(
            outlook=self.sim_bundle.outlook,
            jira=_DisconnectedJira(self.clock),
            sqlserver=_DisconnectedSql(self.clock),
            pi_planner=self.sim_bundle.pi_planner,
        )
        degraded_gen = MeetingPrepGenerator(
            self.memory_store, self.retriever, degraded_reg, self.clock
        )
        degraded_brief = degraded_gen.prepare_for_meeting(meeting)
        self.assertEqual(degraded_brief.related_jira_issues, [])
        self.assertEqual(degraded_brief.capacity_concerns, [])
        self.assertTrue(degraded_brief.relevant_emails)
        self.assertTrue(degraded_brief.outstanding_commitments)
        self.assertTrue(degraded_brief.prior_decisions)
        self.assertTrue(any("jira" in w.lower() for w in degraded_brief.stale_warnings))
        self.assertTrue(any("sql" in w.lower() for w in degraded_brief.stale_warnings))

        # Never invents meetings when meeting dict is empty
        with self.assertRaises(JarvisError):
            gen.prepare_for_meeting({})

    def test_proactive_risk_analysis_evidence_and_provenance(self) -> None:
        overdue = self.memory_store.add_commitment(
            responsible_person="Ali Rezaei",
            deliverable="Deliver security sign-off checklist",
            deadline_utc=(self.clock.now_utc() - timedelta(days=2)).isoformat(),
            source_ref="email-overdue-1",
            direction="to_me",
            status="open",
        )
        analyzer = RiskAnalyzer(self.registry, self.memory_store, self.clock)
        findings = analyzer.analyze_delivery_risks(
            sprint_name="2026-S14", capacity_threshold_pct=100.0
        )
        self.assertTrue(all(isinstance(f, RiskFinding) for f in findings))
        categories = {f.category for f in findings}
        self.assertIn("blocker", categories)
        self.assertIn("dependency", categories)
        self.assertIn("commitment_overdue", categories)
        self.assertIn("capacity", categories)

        for finding in findings:
            self.assertEqual(finding.provenance, "ai_interpretation")
            self.assertTrue(finding.evidence_refs)
            self.assertTrue(all(bool(ref.strip()) for ref in finding.evidence_refs))

        self.assertTrue(
            any(f"memory:{overdue.id}" in f.evidence_refs for f in findings)
        )
        self.assertTrue(
            any("jira:DEV-1006" in f.evidence_refs for f in findings)
        )
        self.assertTrue(
            any("Framework" in f.title or "Framework" in f.explanation for f in findings if f.category == "capacity")
        )

    def test_daily_and_weekly_briefings_delivered_locally_idempotent(self) -> None:
        # Move clock to morning of 2026-12-23 so sample meetings on 2026-12-23 appear as today's meetings
        self.clock.set_time(datetime(2026, 12, 23, 4, 30, 0, tzinfo=timezone.utc))
        self.memory_store.add_commitment(
            responsible_person="Ali Rezaei",
            deliverable="Send integration test report",
            deadline_utc="2026-12-23T11:30:00+00:00",
            source_ref="en_msg_003",
            direction="to_me",
            status="open",
        )
        done_obj = self.objective_store.create_objective(
            title="Finalize sprint review agenda",
            original_instruction="Draft agenda",
        )
        self.objective_store.transition(done_obj.id, "active", "Start")
        self.objective_store.transition(done_obj.id, "completed", "Done")

        followup_monitor = FollowUpMonitor(
            self.db, self.calendar, self.objective_store, self.clock
        )
        risk_analyzer = RiskAnalyzer(self.registry, self.memory_store, self.clock)
        briefings = BriefingGenerator(
            self.db,
            self.calendar,
            self.memory_store,
            self.objective_store,
            self.registry,
            self.inbox,
            risk_analyzer,
            followup_monitor,
            self.clock,
        )

        daily_1 = briefings.generate_daily_briefing(deliver_to_inbox=True, language="en")
        daily_2 = briefings.generate_daily_briefing(deliver_to_inbox=True, language="en")
        self.assertEqual(daily_1["id"], daily_2["id"])
        self.assertEqual(daily_1["period_key"], "daily:2026-12-23")
        self.assertEqual(daily_1["assistant_message_id"], daily_2["assistant_message_id"])
        self.assertTrue(daily_1["summary"]["meetings"])
        self.assertTrue(daily_1["summary"]["outstanding_commitments"])
        self.assertTrue(daily_1["summary"]["jira_blockers"])
        self.assertTrue(daily_1["summary"]["recommended_priorities"])

        weekly_1 = briefings.generate_weekly_briefing(deliver_to_inbox=True, language="en")
        weekly_2 = briefings.generate_weekly_briefing(deliver_to_inbox=True, language="en")
        self.assertEqual(weekly_1["id"], weekly_2["id"])
        self.assertEqual(weekly_1["period_key"], "weekly:2026-W52")
        self.assertEqual(weekly_1["assistant_message_id"], weekly_2["assistant_message_id"])
        self.assertTrue(weekly_1["summary"]["completed_objectives"])
        self.assertTrue(weekly_1["summary"]["unresolved_issues"])
        self.assertTrue(weekly_1["summary"]["delivery_risks"])
        self.assertTrue(weekly_1["summary"]["next_week_meetings"])

        with self.db.transaction() as conn:
            count = conn.execute("SELECT COUNT(*) AS c FROM briefings").fetchone()["c"]
        self.assertEqual(count, 2)
        msgs = self.inbox.list_messages(conversation_id="conv_briefings")
        self.assertEqual(len(msgs), 2)

    def test_personal_knowledge_qa_with_citations(self) -> None:
        dec = self.memory_store.add_decision(
            decision_text="Postpone DEV-1005 cache tuning to stabilize payments rollout",
            decision_date="2026-12-18",
            participants=["Mina Rahimi", "Omid Farhadi"],
            reasoning="Capacity exceeded 118% in Sprint 2026-S14",
            supporting_refs=["email-dec-postpone-339"],
            entities=[("jira_issue", "DEV-1005", "DEV-1005")],
        )
        comm = self.memory_store.add_commitment(
            responsible_person="Ali Rezaei",
            deliverable="Deliver Framework regression report",
            deadline_utc="2026-12-23T15:00:00+00:00",
            source_ref="email-comm-fwk-1",
            direction="to_me",
            status="open",
            entities=[("team", "Framework", None)],
        )
        fa_dec = self.memory_store.add_decision(
            decision_text="تصمیم گرفته شد گزارش تست DEV-1004 تا چهارشنبه تحویل داده شود",
            decision_date="2026-12-20",
            participants=["علی رضایی"],
            supporting_refs=["email-fa-dec-338"],
            entities=[("jira_issue", "DEV-1004", "DEV-1004")],
        )

        qa = PersonalKnowledgeQA(self.memory_store, self.retriever, self.clock)

        ans_dec = qa.answer("Why was this story DEV-1005 postponed?")
        self.assertIsInstance(ans_dec, KnowledgeAnswer)
        self.assertEqual(ans_dec.language, "en")
        self.assertTrue(any(c["source_ref"] == "email-dec-postpone-339" for c in ans_dec.citations))
        self.assertTrue(any(c["memory_id"] == dec.id for c in ans_dec.citations))
        self.assertIn("email-dec-postpone-339", ans_dec.answer_text)

        ans_comm = qa.answer("Show me all unresolved commitments related to Framework")
        self.assertTrue(any(c["source_ref"] == "email-comm-fwk-1" for c in ans_comm.citations))
        self.assertTrue(any(c["memory_id"] == comm.id for c in ans_comm.citations))

        ans_fa = qa.answer("درباره DEV-1004 چه تصمیمی گرفته شد؟")
        self.assertEqual(ans_fa.language, "fa")
        self.assertTrue(any(c["source_ref"] == "email-fa-dec-338" for c in ans_fa.citations))
        self.assertTrue(any(c["memory_id"] == fa_dec.id for c in ans_fa.citations))
        self.assertIn("email-fa-dec-338", ans_fa.answer_text)

    def test_preference_learner_inspect_edit_and_blocks_permission_escalation(self) -> None:
        learner = PreferenceLearner(self.db, self.clock)
        self.assertIn("writing_style", ALLOWED_PREFERENCE_KEYS)
        self.assertIn("frequent_teams", ALLOWED_PREFERENCE_KEYS)
        self.assertIn("autonomy_level", FORBIDDEN_PERMISSION_KEYS)
        self.assertIn("permissions", FORBIDDEN_PERMISSION_KEYS)
        self.assertIn("verify_tls", FORBIDDEN_PERMISSION_KEYS)

        rec = learner.record_preference("writing_style", {"tone": "concise"}, source="inferred")
        self.assertEqual(rec["key"], "writing_style")
        self.assertEqual(rec["value"], {"tone": "concise"})
        self.assertEqual(rec["source"], "inferred")
        self.assertTrue(rec["editable"])

        learner.record_preference("frequent_teams", ["Framework", "Platform"])
        fetched = learner.get_preference("writing_style")
        self.assertIsNotNone(fetched)
        assert fetched is not None
        self.assertEqual(fetched["value"], {"tone": "concise"})

        all_prefs = learner.list_preferences()
        self.assertEqual([p["key"] for p in all_prefs], ["frequent_teams", "writing_style"])

        updated = learner.update_preference(
            "writing_style", {"tone": "concise", "bullet_points": True}, source="user_confirmed"
        )
        self.assertEqual(updated["source"], "user_confirmed")
        self.assertTrue(updated["value"]["bullet_points"])

        self.assertTrue(learner.delete_preference("frequent_teams"))
        self.assertFalse(learner.delete_preference("frequent_teams"))
        self.assertIsNone(learner.get_preference("frequent_teams"))

        for forbidden_key in ("autonomy_level", "permissions", "verify_tls", "allow_itemsend_interception"):
            with self.assertRaises(JarvisError) as ctx:
                learner.record_preference(forbidden_key, 3, source="inferred")
            self.assertEqual(ctx.exception.code, POLICY_DENIED)

            with self.assertRaises(JarvisError) as ctx2:
                learner.update_preference(forbidden_key, True, source="user_confirmed")
            self.assertEqual(ctx2.exception.code, POLICY_DENIED)

        # Unlisted unknown key also denied
        with self.assertRaises(JarvisError) as ctx3:
            learner.record_preference("bypass_approvals", True, source="inferred")
        self.assertEqual(ctx3.exception.code, POLICY_DENIED)

    def test_risk_analyzer_quotes_and_escapes_sprint_jql(self) -> None:
        seen_jqls: list[str] = []

        class _CapturingJira:
            def status(self):
                from adapters.contracts import AdapterStatus

                return AdapterStatus(
                    name="jira",
                    state="simulated",
                    message="ok",
                    checked_at_utc=self.clock_iso,
                )

            def __init__(self, clock_iso: str) -> None:
                self.clock_iso = clock_iso

            def get_sprint_info(self):
                return {"name": 'Sprint "2026" S14', "sprints": []}

            def search_jql(self, jql: str, max_results: int = 100):
                seen_jqls.append(jql)
                return []

        fake_reg = type(
            "R",
            (),
            {
                "jira": _CapturingJira(self.clock.iso_utc()),
                "sqlserver": self.sim_bundle.sqlserver,
            },
        )()
        analyzer = RiskAnalyzer(fake_reg, self.memory_store, self.clock)
        analyzer.analyze_delivery_risks(sprint_name='Sprint "2026" S14')
        self.assertEqual(seen_jqls, ['sprint = "Sprint \\"2026\\" S14"'])


if __name__ == "__main__":
    unittest.main()
