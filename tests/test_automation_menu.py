"""The start menu's Automation entry and screen (Task 7): the badge, the script rows, the banner, History,
Run now and the on-call answers form. A real Tk root (withdrawn), a temporary state folder and a fake child
process: the real runner, Outlook and Task Scheduler are never started."""
import importlib.machinery
import importlib.util
import json
import queue
import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'automation'))
import automation_core as core
import schedules

try:
    import tkinter as tk
except ImportError:  # pragma: no cover
    tk = None


def load_menu():
    loader = importlib.machinery.SourceFileLoader('pi_planner_menu_t7', str(ROOT / 'desktop' / 'pi-planner-menu.pyw'))
    spec = importlib.util.spec_from_loader('pi_planner_menu_t7', loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


NOW = datetime(2026, 12, 8, 10, 0, 0)


class FakeChild:
    """Stands in for Child: records the command, ends at once with the given output and exit code."""
    created = []
    output_text = ''
    code = 0

    def __init__(self, action, command=None):
        self.action = action
        self.command = command
        self.output = queue.Queue()
        self.output.put(type(self).output_text)
        self.output.put(None)
        self.process = SimpleNamespace(returncode=type(self).code, pid=1)
        self.stop_requested = False
        self.forced = False
        self.answers_file = None
        if command and '--answers' in command[0]:
            path = command[0][command[0].index('--answers') + 1]
            self.answers_file = json.loads(Path(path).read_text(encoding='utf-8'))
        type(self).created.append(self)

    def start(self):
        pass

    def running(self):
        return False

    def finish(self):
        pass


def add_run(state, script, events, plan=None, run_id=None):
    run_id = run_id or '%s-%s' % (NOW.strftime('%Y%m%d-%H%M%S'), script)
    if plan is not None:
        core.write_plan(Path(state) / 'runs' / run_id, dict(plan, run_id=run_id, script=script))
    for event, at, detail in events:
        core.append_event(state, run_id, script, event, datetime.strptime(at, '%Y-%m-%dT%H:%M:%S'), **detail)
    return run_id


class MenuBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = load_menu()

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.state = Path(self.folder.name) / 'state'
        self.state.mkdir()
        self.runtime = Path(self.folder.name) / 'python.exe'
        self.runtime.write_text('x')
        self.root = tk.Tk()
        self.root.withdraw()
        FakeChild.created = []
        FakeChild.output_text = ''
        FakeChild.code = 0

    def tearDown(self):
        try:
            self.root.destroy()
        except tk.TclError:
            pass
        self.folder.cleanup()

    def menu(self, **options):
        options.setdefault('state', self.state)
        options.setdefault('now', lambda: NOW)
        options.setdefault('runtime_python', self.runtime)
        options.setdefault('child_factory', FakeChild)
        menu = self.module.StartMenu(self.root, **options)
        menu.task_installed = lambda script: True
        return menu

    def pump(self, menu):
        for _ in range(60):
            self.root.update()
            if menu.child is None:
                return
            time.sleep(0.03)
        self.fail('the run panel did not finish')

    def waiting_oncall(self, at='2026-12-08T09:00:00'):
        return add_run(self.state, 'oncall', [('prepared', at, {'trigger': 'scheduled'}), ('waiting', at, {})],
                       plan={'emails': [{'id': 'e%d' % i} for i in range(5)], 'prepared_at': at,
                             'trigger': 'scheduled',
                             'answers': {'release': '2603', 'live_date': '۱۷ آذر', 'banks': ['ملت']}})


@unittest.skipIf(tk is None, 'tkinter is not available')
class MenuTest(MenuBase):
    # ---- main menu ----
    def test_main_menu_has_single_automation_entry_with_badge(self):
        self.waiting_oncall()
        menu = self.menu()
        keys = {action: choice['key'] for action, choice in self.module.CHOICES.items()}
        self.assertEqual(keys['automation'], '6')
        for old in ('daily-remote', 'weekend-remote', 'oncall'):
            self.assertNotIn(old, self.module.CHOICES)
        self.assertEqual(menu.automation_badge.cget('text'), '1 waiting for you')

    def test_no_badge_when_nothing_waits(self):
        menu = self.menu()
        self.assertIsNone(menu.automation_badge)
        yesterday = add_run(self.state, 'oncall', [('prepared', '2026-12-07T09:00:00', {}),
                                                   ('waiting', '2026-12-07T09:00:00', {})],
                            run_id='20261207-090000-oncall')
        menu.show_menu()
        self.assertIsNone(menu.automation_badge, 'an expired run is not waiting')

    def test_persian_date_is_embedded_right_to_left_for_tk(self):
        # In a left-to-right line Tk put the day at the left of the month; the right-to-left embedding makes it
        # read «۱۷ آذر». The logical text of schedules.persian_date is unchanged.
        self.assertEqual(self.module.persian_display(NOW.date()), '‫۱۷ آذر‬')
        self.assertEqual(schedules.persian_date(NOW.date()), '۱۷ آذر')

    def test_command_line_options(self):
        options = self.module.startup_options(['--automation', '--run', 'abc', 'Start.bat'])
        self.assertTrue(options['automation'])
        self.assertEqual(options['run'], 'abc')
        self.assertEqual(options['starter'], Path('Start.bat'))
        self.assertEqual(self.module.startup_options([])['run'], None)

    def test_runner_command_uses_bundled_runtime(self):
        cmd = self.module.runner_command(['send', 'x'])
        self.assertEqual(cmd, [str(self.module.RUNTIME_PYTHON), '-B',
                               str(ROOT / 'automation' / 'run.py'), 'send', 'x'])
        self.assertEqual(self.module.RUNTIME_PYTHON, ROOT / 'automation' / 'runtime' / 'python' / 'python.exe')

    # ---- the screen ----
    def test_automation_rows_show_next_and_last(self):
        add_run(self.state, 'daily-remote', [('prepared', '2026-12-08T08:00:00', {'trigger': 'scheduled'}),
                                             ('waiting', '2026-12-08T08:00:00', {}),
                                             ('sending', '2026-12-08T08:01:00', {}),
                                             ('sent', '2026-12-08T08:02:00', {'sent': ['e1']})],
                plan={'emails': [{'id': 'e1'}], 'prepared_at': '2026-12-08T08:00:00', 'trigger': 'scheduled'})
        schedules.save(self.state, {
            'daily-remote': {'script': 'daily-remote', 'repeat': 'daily', 'days': [], 'date': None,
                             'time': '08:00', 'ask': False, 'answers': None, 'created_at': '2026-11-01T09:00:00'},
            'oncall': {'script': 'oncall', 'repeat': 'weekly', 'days': ['sat'], 'date': None, 'time': '09:00',
                       'ask': True, 'created_at': '2026-11-01T09:00:00',
                       'answers': {'release': '2603', 'live_date': 'جمعه ۱۶ مرداد', 'banks': ['ملت']}}})
        menu = self.menu()
        menu.show_automation()
        daily = menu.automation_rows['daily-remote']
        self.assertIn('Next: Wed 9 Dec 08:00 (‫۱۸ آذر‬)', daily['text'])
        self.assertIn('sends by itself', daily['text'])
        self.assertIn('Last: Tue 8 Dec 08:00 (‫۱۷ آذر‬) ✓ 1 email sent', daily['text'])
        self.assertEqual(daily['tone'], 'ok')
        oncall = menu.automation_rows['oncall']
        self.assertIn('release 2603', oncall['text'])
        self.assertIn('ملت', oncall['text'])
        self.assertIn('asks before sending', oncall['text'])
        self.assertEqual(menu.automation_rows['weekend-remote']['text'], 'Not scheduled · Last: never run')

    def test_schedule_not_installed_warns(self):
        schedules.save(self.state, {'daily-remote': {
            'script': 'daily-remote', 'repeat': 'daily', 'days': [], 'date': None, 'time': '08:00', 'ask': True,
            'answers': None, 'created_at': '2026-11-01T09:00:00'}})
        menu = self.menu()
        menu.task_installed = lambda script: False
        menu.show_automation()
        self.assertIn('Schedule not active — open Schedule… and Save',
                      menu.automation_rows['daily-remote']['text'])

    def test_banner_for_waiting_run_only(self):
        waiting = self.waiting_oncall()
        expired = add_run(self.state, 'daily-remote', [('prepared', '2026-12-07T08:00:00', {'trigger': 'scheduled'}),
                                                       ('waiting', '2026-12-07T08:00:00', {})],
                          run_id='20261207-080000-daily-remote',
                          plan={'emails': [{'id': 'e1'}], 'prepared_at': '2026-12-07T08:00:00'})
        menu = self.menu()
        menu.show_automation()
        self.assertEqual([run for run, _text in menu.banners], [waiting])
        self.assertEqual(menu.banners[0][1],
                         'On-call / on-site list prepared 5 emails at 09:00 and is waiting for you.')
        history = dict(menu.history_rows)
        self.assertIn('Expired', history[expired])
        self.assertIn('Waiting', history[waiting])

    def test_history_shows_newest_50_and_clicking_opens_the_run(self):
        for index in range(55):
            at = '2026-11-%02dT08:00:00' % (index % 28 + 1)
            add_run(self.state, 'daily-remote', [('prepared', at, {}), ('missed', at, {})],
                    run_id='%s-daily-remote-%d' % (at.replace('-', '').replace(':', '').replace('T', '-'), index))
        menu = self.menu()
        menu.show_automation()
        self.assertEqual(len(menu.history_rows), 50)
        with patch.object(menu, 'open_review') as review:
            menu.open_history(menu.history_rows[0][0])
        review.assert_called_once_with(menu.history_rows[0][0])

    def test_runtime_missing_disables_actions(self):
        menu = self.menu(runtime_python=Path(self.folder.name) / 'missing' / 'python.exe')
        menu.show_automation()
        self.assertIn('The automation runtime is missing from this PI Planner folder.',
                      menu.automation_note.cget('text'))
        for script in core.SCRIPTS:
            self.assertEqual(str(menu.run_buttons[script].cget('state')), 'disabled')
            self.assertEqual(str(menu.schedule_buttons[script].cget('state')), 'disabled')

    def test_damaged_schedules_file_is_shown(self):
        (self.state / 'schedules.json').write_text('{not json', encoding='utf-8')
        menu = self.menu()
        menu.show_automation()
        self.assertTrue(menu.automation_error.cget('text').startswith('The schedules file is damaged: '))

    def test_screen_refreshes_when_shown_again(self):
        menu = self.menu()
        menu.show_automation()
        self.assertEqual(menu.banners, [])
        self.waiting_oncall()
        menu.show_menu()
        menu.show_automation()
        self.assertEqual(len(menu.banners), 1)
        self.assertIsNotNone(menu.automation_refresh_job)

    def test_review_and_approve_opens_review(self):
        run = self.waiting_oncall()
        menu = self.menu()
        menu.show_automation()
        with patch.object(menu, 'open_review') as review:
            menu.banner_buttons[run].invoke()
        review.assert_called_once_with(run)

    def test_show_run_log_shows_the_run_log(self):
        run = self.waiting_oncall()
        (self.state / 'runs' / run / 'log.txt').write_text('hello log', encoding='utf-8')
        menu = self.menu()
        menu.show_run_log(run)
        self.assertIn('hello log', menu.log.get('1.0', 'end'))

    # ---- run now ----
    def test_run_now_starts_runner_prepare(self):
        FakeChild.output_text = 'RUN-ID: x\nWaiting for approval (expires at midnight).\n'
        menu = self.menu()
        menu.show_automation()
        with patch.object(menu, 'open_review') as review:
            menu.run_now('daily-remote')
            self.pump(menu)
        self.assertEqual(FakeChild.created[0].command[0],
                         self.module.runner_command(['prepare', 'daily-remote', '--trigger', 'run-now']))
        review.assert_called_once_with('x')

    def test_run_now_failure_stays_on_panel(self):
        FakeChild.output_text = 'RUN-ID: y\nPrepare failed: boom\n'
        FakeChild.code = 1
        menu = self.menu()
        with patch.object(menu, 'open_review') as review:
            menu.run_now('daily-remote')
            self.pump(menu)
        review.assert_not_called()
        self.assertIn('Prepare failed: boom', menu.log.get('1.0', 'end'))
        self.assertIn('Failed', menu.status.cget('text'))

    def test_run_now_already_running_says_so(self):
        FakeChild.output_text = 'Already running: Daily remote list\n'
        FakeChild.code = 2
        menu = self.menu()
        with patch.object(menu, 'open_review') as review:
            menu.run_now('daily-remote')
            self.pump(menu)
        review.assert_not_called()
        self.assertIn('Already running', menu.status.cget('text'))

    def test_oncall_run_now_asks_answers_first(self):
        FakeChild.output_text = 'RUN-ID: z\n'
        answers = {'release': '2603', 'live_date': '۱۷ آذر', 'banks': ['ملت']}
        menu = self.menu()
        with patch.object(menu, 'ask_oncall_answers', return_value=answers), \
                patch.object(menu, 'open_review') as review:
            menu.run_now('oncall')
            self.pump(menu)
        child = FakeChild.created[0]
        self.assertEqual(child.answers_file, answers)
        args = child.command[0]
        self.assertEqual(args[3:5], ['prepare', 'oncall'])
        self.assertEqual(args[-2:], ['--trigger', 'run-now'])
        review.assert_called_once_with('z')

    def test_oncall_run_now_cancelled_starts_nothing(self):
        menu = self.menu()
        with patch.object(menu, 'ask_oncall_answers', return_value=None):
            menu.run_now('oncall')
        self.assertEqual(FakeChild.created, [])

    # ---- the answers form ----
    def test_oncall_form_validates_and_collects(self):
        form = self.module.OncallAnswersForm(self.root, self.menu_for_form(), suggestions=['ملت', 'سپه'])
        form.release.insert(0, '12a')
        form.live_date.insert(0, 'soon')
        self.assertIn('Release number: digits only (up to 10).', form.errors())
        self.assertIn('Banks: choose All banks or at least one bank.', form.errors())
        form.release.delete(0, 'end')
        form.release.insert(0, '2603')
        form.live_date.delete(0, 'end')
        form.live_date.insert(0, 'جمعه  ۱۶ مرداد')
        form.add_bank('ملت')
        form.add_bank('ملت')
        form.add_bank('سپه')
        self.assertEqual(form.errors(), [])
        self.assertEqual(form.answers(), {'release': '2603', 'live_date': 'جمعه ۱۶ مرداد',
                                          'banks': ['ملت', 'سپه']})
        form.set_all(True)
        self.assertEqual(form.answers()['banks'], 'all')

    def test_oncall_form_prefills_answers(self):
        form = self.module.OncallAnswersForm(
            self.root, self.menu_for_form(),
            answers={'release': '1', 'live_date': '۱۲ تیر', 'banks': ['ملت']})
        self.assertEqual(form.answers(), {'release': '1', 'live_date': '۱۲ تیر', 'banks': ['ملت']})

    def test_bank_suggestions_come_from_newest_oncall_plan(self):
        add_run(self.state, 'oncall', [('prepared', '2026-12-07T09:00:00', {}), ('sent', '2026-12-07T09:30:00', {})],
                run_id='20261207-090000-oncall',
                plan={'emails': [{'id': 'e1', 'group': 'سپه'}, {'id': 'e2', 'group': 'ملت'}],
                      'blocked': [{'label': 'x', 'group': 'پاسارگاد', 'extra': 1}], 'prepared_at': '2026-12-07T09:00:00'})
        self.assertEqual(self.menu().oncall_bank_suggestions(), sorted(['پاسارگاد', 'سپه', 'ملت']))

    def menu_for_form(self):
        return self.menu()


@unittest.skipIf(tk is None, 'tkinter is not available')
class ScheduleWindowTest(MenuBase):
    """The Schedule window (Task 8). schedules.install/uninstall/... are always patched: no real task is made."""

    def window(self, script='daily-remote', existing=None, menu=None):
        menu = menu or self.menu()
        window = self.module.ScheduleWindow(menu, script, existing)
        return menu, window

    def patched(self):
        names = ('install', 'uninstall', 'ensure_catch_up', 'remove_catch_up_if_unused')
        mocks = {}
        for name in names:
            patcher = patch.object(schedules, name)
            mocks[name] = patcher.start()
            self.addCleanup(patcher.stop)
        return mocks

    def fill_oncall(self, window):
        form = window.oncall_form
        form.release.insert(0, '2603')
        form.live_date.insert(0, 'جمعه ۱۶ مرداد')
        form.add_bank('ملت')

    def test_schedule_defaults(self):
        _menu, window = self.window()
        values = window.values()
        self.assertEqual((values['repeat'], values['days'], values['time'], values['ask'], values['answers']),
                         ('weekly', ['sat', 'sun', 'mon', 'tue', 'wed'], '08:00', True, None))
        self.assertIsNone(values['date'])

    def test_oncall_defaults_to_once_tomorrow_when_time_passed(self):
        _menu, window = self.window('oncall')  # NOW is 10:00, so 09:00 today has gone
        values = window.values()
        self.assertEqual((values['repeat'], values['date'], values['time'], values['ask']),
                         ('once', '2026-12-09', '09:00', True))
        self.assertIn('(', window.date_persian.cget('text'))
        self.assertIn('۱۸ آذر', window.date_persian.cget('text'))

    def test_oncall_default_date_is_today_when_time_is_ahead(self):
        menu = self.menu(now=lambda: datetime(2026, 12, 8, 7, 0, 0))
        _menu, window = self.window('oncall', menu=menu)
        self.assertEqual(window.values()['date'], '2026-12-08')

    def test_oncall_requires_answers(self):
        mocks = self.patched()
        _menu, window = self.window('oncall')
        self.assertFalse(window.save())
        text = window.answers_error.cget('text')
        self.assertIn('Release number', text)
        self.assertIn('Banks', text)
        self.assertEqual(window.answers_error.winfo_manager(), 'pack', 'the message is displayed')
        mocks['install'].assert_not_called()
        self.assertEqual(schedules.load(self.state), {})

    def test_errors_show_under_their_field(self):
        mocks = self.patched()
        _menu, window = self.window()
        window.days.clear()
        window.time_var.set('8am')
        self.assertFalse(window.save())
        self.assertIn('at least one day', window.field_errors['days'].cget('text'))
        self.assertIn('HH:MM', window.field_errors['time'].cget('text'))
        for key in ('days', 'time'):
            self.assertEqual(window.field_errors[key].winfo_manager(), 'pack', key)
        mocks['install'].assert_not_called()

    def test_next_run_label_has_persian_date(self):
        _menu, window = self.window()
        self.assertEqual(window.next_label.cget('text'), 'Next run: Wed 9 Dec 08:00 (‫۱۸ آذر‬)')
        self.assertIn('same day', window.next_note.cget('text'))
        window.toggle_day('wed')
        window.toggle_day('thu')
        self.assertIn('Thu 10 Dec 08:00 (‫۱۹ آذر‬)', window.next_label.cget('text'))
        window.time_var.set('11:30')
        window.set_repeat('once')
        window.date_var.set('2026-12-12')
        self.assertEqual(window.next_label.cget('text'), 'Runs once: Sat 12 Dec 11:30 (‫۲۱ آذر‬).')
        self.assertEqual(window.next_note.cget('text'), 'Same-day catch-up only.')
        self.assertIn('۲۱ آذر ۱۴۰۵', window.date_persian.cget('text'))

    def test_ask_caption_follows_time(self):
        _menu, window = self.window()
        window.time_var.set('07:15')
        self.assertEqual(window.ask_note.cget('text'),
                         'At 07:15 it prepares the email and waits for your approval. Unchecked: it sends by itself.')
        _menu, oncall = self.window('oncall')
        self.assertEqual(oncall.ask_note.cget('text'),
                         'Unchecked: it sends at 09:00 with these answers and nobody there '
                         '(this replaces typing SEND).')

    def test_save_installs_then_writes(self):
        mocks = self.patched()
        order = []
        mocks['install'].side_effect = lambda *a: order.append(('install', json.dumps(schedules.load(self.state))))
        mocks['ensure_catch_up'].side_effect = lambda *a: order.append(('ensure', None))
        menu, window = self.window()
        window.toggle_day('thu')
        self.assertTrue(window.save())
        self.assertEqual([name for name, _ in order], ['install', 'ensure'])
        self.assertEqual(order[0][1], '{}', 'schedules.json is written after install')
        root, schedule, python = mocks['install'].call_args[0]
        self.assertEqual(python, self.runtime)
        self.assertEqual(schedule['days'], ['sat', 'sun', 'mon', 'tue', 'wed', 'thu'])
        saved = schedules.load(self.state)['daily-remote']
        self.assertEqual(saved, schedule)
        self.assertEqual(saved['created_at'], '2026-12-08T10:00:00')
        self.assertFalse(window.winfo_exists())

    def test_edit_of_answers_or_ask_keeps_created_at_and_prefills(self):
        self.patched()
        existing = {'script': 'oncall', 'repeat': 'weekly', 'days': ['sat'], 'date': None, 'time': '09:30',
                    'ask': False, 'created_at': '2026-11-01T09:00:00',
                    'answers': {'release': '2603', 'live_date': 'جمعه ۱۶ مرداد', 'banks': ['ملت']}}
        _menu, window = self.window('oncall', existing)
        self.assertEqual(window.oncall_form.answers(), existing['answers'])
        self.assertEqual((window.values()['days'], window.values()['time'], window.values()['ask']),
                         (['sat'], '09:30', False))
        # Only the answers and "Ask me before sending" change: the schedule's history is kept.
        window.ask_var.set(True)
        window.oncall_form.release.delete(0, 'end')
        window.oncall_form.release.insert(0, '2604')
        self.assertTrue(window.save())
        saved = schedules.load(self.state)['oncall']
        self.assertEqual((saved['ask'], saved['answers']['release']), (True, '2604'))
        self.assertEqual(saved['created_at'], '2026-11-01T09:00:00')

    def test_edit_of_when_restarts_created_at(self):
        # Daily 15:00 since 1 Nov, edited at 10:00 on 8 Dec to 09:00: no fake missed runs and no 09:00 run today.
        self.patched()
        existing = {'script': 'daily-remote', 'repeat': 'daily', 'days': [], 'date': None, 'time': '15:00',
                    'ask': True, 'answers': None, 'created_at': '2026-11-01T09:00:00'}
        _menu, window = self.window('daily-remote', existing)
        window.time_var.set('09:00')
        self.assertTrue(window.save())
        saved = schedules.load(self.state)['daily-remote']
        self.assertEqual(saved['created_at'], '2026-12-08T10:00:00')
        self.assertEqual(schedules.pending(saved, set(), datetime(2026, 12, 8, 13, 0)), [])
        self.assertEqual(schedules.next_run(saved, datetime(2026, 12, 8, 13, 0)), datetime(2026, 12, 9, 9, 0))
        for change in (lambda w: w.set_repeat('daily'), lambda w: w.toggle_day('thu'),
                       lambda w: (w.set_repeat('once'), w.date_var.set('2026-12-20'))):
            _menu, window = self.window('daily-remote', dict(existing, repeat='weekly', days=['sat']))
            change(window)
            self.assertEqual(window.values()['created_at'], '2026-12-08T10:00:00')
        _menu, window = self.window('daily-remote', dict(existing, repeat='weekly', days=['sat', 'mon']))
        self.assertEqual(window.values()['created_at'], '2026-11-01T09:00:00')  # nothing changed

    def test_oncall_saves_answers(self):
        mocks = self.patched()
        _menu, window = self.window('oncall')
        self.fill_oncall(window)
        self.assertTrue(window.save())
        saved = schedules.load(self.state)['oncall']
        self.assertEqual(saved['answers'], {'release': '2603', 'live_date': 'جمعه ۱۶ مرداد', 'banks': ['ملت']})
        self.assertEqual((saved['repeat'], saved['date']), ('once', '2026-12-09'))

    def test_install_failure_saves_nothing(self):
        mocks = self.patched()
        mocks['install'].side_effect = RuntimeError('Access is denied')
        _menu, window = self.window()
        with patch.object(self.module.messagebox, 'showerror') as error:
            self.assertFalse(window.save())
        self.assertIn('Access is denied', error.call_args[0][1])
        self.assertEqual(schedules.load(self.state), {})
        mocks['ensure_catch_up'].assert_not_called()
        self.assertTrue(window.winfo_exists())

    def test_catch_up_failure_uninstalls_the_new_task_and_saves_nothing(self):
        mocks = self.patched()
        mocks['ensure_catch_up'].side_effect = RuntimeError('no catch-up')
        _menu, window = self.window()
        with patch.object(self.module.messagebox, 'showerror') as error:
            self.assertFalse(window.save())
        mocks['uninstall'].assert_called_once_with(self.module.ROOT, 'daily-remote')
        self.assertIn('no catch-up', error.call_args[0][1])
        self.assertEqual(schedules.load(self.state), {})

    def test_remove_uninstalls(self):
        mocks = self.patched()
        keep = {'script': 'weekend-remote', 'repeat': 'daily', 'days': [], 'date': None, 'time': '08:00',
                'ask': True, 'answers': None, 'created_at': '2026-11-01T09:00:00'}
        mine = dict(keep, script='daily-remote')
        schedules.save(self.state, {'daily-remote': mine, 'weekend-remote': keep})
        _menu, window = self.window('daily-remote', mine)
        with patch.object(self.module.messagebox, 'askyesno', return_value=True) as ask:
            window.remove()
        self.assertEqual(ask.call_args[1]['default'], 'no')
        mocks['uninstall'].assert_called_once_with(self.module.ROOT, 'daily-remote')
        self.assertEqual(list(schedules.load(self.state)), ['weekend-remote'])
        mocks['remove_catch_up_if_unused'].assert_called_once_with(self.module.ROOT, {'weekend-remote': keep})
        self.assertFalse(window.winfo_exists())

    def test_remove_declined_changes_nothing(self):
        mocks = self.patched()
        mine = {'script': 'daily-remote', 'repeat': 'daily', 'days': [], 'date': None, 'time': '08:00',
                'ask': True, 'answers': None, 'created_at': '2026-11-01T09:00:00'}
        schedules.save(self.state, {'daily-remote': mine})
        _menu, window = self.window('daily-remote', mine)
        with patch.object(self.module.messagebox, 'askyesno', return_value=False):
            window.remove()
        mocks['uninstall'].assert_not_called()
        self.assertIn('daily-remote', schedules.load(self.state))
        self.assertTrue(window.winfo_exists())

    def test_errors_are_displayed_and_cleared(self):
        self.patched()
        _menu, window = self.window()
        window.time_var.set('99:99')
        self.assertFalse(window.save())
        self.assertEqual(window.field_errors['time'].winfo_manager(), 'pack')
        window.time_var.set('09:00')
        window.show_errors(window.errors())
        self.assertEqual(window.field_errors['time'].winfo_manager(), '')

    def test_once_past_date_error_is_displayed(self):
        self.patched()
        _menu, window = self.window()
        window.set_repeat('once')
        window.date_var.set('2026-12-01')
        self.assertFalse(window.save())
        self.assertEqual(window.field_errors['date'].winfo_manager(), 'pack')

    def test_persian_digits_and_short_date_are_normalised(self):
        mocks = self.patched()
        _menu, window = self.window()
        window.set_repeat('once')
        window.date_var.set('۲۰۲۷-۱-۳')
        window.time_var.set('۹:۰۵')
        self.assertIn('۱۳ دی ۱۴۰۵', window.date_persian.cget('text'))
        self.assertTrue(window.save())
        saved = mocks['install'].call_args[0][1]
        self.assertEqual((saved['date'], saved['time']), ('2027-01-03', '09:05'))
        self.assertEqual(schedules.load(self.state)['daily-remote']['date'], '2027-01-03')

    def test_short_ascii_date_and_time(self):
        mocks = self.patched()
        _menu, window = self.window()
        window.set_repeat('once')
        window.date_var.set('2027-1-3')
        window.time_var.set('٩:٣٠')
        self.assertTrue(window.save())
        saved = mocks['install'].call_args[0][1]
        self.assertEqual((saved['date'], saved['time']), ('2027-01-03', '09:30'))

    def existing_daily(self):
        mine = {'script': 'daily-remote', 'repeat': 'daily', 'days': [], 'date': None, 'time': '07:00',
                'ask': True, 'answers': None, 'created_at': '2026-11-01T09:00:00'}
        schedules.save(self.state, {'daily-remote': mine})
        return mine

    def test_edit_failure_restores_the_previous_task(self):
        mocks = self.patched()
        mine = self.existing_daily()
        mocks['ensure_catch_up'].side_effect = RuntimeError('boom')
        _menu, window = self.window('daily-remote', mine)
        window.time_var.set('06:00')
        with patch.object(self.module.messagebox, 'showerror') as error:
            self.assertFalse(window.save())
        self.assertEqual(mocks['install'].call_count, 2)
        self.assertEqual(mocks['install'].call_args[0][1], mine)
        mocks['uninstall'].assert_not_called()
        self.assertEqual(schedules.load(self.state)['daily-remote'], mine)
        self.assertIn('boom', error.call_args[0][1])

    def test_edit_failure_does_not_create_a_task_that_was_missing(self):
        mocks = self.patched()
        mine = self.existing_daily()
        mocks['ensure_catch_up'].side_effect = RuntimeError('boom')
        menu = self.menu()
        menu.task_installed = lambda script: False
        _menu, window = self.window('daily-remote', mine, menu=menu)
        with patch.object(self.module.messagebox, 'showerror'):
            self.assertFalse(window.save())
        self.assertEqual(mocks['install'].call_count, 1)
        mocks['uninstall'].assert_called_once_with(self.module.ROOT, 'daily-remote')

    def test_rollback_failure_is_reported(self):
        mocks = self.patched()
        mine = self.existing_daily()
        mocks['ensure_catch_up'].side_effect = RuntimeError('boom')
        mocks['install'].side_effect = [None, RuntimeError('restore denied')]
        _menu, window = self.window('daily-remote', mine)
        with patch.object(self.module.messagebox, 'showerror') as error:
            self.assertFalse(window.save())
        self.assertIn('boom', error.call_args[0][1])
        self.assertIn('restore denied', error.call_args[0][1])

    def test_schedules_file_write_failure_after_install_rolls_back(self):
        mocks = self.patched()
        _menu, window = self.window()
        with patch.object(schedules, 'save', side_effect=OSError('disk full')),                 patch.object(self.module.messagebox, 'showerror') as error:
            self.assertFalse(window.save())
        mocks['uninstall'].assert_called_once_with(self.module.ROOT, 'daily-remote')
        self.assertIn('disk full', error.call_args[0][1])
        self.assertEqual(schedules.load(self.state), {})

    def test_footer_stays_visible_on_a_small_screen(self):
        self.patched()
        with patch.object(tk.Misc, 'winfo_screenheight', return_value=500):
            _menu, window = self.window('oncall')
            window.update_idletasks()
        self.assertEqual(window.footer.pack_info()['side'], 'bottom')
        self.assertEqual(window.save_button.winfo_manager(), 'pack')
        self.assertLessEqual(window.winfo_reqheight(), 500)
        self.assertEqual(window.scrollbar.winfo_manager(), 'pack', 'the body scrolls')
        self.assertGreater(window.body.winfo_reqheight(), int(window.canvas.cget('height')))

    def test_tab_reaches_body_fields_before_the_footer(self):
        self.patched()
        self.root.deiconify()
        _menu, window = self.window('oncall', {'script': 'oncall', 'repeat': 'once', 'days': [], 'date': '2026-12-20',
                                               'time': '09:00', 'ask': True, 'created_at': '2026-11-01T09:00:00',
                                               'answers': {'release': '1', 'live_date': '۱۲ تیر', 'banks': 'all'}})
        window.update()
        order = []
        widget = window.tk_focusNext()  # the first focus target of the window
        while widget is not None and widget not in order and len(order) < 60:
            order.append(widget)
            widget = widget.tk_focusNext()
        footer = [window.remove_button, window.save_button, window.cancel_button]
        body = [window.date_entry, window.time_entry, window.oncall_form.release, window.oncall_form.live_date,
                window.oncall_form.bank_entry, window.ask_box]
        for widget in body + footer:
            self.assertIn(widget, order, str(widget))
        last_body = max(order.index(w) for w in body)
        for widget in footer:
            self.assertLess(last_body, order.index(widget))

    def test_focus_scrolls_the_field_into_view(self):
        self.patched()
        self.root.deiconify()
        screen = patch.object(tk.Misc, 'winfo_screenheight', return_value=500)
        screen.start()
        self.addCleanup(screen.stop)
        _menu, window = self.window('oncall')
        window.update()
        self.assertEqual(window.canvas.yview()[0], 0.0)
        window.ask_box.focus_force()
        window.update()
        top = window.ask_box.winfo_rooty() - window.canvas.winfo_rooty()
        self.assertGreater(window.canvas.yview()[0], 0.0)
        self.assertTrue(0 <= top and top + window.ask_box.winfo_height() <= window.canvas.winfo_height() + 2)
        window.date_entry.focus_force()
        window.update()
        top = window.date_entry.winfo_rooty() - window.canvas.winfo_rooty()
        self.assertTrue(0 <= top < window.canvas.winfo_height())

    def test_open_schedule_and_refresh_keep_window(self):
        menu = self.menu()
        menu.show_automation()
        window = menu.open_schedule('daily-remote')
        menu.show_automation()  # what the 30 s refresh does
        self.assertTrue(window.winfo_exists())
        window.destroy()

    def test_save_refreshes_the_automation_screen(self):
        self.patched()
        menu = self.menu()
        menu.show_automation()
        window = menu.open_schedule('daily-remote')
        self.assertTrue(window.save())
        self.assertIn('Next: Wed 9 Dec 08:00', menu.automation_rows['daily-remote']['text'])


# ---- the Review window (Task 9) ----------------------------------------------------------------------
SEPAH = 'سپه'
MELLAT = 'ملت'
CARD_HTML = ('<html><head><style>p{color:red}</style><title>x</title></head><body><p>با سلام &amp; احترام</p>'
             '<div>لیست</div><table><tr><th>ردیف</th><th>نام</th></tr><tr><td>۱</td><td>علی</td></tr></table>'
             '<script>var a=1;</script>line<br>two   spaces</body></html>')


def review_plan(state, blocked=True, status_events=None, run_id='20261208-090000-oncall', script='oncall'):
    """A real-looking on-call plan with three emails (one attachment), written into the state folder."""
    run_dir = Path(state) / 'runs' / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    for name in ('email-1.html', 'email-2.html', 'email-3.html'):
        (run_dir / name).write_text(CARD_HTML, encoding='utf-8')
    (run_dir / 'Manager.xlsx').write_text('x')
    plan = {
        'version': 1, 'script': script, 'trigger': 'scheduled', 'occurrence': '2026-12-08T09:00:00',
        'prepared_at': '2026-12-08T09:00:00',
        'answers': {'release': '2603', 'live_date': '۱۷ آذر', 'banks': [MELLAT, SEPAH]},
        'emails': [
            {'id': 'e1', 'label': 'Manager · ' + MELLAT, 'group': MELLAT, 'to': ['manager@example.com'],
             'cc': [], 'subject': 'گزارش تجمیعی', 'html_file': 'email-1.html', 'attachments': ['Manager.xlsx']},
            {'id': 'e2', 'label': 'Card.xlsx · ' + MELLAT, 'group': MELLAT, 'to': ['ali@example.com', 'Sara@example.com'],
             'cc': ['lead@example.com', 'ALI@example.com'], 'subject': 'ریلیز 2603 بانک ملت', 'html_file': 'email-2.html',
             'attachments': []},
            {'id': 'e3', 'label': 'Core.xlsx · ' + SEPAH, 'group': SEPAH, 'to': ['maryam@example.com'], 'cc': [],
             'subject': 'ریلیز 2603 بانک سپه', 'html_file': 'email-3.html', 'attachments': []},
        ],
        'blocked': ([{'label': 'Core-Test.xlsx · ' + SEPAH, 'reason': 'No valid To email in column C',
                      'consequence': 'Columns E and J for %s will not be cleared in any file.' % SEPAH,
                      'group': SEPAH}] if blocked else []),
        'clear': [], 'after_sending': ['Columns E and J are cleared for %s in Card.xlsx.' % MELLAT],
        'fingerprints': [],
    }
    core.write_plan(run_dir, plan)
    events = status_events if status_events is not None else [('prepared', '2026-12-08T09:00:00', {'trigger': 'scheduled'}),
                                                              ('waiting', '2026-12-08T09:00:00', {})]
    for event, at, detail in events:
        core.append_event(state, run_id, script, event, datetime.strptime(at, '%Y-%m-%dT%H:%M:%S'), **detail)
    return run_id


@unittest.skipIf(tk is None, 'tkinter is not available')
class HtmlToTextTest(MenuBase):
    def test_html_to_text_table_and_paragraphs(self):
        text = self.module.html_to_text(CARD_HTML)
        lines = text.split('\n')
        self.assertEqual(lines[0], 'با سلام & احترام')  # entity decoded; style/head/title skipped
        self.assertIn('لیست', lines)
        self.assertIn('ردیف · نام', lines)  # cells of a row joined
        self.assertIn('۱ · علی', lines)
        self.assertNotIn('red', text)
        self.assertNotIn('var a', text)
        self.assertIn('line', lines)
        self.assertIn('two spaces', lines)  # <br> breaks the line, whitespace collapsed
        self.assertFalse(text.startswith('\n'))
        self.assertEqual(self.module.html_to_text(''), '')

    def real_bodies(self):
        import oncall_onsite_with_archive as oc
        table = '<table><tr><th>ردیف</th><th>نام</th></tr><tr><td>۱</td><td>علی</td></tr></table>'
        employee = oc.EMPLOYEE_TABLE_EMAIL_BODY.format(x='2603 جمعه', file_name='Card', table_html=table,
                                                       total_count=7, on_call_count=4, on_site_count=3)
        manager = oc.MANAGER_EMAIL_BODY.format(bank='ملت', x='2603 جمعه', total_count=7, on_call_count=4,
                                               on_site_count=3)
        return employee, manager

    def test_real_templates_keep_the_greeting_on_its_own_line(self):
        for body in self.real_bodies():
            lines = self.module.html_to_text(body).split(chr(10))
            greeting = next(line for line in lines if line.startswith('با سلام'))
            self.assertLess(len(greeting), 40, greeting)
            for number in ('7', '4', '3'):
                self.assertFalse(greeting.endswith(number), greeting)
            self.assertNotIn('تعداد کل', greeting)
        manager = self.module.html_to_text(self.real_bodies()[1]).split(chr(10))
        self.assertTrue(any('تعداد کل' in line and 'با سلام' not in line for line in manager))
        employee = self.module.html_to_text(self.real_bodies()[0]).split(chr(10))
        self.assertIn('ردیف · نام', employee)
        self.assertIn('۱ · علی', employee)

    def test_nested_tables_only_innermost_row_is_joined(self):
        text = self.module.html_to_text('<table><tr><td><p>Hello</p><table><tr><td>a</td><td>b</td></tr></table>'
                                        '<p>Bye</p></td></tr></table>')
        self.assertEqual(text.split(chr(10)), ['Hello', 'a · b', 'Bye'])


@unittest.skipIf(tk is None, 'tkinter is not available')
class ReviewWindowTest(MenuBase):
    def open(self, run=None, **kw):
        run = run or review_plan(self.state)
        menu = self.menu()
        window = self.module.ReviewWindow(menu, run, **kw)
        self.addCleanup(self.close, window)
        self.root.update()
        return menu, window, run

    @staticmethod
    def close(window):
        try:
            window.destroy()
        except tk.TclError:
            pass

    def plain(self, text):
        return text.replace(self.module.RLE, '').replace(self.module.PDF, '')

    def test_counts_and_blocked(self):
        menu, window, run = self.open()
        # people: manager, ali (ALI in CC is the same), Sara, lead, maryam = 5
        self.assertEqual(window.counts, {'emails': 3, 'people': 5, 'attachments': 1, 'blocked': 1})
        self.assertEqual(window.count_labels['blocked'].cget('fg'), self.module.BAD)
        self.assertEqual(len(window.blocked_labels), 1)
        text = self.plain(window.blocked_labels[0].cget('text'))
        self.assertIn('Core-Test.xlsx', text)
        self.assertIn(SEPAH, text)
        self.assertIn('No valid To email in column C', text)
        self.assertIn('will not be cleared', text)
        self.assertIn('Columns E and J are cleared', window.after_label.cget('text'))
        header = self.plain(window.header_label.cget('text'))
        for part in ('Scheduled', 'prepared', '09:00', 'release 2603', 'expires at midnight', MELLAT, SEPAH, '۱۷ آذر'):
            self.assertIn(part, header)
        self.assertEqual(window.approve_button.cget('text'), 'Approve and send 3 emails')

    def test_no_blocked_means_no_red(self):
        run = review_plan(self.state, blocked=False)
        menu, window, run = self.open(run)
        self.assertEqual(window.counts['blocked'], 0)
        self.assertNotEqual(window.count_labels['blocked'].cget('fg'), self.module.BAD)
        self.assertEqual(window.blocked_labels, [])

    def test_first_email_selected_and_details_shown(self):
        menu, window, run = self.open()
        self.assertEqual(window.selected, 0)
        self.assertEqual(self.plain(window.detail['subject'].cget('text')), 'گزارش تجمیعی')
        self.assertEqual(window.detail['from'].cget('text'), 'your Outlook account')
        window.select(1)
        self.assertEqual(window.detail['to'].cget('text'), 'ali@example.com; Sara@example.com')
        self.assertEqual(window.detail['cc'].cget('text'), 'lead@example.com; ALI@example.com')
        body = window.body_text.get('1.0', 'end')
        self.assertIn('ردیف · نام', body)
        self.assertEqual(str(window.body_text.cget('state')), 'disabled')
        self.assertIn('right', [window.body_text.tag_cget(t, 'justify') for t in window.body_text.tag_names()])

    def test_blocked_entry_is_listed_in_red_and_not_selectable(self):
        menu, window, run = self.open()
        self.assertEqual(len(window.item_frames), 3)
        self.assertEqual(len(window.blocked_items), 1)
        label = window.blocked_items[0]
        self.assertEqual(label.cget('fg'), self.module.BAD)
        window.select(1)
        label.event_generate('<Button-1>', x=2, y=2)
        self.root.update()
        self.assertEqual(window.selected, 1)

    def test_attachment_link_opens_file_from_run_dir(self):
        menu, window, run = self.open()
        self.assertEqual(len(window.attachment_links), 1)
        with patch.object(self.module.os, 'startfile', create=True) as start:
            window.open_attachment('Manager.xlsx')
        start.assert_called_once_with(str(self.state / 'runs' / run / 'Manager.xlsx'))

    def test_show_as_email_prefers_edge_app_window(self):
        menu, window, run = self.open()
        with patch.object(self.module.shutil, 'which', return_value='C:/edge/msedge.exe'), \
                patch.object(self.module.subprocess, 'Popen') as popen:
            window.show_as_email()
        args = popen.call_args[0][0]
        self.assertEqual(args[0], 'C:/edge/msedge.exe')
        self.assertTrue(args[1].startswith('--app=file:///'))
        self.assertTrue(args[1].endswith('email-1.html'))

    def test_show_as_email_falls_back_to_startfile(self):
        menu, window, run = self.open()
        with patch.object(self.module.shutil, 'which', return_value=None), \
                patch.object(self.module, 'edge_paths', return_value=[]), \
                patch.object(self.module.os, 'startfile', create=True) as start:
            window.show_as_email()
        start.assert_called_once_with(str(self.state / 'runs' / run / 'email-1.html'))

    def test_approve_runs_send_once(self):
        menu, window, run = self.open()
        with patch.object(menu, 'run_runner') as runner:
            window.approve_button.invoke()
            window.approve()  # a second click does nothing
        runner.assert_called_once()
        self.assertEqual(runner.call_args[0][0], ['send', run])
        self.assertFalse(window.winfo_exists())

    def test_approve_refused_shows_reason_and_keeps_disabled(self):
        menu, window, run = self.open()
        with patch.object(self.module.core, 'can_send', return_value='Core.xlsx changed after the preview — run again'), \
                patch.object(self.module.messagebox, 'showerror') as error, \
                patch.object(menu, 'run_runner') as runner:
            window.approve()
        runner.assert_not_called()
        self.assertIn('changed after the preview', error.call_args[0][1])
        self.assertEqual(str(window.approve_button.cget('state')), 'disabled')
        self.assertTrue(window.winfo_exists())

    def test_expired_plan_disables_approve(self):
        run = review_plan(self.state, status_events=[('prepared', '2026-12-07T09:00:00', {}),
                                                     ('waiting', '2026-12-07T09:00:00', {})])
        menu, window, run = self.open(run)
        self.assertEqual(str(window.approve_button.cget('state')), 'disabled')
        self.assertIn('Expired at midnight', window.status_label.cget('text'))
        self.assertIn('nothing was sent', window.status_label.cget('text'))

    def test_read_only_shows_status_and_no_approve(self):
        run = review_plan(self.state, status_events=[('prepared', '2026-12-08T09:00:00', {}),
                                                     ('waiting', '2026-12-08T09:00:00', {}),
                                                     ('sent', '2026-12-08T09:05:00', {'sent': ['e1', 'e2', 'e3']})])
        menu, window, run = self.open(run, read_only=True)
        self.assertEqual(window.status_label.cget('text'), 'Sent')
        self.assertEqual(str(window.approve_button.cget('state')), 'disabled')
        self.assertFalse(window.approve_button.winfo_ismapped())
        self.assertEqual(window.cancel_button.cget('text'), 'Close')
        self.assertNotIn('expires at midnight', window.header_label.cget('text'))

    def test_failed_status_text_has_the_error(self):
        run = review_plan(self.state, status_events=[('prepared', '2026-12-08T09:00:00', {}),
                                                     ('failed', '2026-12-08T09:05:00', {'error': 'Outlook is closed'})])
        menu, window, run = self.open(run, read_only=True)
        self.assertEqual(window.status_label.cget('text'), 'Failed: Outlook is closed')

    def test_cancel_runs_runner_cancel(self):
        menu, window, run = self.open()
        with patch.object(self.module.messagebox, 'askyesno', return_value=True) as ask, \
                patch.object(menu, 'run_runner') as runner:
            window.cancel_button.invoke()
        self.assertEqual(ask.call_args[0][1], 'Cancel this run? Nothing will be sent.')
        self.assertEqual(ask.call_args[1].get('default'), 'no')
        self.assertEqual(runner.call_args[0][0], ['cancel', run])
        self.assertFalse(window.winfo_exists())

    def test_cancel_works_after_an_approve_refusal(self):
        menu, window, run = self.open()
        with patch.object(self.module.core, 'can_send', return_value='Core.xlsx changed after the preview — run again'),                 patch.object(self.module.messagebox, 'showerror'):
            window.approve()
        self.assertEqual(str(window.approve_button.cget('state')), 'disabled')
        with patch.object(self.module.messagebox, 'askyesno', return_value=True),                 patch.object(menu, 'run_runner') as runner:
            window.cancel_button.invoke()
        self.assertEqual(runner.call_args[0][0], ['cancel', run])

    def test_rtl_tag_has_margins_so_no_letter_is_clipped(self):
        menu, window, run = self.open()
        self.assertGreater(int(str(window.body_text.tag_cget('rtl', 'rmargin'))), 0)

    def test_cancel_declined_keeps_window(self):
        menu, window, run = self.open()
        with patch.object(self.module.messagebox, 'askyesno', return_value=False), \
                patch.object(menu, 'run_runner') as runner:
            window.cancel_button.invoke()
        runner.assert_not_called()
        self.assertTrue(window.winfo_exists())

    def test_escape_just_closes(self):
        menu, window, run = self.open()
        with patch.object(menu, 'run_runner') as runner:
            self.assertTrue(window.bind('<Escape>'))  # bound; the key itself needs a focused window
            window.on_escape()
        runner.assert_not_called()
        self.assertFalse(window.winfo_exists())

    def test_open_review_opens_window_and_missing_plan_falls_back_to_log(self):
        run = review_plan(self.state)
        menu = self.menu()
        window = menu.open_review(run)
        self.assertIsInstance(window, self.module.ReviewWindow)
        window.destroy()
        bare = add_run(self.state, 'oncall', [('prepared', '2026-12-08T08:00:00', {}), ('waiting', '2026-12-08T08:00:00', {})],
                       run_id='20261208-080000-oncall')
        (self.state / 'runs' / bare).mkdir(parents=True, exist_ok=True)
        (self.state / 'runs' / bare / 'log.txt').write_text('old log', encoding='utf-8')
        with patch.object(self.module.messagebox, 'showinfo') as info:
            self.assertIsNone(menu.open_review(bare))
        self.assertEqual(info.call_args[0][1], 'This run has no emails to review.')
        self.assertIn('old log', menu.log.get('1.0', 'end'))

    def test_history_click_of_a_sent_run_is_read_only(self):
        run = review_plan(self.state, status_events=[('prepared', '2026-12-08T09:00:00', {}),
                                                     ('sent', '2026-12-08T09:05:00', {'sent': ['e1']})])
        menu = self.menu()
        window = menu.open_history(run)
        self.addCleanup(self.close, window)
        self.assertEqual(window.status_label.cget('text'), 'Sent')
        self.assertFalse(window.approve_button.winfo_ismapped())

    def test_window_fits_screen(self):
        menu, window, run = self.open()
        window.update()
        self.assertLessEqual(window.winfo_reqheight(), window.winfo_screenheight())


class RunningChild(FakeChild):
    """A child that keeps running until told to stop; records stop and kill requests."""

    def __init__(self, action, command=None):
        super().__init__(action, command)
        self.output = queue.Queue()
        self.alive = True
        self.stops = 0
        self.kills = 0

    def running(self):
        return self.alive

    def request_stop(self):
        self.stops += 1
        self.stop_requested = True
        return True

    def kill(self):
        self.kills += 1


@unittest.skipIf(tk is None, 'tkinter is not available')
class FinalFixMenuTest(MenuBase):
    """Final fix wave: no Cancel while sending, Persian embedded in the Automation screen, FAKE OUTLOOK."""

    def plain(self, text):
        return text.replace(self.module.RLE, '').replace(self.module.PDF, '')

    def segment(self, text):
        return self.module.RLE + text + self.module.PDF

    def running_menu(self, args):
        menu = self.menu(child_factory=RunningChild)
        menu.run_runner(args, 'Daily remote list')
        self.root.update()
        child = menu.child
        self.addCleanup(setattr, child, 'alive', False)
        return menu, child

    def test_send_cannot_be_cancelled_or_closed(self):
        menu, child = self.running_menu(['send', '20261208-090000-daily-remote'])
        self.assertIn('Sending - please wait', menu.status.cget('text'))
        self.assertEqual(menu.stop_button.winfo_manager(), '')  # no Cancel button while sending
        menu.stop()
        self.assertEqual(child.stops, 0)
        with patch.object(self.module.messagebox, 'askyesno') as ask, \
                patch.object(self.module.messagebox, 'showinfo') as info:
            menu.request_close()
        ask.assert_not_called()
        self.assertIn('Sending - please wait', info.call_args[0][1])
        self.assertEqual((child.stops, child.kills), (0, 0))
        self.assertFalse(menu.close_when_stopped)
        self.assertTrue(self.root.winfo_exists())

    def test_prepare_can_still_be_cancelled(self):
        menu, child = self.running_menu(['prepare', 'daily-remote', '--trigger', 'run-now'])
        self.assertNotIn('Sending', menu.status.cget('text'))
        self.assertEqual(menu.stop_button.winfo_manager(), 'pack')
        menu.stop()
        self.assertEqual(child.stops, 1)

    def test_embed_persian_wraps_each_persian_run(self):
        embed = self.module.embed_persian
        self.assertEqual(embed('Manager · بانک ملت'), 'Manager · ' + self.segment('بانک ملت'))
        self.assertEqual(embed('plain text'), 'plain text')
        self.assertEqual(embed('a بانک ملت\nb بانک سپه'),
                         'a ' + self.segment('بانک ملت') + '\nb ' + self.segment('بانک سپه'))

    def test_bank_chips_embed_multi_word_names(self):
        form = self.module.OncallAnswersForm(self.root, self.menu())
        form.add_bank('بانک ملت')
        chips = form.chips.winfo_children()
        self.assertEqual(chips[0].cget('text'), self.segment('بانک ملت') + '  ×')
        self.assertEqual(form.answers()['banks'], ['بانک ملت'])  # the saved answer has no marks

    def test_script_row_embeds_bank_list(self):
        schedules.save(self.state, {'oncall': {
            'script': 'oncall', 'repeat': 'weekly', 'days': ['sat'], 'date': None, 'time': '09:00', 'ask': True,
            'created_at': '2026-11-01T09:00:00',
            'answers': {'release': '2603', 'live_date': 'جمعه ۱۶ مرداد', 'banks': ['بانک ملت', 'بانک سپه']}}})
        menu = self.menu()
        menu.show_automation()
        self.assertIn('release 2603 · ' + self.segment('بانک ملت، بانک سپه'), menu.automation_rows['oncall']['text'])

    def test_review_labels_and_boxes_embed_persian(self):
        run = review_plan(self.state)
        plan = core.read_plan(self.state / 'runs' / run)
        plan['emails'][0]['label'] = 'Manager · بانک ملت'
        plan['blocked'][0]['label'] = 'Core-Test.xlsx · بانک سپه'
        plan['blocked'][0]['consequence'] = 'Columns E and J for بانک سپه will not be cleared in any file.'
        plan['after_sending'] = ['Columns E and J are cleared for بانک ملت in Card.xlsx.',
                                 'Columns E and J are NOT cleared for بانک سپه; nothing is cleared for this bank.']
        core.write_plan(self.state / 'runs' / run, plan)
        menu = self.menu()
        window = self.module.ReviewWindow(menu, run)
        self.addCleanup(ReviewWindowTest.close, window)
        self.assertEqual(window.item_frames[0]['labels'][0].cget('text'), 'Manager · ' + self.segment('بانک ملت'))
        self.assertEqual(window.blocked_items[0].cget('text'), 'Core-Test.xlsx · ' + self.segment('بانک سپه'))
        blocked = window.blocked_labels[0].cget('text')
        self.assertIn('Core-Test.xlsx · ' + self.segment('بانک سپه'), blocked)
        self.assertIn('for ' + self.segment('بانک سپه') + ' will not', blocked)
        after = window.after_label.cget('text').split('\n')
        self.assertEqual(after[0], 'After sending:')
        self.assertEqual(after[1], 'Columns E and J are cleared for ' + self.segment('بانک ملت') + ' in Card.xlsx.')
        self.assertIn('for ' + self.segment('بانک سپه') + ';', after[2])
        for line in after + blocked.split('\n'):
            self.assertEqual(line.count(self.module.RLE), line.count(self.module.PDF), line)

    def test_review_header_shows_fake_outlook(self):
        run = review_plan(self.state)
        menu = self.menu()
        with patch.dict(self.module.os.environ, {core.FAKE_OUTLOOK_ENV: 'C:\\temp\\fake.jsonl'}):
            window = self.module.ReviewWindow(menu, run)
        self.addCleanup(ReviewWindowTest.close, window)
        self.assertIn('FAKE OUTLOOK: C:\\temp\\fake.jsonl - nothing is really sent', window.header_label.cget('text'))
        with patch.dict(self.module.os.environ):
            self.module.os.environ.pop(core.FAKE_OUTLOOK_ENV, None)
            plain = self.module.ReviewWindow(menu, run)
        self.addCleanup(ReviewWindowTest.close, plain)
        self.assertNotIn('FAKE OUTLOOK', plain.header_label.cget('text'))


if __name__ == '__main__':
    unittest.main()
