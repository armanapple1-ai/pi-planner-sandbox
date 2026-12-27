from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import threading
import time
import unittest
from zoneinfo import ZoneInfo

from jarvis.core.calendar_utils import BusinessCalendar
from jarvis.core.clock import SimulatedClock
from jarvis.core.errors import JarvisError, REVISION_CONFLICT
from jarvis.scheduling import (
    ConditionEvaluation,
    ConditionEvaluator,
    NaturalLanguageScheduler,
    OBJECTIVE_STATES,
    ObjectiveStore,
    PersistentScheduler,
    ScheduleParseResult,
    SchedulerEvent,
    TERMINAL_STATES,
    VALID_TRANSITIONS,
)
from jarvis.storage.database import JarvisDatabase
from jarvis.storage.ledger import ActionLedger

TEHRAN_TZ = ZoneInfo("Asia/Tehran")


def _tehran_utc(
    year: int, month: int, day: int, hour: int = 0, minute: int = 0
) -> datetime:
    return datetime(year, month, day, hour, minute, tzinfo=TEHRAN_TZ).astimezone(
        timezone.utc
    )


class TestScheduling(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmpdir.name) / "jarvis_test.db"
        # Monday 2026-12-21 10:00 Asia/Tehran
        self.initial_utc = _tehran_utc(2026, 12, 21, 10, 0)
        self.clock = SimulatedClock(self.initial_utc, tz_name="Asia/Tehran")
        self.calendar = BusinessCalendar(
            tz_name="Asia/Tehran",
            working_days=(5, 6, 0, 1, 2),  # Sat-Wed; Thu/Fri weekend
            work_start_hour=8,
            work_end_hour=17,
            holidays=frozenset({"2026-12-23"}),  # Wednesday custom holiday
        )
        self.db = JarvisDatabase(self.db_path, clock=self.clock)
        self.ledger = ActionLedger(self.db, self.clock)
        self.objectives = ObjectiveStore(self.db, self.ledger, self.clock)
        self.events: list[SchedulerEvent] = []
        self.scheduler = PersistentScheduler(
            db=self.db,
            ledger=self.ledger,
            objective_store=self.objectives,
            clock=self.clock,
            notification_sink=self.events.append,
            poll_interval_seconds=0.05,
        )
        self.parser = NaturalLanguageScheduler(calendar=self.calendar, clock=self.clock)
        self.evaluator = ConditionEvaluator()

    def tearDown(self) -> None:
        self.scheduler.stop_background(timeout=2.0)
        self.db.close()
        self._tmpdir.cleanup()

    def test_english_nl_scheduling_tehran_and_working_days(self) -> None:
        # "tomorrow at 10" -> Tuesday 2026-12-22 10:00 Asia/Tehran in UTC
        res = self.parser.parse("tomorrow at 10")
        self.assertIsInstance(res, ScheduleParseResult)
        self.assertEqual(res.kind, "time")
        self.assertEqual(res.language, "en")
        self.assertFalse(res.ambiguous)
        self.assertEqual(res.trigger_at_utc, _tehran_utc(2026, 12, 22, 10, 0))

        # Additional time formats: 9:30 am, 2 pm, 14:30
        self.assertEqual(
            self.parser.parse("tomorrow at 9:30 am").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 9, 30),
        )
        self.assertEqual(
            self.parser.parse("tomorrow at 2 pm").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 14, 0),
        )
        self.assertEqual(
            self.parser.parse("tomorrow at 14:30").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 14, 30),
        )
        self.assertEqual(
            self.parser.parse("tomorrow at 9").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 9, 0),
        )

        # "in three working days":
        # Mon Dec 21 -> +1 Tue Dec 22 -> Wed Dec 23 holiday -> Thu Dec 24 wknd
        # -> Fri Dec 25 wknd -> +2 Sat Dec 26 -> +3 Sun Dec 27 10:00 Tehran
        wd_res = self.parser.parse("in three working days")
        self.assertEqual(wd_res.kind, "time")
        self.assertEqual(wd_res.trigger_at_utc, _tehran_utc(2026, 12, 27, 10, 0))
        self.assertEqual(
            self.parser.parse("in 3 working days").trigger_at_utc,
            _tehran_utc(2026, 12, 27, 10, 0),
        )
        self.assertEqual(
            self.parser.parse("in 2 business days").trigger_at_utc,
            _tehran_utc(2026, 12, 26, 10, 0),
        )

        # "next Monday afternoon" -> Mon 2026-12-28 14:00 Tehran with disclosed default
        mon_res = self.parser.parse("next Monday afternoon")
        self.assertEqual(mon_res.kind, "time")
        self.assertEqual(mon_res.trigger_at_utc, _tehran_utc(2026, 12, 28, 14, 0))
        self.assertIsNotNone(mon_res.disclosed_default)

        # "postpone this until next Monday" preserving base_due_utc local time
        base_due = _tehran_utc(2026, 12, 22, 11, 45)
        postpone_res = self.parser.parse(
            "postpone this until next Monday", base_due_utc=base_due
        )
        self.assertEqual(postpone_res.trigger_at_utc, _tehran_utc(2026, 12, 28, 11, 45))

        # Plain "next Monday" with no base_due_utc discloses default work_start_hour
        plain_mon = self.parser.parse("next Monday")
        self.assertEqual(plain_mon.trigger_at_utc, _tehran_utc(2026, 12, 28, 8, 0))
        self.assertIsNotNone(plain_mon.disclosed_default)

        # "until next Tuesday"
        self.assertEqual(
            self.parser.parse("until next Tuesday").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 8, 0),
        )

        # "one day earlier" / "two days later"
        shift_res = self.parser.parse("one day earlier", base_due_utc=base_due)
        self.assertEqual(shift_res.kind, "relative_shift")
        self.assertEqual(shift_res.shift_days, -1)
        self.assertEqual(shift_res.trigger_at_utc, _tehran_utc(2026, 12, 21, 11, 45))

        later_res = self.parser.parse("two days later", base_due_utc=base_due)
        self.assertEqual(later_res.kind, "relative_shift")
        self.assertEqual(later_res.shift_days, 2)
        self.assertEqual(later_res.trigger_at_utc, _tehran_utc(2026, 12, 24, 11, 45))

        # "30 minutes before the sprint review"
        meetings = [
            {
                "id": "mtg-review-1",
                "title": "Sprint Review",
                "start_utc": _tehran_utc(2026, 12, 22, 15, 0),
                "cancelled": False,
            },
            {
                "id": "mtg-fw-1",
                "title": "Framework Planning Meeting",
                "start_utc": _tehran_utc(2026, 12, 26, 11, 0).isoformat(),
                "cancelled": False,
            },
            {
                "id": "mtg-daily-1",
                "title": "Daily Meeting",
                "start_utc": _tehran_utc(2026, 12, 22, 9, 30),
                "cancelled": False,
            },
        ]
        mtg_res = self.parser.parse(
            "30 minutes before the sprint review", reference_meetings=meetings
        )
        self.assertEqual(mtg_res.kind, "meeting_relative")
        self.assertEqual(mtg_res.matched_meeting_id, "mtg-review-1")
        self.assertEqual(mtg_res.meeting_offset_minutes, -30)
        self.assertEqual(mtg_res.trigger_at_utc, _tehran_utc(2026, 12, 22, 14, 30))
        self.assertFalse(mtg_res.ambiguous)

        fw_res = self.parser.parse(
            "before the next Framework planning meeting", reference_meetings=meetings
        )
        self.assertEqual(fw_res.kind, "meeting_relative")
        self.assertEqual(fw_res.matched_meeting_id, "mtg-fw-1")
        self.assertLess(fw_res.meeting_offset_minutes, 0)
        self.assertIsNotNone(fw_res.disclosed_default)

        during_res = self.parser.parse(
            "during the next daily meeting", reference_meetings=meetings
        )
        self.assertEqual(during_res.matched_meeting_id, "mtg-daily-1")
        self.assertEqual(during_res.meeting_offset_minutes, 0)
        self.assertEqual(during_res.trigger_at_utc, _tehran_utc(2026, 12, 22, 9, 30))

        # Recurring rules
        rec_daily = self.parser.parse("every morning at 8:30")
        self.assertEqual(rec_daily.kind, "recurring")
        self.assertEqual(rec_daily.recurrence["freq"], "daily")
        self.assertEqual(rec_daily.recurrence["hour"], 8)
        self.assertEqual(rec_daily.recurrence["minute"], 30)
        self.assertEqual(rec_daily.trigger_at_utc, _tehran_utc(2026, 12, 22, 8, 30))

        rec_weekly = self.parser.parse("every Monday at 9")
        self.assertEqual(rec_weekly.kind, "recurring")
        self.assertEqual(rec_weekly.recurrence["freq"], "weekly")
        self.assertEqual(rec_weekly.recurrence["weekday"], 0)
        self.assertEqual(rec_weekly.recurrence["hour"], 9)
        self.assertEqual(rec_weekly.trigger_at_utc, _tehran_utc(2026, 12, 28, 9, 0))

        # Other condition expressions
        c_issue = self.parser.parse("when DEV-123 is closed")
        self.assertEqual(c_issue.kind, "condition")
        self.assertEqual(c_issue.condition_spec["type"], "jira_status")
        self.assertEqual(c_issue.condition_spec["issue_key"], "DEV-123")

        c_this = self.parser.parse("when this Jira issue is closed")
        self.assertEqual(c_this.kind, "condition")
        self.assertEqual(c_this.condition_spec["type"], "jira_status")

        c_preds = self.parser.parse("when all predecessors are completed")
        self.assertEqual(c_preds.kind, "condition")
        self.assertEqual(c_preds.condition_spec["type"], "all_predecessors_closed")

        c_unans = self.parser.parse("follow up if nobody replies within 48 hours")
        self.assertEqual(c_unans.kind, "condition")
        self.assertEqual(c_unans.condition_spec, {"type": "unanswered_elapsed", "hours": 48})

        c_cap = self.parser.parse("notify me if capacity exceeds 100%")
        self.assertEqual(c_cap.kind, "condition")
        self.assertEqual(
            c_cap.condition_spec, {"type": "capacity_exceeds", "threshold_pct": 100.0}
        )

        c_reply = self.parser.parse("remind me when Ali responds")
        self.assertEqual(c_reply.kind, "condition")
        self.assertEqual(
            c_reply.condition_spec, {"type": "reply_received", "from_person": "Ali"}
        )

        c_sprint = self.parser.parse("keep monitoring this until the end of the sprint")
        self.assertEqual(c_sprint.kind, "condition")
        self.assertEqual(c_sprint.condition_spec["type"], "sprint_monitor")

        # Ambiguous
        amb = self.parser.parse("remind me about this later")
        self.assertEqual(amb.kind, "ambiguous")
        self.assertTrue(amb.ambiguous)
        self.assertIsNone(amb.trigger_at_utc)
        self.assertTrue(amb.clarification_question)
        self.assertTrue(amb.disclosed_default)

    def test_persian_nl_scheduling_and_jalali_dates(self) -> None:
        # "فردا ساعت ۱۰" and ASCII variant and minutes
        res1 = self.parser.parse("فردا ساعت ۱۰")
        self.assertEqual(res1.kind, "time")
        self.assertEqual(res1.language, "fa")
        self.assertFalse(res1.ambiguous)
        self.assertEqual(res1.trigger_at_utc, _tehran_utc(2026, 12, 22, 10, 0))

        self.assertEqual(
            self.parser.parse("فردا ساعت 10").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 10, 0),
        )
        self.assertEqual(
            self.parser.parse("فردا ساعت ۰۹:۳۰").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 9, 30),
        )
        self.assertEqual(
            self.parser.parse("فردا ساعت 9:30").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 9, 30),
        )
        # Arabic-Indic digits
        self.assertEqual(
            self.parser.parse("فردا ساعت ١٠").trigger_at_utc,
            _tehran_utc(2026, 12, 22, 10, 0),
        )

        # "سه روز کاری دیگر" / "۳ روز کاری دیگر" / "در 3 روز کاری"
        for text in ("سه روز کاری دیگر", "۳ روز کاری دیگر", "در 3 روز کاری"):
            res = self.parser.parse(text)
            self.assertEqual(res.kind, "time")
            self.assertEqual(res.language, "fa")
            self.assertEqual(res.trigger_at_utc, _tehran_utc(2026, 12, 27, 10, 0))

        # Persian weekdays with and without ZWNJ
        base_due = _tehran_utc(2026, 12, 22, 11, 30)
        for text in (
            "به تعویق بینداز تا دوشنبه بعد",
            "تا دوشنبه هفته بعد",
            "دوشنبه هفته بعد",
            "دوشنبه بعد",
        ):
            res = self.parser.parse(text, base_due_utc=base_due)
            self.assertEqual(res.kind, "time")
            self.assertEqual(res.language, "fa")
            self.assertEqual(res.trigger_at_utc, _tehran_utc(2026, 12, 28, 11, 30))

        # ZWNJ-tolerant Tuesday (سه‌شنبه vs سه شنبه)
        tue_zwnj = self.parser.parse("سه‌شنبه بعد")
        tue_space = self.parser.parse("سه شنبه بعد")
        self.assertEqual(tue_zwnj.trigger_at_utc, _tehran_utc(2026, 12, 22, 8, 0))
        self.assertEqual(tue_space.trigger_at_utc, _tehran_utc(2026, 12, 22, 8, 0))

        # "یک روز زودتر" / "۱ روز زودتر"
        for text in ("یک روز زودتر", "۱ روز زودتر"):
            res = self.parser.parse(text, base_due_utc=base_due)
            self.assertEqual(res.kind, "relative_shift")
            self.assertEqual(res.shift_days, -1)
            self.assertEqual(res.language, "fa")
            self.assertEqual(res.trigger_at_utc, _tehran_utc(2026, 12, 21, 11, 30))

        # Explicit Jalali date "۱۴۰۵/۱۰/۰۵ ساعت ۰۹:۳۰" and "1405/10/05"
        expected_date = self.calendar.jalali_to_gregorian(1405, 10, 5)
        j_res = self.parser.parse("۱۴۰۵/۱۰/۰۵ ساعت ۰۹:۳۰")
        self.assertEqual(j_res.kind, "time")
        self.assertEqual(j_res.language, "fa")
        self.assertEqual(
            j_res.trigger_at_utc,
            _tehran_utc(expected_date.year, expected_date.month, expected_date.day, 9, 30),
        )
        j_date_only = self.parser.parse("1405/10/05")
        self.assertEqual(
            j_date_only.trigger_at_utc,
            _tehran_utc(expected_date.year, expected_date.month, expected_date.day, 8, 0),
        )
        self.assertIsNotNone(j_date_only.disclosed_default)

        # Persian meeting-relative
        fa_meetings = [
            {
                "id": "mtg-fa-1",
                "title": "جلسه برنامه‌ریزی اسپرینت",
                "start_utc": _tehran_utc(2026, 12, 22, 13, 0),
                "cancelled": False,
            }
        ]
        fa_mtg = self.parser.parse(
            "۳۰ دقیقه قبل از جلسه برنامه‌ریزی اسپرینت",
            reference_meetings=fa_meetings,
        )
        self.assertEqual(fa_mtg.kind, "meeting_relative")
        self.assertEqual(fa_mtg.language, "fa")
        self.assertEqual(fa_mtg.meeting_offset_minutes, -30)
        self.assertEqual(fa_mtg.matched_meeting_id, "mtg-fa-1")
        self.assertEqual(fa_mtg.trigger_at_utc, _tehran_utc(2026, 12, 22, 12, 30))

        # Ambiguous Persian
        for text in ("بعداً یادآوری کن", "بعدا یادآوری کن"):
            amb = self.parser.parse(text)
            self.assertEqual(amb.kind, "ambiguous")
            self.assertEqual(amb.language, "fa")
            self.assertTrue(amb.ambiguous)
            self.assertIsNone(amb.trigger_at_utc)
            self.assertTrue(amb.clarification_question)

    def test_combined_conditions_and_stale_jira_guard(self) -> None:
        parsed = self.parser.parse(
            "when all predecessors are closed, but only if the successor is still open"
        )
        self.assertEqual(parsed.kind, "condition")
        spec = parsed.condition_spec
        self.assertEqual(spec["type"], "and")
        self.assertEqual(len(spec["conditions"]), 2)
        self.assertEqual(spec["conditions"][0]["type"], "all_predecessors_closed")
        self.assertEqual(spec["conditions"][1]["type"], "not")
        self.assertEqual(spec["conditions"][1]["condition"]["type"], "jira_status")

        # Case 1: All predecessors closed (fresh) AND successor open (fresh) -> MATCH
        ctx_match = {
            "predecessors": [
                {"key": "DEV-1", "status": "Done", "fresh": True},
                {"key": "DEV-2", "status": "Closed", "fresh": True},
            ],
            "jira_issues": {
                "successor": {"status": "In Progress", "fresh": True},
            },
        }
        ev = self.evaluator.evaluate(spec, ctx_match, self.clock)
        self.assertIsInstance(ev, ConditionEvaluation)
        self.assertTrue(ev.matched)
        self.assertIsNone(ev.stale_warning)

        # Case 2: All predecessors closed, BUT successor is already closed -> NO MATCH
        ctx_succ_closed = {
            "predecessors": [
                {"key": "DEV-1", "status": "Done", "fresh": True},
                {"key": "DEV-2", "status": "Resolved", "fresh": True},
            ],
            "jira_issues": {
                "successor": {"status": "Done", "fresh": True},
            },
        }
        ev_succ_closed = self.evaluator.evaluate(spec, ctx_succ_closed, self.clock)
        self.assertFalse(ev_succ_closed.matched)
        self.assertIsNone(ev_succ_closed.stale_warning)

        # Case 3: One predecessor still open -> NO MATCH
        ctx_pred_open = {
            "predecessors": [
                {"key": "DEV-1", "status": "Done", "fresh": True},
                {"key": "DEV-2", "status": "Open", "fresh": True},
            ],
            "jira_issues": {
                "successor": {"status": "Open", "fresh": True},
            },
        }
        self.assertFalse(self.evaluator.evaluate(spec, ctx_pred_open, self.clock).matched)

        # Case 4: Stale predecessor Jira data -> NO MATCH + stale_warning
        ctx_stale_pred = {
            "predecessors": [
                {"key": "DEV-1", "status": "Done", "fresh": True},
                {"key": "DEV-2", "status": "Done", "fresh": False},
            ],
            "jira_issues": {
                "successor": {"status": "Open", "fresh": True},
            },
        }
        ev_stale_pred = self.evaluator.evaluate(spec, ctx_stale_pred, self.clock)
        self.assertFalse(ev_stale_pred.matched)
        self.assertIsNotNone(ev_stale_pred.stale_warning)
        self.assertIn("DEV-2", ev_stale_pred.stale_warning)

        # Case 5: Stale successor Jira data under `not` -> MUST NOT match!
        ctx_stale_succ = {
            "predecessors": [
                {"key": "DEV-1", "status": "Done", "fresh": True},
            ],
            "jira_issues": {
                "successor": {"status": "Open", "fresh": False},
            },
        }
        ev_stale_succ = self.evaluator.evaluate(spec, ctx_stale_succ, self.clock)
        self.assertFalse(ev_stale_succ.matched)
        self.assertIsNotNone(ev_stale_succ.stale_warning)

        # Additional deterministic condition evaluators
        due_spec = {
            "type": "time_due",
            "trigger_at_utc": (self.initial_utc - timedelta(minutes=1)).isoformat(),
        }
        self.assertTrue(self.evaluator.evaluate(due_spec, {}, self.clock).matched)

        unans_spec = {"type": "unanswered_elapsed", "hours": 48}
        self.assertTrue(
            self.evaluator.evaluate(
                unans_spec, {"reply_received": False, "elapsed_hours": 49}, self.clock
            ).matched
        )
        self.assertFalse(
            self.evaluator.evaluate(
                unans_spec, {"reply_received": True, "elapsed_hours": 72}, self.clock
            ).matched
        )

        reply_spec = {"type": "reply_received", "from_person": "Ali"}
        self.assertTrue(
            self.evaluator.evaluate(
                reply_spec, {"replies": [{"sender": "Ali Rezaei"}]}, self.clock
            ).matched
        )
        self.assertFalse(
            self.evaluator.evaluate(
                reply_spec, {"replies": [{"sender": "Sara"}]}, self.clock
            ).matched
        )

        cap_spec = {"type": "capacity_exceeds", "threshold_pct": 100.0}
        self.assertTrue(
            self.evaluator.evaluate(cap_spec, {"capacity_pct": 105.0}, self.clock).matched
        )
        self.assertFalse(
            self.evaluator.evaluate(cap_spec, {"capacity_pct": 100.0}, self.clock).matched
        )

        mtg_spec = {"type": "meeting_offset", "offset_minutes": -30}
        self.assertFalse(
            self.evaluator.evaluate(
                mtg_spec,
                {
                    "meeting": {
                        "id": "m1",
                        "start_utc": self.initial_utc.isoformat(),
                        "cancelled": True,
                    }
                },
                self.clock,
            ).matched
        )

        or_spec = {
            "type": "or",
            "conditions": [
                {"type": "capacity_exceeds", "threshold_pct": 120.0},
                {"type": "jira_status", "issue_key": "DEV-9", "target_statuses": ["Done"]},
            ],
        }
        ev_or = self.evaluator.evaluate(
            or_spec,
            {"capacity_pct": 130.0, "jira_issues": {"DEV-9": {"status": "Done", "fresh": False}}},
            self.clock,
        )
        self.assertTrue(ev_or.matched)
        self.assertIsNotNone(ev_or.stale_warning)

    def test_reminder_create_reschedule_no_superseded_fire_and_cancel(self) -> None:
        tomorrow_10 = _tehran_utc(2026, 12, 22, 10, 0)
        next_monday_10 = _tehran_utc(2026, 12, 28, 10, 0)

        rem = self.scheduler.create_reminder(
            conversation_id="conv-1",
            title="Follow up on spec",
            body="Ping team on design review.",
            due_at_utc=tomorrow_10,
            source_ref="msg-1",
            operation_id="op-create-1",
            request_id="req-1",
        )
        self.assertEqual(rem.status, "scheduled")
        self.assertEqual(rem.revision, 1)

        # Idempotent replay returns exact same reminder
        rem_replay = self.scheduler.create_reminder(
            conversation_id="conv-1",
            title="Follow up on spec",
            body="Ping team on design review.",
            due_at_utc=tomorrow_10,
            source_ref="msg-1",
            operation_id="op-create-1",
            request_id="req-1",
        )
        self.assertEqual(rem_replay.id, rem.id)
        self.assertEqual(len(self.scheduler.list_reminders(conversation_id="conv-1")), 1)

        # Reschedule keeps exact same reminder_id and sets superseded_due_at_utc
        moved = self.scheduler.reschedule_reminder(
            reminder_id=rem.id,
            new_due_at_utc=next_monday_10,
            operation_id="op-resched-1",
            request_id="req-2",
            expected_revision=1,
            reason="Postponed to next Monday",
        )
        self.assertEqual(moved.id, rem.id)
        self.assertEqual(moved.revision, 2)
        self.assertEqual(moved.superseded_due_at_utc, tomorrow_10.isoformat())
        self.assertEqual(moved.due_at_utc, next_monday_10.isoformat())

        # Revision conflict guard
        with self.assertRaises(JarvisError) as ctx:
            self.scheduler.reschedule_reminder(
                reminder_id=rem.id,
                new_due_at_utc=next_monday_10 + timedelta(days=1),
                expected_revision=1,
            )
        self.assertEqual(ctx.exception.code, REVISION_CONFLICT)

        # Advance past tomorrow 10:00 -> ZERO fires
        self.clock.set_time(tomorrow_10 + timedelta(minutes=5))
        fired = self.scheduler.tick()
        self.assertEqual(fired, [])
        self.assertEqual(self._notification_count(), 0)

        # Advance past next Monday 10:00 -> EXACTLY ONE fire
        self.clock.set_time(next_monday_10 + timedelta(seconds=10))
        fired = self.scheduler.tick()
        self.assertEqual(len(fired), 1)
        self.assertEqual(fired[0].reminder_id, rem.id)
        self.assertFalse(fired[0].missed_recovery)
        self.assertEqual(self._notification_count(), 1)
        self.assertEqual(len(self.events), 1)

        # Second tick -> ZERO duplicates
        self.assertEqual(self.scheduler.tick(), [])
        self.assertEqual(self._notification_count(), 1)

        # Cancel prevents firing
        rem2_due = next_monday_10 + timedelta(hours=2)
        rem2 = self.scheduler.create_reminder(
            conversation_id="conv-1",
            title="Cancel me",
            body="Should not fire.",
            due_at_utc=rem2_due,
        )
        cancelled = self.scheduler.cancel_reminder(rem2.id, expected_revision=1)
        self.assertEqual(cancelled.status, "cancelled")
        self.assertEqual(cancelled.revision, 2)
        self.clock.set_time(rem2_due + timedelta(hours=1))
        self.assertEqual(self.scheduler.tick(), [])
        self.assertEqual(self._notification_count(), 1)

        # Recurring reminder reschedules itself to next occurrence when fired
        rec_due = _tehran_utc(2026, 12, 29, 8, 30)
        rec_rem = self.scheduler.create_reminder(
            conversation_id="conv-rec",
            title="Daily standup check",
            body="Review blockers.",
            due_at_utc=rec_due,
            recurrence={"freq": "daily", "hour": 8, "minute": 30, "tz": "Asia/Tehran"},
        )
        self.clock.set_time(rec_due + timedelta(minutes=1))
        rec_events = self.scheduler.tick()
        self.assertEqual(len(rec_events), 1)
        self.assertEqual(rec_events[0].reminder_id, rec_rem.id)
        rec_after = self.scheduler.get_reminder(rec_rem.id)
        self.assertEqual(rec_after.status, "scheduled")
        self.assertEqual(rec_after.superseded_due_at_utc, rec_due.isoformat())
        self.assertEqual(rec_after.due_at_utc, _tehran_utc(2026, 12, 30, 8, 30).isoformat())
        self.assertEqual(self.scheduler.tick(), [])

    def test_restart_and_missed_trigger_recovery_idempotent(self) -> None:
        due = self.initial_utc + timedelta(hours=1)
        rem = self.scheduler.create_reminder(
            conversation_id="conv-restart",
            title="Check release gate",
            body="Verify deployment readiness.",
            due_at_utc=due,
        )

        # Close DB cleanly to simulate restart
        self.db.close()

        # Reopen with clock 6 hours past due time
        recovery_clock = SimulatedClock(due + timedelta(hours=6), tz_name="Asia/Tehran")
        db2 = JarvisDatabase(self.db_path, clock=recovery_clock)
        try:
            ledger2 = ActionLedger(db2, recovery_clock)
            obj2 = ObjectiveStore(db2, ledger2, recovery_clock)
            sink_events: list[SchedulerEvent] = []
            sched2 = PersistentScheduler(
                db=db2,
                ledger=ledger2,
                objective_store=obj2,
                clock=recovery_clock,
                notification_sink=sink_events.append,
            )

            events1 = sched2.tick()
            self.assertEqual(len(events1), 1)
            self.assertEqual(events1[0].reminder_id, rem.id)
            self.assertTrue(events1[0].missed_recovery)
            self.assertEqual(len(sink_events), 1)

            events2 = sched2.tick()
            self.assertEqual(events2, [])
            count = db2.connect().execute("SELECT COUNT(*) FROM notifications").fetchone()[0]
            self.assertEqual(count, 1)

            # Even a third restart yields zero duplicates
            self.assertEqual(sched2.get_reminder(rem.id).status, "fired")
        finally:
            db2.close()
            # Reopen self.db for tearDown cleanliness (or leave closed safely)
            self.db = JarvisDatabase(self.db_path, clock=self.clock)

    def test_meeting_reschedule_and_cancel_sync_never_invents_meetings(self) -> None:
        # Missing meeting must return ambiguous=True and never invent a time
        missing = self.parser.parse(
            "30 minutes before the architecture review", reference_meetings=[]
        )
        self.assertEqual(missing.kind, "meeting_relative")
        self.assertTrue(missing.ambiguous)
        self.assertIsNone(missing.matched_meeting_id)
        self.assertIsNone(missing.trigger_at_utc)
        self.assertIn("architecture review", missing.clarification_question.lower())

        # Cancelled-only meeting must also not match
        cancelled_only = self.parser.parse(
            "before the Framework planning meeting",
            reference_meetings=[
                {
                    "id": "mtg-c",
                    "title": "Framework Planning Meeting",
                    "start_utc": _tehran_utc(2026, 12, 22, 11, 0),
                    "cancelled": True,
                }
            ],
        )
        self.assertTrue(cancelled_only.ambiguous)
        self.assertIsNone(cancelled_only.trigger_at_utc)

        # Link reminder and objective to an active meeting
        orig_start = _tehran_utc(2026, 12, 22, 15, 0)
        new_start = _tehran_utc(2026, 12, 24, 16, 0)
        obj = self.objectives.create_objective(
            title="Prepare sprint review",
            original_instruction="Track prep before sprint review",
            monitoring_spec={"type": "meeting_offset", "meeting_id": "mtg-sr-1", "offset_minutes": -30},
            deadline_utc=orig_start,
            next_evaluation_utc=orig_start - timedelta(minutes=30),
        )
        self.objectives.transition(obj.id, "active", "Start tracking")

        rem = self.scheduler.create_reminder(
            conversation_id="conv-mtg",
            title="Sprint review prep",
            body="Join 30 min early.",
            due_at_utc=orig_start - timedelta(minutes=30),
            objective_id=obj.id,
            meeting_id="mtg-sr-1",
        )

        # Reschedule meeting -> linked reminder moves, objective deadline updates
        resched_events = self.scheduler.sync_meeting_change(
            meeting_id="mtg-sr-1",
            new_start_utc=new_start,
            offset_minutes=-30,
        )
        self.assertTrue(any(e.kind == "meeting_rescheduled" for e in resched_events))
        updated_rem = self.scheduler.get_reminder(rem.id)
        self.assertEqual(updated_rem.id, rem.id)
        self.assertEqual(
            updated_rem.due_at_utc, (new_start - timedelta(minutes=30)).isoformat()
        )
        self.assertEqual(
            updated_rem.superseded_due_at_utc,
            (orig_start - timedelta(minutes=30)).isoformat(),
        )
        updated_obj = self.objectives.get_objective(obj.id)
        self.assertEqual(
            updated_obj.deadline_utc, (new_start - timedelta(minutes=30)).isoformat()
        )

        # Old time must not fire
        self.clock.set_time(orig_start)
        self.assertEqual(self.scheduler.tick(), [])
        self.assertEqual(self._notification_count(), 0)

        # Cancel meeting -> reminder cancelled, objective waiting_for_information, user notified
        cancel_events = self.scheduler.sync_meeting_change(
            meeting_id="mtg-sr-1",
            cancelled=True,
        )
        self.assertTrue(any(e.kind == "meeting_cancelled" for e in cancel_events))
        self.assertEqual(self.scheduler.get_reminder(rem.id).status, "cancelled")
        obj_after = self.objectives.get_objective(obj.id)
        self.assertEqual(obj_after.state, "waiting_for_information")
        self.assertEqual(self._notification_count(), 1)

        # Re-running cancellation notification is deduplicated
        self.scheduler.sync_meeting_change(meeting_id="mtg-sr-1", cancelled=True)
        self.assertEqual(self._notification_count(), 1)

    def test_objective_state_machine_pause_resume_cancel_backoff_and_budget(self) -> None:
        self.assertIn("waiting_for_information", OBJECTIVE_STATES)
        self.assertEqual(TERMINAL_STATES, frozenset({"completed", "failed", "cancelled"}))
        for term in TERMINAL_STATES:
            self.assertEqual(VALID_TRANSITIONS[term], frozenset())

        obj = self.objectives.create_objective(
            title="Monitor DEV-100",
            original_instruction="Keep monitoring DEV-100",
            budget={"max_iterations": 10, "max_tokens": 500, "max_retries": 2},
        )
        self.assertEqual(obj.state, "new")
        self.assertEqual(obj.revision, 1)

        # Invalid transition from new -> completed
        with self.assertRaises(JarvisError):
            self.objectives.transition(obj.id, "completed", "Jump directly")

        # Valid transitions + revision conflict
        obj = self.objectives.transition(obj.id, "planning", "Plan created", expected_revision=1)
        self.assertEqual(obj.state, "planning")
        self.assertEqual(obj.revision, 2)

        with self.assertRaises(JarvisError) as ctx:
            self.objectives.transition(obj.id, "active", "Stale rev", expected_revision=1)
        self.assertEqual(ctx.exception.code, REVISION_CONFLICT)

        obj = self.objectives.transition(obj.id, "active", "Activated", expected_revision=2)
        obj = self.objectives.pause(obj.id, reason="User requested pause")
        self.assertEqual(obj.state, "paused")
        obj = self.objectives.resume(obj.id, target_state="active")
        self.assertEqual(obj.state, "active")

        # Exponential backoff on failure (base=60, max_retries=2)
        t0 = self.clock.now_utc()
        obj = self.objectives.record_evaluation(
            obj.id, "Transient Jira error", failed=True, backoff_base_seconds=60
        )
        self.assertEqual(obj.retry_count, 1)
        self.assertEqual(obj.state, "active")
        self.assertEqual(
            obj.next_evaluation_utc, (t0 + timedelta(seconds=60)).isoformat()
        )

        obj = self.objectives.record_evaluation(
            obj.id, "Second transient error", failed=True, backoff_base_seconds=60
        )
        self.assertEqual(obj.retry_count, 2)
        self.assertEqual(obj.state, "active")
        self.assertEqual(
            obj.next_evaluation_utc, (t0 + timedelta(seconds=120)).isoformat()
        )

        # 3rd failure exceeds max_retries=2 -> failed (terminal)
        obj = self.objectives.record_evaluation(
            obj.id, "Third failure", failed=True, backoff_base_seconds=60
        )
        self.assertEqual(obj.state, "failed")
        self.assertEqual(obj.next_evaluation_utc, "")

        with self.assertRaises(JarvisError):
            self.objectives.transition(obj.id, "active", "Cannot reopen terminal")

        # Cancel flow
        obj_cancel = self.objectives.create_objective(
            title="Cancelable", original_instruction="Watch X"
        )
        obj_cancel = self.objectives.cancel(obj_cancel.id, reason="No longer needed")
        self.assertEqual(obj_cancel.state, "cancelled")

        # Iteration budget exhaustion
        obj_budget = self.objectives.create_objective(
            title="Tight budget",
            original_instruction="Check Y",
            budget={"max_iterations": 2, "max_tokens": 1000, "max_retries": 3},
        )
        obj_budget = self.objectives.transition(obj_budget.id, "active", "Go")
        obj_budget = self.objectives.record_evaluation(obj_budget.id, "Eval 1", tokens_used=100)
        self.assertEqual(obj_budget.state, "active")
        obj_budget = self.objectives.record_evaluation(obj_budget.id, "Eval 2", tokens_used=100)
        self.assertEqual(obj_budget.state, "active")
        obj_budget = self.objectives.record_evaluation(obj_budget.id, "Eval 3", tokens_used=100)
        self.assertEqual(obj_budget.state, "failed")

        # Token budget exhaustion
        obj_tok = self.objectives.create_objective(
            title="Token capped",
            original_instruction="Check Z",
            budget={"max_iterations": 10, "max_tokens": 150, "max_retries": 3},
        )
        obj_tok = self.objectives.transition(obj_tok.id, "active", "Go")
        obj_tok = self.objectives.record_evaluation(obj_tok.id, "Tok 1", tokens_used=100)
        self.assertEqual(obj_tok.state, "active")
        obj_tok = self.objectives.record_evaluation(obj_tok.id, "Tok 2", tokens_used=100)
        self.assertEqual(obj_tok.state, "failed")

        # Provider exception in scheduler triggers backoff and respects pause/resume
        call_count = 0

        def flaky_provider(_obj):
            nonlocal call_count
            call_count += 1
            raise RuntimeError("Upstream timeout")

        sched = PersistentScheduler(
            db=self.db,
            ledger=self.ledger,
            objective_store=self.objectives,
            clock=self.clock,
            notification_sink=self.events.append,
            condition_context_provider=flaky_provider,
            poll_interval_seconds=0.05,
        )
        mon_obj = self.objectives.create_objective(
            title="Monitored",
            original_instruction="Watch DEV-5",
            monitoring_spec={"type": "jira_status", "issue_key": "DEV-5", "target_statuses": ["Done"]},
            next_evaluation_utc=self.clock.now_utc(),
            budget={"max_iterations": 5, "max_tokens": 1000, "max_retries": 1},
        )
        self.objectives.transition(mon_obj.id, "active", "Start")
        sched.pause_automation()
        self.assertEqual(sched.tick(), [])
        self.assertEqual(call_count, 0)
        sched.resume_automation()
        sched.tick()
        self.assertEqual(call_count, 1)
        self.assertEqual(self.objectives.get_objective(mon_obj.id).retry_count, 1)
        self.assertTrue(sched.health_status()["paused"] is False)

        # Clean background thread start/stop (no leaked threads)
        before_threads = set(threading.enumerate())
        sched.start_background()
        self.assertTrue(sched.is_running())
        time.sleep(0.08)
        sched.stop_background(timeout=2.0)
        self.assertFalse(sched.is_running())
        after_threads = set(threading.enumerate())
        self.assertEqual(after_threads - before_threads, set())

    def test_tick_resilient_to_sink_error_and_concurrent_pause_cancel(self) -> None:
        due1 = self.initial_utc - timedelta(minutes=2)
        due2 = self.initial_utc - timedelta(minutes=1)
        rem1 = self.scheduler.create_reminder(
            conversation_id="conv-res",
            title="Reminder 1",
            body="First due reminder",
            due_at_utc=due1,
        )
        rem2 = self.scheduler.create_reminder(
            conversation_id="conv-res",
            title="Reminder 2",
            body="Second due reminder",
            due_at_utc=due2,
        )

        # Paused objective cannot be evaluated or charged
        paused_obj = self.objectives.create_objective(
            title="Paused obj",
            original_instruction="Pause me",
            monitoring_spec={"type": "jira_status", "issue_key": "DEV-1", "target_statuses": ["Done"]},
            next_evaluation_utc=self.initial_utc - timedelta(minutes=1),
        )
        paused_obj = self.objectives.pause(paused_obj.id, reason="Paused by user")
        with self.assertRaises(JarvisError) as pause_ctx:
            self.objectives.record_evaluation(paused_obj.id, "Should reject", tokens_used=50)
        self.assertEqual(pause_ctx.exception.code, REVISION_CONFLICT)
        self.assertEqual(self.objectives.get_objective(paused_obj.id).budget["used_iterations"], 0)

        # Concurrent cancel during condition_context_provider must not overwrite or notify
        obj_cancel = self.objectives.create_objective(
            title="Race cancel obj",
            original_instruction="Cancel mid-eval",
            monitoring_spec={"type": "jira_status", "issue_key": "DEV-2", "target_statuses": ["Done"]},
            next_evaluation_utc=self.initial_utc - timedelta(minutes=2),
        )
        obj_cancel = self.objectives.transition(obj_cancel.id, "active", "Start")
        obj_ok = self.objectives.create_objective(
            title="Healthy obj",
            original_instruction="Keep evaluating",
            monitoring_spec={"type": "jira_status", "issue_key": "DEV-3", "target_statuses": ["Done"]},
            next_evaluation_utc=self.initial_utc - timedelta(minutes=1),
        )
        obj_ok = self.objectives.transition(obj_ok.id, "active", "Start")

        # Stale expected_revision guard on record_evaluation
        with self.assertRaises(JarvisError) as rev_ctx:
            self.objectives.record_evaluation(
                obj_ok.id, "Stale write", expected_revision=obj_ok.revision + 99
            )
        self.assertEqual(rev_ctx.exception.code, REVISION_CONFLICT)

        delivered: list[str] = []

        def flaky_sink(ev: SchedulerEvent) -> None:
            delivered.append(ev.reminder_id or ev.objective_id or ev.kind)
            if ev.reminder_id == rem1.id:
                raise RuntimeError("Transient sink outage")

        def racy_provider(obj) -> dict:
            if obj.id == obj_cancel.id:
                self.objectives.cancel(obj.id, reason="User cancelled mid-flight")
                return {"jira_issues": {"DEV-2": {"status": "Done", "fresh": True}}}
            return {"jira_issues": {"DEV-3": {"status": "Open", "fresh": True}}}

        sched = PersistentScheduler(
            db=self.db,
            ledger=self.ledger,
            objective_store=self.objectives,
            clock=self.clock,
            notification_sink=flaky_sink,
            condition_context_provider=racy_provider,
        )
        sched.tick()

        # Both committed reminders reached the sink despite sink failing on rem1
        self.assertIn(rem1.id, delivered)
        self.assertIn(rem2.id, delivered)
        self.assertIn("Transient sink outage", sched.health_status()["last_error"])
        self.assertEqual(sched.health_status()["last_tick_utc"], self.clock.iso_utc())

        # Cancelled objective remained cancelled, uncharged, with zero condition notifications
        cancel_after = self.objectives.get_objective(obj_cancel.id)
        self.assertEqual(cancel_after.state, "cancelled")
        self.assertEqual(cancel_after.budget["used_iterations"], 0)
        obj_notifs = (
            self.db.connect()
            .execute(
                "SELECT COUNT(*) FROM notifications WHERE objective_id = ?",
                (obj_cancel.id,),
            )
            .fetchone()[0]
        )
        self.assertEqual(obj_notifs, 0)

        # Sibling objective was still evaluated
        self.assertEqual(self.objectives.get_objective(obj_ok.id).budget["used_iterations"], 1)

    def test_sync_meeting_change_records_action_ledger_and_fires_rescheduled_once(self) -> None:
        orig_start = _tehran_utc(2026, 12, 22, 14, 0)
        new_start = _tehran_utc(2026, 12, 24, 15, 0)
        rem = self.scheduler.create_reminder(
            conversation_id="conv-ledger",
            title="Design sync prep",
            body="Join 15m early",
            due_at_utc=orig_start - timedelta(minutes=15),
            meeting_id="mtg-ledger-1",
        )
        self.scheduler.sync_meeting_change(
            meeting_id="mtg-ledger-1",
            new_start_utc=new_start,
            offset_minutes=-15,
        )
        resched_rows = (
            self.db.connect()
            .execute(
                """
                SELECT status FROM action_ledger
                WHERE action_type = 'reminder.reschedule' AND target_id = ?
                """,
                (rem.id,),
            )
            .fetchall()
        )
        self.assertEqual([r["status"] for r in resched_rows], ["committed"])

        # Old due time does not fire; new due time fires exactly once
        self.clock.set_time(orig_start)
        self.assertEqual(self.scheduler.tick(), [])
        self.clock.set_time(new_start - timedelta(minutes=14))
        fired = self.scheduler.tick()
        self.assertEqual(len(fired), 1)
        self.assertEqual(fired[0].reminder_id, rem.id)
        self.assertEqual(self.scheduler.tick(), [])

        # Cancelled meeting reminder writes reminder.cancel ledger entry
        rem2 = self.scheduler.create_reminder(
            conversation_id="conv-ledger",
            title="Cancel sync prep",
            body="Will be cancelled",
            due_at_utc=new_start + timedelta(hours=2),
            meeting_id="mtg-ledger-2",
        )
        self.scheduler.sync_meeting_change(meeting_id="mtg-ledger-2", cancelled=True)
        cancel_rows = (
            self.db.connect()
            .execute(
                """
                SELECT status FROM action_ledger
                WHERE action_type = 'reminder.cancel' AND target_id = ?
                """,
                (rem2.id,),
            )
            .fetchall()
        )
        self.assertEqual([r["status"] for r in cancel_rows], ["committed"])

    def test_nl_parser_avoids_false_positive_condition_meeting_and_weekday(self) -> None:
        # Non-conditional Jira statement parses by time, not jira_status condition
        mark_done = self.parser.parse("Mark DEV-123 as done tomorrow at 10")
        self.assertEqual(mark_done.kind, "time")
        self.assertEqual(mark_done.trigger_at_utc, _tehran_utc(2026, 12, 22, 10, 0))

        # Non-conditional Jira mention in meeting-relative instruction parses as meeting_relative
        mtg_jira = self.parser.parse(
            "30 minutes before the sprint review that DEV-123 is completed",
            reference_meetings=[],
        )
        self.assertEqual(mtg_jira.kind, "meeting_relative")

        # Empty query tokens ("meeting") must not match arbitrary meetings
        meetings = [
            {
                "id": "mtg-any",
                "title": "Team Sync Meeting",
                "start_utc": _tehran_utc(2026, 12, 22, 11, 0),
                "cancelled": False,
            },
            {
                "id": "mtg-recall",
                "title": "Recall Review",
                "start_utc": _tehran_utc(2026, 12, 22, 13, 0),
                "cancelled": False,
            },
            {
                "id": "mtg-past-sr",
                "title": "Sprint Review",
                "start_utc": _tehran_utc(2026, 12, 20, 10, 0),
                "cancelled": False,
            },
        ]
        generic_mtg = self.parser.parse("before the next meeting", reference_meetings=meetings)
        self.assertEqual(generic_mtg.kind, "meeting_relative")
        self.assertTrue(generic_mtg.ambiguous)
        self.assertIsNone(generic_mtg.matched_meeting_id)
        self.assertIsNone(generic_mtg.trigger_at_utc)

        # Whole-token matching prevents "call" from matching "Recall Review"
        call_mtg = self.parser.parse("before the next call", reference_meetings=meetings)
        self.assertTrue(call_mtg.ambiguous)
        self.assertIsNone(call_mtg.matched_meeting_id)

        # "next" excludes past meetings, and omitting "next" also never matches a past meeting
        past_next = self.parser.parse(
            "before the next sprint review", reference_meetings=meetings
        )
        self.assertTrue(past_next.ambiguous)
        self.assertIsNone(past_next.matched_meeting_id)

        past_no_next = self.parser.parse(
            "30 minutes before the sprint review", reference_meetings=meetings
        )
        self.assertEqual(past_no_next.kind, "meeting_relative")
        self.assertTrue(past_no_next.ambiguous)
        self.assertIsNone(past_no_next.matched_meeting_id)
        self.assertIsNone(past_no_next.trigger_at_utc)

        # Persian words containing "تا" substring ("تاریخ", "تایید") must not trigger conditional cue
        for fa_text in ("تایید بسته شد DEV-123", "تاریخ تکمیل شد DEV-123"):
            fa_res = self.parser.parse(fa_text)
            self.assertNotEqual(fa_res.kind, "condition")

        # Short English weekday abbreviation without temporal cue must not match prose
        prose = self.parser.parse("the ticket that sat idle")
        self.assertEqual(prose.kind, "ambiguous")
        self.assertTrue(prose.ambiguous)
        self.assertIsNone(prose.trigger_at_utc)

        # Explicit preposition still matches short abbreviation
        sat_ok = self.parser.parse("until sat")
        self.assertEqual(sat_ok.kind, "time")
        self.assertEqual(sat_ok.trigger_at_utc, _tehran_utc(2026, 12, 26, 8, 0))

        # Persian plural/inflected weekday ("شنبه‌ها") must not parse as a one-shot weekday
        fa_plural = self.parser.parse("شنبه‌ها")
        self.assertEqual(fa_plural.kind, "ambiguous")
        self.assertTrue(fa_plural.ambiguous)
        self.assertIsNone(fa_plural.trigger_at_utc)

    def test_pre_provider_budget_exhaustion_skips_provider_call(self) -> None:
        calls = 0

        def counting_provider(_obj) -> dict:
            nonlocal calls
            calls += 1
            return {"jira_issues": {"DEV-9": {"status": "Done", "fresh": True}}}

        sched = PersistentScheduler(
            db=self.db,
            ledger=self.ledger,
            objective_store=self.objectives,
            clock=self.clock,
            notification_sink=self.events.append,
            condition_context_provider=counting_provider,
        )

        obj_iter = self.objectives.create_objective(
            title="Iter exhausted",
            original_instruction="Watch DEV-9",
            monitoring_spec={"type": "jira_status", "issue_key": "DEV-9", "target_statuses": ["Done"]},
            next_evaluation_utc=self.initial_utc - timedelta(minutes=1),
            budget={"max_iterations": 1, "max_tokens": 1000, "max_retries": 3, "used_iterations": 1},
        )
        self.objectives.transition(obj_iter.id, "active", "Start")

        obj_tok = self.objectives.create_objective(
            title="Token exhausted",
            original_instruction="Watch DEV-9",
            monitoring_spec={"type": "jira_status", "issue_key": "DEV-9", "target_statuses": ["Done"]},
            next_evaluation_utc=self.initial_utc - timedelta(minutes=1),
            budget={"max_iterations": 10, "max_tokens": 100, "max_retries": 3, "used_tokens": 100},
        )
        self.objectives.transition(obj_tok.id, "active", "Start")

        events = sched.tick()
        self.assertEqual(calls, 0)
        self.assertEqual(self.objectives.get_objective(obj_iter.id).state, "failed")
        self.assertEqual(self.objectives.get_objective(obj_tok.id).state, "failed")
        self.assertEqual(
            sorted(e.kind for e in events), ["objective_failed", "objective_failed"]
        )
        # Deduplicated notifications rows must be persisted for objective_failed transitions.
        self.assertEqual(self._notification_count(), 2)
        self.assertEqual(sched.tick(), [])
        self.assertEqual(self._notification_count(), 2)

    def test_unanswered_email_condition_business_hours_and_reply_suppression(self) -> None:
        from jarvis.core.calendar_utils import BusinessCalendar

        cal = BusinessCalendar()
        sent_utc = datetime(2026, 12, 22, 8, 0, tzinfo=timezone.utc)  # Tue 11:30 Tehran
        spec = {
            "type": "unanswered_email",
            "conversation_id": "conv_unans_1",
            "sent_at_utc": sent_utc.isoformat(),
            "expected_responder": "ali@corp.invalid",
            "threshold_business_hours": 18.0,
        }
        # 1 day later (Wed 11:30 Tehran = 9 business hours) -> not due
        self.clock.set_time(sent_utc + timedelta(days=1))
        ev_early = self.evaluator.evaluate(spec, {"calendar": cal, "reply_received": False}, self.clock)
        self.assertFalse(ev_early.matched)

        # After Thu/Fri weekend (Sun 14:30 Tehran = 30 business hours) -> matched
        self.clock.set_time(sent_utc + timedelta(days=4, hours=3))
        ev_due = self.evaluator.evaluate(spec, {"calendar": cal, "reply_received": False}, self.clock)
        self.assertTrue(ev_due.matched)

        # If reply received -> suppressed
        ev_replied = self.evaluator.evaluate(
            spec,
            {"calendar": cal, "reply_received": True},
            self.clock,
        )
        self.assertFalse(ev_replied.matched)

    def _notification_count(self) -> int:
        return int(
            self.db.connect().execute("SELECT COUNT(*) FROM notifications").fetchone()[0]
        )


if __name__ == "__main__":
    unittest.main()
