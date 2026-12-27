"""Runner (run.py) and notifications (notify.py): prepare, send, cancel, scheduled and catch-up runs.

Nothing here sends email (RecorderOutlook), touches a real share or creates a real scheduled task.
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'automation'))
sys.path.insert(0, str(ROOT / 'tests'))
import automation_core as core
import notify
import remote_list
import run
import schedules as sch
from automation_fixtures import RecorderOutlook, make_remote_share

FIXTURE_FOLDERS = ['team-A-Platform', 'team-WebPortal', 'team-ApiGateway', 'team-Payments']


class Clock:
    """now() for main(): starts at `start` and moves one second per call, so run ids never collide."""

    def __init__(self, start):
        self.t = start

    def __call__(self):
        current = self.t
        self.t += timedelta(seconds=1)
        return current


def schedule(**kw):
    s = {'script': 'daily-remote', 'repeat': 'daily', 'days': [], 'date': None, 'time': '08:00',
         'ask': True, 'answers': None, 'created_at': '2026-12-07T00:00:00'}
    s.update(kw)
    return s


class RunnerTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.state = self.tmp / 'state'
        self.state.mkdir()
        self.share = make_remote_share(self.tmp / 'share')
        for patcher in (
            mock.patch.object(core, 'state_dir', lambda root, base=None: self.state),
            mock.patch.object(remote_list, 'BASE_PATH', str(self.share)),
            mock.patch.object(remote_list, 'FOLDERS', list(FIXTURE_FOLDERS)),
            mock.patch.dict(os.environ, {core.FAKE_OUTLOOK_ENV: str(self.tmp / 'never-used.jsonl')}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.notified = []
        show = mock.patch.object(run.notify, 'show', side_effect=lambda *a: self.notified.append(a))
        show.start()
        self.addCleanup(show.stop)
        self.uninstall = mock.patch.object(run.schedules, 'uninstall').start()
        self.remove_catch_up = mock.patch.object(run.schedules, 'remove_catch_up_if_unused').start()
        self.install = mock.patch.object(run.schedules, 'install').start()
        self.addCleanup(mock.patch.stopall)

    def main(self, argv, now, outlook=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = run.main(argv, now, outlook=outlook)
        return code, out.getvalue()

    def record(self, run_id, at=datetime(2026, 12, 7, 12, 0)):
        return next(r for r in core.runs(self.state, at) if r['run_id'] == run_id)

    def events(self, event=None):
        lines = (self.state / 'history.jsonl').read_text(encoding='utf-8').splitlines()
        evs = [json.loads(line) for line in lines if line.strip()]
        return [e for e in evs if event is None or e['event'] == event]

    @staticmethod
    def run_id(output):
        first = output.splitlines()[0]
        assert first.startswith('RUN-ID: '), output
        return first[len('RUN-ID: '):]

    def atm_names(self):
        wb = load_workbook(str(self.share / 'team-ApiGateway' / 'ApiGateway-Daily-Remote-List.xlsx'))
        try:
            return [row[2] for row in wb['List'].iter_rows(min_row=2, values_only=True)]
        finally:
            wb.close()


class RunNowTests(RunnerTestCase):
    def test_run_now_prepare_then_send(self):
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        code, out = self.main(['prepare', 'daily-remote'], clock)
        self.assertEqual(code, 0, out)
        rid = self.run_id(out)
        self.assertEqual(self.record(rid)['status'], 'waiting')
        self.assertEqual([e['event'] for e in self.events()], ['prepared', 'waiting'])
        self.assertTrue((self.state / 'runs' / rid / 'plan.json').exists())
        self.assertEqual(self.atm_names(), ['رضا کریمی'])

        outlook = RecorderOutlook()
        code, out = self.main(['send', rid], clock, outlook=outlook)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.run_id(out), rid)
        self.assertEqual(len(outlook.sent), 1)
        self.assertEqual(outlook.sent[0]['Subject'], 'لیست دورکاری روزانه')
        rec = self.record(rid)
        self.assertEqual(rec['status'], 'sent')
        self.assertEqual(rec['detail'], {'sent': ['e1'], 'not_sent': [], 'not_cleared': [], 'error': None})
        self.assertEqual([e['event'] for e in self.events()], ['prepared', 'waiting', 'sending', 'sent'])
        self.assertEqual(self.atm_names(), [None])
        log = (self.state / 'runs' / rid / 'log.txt').read_text(encoding='utf-8')
        self.assertTrue(log.startswith('RUN-ID: %s' % rid))
        self.assertEqual(log.count('RUN-ID: %s' % rid), 2)  # prepare and send both log there
        self.assertEqual(self.notified, [])

    def test_send_refused_twice(self):
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        rid = self.run_id(self.main(['prepare', 'daily-remote'], clock)[1])
        outlook = RecorderOutlook()
        self.assertEqual(self.main(['send', rid], clock, outlook=outlook)[0], 0)
        code, out = self.main(['send', rid], clock, outlook=outlook)
        self.assertEqual(code, 2, out)
        self.assertIn('not waiting', out)
        self.assertEqual(len(outlook.sent), 1)
        self.assertEqual(self.record(rid)['status'], 'sent')

    def test_send_while_locked_is_refused(self):
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        rid = self.run_id(self.main(['prepare', 'daily-remote'], clock)[1])
        outlook = RecorderOutlook()
        with mock.patch.object(core, '_pid_alive', return_value=True):
            lock = self.state / 'locks' / 'daily-remote.lock'
            lock.parent.mkdir(parents=True, exist_ok=True)
            lock.write_text('999999', encoding='utf-8')
            code, out = self.main(['send', rid], clock, outlook=outlook)
            self.assertEqual(code, 2)
            self.assertIn('Already running', out)
            code, out = self.main(['prepare', 'daily-remote'], clock)
            self.assertEqual(code, 2)
            self.assertIn('Already running', out)
        lock.unlink()
        self.assertEqual(outlook.sent, [])
        self.assertEqual(self.record(rid)['status'], 'waiting')

    def test_unknown_run_refused(self):
        code, out = self.main(['send', '20261207-090000-daily-remote'], Clock(datetime(2026, 12, 7, 9, 0)))
        self.assertEqual(code, 2)
        self.assertIn('not found', out)

    def test_cancel(self):
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        rid = self.run_id(self.main(['prepare', 'daily-remote'], clock)[1])
        code, out = self.main(['cancel', rid], clock)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.record(rid)['status'], 'cancelled')
        outlook = RecorderOutlook()
        self.assertEqual(self.main(['send', rid], clock, outlook=outlook)[0], 2)
        self.assertEqual(outlook.sent, [])
        self.assertEqual(self.atm_names(), ['رضا کریمی'])

    def test_prepare_failure_records_failed(self):
        with mock.patch.object(remote_list, 'BASE_PATH', str(self.tmp / 'missing-share')):
            code, out = self.main(['prepare', 'weekend-remote'], Clock(datetime(2026, 12, 7, 9, 0)))
        self.assertEqual(code, 1)
        rid = self.run_id(out)
        rec = self.record(rid)
        self.assertEqual(rec['status'], 'failed')
        self.assertIn('Source folder unavailable', rec['detail']['error'])
        self.assertIn('Source folder unavailable', (self.state / 'runs' / rid / 'log.txt').read_text(encoding='utf-8'))

    def test_failed_send_details(self):
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        rid = self.run_id(self.main(['prepare', 'daily-remote'], clock)[1])
        code, out = self.main(['send', rid], clock, outlook=RecorderOutlook(fail_on=1))
        self.assertEqual(code, 1, out)
        detail = self.record(rid)['detail']
        self.assertEqual(detail['sent'], [])
        self.assertEqual(detail['not_sent'], ['e1'])
        self.assertIn('Outlook refused to send', detail['error'])
        self.assertEqual(len(detail['not_cleared']), 2)  # nothing cleared: both team files are listed
        self.assertEqual(self.atm_names(), ['رضا کریمی'])

    def test_changed_file_after_preview_fails_without_sending(self):
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        rid = self.run_id(self.main(['prepare', 'daily-remote'], clock)[1])
        gateway = self.share / 'team-ApiGateway' / 'ApiGateway-Daily-Remote-List.xlsx'
        gateway.write_bytes(gateway.read_bytes() + b'x')
        outlook = RecorderOutlook()
        code, out = self.main(['send', rid], clock, outlook=outlook)
        self.assertEqual(code, 2, out)
        self.assertIn('changed after the preview', out)
        self.assertEqual(outlook.sent, [])
        rec = self.record(rid)
        self.assertEqual(rec['status'], 'failed')
        self.assertIn('changed after the preview', rec['detail']['error'])

    def test_oncall_dispatch(self):
        calls = {}

        def fake_prepare(answers, run_dir, folder_path=None, **kw):
            calls['prepare'] = (answers, kw)
            Path(run_dir, 'email-1.html').write_text('<p>x</p>', encoding='utf-8')
            Path(run_dir, 'email-2.html').write_text('<p>y</p>', encoding='utf-8')
            mk = lambda i: {'id': 'e%d' % i, 'label': 'x', 'group': 'سپه', 'to': ['a@example.com'],
                            'cc': [], 'subject': 's', 'html_file': 'email-%d.html' % i, 'attachments': []}
            return {'version': 1, 'run_id': kw['run_id'], 'script': 'oncall', 'trigger': kw['trigger'],
                    'occurrence': kw['occurrence'], 'prepared_at': kw['now'].isoformat(timespec='seconds'),
                    'answers': answers, 'emails': [mk(1), mk(2)], 'blocked': [], 'clear': [],
                    'after_sending': [], 'fingerprints': []}

        def fake_clear(plan, sent_ids):
            calls['clear'] = list(sent_ids)
            return ['Columns E and J for سپه were not cleared: not every email for سپه was sent.']

        import oncall_onsite_with_archive as oncall
        answers = {'release': '12', 'live_date': '۱۶ آذر', 'banks': 'all'}
        path = self.tmp / 'answers.json'
        path.write_text(json.dumps(answers, ensure_ascii=False), encoding='utf-8')
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        with mock.patch.object(oncall, 'prepare', fake_prepare), mock.patch.object(oncall, 'clear', fake_clear):
            code, out = self.main(['prepare', 'oncall', '--answers', str(path)], clock)
            self.assertEqual(code, 0, out)
            rid = self.run_id(out)
            self.assertEqual(calls['prepare'][0], answers)
            self.assertEqual(calls['prepare'][1]['trigger'], 'run-now')
            code, out = self.main(['send', rid], clock, outlook=RecorderOutlook(fail_on=2))
        self.assertEqual(code, 1, out)
        self.assertEqual(calls['clear'], ['e1'])  # on-call clear always runs; it gates per bank
        detail = self.record(rid)['detail']
        self.assertEqual(detail['sent'], ['e1'])
        self.assertEqual(detail['not_sent'], ['e2'])
        self.assertEqual(len(detail['not_cleared']), 1)


def fake_oncall(calls, count=3):
    """prepare/clear stand-ins for the on-call module: `count` emails for one bank, clear recorded in calls."""
    def fake_prepare(answers, run_dir, folder_path=None, **kw):
        emails = []
        for i in range(1, count + 1):
            Path(run_dir, 'email-%d.html' % i).write_text('<p>%d</p>' % i, encoding='utf-8')
            emails.append({'id': 'e%d' % i, 'label': 'x', 'group': 'سپه', 'to': ['a@example.com'], 'cc': [],
                           'subject': 's', 'html_file': 'email-%d.html' % i, 'attachments': []})
        return {'version': 1, 'run_id': kw['run_id'], 'script': 'oncall', 'trigger': kw['trigger'],
                'occurrence': kw['occurrence'], 'prepared_at': kw['now'].isoformat(timespec='seconds'),
                'answers': answers, 'emails': emails, 'blocked': [], 'clear': [],
                'after_sending': [], 'fingerprints': []}

    def fake_clear(plan, sent_ids):
        calls.setdefault('clear', []).append(list(sent_ids))
        return []
    return fake_prepare, fake_clear


class InterruptedSendTests(RunnerTestCase):
    """Final fix wave: an interrupted send records what really went out; nothing is cleared."""

    def prepare_oncall(self, clock):
        path = self.tmp / 'answers.json'
        path.write_text(json.dumps({'release': '12', 'live_date': '۱۶ آذر', 'banks': 'all'}, ensure_ascii=False),
                        encoding='utf-8')
        code, out = self.main(['prepare', 'oncall', '--answers', str(path)], clock)
        self.assertEqual(code, 0, out)
        return self.run_id(out)

    def test_interrupt_on_third_email_records_the_two_sent(self):
        import oncall_onsite_with_archive as oncall
        calls = {}
        fake_prepare, fake_clear = fake_oncall(calls)
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        outlook = RecorderOutlook(interrupt_on=3)
        with mock.patch.object(oncall, 'prepare', fake_prepare), mock.patch.object(oncall, 'clear', fake_clear):
            rid = self.prepare_oncall(clock)
            code, out = self.main(['send', rid], clock, outlook=outlook)
        self.assertEqual(code, 1, out)
        self.assertEqual(len(outlook.sent), 2)
        last = self.events()[-1]
        self.assertEqual(last['event'], 'failed')
        self.assertEqual(last['sent'], ['e1', 'e2'])
        self.assertNotIn('e1', last['not_sent'])
        self.assertNotIn('e2', last['not_sent'])
        self.assertEqual(last['not_sent'], ['e3'])
        self.assertIn('nterrupted', last['error'])
        self.assertNotIn('clear', calls)  # nothing cleared after an interruption
        self.assertIn('nterrupted', (self.state / 'runs' / rid / 'log.txt').read_text(encoding='utf-8'))

    def test_send_emails_reports_partial_results_on_interrupt(self):
        run_dir = self.tmp / 'run'
        run_dir.mkdir()
        emails = []
        for i in (1, 2, 3):
            (run_dir / ('e%d.html' % i)).write_text('x', encoding='utf-8')
            emails.append({'id': 'e%d' % i, 'to': ['a@example.com'], 'html_file': 'e%d.html' % i})
        results = []
        with self.assertRaises(KeyboardInterrupt):
            core.send_emails({'emails': emails}, run_dir, RecorderOutlook(interrupt_on=3), results=results)
        self.assertEqual([(r['id'], r['ok']) for r in results], [('e1', True), ('e2', True), ('e3', False)])

    def test_sigint_is_ignored_while_sending_and_clearing(self):
        import signal
        seen = {}

        class Watching(RecorderOutlook):
            def CreateItem(self, kind):
                seen['send'] = signal.getsignal(signal.SIGINT)
                return super().CreateItem(kind)

        real_clear = remote_list.clear

        def watching_clear(plan, log=None):
            seen['clear'] = signal.getsignal(signal.SIGINT)
            return real_clear(plan, log=log)

        before = signal.getsignal(signal.SIGINT)
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        rid = self.run_id(self.main(['prepare', 'daily-remote'], clock)[1])
        with mock.patch.object(remote_list, 'clear', watching_clear):
            code, out = self.main(['send', rid], clock, outlook=Watching())
        self.assertEqual(code, 0, out)
        self.assertEqual(seen, {'send': signal.SIG_IGN, 'clear': signal.SIG_IGN})
        self.assertEqual(signal.getsignal(signal.SIGINT), before)

    def test_files_changed_during_sending_are_not_cleared(self):
        gateway = self.share / 'team-ApiGateway' / 'ApiGateway-Daily-Remote-List.xlsx'

        class Editing(RecorderOutlook):
            def CreateItem(self, kind):
                wb = load_workbook(str(gateway))
                wb['List'].cell(row=2, column=3).value = 'نام تازه'
                wb.save(str(gateway))
                wb.close()
                return super().CreateItem(kind)

        clock = Clock(datetime(2026, 12, 7, 9, 0))
        rid = self.run_id(self.main(['prepare', 'daily-remote'], clock)[1])
        outlook = Editing()
        code, out = self.main(['send', rid], clock, outlook=outlook)
        self.assertEqual(code, 1, out)
        self.assertEqual(len(outlook.sent), 1)
        self.assertEqual(self.atm_names(), ['نام تازه'])  # not cleared
        detail = self.record(rid)['detail']
        self.assertEqual(self.record(rid)['status'], 'failed')
        self.assertEqual(detail['sent'], ['e1'])
        self.assertEqual(detail['changed_during_send'], [str(gateway)])
        self.assertTrue(any('files changed during sending; not cleared' in item for item in detail['not_cleared']))
        log = (self.state / 'runs' / rid / 'log.txt').read_text(encoding='utf-8')
        self.assertIn('files changed during sending; not cleared', log)

    def test_fake_outlook_is_announced_in_the_log(self):
        fake = self.tmp / 'fake-outlook.jsonl'
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        with mock.patch.dict(os.environ, {core.FAKE_OUTLOOK_ENV: str(fake)}):
            code, out = self.main(['prepare', 'daily-remote'], clock)
            rid = self.run_id(out)
            self.assertIn('FAKE OUTLOOK: %s - nothing is really sent' % fake, out)
            code, out = self.main(['send', rid], clock)  # no outlook given: the env recorder is used
        self.assertEqual(code, 0, out)
        line = 'FAKE OUTLOOK: %s - nothing is really sent' % fake
        self.assertIn(line, out)
        self.assertEqual(len(fake.read_text(encoding='utf-8').splitlines()), 1)
        self.assertEqual((self.state / 'runs' / rid / 'log.txt').read_text(encoding='utf-8').count(line), 2)

    def test_real_outlook_has_no_fake_notice(self):
        clock = Clock(datetime(2026, 12, 7, 9, 0))
        with mock.patch.dict(os.environ):
            os.environ.pop(core.FAKE_OUTLOOK_ENV, None)
            code, out = self.main(['prepare', 'daily-remote'], clock)
        self.assertEqual(code, 0, out)
        self.assertNotIn('FAKE OUTLOOK', out)


class ScheduledTests(RunnerTestCase):
    def save(self, **kw):
        s = schedule(**kw)
        sch.save(self.state, {s['script']: s})
        return s

    def test_scheduled_with_ask_waits_and_notifies(self):
        self.save(ask=True)
        code, out = self.main(['scheduled', 'daily-remote'], Clock(datetime(2026, 12, 7, 8, 0, 5)))
        self.assertEqual(code, 0, out)
        rid = self.run_id(out)
        rec = self.record(rid)
        self.assertEqual(rec['status'], 'waiting')
        self.assertEqual(rec['trigger'], 'scheduled')
        self.assertEqual(rec['occurrence'], '2026-12-07T08:00:00')
        self.assertEqual(len(self.notified), 1)
        title, text, open_args = self.notified[0]
        self.assertEqual(text, 'Daily remote list: 1 email ready — review and approve')
        self.assertEqual(open_args, ['--automation', '--run', rid])
        self.assertEqual(self.atm_names(), ['رضا کریمی'])
        # The same occurrence is not prepared twice.
        code, out = self.main(['scheduled', 'daily-remote'], Clock(datetime(2026, 12, 7, 8, 30)))
        self.assertEqual(code, 0, out)
        self.assertEqual(len(self.events('prepared')), 1)
        self.assertEqual(len(self.notified), 1)

    def test_scheduled_without_ask_sends(self):
        self.save(ask=False)
        outlook = RecorderOutlook()
        code, out = self.main(['scheduled', 'daily-remote'], Clock(datetime(2026, 12, 7, 8, 0, 5)), outlook=outlook)
        self.assertEqual(code, 0, out)
        rid = self.run_id(out)
        self.assertEqual(self.record(rid)['status'], 'sent')
        self.assertEqual(len(outlook.sent), 1)
        self.assertEqual(self.atm_names(), [None])
        self.assertEqual(self.notified, [])
        self.assertTrue(all(e.get('occurrence') == '2026-12-07T08:00:00' for e in self.events()))

    def test_scheduled_handles_only_its_own_script(self):
        sch.save(self.state, {'weekend-remote': schedule(script='weekend-remote')})
        code, out = self.main(['scheduled', 'daily-remote'], Clock(datetime(2026, 12, 7, 8, 0, 5)))
        self.assertEqual(code, 0, out)
        self.assertFalse((self.state / 'history.jsonl').exists())

    def test_catch_up_marks_missed_once(self):
        self.save(created_at='2026-12-05T00:00:00')
        code, out = self.main(['catch-up'], Clock(datetime(2026, 12, 7, 7, 0)))
        self.assertEqual(code, 0, out)
        missed = self.events('missed')
        self.assertEqual(sorted(e['occurrence'] for e in missed), ['2026-12-05T08:00:00', '2026-12-06T08:00:00'])
        self.assertEqual(len(self.notified), 1)
        self.assertEqual(self.notified[0][1], 'Daily remote list missed its 08:00 run (PC off or signed out)')
        self.assertEqual(self.record(missed[-1]['run_id'])['status'], 'missed')
        code, out = self.main(['catch-up'], Clock(datetime(2026, 12, 7, 7, 30)))
        self.assertEqual(code, 0, out)
        self.assertEqual(len(self.events('missed')), 2)
        self.assertEqual(len(self.notified), 1)
        self.assertEqual(self.events('prepared'), [])

    def test_failed_send_not_retried_by_catch_up(self):
        self.save(ask=False, created_at='2026-12-07T00:00:00')
        outlook = RecorderOutlook(fail_on=1)
        code, out = self.main(['scheduled', 'daily-remote'], Clock(datetime(2026, 12, 7, 8, 0, 5)), outlook=outlook)
        self.assertEqual(code, 1, out)
        rid = self.run_id(out)
        self.assertEqual(self.record(rid)['status'], 'failed')
        self.assertEqual(len(self.notified), 1)
        self.assertEqual(self.notified[0][1], 'Daily remote list failed at 08:00 — open PI Planner for details')
        self.assertEqual(self.notified[0][2], ['--automation', '--run', rid])
        retry = RecorderOutlook()
        code, out = self.main(['catch-up'], Clock(datetime(2026, 12, 7, 9, 0)), outlook=retry)
        self.assertEqual(code, 0, out)
        self.assertEqual(retry.sent, [])
        self.assertEqual(len(self.events('prepared')), 1)
        self.assertEqual(len(self.notified), 1)

    def test_scheduled_prepare_failure_notifies(self):
        self.save(ask=True)
        with mock.patch.object(remote_list, 'BASE_PATH', str(self.tmp / 'missing-share')):
            code, out = self.main(['scheduled', 'daily-remote'], Clock(datetime(2026, 12, 7, 8, 0, 5)))
        self.assertEqual(code, 1, out)
        rid = self.run_id(out)
        self.assertEqual(self.record(rid)['status'], 'failed')
        self.assertEqual(self.notified[0][1], 'Daily remote list failed at 08:00 — open PI Planner for details')

    def test_once_schedule_removed_after_run(self):
        sch.save(self.state, {
            'daily-remote': schedule(repeat='once', date='2026-12-07', ask=True),
            'weekend-remote': schedule(script='weekend-remote', repeat='weekly', days=['fri']),
        })
        code, out = self.main(['scheduled', 'daily-remote'], Clock(datetime(2026, 12, 7, 8, 0, 5)))
        self.assertEqual(code, 0, out)
        self.assertEqual(list(sch.load(self.state)), ['weekend-remote'])
        self.uninstall.assert_called_once_with(run.ROOT, 'daily-remote')
        self.remove_catch_up.assert_called_once_with(run.ROOT, sch.load(self.state))
        self.assertEqual(self.record(self.run_id(out))['status'], 'waiting')

    def test_once_schedule_removed_after_missed(self):
        sch.save(self.state, {'daily-remote': schedule(repeat='once', date='2026-12-06', created_at='2026-12-05T10:00:00')})
        code, out = self.main(['catch-up'], Clock(datetime(2026, 12, 7, 7, 0)))
        self.assertEqual(code, 0, out)
        self.assertEqual(sch.load(self.state), {})
        self.uninstall.assert_called_once_with(run.ROOT, 'daily-remote')
        self.remove_catch_up.assert_called_once_with(run.ROOT, {})
        self.assertEqual(len(self.events('missed')), 1)


class NotifyTests(unittest.TestCase):
    def test_click_opens_menu(self):
        with mock.patch.object(notify, '_balloon', return_value=True), \
                mock.patch.object(notify, 'open_menu') as open_menu:
            notify.show('PI Planner', 'hello', ['--automation'])
        open_menu.assert_called_once_with(['--automation'])

    def test_no_click_does_not_open_menu(self):
        with mock.patch.object(notify, '_balloon', return_value=False), \
                mock.patch.object(notify, 'open_menu') as open_menu:
            notify.show('PI Planner', 'hello', ['--automation'])
        open_menu.assert_not_called()

    @unittest.skipUnless(os.name == 'nt', 'Windows only')
    def test_balloon_failure_opens_menu_directly(self):
        import win32gui
        with mock.patch.object(win32gui, 'Shell_NotifyIcon', side_effect=OSError('no tray')), \
                mock.patch.object(notify.shutil, 'which', lambda name: 'C:\\py\\%s.exe' % name), \
                mock.patch.object(notify.subprocess, 'Popen') as popen:
            notify.show('PI Planner', 'hello', ['--automation', '--run', 'x'])
        popen.assert_called_once()
        args = popen.call_args[0][0]
        self.assertTrue(str(args[-4]).endswith('pi-planner-menu.pyw'), args)
        self.assertEqual(args[-3:], ['--automation', '--run', 'x'])


if __name__ == '__main__':
    unittest.main()
