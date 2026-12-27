"""Automation core: run ids, plans, history, locks, sending. Outlook is always a recorder."""
import json
import os
import sys
import tempfile
import time
import unittest
from unittest import mock
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'automation'))
import automation_core as core


class FakeAttachments:
    def __init__(self, item):
        self.item = item

    def Add(self, path):
        self.item.attachments.append(path)


class FakeItem:
    def __init__(self, outlook):
        self.outlook = outlook
        self.attachments = []
        self.Attachments = FakeAttachments(self)
        self.To = self.CC = self.Subject = self.HTMLBody = ''

    def Send(self):
        self.outlook.sends += 1
        if self.outlook.fail_on == self.outlook.sends:
            raise RuntimeError('outlook down')
        self.outlook.sent.append(self)


class FakeOutlook:
    def __init__(self, fail_on=None):
        self.fail_on = fail_on
        self.sends = 0
        self.created = 0
        self.sent = []

    def CreateItem(self, kind):
        assert kind == 0
        self.created += 1
        return FakeItem(self)


def make_plan(run_id='20261208-235800-oncall', emails=3, fps=None):
    return {
        'version': 1, 'run_id': run_id, 'script': 'oncall', 'trigger': 'run-now', 'occurrence': None,
        'prepared_at': '2026-12-08T23:58:00', 'answers': {},
        'emails': [{'id': 'e%d' % i, 'label': 'L%d' % i, 'group': 'g', 'to': ['a@x.com', 'b@x.com'],
                    'cc': ['c@x.com'], 'subject': 'S%d' % i, 'html_file': 'e%d.html' % i,
                    'attachments': ['f%d.xlsx' % i]} for i in range(1, emails + 1)],
        'blocked': [], 'clear': [], 'after_sending': [], 'fingerprints': fps or [],
    }


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.state = core.state_dir(self.tmp / 'root', self.tmp / 'base')

    def tearDown(self):
        self._tmp.cleanup()

    def prepared(self, now=datetime(2026, 12, 8, 23, 58, 0), fps=None):
        run_id, run_dir = core.new_run(self.state, 'oncall', 'run-now', now)
        core.write_plan(run_dir, make_plan(run_id, fps=fps))
        core.append_event(self.state, run_id, 'oncall', 'prepared', now)
        core.append_event(self.state, run_id, 'oncall', 'waiting', now)
        return run_id, run_dir


class CoreTests(Base):
    def test_run_ids_and_plan_roundtrip(self):
        run_id, run_dir = core.new_run(self.state, 'oncall', 'run-now', datetime(2026, 12, 8, 9, 5, 7))
        self.assertEqual(run_id, '20261208-090507-oncall')
        self.assertTrue(run_dir.is_dir())
        self.assertEqual(run_dir, self.state / 'runs' / run_id)
        plan = make_plan(run_id)
        plan['answers'] = {'name': 'علی'}
        core.write_plan(run_dir, plan)
        self.assertEqual(core.read_plan(run_dir), plan)
        self.assertEqual(core.state_dir(self.tmp / 'root', self.tmp / 'base'), self.state)
        self.assertEqual(len(self.state.name), 16)
        self.assertEqual(set(core.SCRIPTS), {'daily-remote', 'weekend-remote', 'oncall'})

    def test_waiting_expires_after_midnight(self):
        run_id, _ = self.prepared()
        same_day = core.runs(self.state, datetime(2026, 12, 8, 23, 59))
        self.assertEqual(same_day[0]['status'], 'waiting')
        later = core.runs(self.state, datetime(2026, 12, 9, 0, 1))
        self.assertEqual(later[0]['status'], 'expired')
        self.assertEqual(later[0]['prepared_at'], '2026-12-08T23:58:00')
        reason = core.can_send(self.state, run_id, datetime(2026, 12, 9, 0, 1))
        self.assertIn('expired', reason.lower())

    def test_can_send_refuses_changed_fingerprint(self):
        f = self.tmp / 'team.xlsx'
        f.write_bytes(b'one')
        fps = core.fingerprint([f])
        run_id, _ = self.prepared(fps=fps)
        now = datetime(2026, 12, 8, 23, 59)
        self.assertIsNone(core.can_send(self.state, run_id, now))
        f.write_bytes(b'two!')
        reason = core.can_send(self.state, run_id, now)
        self.assertIn('team.xlsx', reason)
        self.assertIn('changed after the preview', reason)
        f.unlink()
        self.assertEqual(core.changed_files(fps), [str(f)])

    def test_only_waiting_runs_can_be_sent(self):
        run_id, _ = self.prepared()
        now = datetime(2026, 12, 8, 23, 59)
        self.assertIsNone(core.can_send(self.state, run_id, now))
        core.append_event(self.state, run_id, 'oncall', 'sending', now)
        self.assertTrue(core.can_send(self.state, run_id, now))
        for ev in ('sent', 'failed', 'cancelled'):
            core.append_event(self.state, run_id, 'oncall', ev, now)
            self.assertTrue(core.can_send(self.state, run_id, now), ev)
        self.assertTrue(core.can_send(self.state, 'nope', now))

    def test_runs_newest_first_with_detail(self):
        a, _ = self.prepared(datetime(2026, 12, 7, 9, 0, 0))
        b, _ = self.prepared(datetime(2026, 12, 8, 9, 0, 0))
        core.append_event(self.state, b, 'oncall', 'failed', datetime(2026, 12, 8, 9, 5), error='boom')
        got = core.runs(self.state, datetime(2026, 12, 8, 10, 0))
        self.assertEqual([r['run_id'] for r in got], [b, a])
        self.assertEqual(got[0]['status'], 'failed')
        self.assertEqual(got[0]['detail'].get('error'), 'boom')
        self.assertEqual(got[1]['status'], 'expired')

    def test_lock_refuses_second_holder(self):
        with core.script_lock(self.state, 'oncall'):
            with self.assertRaises(core.AlreadyRunning):
                with core.script_lock(self.state, 'oncall'):
                    pass
            with core.script_lock(self.state, 'daily-remote'):
                pass
        with core.script_lock(self.state, 'oncall'):
            pass

    def test_stale_lock_is_taken_over(self):
        lock = self.state / 'locks' / 'oncall.lock'
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text('99999999', encoding='utf-8')
        with core.script_lock(self.state, 'oncall'):
            self.assertEqual(lock.read_text(encoding='utf-8').strip(), str(os.getpid()))
        self.assertFalse(lock.exists())

    def test_send_stops_at_first_failure(self):
        run_dir = self.tmp / 'run'
        run_dir.mkdir()
        plan = make_plan(emails=4)
        for e in plan['emails']:
            (run_dir / e['html_file']).write_text('<p>سلام</p>', encoding='utf-8')
            (run_dir / e['attachments'][0]).write_bytes(b'x')
        outlook = FakeOutlook(fail_on=3)
        res = core.send_emails(plan, run_dir, outlook)
        self.assertEqual([r['ok'] for r in res], [True, True, False])
        self.assertEqual([r['id'] for r in res], ['e1', 'e2', 'e3'])
        self.assertIn('outlook down', res[2]['error'])
        self.assertEqual(outlook.created, 3)

    def test_send_attaches_run_dir_files(self):
        run_dir = self.tmp / 'run'
        run_dir.mkdir()
        plan = make_plan(emails=1)
        (run_dir / 'e1.html').write_text('<p>سلام</p>', encoding='utf-8')
        (run_dir / 'f1.xlsx').write_bytes(b'x')
        outlook = FakeOutlook()
        res = core.send_emails(plan, run_dir, outlook)
        self.assertEqual(res, [{'id': 'e1', 'ok': True, 'error': ''}])
        item = outlook.sent[0]
        self.assertEqual(item.To, 'a@x.com; b@x.com')
        self.assertEqual(item.CC, 'c@x.com')
        self.assertEqual(item.Subject, 'S1')
        self.assertEqual(item.HTMLBody, '<p>سلام</p>')
        self.assertEqual(item.attachments, [str((run_dir / 'f1.xlsx').resolve())])

    def test_fake_outlook_env_records_json_lines(self):
        run_dir = self.tmp / 'run'
        run_dir.mkdir()
        plan = make_plan(emails=2)
        for e in plan['emails']:
            (run_dir / e['html_file']).write_text('<p>x</p>', encoding='utf-8')
            (run_dir / e['attachments'][0]).write_bytes(b'x')
        out = self.tmp / 'sent.jsonl'
        old = os.environ.get('PI_AUTOMATION_FAKE_OUTLOOK')
        os.environ['PI_AUTOMATION_FAKE_OUTLOOK'] = str(out)
        try:
            res = core.send_emails(plan, run_dir)
        finally:
            if old is None:
                os.environ.pop('PI_AUTOMATION_FAKE_OUTLOOK')
            else:
                os.environ['PI_AUTOMATION_FAKE_OUTLOOK'] = old
        self.assertTrue(all(r['ok'] for r in res))
        lines = [json.loads(l) for l in out.read_text(encoding='utf-8').splitlines()]
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0], {'to': ['a@x.com', 'b@x.com'], 'cc': ['c@x.com'], 'subject': 'S1',
                                    'attachments': ['f1.xlsx'], 'html_file': 'e1.html'})

    def test_prune_runs_keeps_90_days(self):
        now = datetime(2026, 12, 8, 12, 0, 0)
        old_id, old_dir = core.new_run(self.state, 'oncall', 'run-now', datetime(2026, 9, 1, 8, 0, 0))
        new_id, new_dir = core.new_run(self.state, 'oncall', 'run-now', datetime(2026, 11, 1, 8, 0, 0))
        core.append_event(self.state, old_id, 'oncall', 'sent', datetime(2026, 9, 1, 8, 0, 0))
        self.assertEqual(core.prune_runs(self.state, now), 1)
        self.assertFalse(old_dir.exists())
        self.assertTrue(new_dir.exists())
        self.assertEqual(len(core.runs(self.state, now)), 1)


class FinalFixCoreTests(Base):
    def lock(self, text, age=0):
        lock = self.state / 'locks' / 'oncall.lock'
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text(text, encoding='utf-8')
        if age:
            old = time.time() - age
            os.utime(str(lock), (old, old))
        return lock

    def test_empty_or_unparsable_fresh_lock_is_held(self):
        for text in ('', '  ', 'abc', '0'):
            lock = self.lock(text)
            with self.assertRaises(core.AlreadyRunning, msg=repr(text)):
                with core.script_lock(self.state, 'oncall'):
                    pass
            self.assertEqual(lock.read_text(encoding='utf-8'), text)  # left alone

    def test_empty_lock_older_than_a_minute_is_taken_over(self):
        for text in ('', 'abc'):
            lock = self.lock(text, age=120)
            with core.script_lock(self.state, 'oncall'):
                self.assertEqual(lock.read_text(encoding='utf-8').strip(), str(os.getpid()))
            self.assertFalse(lock.exists())

    def test_stale_lock_replaced_meanwhile_is_not_removed(self):
        lock = self.lock('99999999')

        def alive(pid):
            if pid == 99999999:
                lock.write_text('4242', encoding='utf-8')  # another process took the lock over meanwhile
                return False
            return pid == 4242

        with mock.patch.object(core, '_pid_alive', side_effect=alive):
            with self.assertRaises(core.AlreadyRunning):
                with core.script_lock(self.state, 'oncall'):
                    pass
        self.assertEqual(lock.read_text(encoding='utf-8'), '4242')

    def write_events(self, run_id, at):
        path = self.state / 'history.jsonl'
        with open(str(path), 'a', encoding='utf-8') as f:
            for event in ('prepared', 'waiting'):
                f.write(json.dumps({'run_id': run_id, 'script': 'oncall', 'event': event, 'at': at}) + '\n')

    def status(self, run_id, now):
        return next(r for r in core.runs(self.state, now) if r['run_id'] == run_id)['status']

    def test_unparsable_prepared_at_uses_the_run_id_date(self):
        self.write_events('20261208-090000-oncall', 'not a time')
        self.assertEqual(self.status('20261208-090000-oncall', datetime(2026, 12, 8, 12, 0)), 'waiting')
        self.assertEqual(self.status('20261208-090000-oncall', datetime(2026, 12, 9, 0, 1)), 'expired')
        self.assertIn('expired', core.can_send(self.state, '20261208-090000-oncall', datetime(2026, 12, 9, 0, 1)))

    def test_unreadable_prepared_at_and_run_id_is_expired(self):
        self.write_events('manual-oncall', '8/12/2026 09:00')
        self.assertEqual(self.status('manual-oncall', datetime(2026, 12, 8, 12, 0)), 'expired')
        self.assertIn('expired', core.can_send(self.state, 'manual-oncall', datetime(2026, 12, 8, 12, 0)))


if __name__ == '__main__':
    unittest.main()
