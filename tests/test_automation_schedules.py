"""Schedules: occurrences, same-day rules, Persian dates, Task Scheduler XML and real-task roundtrip."""
import os
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from datetime import date, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'automation'))
import schedules as sch

NS = {'t': 'http://schemas.microsoft.com/windows/2004/02/mit/task'}


def make(**kw):
    s = {'script': 'daily-remote', 'repeat': 'weekly', 'days': ['mon'], 'date': None,
         'time': '08:00', 'ask': True, 'answers': None, 'created_at': '2026-11-01T09:00:00'}
    s.update(kw)
    return s


def parse(xml):
    return ET.fromstring(xml.encode('utf-16')) if xml.lstrip().startswith('<?xml') else ET.fromstring(xml)


class OccurrenceTests(unittest.TestCase):
    def test_weekly_occurrences_sat_to_wed(self):
        s = make(days=['sat', 'sun', 'mon', 'tue', 'wed'], time='07:30')
        # 2026-12-05 is Saturday; week Sat..Fri
        occ = sch.occurrences(s, datetime(2026, 12, 5, 0, 0), datetime(2026, 12, 11, 23, 59))
        self.assertEqual([o.day for o in occ], [5, 6, 7, 8, 9])
        self.assertTrue(all(o.hour == 7 and o.minute == 30 for o in occ))

    def test_once_and_daily(self):
        once = make(repeat='once', days=[], date='2026-12-10', time='09:15')
        self.assertEqual(sch.occurrences(once, datetime(2026, 12, 1), datetime(2026, 12, 31)),
                         [datetime(2026, 12, 10, 9, 15)])
        self.assertEqual(sch.occurrences(once, datetime(2026, 12, 11), datetime(2026, 12, 31)), [])
        daily = make(repeat='daily', days=[])
        occ = sch.occurrences(daily, datetime(2026, 12, 7, 0, 0), datetime(2026, 12, 9, 23, 0))
        self.assertEqual([o.day for o in occ], [7, 8, 9])

    def test_next_run(self):
        s = make(days=['mon'])
        self.assertEqual(sch.next_run(s, datetime(2026, 12, 7, 8, 0)), datetime(2026, 12, 14, 8, 0))
        self.assertEqual(sch.next_run(s, datetime(2026, 12, 7, 7, 0)), datetime(2026, 12, 7, 8, 0))
        once = make(repeat='once', days=[], date='2026-12-10')
        self.assertIsNone(sch.next_run(once, datetime(2026, 12, 11)))
        self.assertEqual(sch.next_run(once, datetime(2026, 12, 1)), datetime(2026, 12, 10, 8, 0))


class PendingTests(unittest.TestCase):
    def test_pending_runs_today_and_marks_older_missed(self):
        s = make(days=['mon', 'tue', 'wed'], time='08:00')
        now = datetime(2026, 12, 9, 10, 0)  # Wednesday
        got = sch.pending(s, set(), now)
        self.assertEqual(got, [('missed', datetime(2026, 12, 7, 8, 0)),
                               ('missed', datetime(2026, 12, 8, 8, 0)),
                               ('run', datetime(2026, 12, 9, 8, 0))])
        handled = {'2026-12-07T08:00:00', '2026-12-08T08:00:00', '2026-12-09T08:00:00'}
        self.assertEqual(sch.pending(s, handled, now), [])

    def test_pending_ignores_future_today(self):
        s = make(days=['mon'], time='08:00', created_at='2026-12-07T00:00:00')
        self.assertEqual(sch.pending(s, set(), datetime(2026, 12, 7, 7, 59)), [])
        self.assertEqual(sch.pending(s, set(), datetime(2026, 12, 7, 8, 0)),
                         [('run', datetime(2026, 12, 7, 8, 0))])

    def test_pending_respects_created_at_and_seven_days(self):
        s = make(repeat='daily', days=[], time='08:00', created_at='2026-12-08T12:00:00')
        got = sch.pending(s, set(), datetime(2026, 12, 9, 9, 0))
        self.assertEqual(got, [('run', datetime(2026, 12, 9, 8, 0))])
        old = make(repeat='daily', days=[], time='08:00', created_at='2026-01-01T00:00:00')
        got = sch.pending(old, set(), datetime(2026, 12, 9, 9, 0))
        self.assertEqual(len(got), 7)
        self.assertEqual(got[0], ('missed', datetime(2026, 12, 3, 8, 0)))
        self.assertEqual(got[-1][0], 'run')


class PersianDateTests(unittest.TestCase):
    def test_persian_date(self):
        self.assertEqual(sch.persian_date(date(2026, 12, 13)), '۲۲ آذر')
        self.assertEqual(sch.persian_date(date(2026, 3, 21)), '۱ فروردین')
        self.assertEqual(sch.persian_date(date(2026, 12, 7)), '۱۶ آذر')
        self.assertEqual(sch.persian_date(date(2025, 3, 21), year=True), '۱ فروردین ۱۴۰۴')
        self.assertEqual(sch.persian_date(date(2024, 3, 20), year=True), '۱ فروردین ۱۴۰۳')
        self.assertEqual(sch.persian_date(date(2026, 12, 13), year=True), '۲۲ آذر ۱۴۰۵')


class XmlTests(unittest.TestCase):
    def check_common(self, root):
        g = lambda path: root.find(path, NS).text
        self.assertEqual(g('t:Settings/t:StartWhenAvailable'), 'true')
        self.assertEqual(g('t:Settings/t:MultipleInstancesPolicy'), 'IgnoreNew')
        self.assertEqual(g('t:Settings/t:ExecutionTimeLimit'), 'PT2H')
        self.assertEqual(g('t:Settings/t:DisallowStartIfOnBatteries'), 'false')
        self.assertEqual(g('t:Settings/t:StopIfGoingOnBatteries'), 'false')
        self.assertEqual(g('t:Settings/t:Enabled'), 'true')
        self.assertEqual(g('t:Principals/t:Principal/t:LogonType'), 'InteractiveToken')
        self.assertEqual(g('t:Principals/t:Principal/t:RunLevel'), 'LeastPrivilege')

    def test_task_xml_settings(self):
        s = make(days=['sat', 'mon', 'fri'])
        xml = sch.task_xml(s, r'C:\py dir\pythonw.exe', '-B "C:\\x y\\run.py" scheduled daily-remote',
                           r'C:\x y\automation')
        root = parse(xml)
        self.check_common(root)
        days = [c.tag.split('}')[1] for c in
                root.find('t:Triggers/t:CalendarTrigger/t:ScheduleByWeek/t:DaysOfWeek', NS)]
        self.assertEqual(sorted(days), ['Friday', 'Monday', 'Saturday'])
        self.assertEqual(root.find('t:Triggers/t:CalendarTrigger/t:ScheduleByWeek/t:WeeksInterval', NS).text, '1')
        ex = root.find('t:Actions/t:Exec', NS)
        self.assertEqual(ex.find('t:Command', NS).text, r'C:\py dir\pythonw.exe')
        self.assertIn('scheduled daily-remote', ex.find('t:Arguments', NS).text)
        self.assertEqual(ex.find('t:WorkingDirectory', NS).text, r'C:\x y\automation')
        self.assertRegex(root.find('t:Triggers/t:CalendarTrigger/t:StartBoundary', NS).text,
                         r'^\d{4}-\d\d-\d\dT08:00:00$')

    def test_task_xml_daily_once_and_escaping(self):
        d = parse(sch.task_xml(make(repeat='daily', days=[]), 'a.exe', 'x', 'w'))
        self.assertEqual(d.find('t:Triggers/t:CalendarTrigger/t:ScheduleByDay/t:DaysInterval', NS).text, '1')
        o = parse(sch.task_xml(make(repeat='once', days=[], date='2026-12-10', time='09:05'),
                               'a&b.exe', '"<x>"', 'w'))
        self.assertEqual(o.find('t:Triggers/t:TimeTrigger/t:StartBoundary', NS).text, '2026-12-10T09:05:00')
        self.assertEqual(o.find('t:Actions/t:Exec/t:Command', NS).text, 'a&b.exe')
        self.assertEqual(o.find('t:Actions/t:Exec/t:Arguments', NS).text, '"<x>"')

    def test_logon_task_xml(self):
        root = parse(sch.logon_task_xml('a.exe', 'catch-up', 'w'))
        self.check_common(root)
        self.assertIsNotNone(root.find('t:Triggers/t:LogonTrigger', NS))
        self.assertTrue(root.find('t:Triggers/t:LogonTrigger/t:UserId', NS).text)


class ValidateTests(unittest.TestCase):
    NOW = datetime(2026, 12, 7, 12, 0)

    def test_validate_errors(self):
        self.assertEqual(sch.validate(make(), self.NOW), [])
        self.assertIn('Choose at least one day.', sch.validate(make(days=[]), self.NOW))
        self.assertIn('The date and time are in the past.',
                      sch.validate(make(repeat='once', days=[], date='2026-12-07', time='11:00'), self.NOW))
        self.assertEqual(sch.validate(make(repeat='once', days=[], date='2026-12-07', time='13:00'), self.NOW), [])
        self.assertIn('Time must be HH:MM (24-hour).', sch.validate(make(time='25:00'), self.NOW))
        self.assertIn('Time must be HH:MM (24-hour).', sch.validate(make(time='8:00'), self.NOW))

    def test_validate_oncall(self):
        good = {'release': '۱۲۳', 'live_date': 'جمعه ۱۶ مرداد', 'banks': 'all'}
        self.assertEqual(sch.validate(make(script='oncall', answers=good), self.NOW), [])
        self.assertEqual(sch.validate(make(script='oncall', answers=dict(good, banks=['ملت'])), self.NOW), [])
        errs = sch.validate(make(script='oncall', answers=None), self.NOW)
        self.assertTrue(errs)
        errs = sch.validate(make(script='oncall', answers={'release': '12a', 'live_date': 'soon', 'banks': []}),
                            self.NOW)
        self.assertIn('Release number: digits only (up to 10).', errs)
        self.assertIn('Date of live: use a form like «۱۲ تیر» or «جمعه ۱۶ مرداد».', errs)
        self.assertIn('Banks: choose All banks or at least one bank.', errs)


class StorageTests(unittest.TestCase):
    def test_save_load(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(sch.load(Path(tmp)), {})
            data = {'oncall': make(script='oncall', answers={'release': '1', 'live_date': '۱ تیر', 'banks': 'all'})}
            sch.save(Path(tmp), data)
            self.assertEqual(sch.load(Path(tmp)), data)


@unittest.skipUnless(os.environ.get('AUTOMATION_TASK_TESTS') == '1', 'set AUTOMATION_TASK_TESTS=1')
class RealTaskTests(unittest.TestCase):
    def test_real_task_roundtrip(self):
        old = sch.TASK_ROOT
        sch.TASK_ROOT = '\\PI Planner 5 Test'
        root = Path(tempfile.mkdtemp(prefix='pi-sched-test-'))
        try:
            s = make(repeat='once', days=[], date='2030-01-01')
            self.assertFalse(sch.installed(root, 'daily-remote'))
            sch.install(root, s, Path(sys.executable))
            self.assertTrue(sch.installed(root, 'daily-remote'))
            sch.ensure_catch_up(root, Path(sys.executable))
            self.assertTrue(sch.installed(root, 'catch-up'))
            sch.remove_catch_up_if_unused(root, {})
            self.assertFalse(sch.installed(root, 'catch-up'))
            sch.uninstall(root, 'daily-remote')
            self.assertFalse(sch.installed(root, 'daily-remote'))
        finally:
            for name in ('daily-remote', 'catch-up'):
                try:
                    sch.uninstall(root, name)
                except Exception:
                    pass
            sch.TASK_ROOT = old
            os.rmdir(str(root))


if __name__ == '__main__':
    unittest.main()
