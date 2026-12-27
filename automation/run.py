"""Runner for the automation scripts. The menu and the scheduled tasks call it:

    run.py prepare <script> [--answers <json-file>] [--trigger run-now|scheduled] [--occurrence <iso>]
    run.py send <run-id>
    run.py cancel <run-id>
    run.py scheduled <script>
    run.py catch-up

Once a run exists the first line printed is "RUN-ID: <id>"; everything printed for a run also goes to
runs\\<id>\\log.txt. Exit codes: 0 ok, 1 failed, 2 refused (already running, not approvable, unknown run).
Runs on the bundled Python (python.exe, or pythonw.exe from Task Scheduler).
"""
from __future__ import annotations

import os
import sys

# The embeddable runtime ignores the current folder and PYTHONPATH: find the sibling modules ourselves.
HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import argparse
import contextlib
import importlib
import json
import signal
import traceback
from datetime import datetime
from pathlib import Path

import automation_core as core
import notify
import schedules

ROOT = Path(HERE).parent
OK, FAILED, REFUSED = 0, 1, 2
ISO = schedules.ISO
NOTIFY_TITLE = 'PI Planner'


# ---------------------------------------------------------------- output: console and run log

class _Log:
    """The log.txt of the run being worked on, if any."""

    def __init__(self):
        self.file = None

    def attach(self, path):
        self.detach()
        self.file = open(str(path), 'a', encoding='utf-8')

    def detach(self):
        if self.file is not None:
            try:
                self.file.close()
            except OSError:
                pass
            self.file = None

    def write(self, text):
        if self.file is not None:
            try:
                self.file.write(text)
                self.file.flush()
            except (OSError, ValueError):
                pass


class _Tee:
    """Writes to the console (if there is one; pythonw has none) and to the current run log."""

    encoding = 'utf-8'
    errors = 'replace'

    def __init__(self, stream, log):
        self.stream = stream
        self.log = log

    def write(self, text):
        if self.stream is not None:
            try:
                self.stream.write(text)
            except Exception:
                pass
        self.log.write(text)
        return len(text)

    def flush(self):
        if self.stream is not None:
            try:
                self.stream.flush()
            except Exception:
                pass

    def isatty(self):
        return False


class _Context:
    def __init__(self, state, now, outlook, log):
        self.state = Path(state)
        self.now = now
        self.outlook = outlook
        self.log = log


def _title(script):
    return core.SCRIPTS[script]['title']


def _plural(n, word):
    return '%d %s%s' % (n, word, '' if n == 1 else 's')


def _occ(occurrence):
    return {'occurrence': occurrence} if occurrence else {}


def _record(state, run_id, now):
    return next((r for r in core.runs(state, now) if r['run_id'] == run_id), None)


def _handled(state, script):
    """Occurrences of this script that any history event already carries (so they never run again)."""
    return {e['occurrence'] for e in core._read_events(state)
            if e.get('script') == script and e.get('occurrence')}


def _failed_event(ctx, run_id, script, error, occurrence=None, sent=(), not_sent=(), not_cleared=()):
    core.append_event(ctx.state, run_id, script, 'failed', ctx.now(), sent=list(sent),
                      not_sent=list(not_sent), not_cleared=list(not_cleared), error=error,
                      **_occ(occurrence))


# ---------------------------------------------------------------- prepare

def _call_prepare(script, answers, run_dir, run_id, trigger, occurrence, now):
    module = importlib.import_module(core.SCRIPTS[script]['module'])
    if script == 'oncall':
        return module.prepare(answers, run_dir, run_id=run_id, trigger=trigger,
                              occurrence=occurrence, now=now)
    return module.prepare(core.SCRIPTS[script]['kind'], run_dir, run_id=run_id, trigger=trigger,
                          occurrence=occurrence, now=now, log=print)


def _print_plan(plan):
    emails = plan.get('emails', [])
    print('%s ready:' % _plural(len(emails), 'email'))
    for email in emails:
        cc = ' CC: %s' % '; '.join(email['cc']) if email.get('cc') else ''
        print('  %s %s: To: %s%s | Subject: %s' % (email['id'], email.get('label') or '',
                                                  '; '.join(email.get('to', [])), cc, email.get('subject', '')))
    for item in plan.get('blocked', []):
        print('  Blocked: %s: %s. %s' % (item.get('label', ''), item.get('reason', ''), item.get('consequence', '')))
    for line in plan.get('after_sending', []):
        print('After sending: %s' % line)


def _prepare_locked(ctx, script, answers, trigger, occurrence):
    """Prepare a run (the caller holds the script lock). Returns (code, run_id, plan or None)."""
    t = ctx.now()
    run_id, run_dir = core.new_run(ctx.state, script, trigger, t, occurrence)
    ctx.log.attach(run_dir / 'log.txt')
    print('RUN-ID: %s' % run_id)
    print('%s: preparing (%s%s)' % (_title(script), trigger, ', occurrence %s' % occurrence if occurrence else ''))
    _announce_fake_outlook(ctx.outlook)
    try:
        plan = _call_prepare(script, answers, run_dir, run_id, trigger, occurrence, t)
        plan.update(run_id=run_id, script=script, trigger=trigger, occurrence=occurrence)
        core.write_plan(run_dir, plan)
    except Exception as exc:
        message = str(exc) or exc.__class__.__name__
        print('Prepare failed: %s' % message)
        print('Nothing was sent and nothing was cleared.')
        _failed_event(ctx, run_id, script, message, occurrence)
        return FAILED, run_id, None
    core.append_event(ctx.state, run_id, script, 'prepared', ctx.now(), trigger=trigger, **_occ(occurrence))
    _print_plan(plan)
    core.append_event(ctx.state, run_id, script, 'waiting', ctx.now(), **_occ(occurrence))
    print('Waiting for approval (expires at midnight).')
    return OK, run_id, plan


def cmd_prepare(ctx, args):
    answers = None
    if args.answers:
        try:
            answers = json.loads(Path(args.answers).read_text(encoding='utf-8-sig'))
        except (OSError, ValueError) as exc:
            print('Could not read the answers file %s: %s' % (args.answers, exc))
            return REFUSED
    occurrence = None
    if args.occurrence:
        try:
            occurrence = datetime.strptime(args.occurrence, ISO).strftime(ISO)
        except ValueError:
            print('--occurrence must look like 2026-12-07T08:00:00')
            return REFUSED
    try:
        with core.script_lock(ctx.state, args.script):
            return _prepare_locked(ctx, args.script, answers, args.trigger, occurrence)[0]
    except core.AlreadyRunning:
        print('Already running: %s' % _title(args.script))
        return REFUSED


# ---------------------------------------------------------------- send

@contextlib.contextmanager
def _sigint_ignored():
    """Ctrl+C (the menu's old Cancel, or a console) must not stop sending or clearing half way: an email that
    went out would be recorded as not sent, and an Excel file could be left half saved."""
    try:
        previous = signal.signal(signal.SIGINT, signal.SIG_IGN)
        restore = True
    except (ValueError, OSError, AttributeError):  # not the main thread, or no SIGINT here
        previous, restore = None, False
    try:
        yield
    finally:
        if restore:
            try:
                signal.signal(signal.SIGINT, previous if previous is not None else signal.SIG_DFL)
            except (ValueError, OSError):
                pass


def _announce_fake_outlook(outlook):
    fake = core.fake_outlook_path(outlook)
    if fake:
        print('FAKE OUTLOOK: %s - nothing is really sent' % fake)


def _all_uncleared(script, plan, why):
    """Every clear the plan would have made, each marked with why it was not made."""
    if script == 'oncall':
        return ['Columns E and J for %s — %s' % (entry.get('bank', '?'), why)
                for entry in plan.get('clear', []) if entry.get('kind') == 'oncall-bank']
    return ['%s — %s' % (entry['file'], why) if why else entry['file'] for entry in plan.get('clear', [])]


def _settle(outcome, results, emails):
    """Sent and not-sent ids from the per-email results gathered so far."""
    sent = [r['id'] for r in results if r.get('ok')]
    outcome['sent'] = sent
    outcome['not_sent'] = [e['id'] for e in emails if e['id'] not in sent]


def _send_locked(ctx, run_id, script):
    """Send an approved run and clear its sources (the caller holds the script lock)."""
    state = ctx.state
    reason = core.can_send(state, run_id, ctx.now())
    if reason:
        print('Refused: %s' % reason)
        rec = _record(state, run_id, ctx.now())
        if rec is not None and rec['status'] == 'waiting':
            # The source changed or the plan is gone: this preview can never be sent.
            print('Nothing was sent and nothing was cleared.')
            _failed_event(ctx, run_id, script, reason, rec.get('occurrence'))
        return REFUSED
    run_dir = state / 'runs' / run_id
    plan = core.read_plan(run_dir)
    occurrence = plan.get('occurrence')
    emails = plan.get('emails', [])
    outcome = {'sent': [], 'not_sent': [e['id'] for e in emails], 'not_cleared': [], 'error': None}
    try:
        module = importlib.import_module(core.SCRIPTS[script]['module'])
    except Exception as exc:
        outcome['error'] = 'Could not load %s: %s' % (core.SCRIPTS[script]['module'], exc)
        print(outcome['error'])
        _failed_event(ctx, run_id, script, outcome['error'], occurrence, not_sent=outcome['not_sent'])
        return FAILED
    _announce_fake_outlook(ctx.outlook)
    core.append_event(state, run_id, script, 'sending', ctx.now(), **_occ(occurrence))
    results = []  # filled by send_emails one email at a time, so an interruption still shows what went out
    stage = 'sending'
    interrupted = False
    try:
        with _sigint_ignored():
            core.send_emails(plan, run_dir, outlook=ctx.outlook, results=results)
            _settle(outcome, results, emails)
            errors = [r for r in results if not r['ok']]
            if errors:
                outcome['error'] = '%s: %s' % (errors[0]['id'], errors[0]['error'])
            elif outcome['not_sent']:
                outcome['error'] = 'Outlook is not available.'
            for email in emails:
                print('%s %s: %s' % (email['id'], email.get('label') or '',
                                     'sent' if email['id'] in outcome['sent'] else 'NOT sent'))
            if outcome['error']:
                print('Sending stopped: %s' % outcome['error'])
            stage = 'checking'
            changed = core.changed_files(plan.get('fingerprints', []))
            stage = 'clearing'
            try:
                if changed:
                    outcome['changed_during_send'] = changed
                    print('Files changed during sending; not cleared: %s'
                          % ', '.join(Path(p).name for p in changed))
                    outcome['not_cleared'] = _all_uncleared(script, plan,
                                                            'files changed during sending; not cleared')
                elif script == 'oncall':
                    outcome['not_cleared'] = [str(m) for m in module.clear(plan, outcome['sent'])]
                elif not outcome['not_sent']:
                    outcome['not_cleared'] = [str(p) for p in module.clear(plan, log=print)]
                else:
                    outcome['not_cleared'] = _all_uncleared(script, plan, '')
            except Exception as exc:
                outcome['not_cleared'].append('Clearing stopped: %s' % exc)
                traceback.print_exc()
            stage = 'done'
    except KeyboardInterrupt as exc:
        interrupted = True
        _settle(outcome, results, emails)
        outcome['error'] = 'Interrupted while %s after %d of %d emails were sent (%s).' % (
            'clearing' if stage == 'clearing' else 'sending', len(outcome['sent']), len(emails),
            exc.__class__.__name__)
        print(outcome['error'])
    except Exception as exc:
        outcome['error'] = outcome['error'] or '%s: %s' % (exc.__class__.__name__, exc)
        traceback.print_exc()
    finally:
        _settle(outcome, results, emails)  # the emails that really went out, even after an interruption
        if stage in ('sending', 'checking'):
            outcome['error'] = outcome['error'] or 'Sending stopped unexpectedly.'
            outcome['not_cleared'] = _all_uncleared(script, plan, '' if script != 'oncall' else 'nothing was cleared')
        elif stage == 'clearing':
            outcome['not_cleared'] = outcome['not_cleared'] or _all_uncleared(
                script, plan, 'clearing was interrupted; check this file')
        ok = not outcome['not_sent'] and not outcome['not_cleared'] and not outcome['error']
        core.append_event(state, run_id, script, 'sent' if ok else 'failed', ctx.now(),
                          **outcome, **_occ(occurrence))
    if interrupted:
        print('Nothing more was sent. Do not run it again for the emails already sent: %s.'
              % (', '.join(outcome['sent']) or 'none'))
    if outcome['not_cleared']:
        print('Not cleared:')
        for item in outcome['not_cleared']:
            print('  %s' % item)
    if ok:
        for line in plan.get('after_sending', []):
            print(line)
        print('Sent.')
        return OK
    print('Failed. Failed runs are never retried automatically.')
    return FAILED


def _known_run(ctx, run_id):
    rec = _record(ctx.state, run_id, ctx.now())
    if rec is None or rec.get('script') not in core.SCRIPTS:
        print('This run was not found: %s' % run_id)
        return None
    return rec


def cmd_send(ctx, args):
    rec = _known_run(ctx, args.run_id)
    if rec is None:
        return REFUSED
    script = rec['script']
    run_dir = ctx.state / 'runs' / rec['run_id']
    if run_dir.is_dir():
        ctx.log.attach(run_dir / 'log.txt')
    print('RUN-ID: %s' % rec['run_id'])
    try:
        with core.script_lock(ctx.state, script):
            return _send_locked(ctx, rec['run_id'], script)
    except core.AlreadyRunning:
        print('Already running: %s' % _title(script))
        return REFUSED


def cmd_cancel(ctx, args):
    rec = _known_run(ctx, args.run_id)
    if rec is None:
        return REFUSED
    script = rec['script']
    run_dir = ctx.state / 'runs' / rec['run_id']
    if run_dir.is_dir():
        ctx.log.attach(run_dir / 'log.txt')
    print('RUN-ID: %s' % rec['run_id'])
    try:
        with core.script_lock(ctx.state, script):
            rec = _record(ctx.state, rec['run_id'], ctx.now())
            if rec['status'] not in ('waiting', 'expired'):
                print('Cannot cancel: this run is %s.' % rec['status'])
                return REFUSED
            core.append_event(ctx.state, rec['run_id'], script, 'cancelled', ctx.now(), **_occ(rec.get('occurrence')))
    except core.AlreadyRunning:
        print('Already running: %s' % _title(script))
        return REFUSED
    print('Cancelled. Nothing was sent and nothing was cleared.')
    return OK


# ---------------------------------------------------------------- scheduled and catch-up

def _record_missed(ctx, script, occ):
    run_id = '%s-%s-missed' % (occ.strftime('%Y%m%d-%H%M%S'), script)
    run_dir = ctx.state / 'runs' / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    ctx.log.attach(run_dir / 'log.txt')
    print('RUN-ID: %s' % run_id)
    print('%s missed its %s run of %s (PC off or signed out). Missed runs are not caught up on a later day.'
          % (_title(script), occ.strftime('%H:%M'), occ.strftime('%Y-%m-%d')))
    core.append_event(ctx.state, run_id, script, 'missed', ctx.now(), occurrence=occ.strftime(ISO))
    ctx.log.detach()
    return run_id


def _handle_schedule(ctx, script, schedule, notes):
    """Missed and due occurrences of one schedule. Notifications are queued in notes (shown after the lock)."""
    title = _title(script)
    code = OK
    with core.script_lock(ctx.state, script):
        t = ctx.now()
        actions = schedules.pending(schedule, _handled(ctx.state, script), t)
        missed = [occ for kind, occ in actions if kind == 'missed']
        if missed:
            last_id = None
            for occ in missed:
                last_id = _record_missed(ctx, script, occ)
            notes.append((NOTIFY_TITLE, '%s missed its %s run (PC off or signed out)'
                          % (title, missed[-1].strftime('%H:%M')), ['--automation', '--run', last_id]))
        for kind, occ in actions:
            if kind != 'run':
                continue
            open_args = None
            failed_text = '%s failed at %s — open PI Planner for details' % (title, occ.strftime('%H:%M'))
            result, run_id, plan = _prepare_locked(ctx, script, schedule.get('answers'), 'scheduled',
                                                   occ.strftime(ISO))
            open_args = ['--automation', '--run', run_id]
            if result == OK and schedule.get('ask', True):
                n = len(plan.get('emails', []))
                notes.append((NOTIFY_TITLE, '%s: %s ready — review and approve' % (title, _plural(n, 'email')),
                              open_args))
            elif result == OK:
                result = _send_locked(ctx, run_id, script)
            if result != OK:
                notes.append((NOTIFY_TITLE, failed_text, open_args))
                code = FAILED
            ctx.log.detach()
    if schedule.get('repeat') == 'once':
        _remove_once_if_done(ctx, script, schedule)
    return code


def _remove_once_if_done(ctx, script, schedule):
    occ = schedules.occurrences(schedule, datetime(1900, 1, 1), datetime(9999, 12, 31))
    if not occ:
        return
    now = ctx.now()
    if occ[0] > now or schedules.pending(schedule, _handled(ctx.state, script), now):
        return  # not yet due, or left for a later catch-up (another run held the lock)
    current = schedules.load(ctx.state)
    if current.get(script) != schedule:
        return  # replaced in the meantime: keep the new one
    current.pop(script)
    schedules.save(ctx.state, current)
    print('The Once schedule of %s was removed after its run.' % _title(script))
    try:
        schedules.uninstall(ROOT, script)
    except Exception as exc:
        print('Could not delete the scheduled task of %s: %s' % (_title(script), exc))
    try:
        schedules.remove_catch_up_if_unused(ROOT, current)
    except Exception as exc:
        print('Could not delete the sign-in catch-up task: %s' % exc)


def _handle_schedules(ctx, only):
    try:
        saved = schedules.load(ctx.state)
    except (OSError, ValueError) as exc:
        print('Could not read the saved schedules: %s' % exc)
        return FAILED
    notes = []
    results = []
    for script in core.SCRIPTS:
        if only is not None and script != only:
            continue
        schedule = saved.get(script)
        if not schedule:
            if only is not None:
                print('No schedule is saved for %s.' % _title(script))
            continue
        try:
            results.append(_handle_schedule(ctx, script, schedule, notes))
        except core.AlreadyRunning:
            # Probably the same occurrence being handled by the other process; nothing recorded, so a
            # later catch-up on the same day can still run it.
            print('Already running: %s' % _title(script))
            results.append(REFUSED)
        except Exception:
            traceback.print_exc()
            results.append(FAILED)
        finally:
            ctx.log.detach()
    for title, text, open_args in notes:
        try:
            notify.show(title, text, open_args)
        except Exception:
            traceback.print_exc()
    if FAILED in results:
        return FAILED
    if REFUSED in results:
        return REFUSED
    return OK


def cmd_scheduled(ctx, args):
    return _handle_schedules(ctx, args.script)


def cmd_catch_up(ctx, args):
    return _handle_schedules(ctx, None)


# ---------------------------------------------------------------- command line

def _parser():
    parser = argparse.ArgumentParser(prog='run.py', description='PI Planner automation runner')
    sub = parser.add_subparsers(dest='command', required=True)
    scripts = list(core.SCRIPTS)
    p = sub.add_parser('prepare')
    p.add_argument('script', choices=scripts)
    p.add_argument('--answers')
    p.add_argument('--trigger', choices=['run-now', 'scheduled'], default='run-now')
    p.add_argument('--occurrence')
    p.set_defaults(func=cmd_prepare)
    p = sub.add_parser('send')
    p.add_argument('run_id')
    p.set_defaults(func=cmd_send)
    p = sub.add_parser('cancel')
    p.add_argument('run_id')
    p.set_defaults(func=cmd_cancel)
    p = sub.add_parser('scheduled')
    p.add_argument('script', choices=scripts)
    p.set_defaults(func=cmd_scheduled)
    p = sub.add_parser('catch-up')
    p.set_defaults(func=cmd_catch_up)
    return parser


def main(argv, now=datetime.now, *, outlook=None):
    """Run one command; returns the exit code. outlook replaces Outlook (tests)."""
    log = _Log()
    saved = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = _Tee(saved[0], log), _Tee(saved[1], log)
    try:
        try:
            args = _parser().parse_args(list(argv))
        except SystemExit as exc:
            return REFUSED if exc.code else OK
        ctx = _Context(core.state_dir(ROOT), now, outlook, log)
        try:
            return args.func(ctx, args)
        except Exception:
            traceback.print_exc()
            return FAILED
    finally:
        sys.stdout.flush()
        sys.stdout, sys.stderr = saved
        log.detach()


def _utf8_console():
    """A cp1252 pipe once made the scripts' symbol prints raise; always write UTF-8, replacing the rest."""
    for stream in (sys.stdout, sys.stderr):
        if stream is not None:
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass


if __name__ == '__main__':
    _utf8_console()
    sys.exit(main(sys.argv[1:]))
