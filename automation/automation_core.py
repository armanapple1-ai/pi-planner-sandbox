"""Shared core of the automation scripts: per-user state, run plans, history, locks and sending.

Standard library only and Python 3.8 compatible: it is imported by the runner (bundled Python) and by
the tkinter menu (the colleague's own Python).
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import shutil
import time
from datetime import datetime, timedelta
from pathlib import Path

SCRIPTS = {
    'daily-remote': {'title': 'Daily remote list', 'module': 'remote_list', 'kind': 'daily'},
    'weekend-remote': {'title': 'Weekend remote list', 'module': 'remote_list', 'kind': 'weekend'},
    'oncall': {'title': 'On-call / on-site list', 'module': 'oncall_onsite_with_archive'},
}

EVENTS = ('prepared', 'waiting', 'sending', 'sent', 'failed', 'cancelled', 'missed', 'expired')
FAKE_OUTLOOK_ENV = 'PI_AUTOMATION_FAKE_OUTLOOK'


def _iso(when):
    return when.isoformat(timespec='seconds')


# ---------------------------------------------------------------- state and runs

def folder_hash(root):
    """First 16 hex of sha256(str(root).lower()); names the state folder and the task folder."""
    return hashlib.sha256(str(root).lower().encode('utf-8')).hexdigest()[:16]


def state_dir(root, base=None):
    """Per-user state folder for this install: <base>/PI Planner 5/automation/<16 hex of sha256(root)>."""
    if base is None:
        base = Path(os.environ.get('LOCALAPPDATA') or (Path.home() / 'AppData' / 'Local'))
    digest = folder_hash(root)
    path = Path(base) / 'PI Planner 5' / 'automation' / digest
    path.mkdir(parents=True, exist_ok=True)
    return path


def new_run(state, script, trigger, now, occurrence=None):
    run_id = '%s-%s' % (now.strftime('%Y%m%d-%H%M%S'), script)
    run_dir = Path(state) / 'runs' / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    return run_id, run_dir


def write_plan(run_dir, plan):
    Path(run_dir).mkdir(parents=True, exist_ok=True)
    (Path(run_dir) / 'plan.json').write_text(
        json.dumps(plan, ensure_ascii=False, indent=2), encoding='utf-8')


def read_plan(run_dir):
    return json.loads((Path(run_dir) / 'plan.json').read_text(encoding='utf-8'))


def _sha256(path):
    h = hashlib.sha256()
    with open(str(path), 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def fingerprint_bytes(path, data, mtime):
    """The fingerprint of `data`, the bytes that were read from `path` (so a later edit shows as a change)."""
    return {'path': str(path), 'size': len(data), 'mtime': mtime, 'sha256': hashlib.sha256(data).hexdigest()}


def fingerprint(paths):
    out = []
    for p in paths:
        p = Path(p)
        st = p.stat()
        out.append({'path': str(p), 'size': st.st_size, 'mtime': st.st_mtime, 'sha256': _sha256(p)})
    return out


def changed_files(fps):
    """Paths whose file is gone or whose content differs from the fingerprint."""
    changed = []
    for fp in fps:
        p = Path(fp['path'])
        try:
            if p.stat().st_size != fp['size'] or _sha256(p) != fp['sha256']:
                changed.append(fp['path'])
        except OSError:
            changed.append(fp['path'])
    return changed


# ---------------------------------------------------------------- history

def _history(state):
    return Path(state) / 'history.jsonl'


def append_event(state, run_id, script, event, now, **detail):
    line = {'run_id': run_id, 'script': script, 'event': event, 'at': _iso(now)}
    line.update(detail)
    Path(state).mkdir(parents=True, exist_ok=True)
    with open(str(_history(state)), 'a', encoding='utf-8') as f:
        f.write(json.dumps(line, ensure_ascii=False) + '\n')


def _read_events(state):
    path = _history(state)
    if not path.exists():
        return []
    events = []
    for raw in path.read_text(encoding='utf-8').splitlines():
        raw = raw.strip()
        if not raw:
            continue
        try:
            events.append(json.loads(raw))
        except ValueError:
            continue
    return events


def _id_time(run_id):
    try:
        return datetime.strptime(run_id[:15], '%Y%m%d-%H%M%S')
    except ValueError:
        return None


def _prepared_day(text, fmt='%Y-%m-%dT%H:%M:%S'):
    try:
        return datetime.strptime(text, fmt).date()
    except (TypeError, ValueError):
        return None


def runs(state, now):
    """One record per run id, newest first. The last event decides the status, except that a waiting
    run prepared on an earlier local day is expired."""
    folded = {}
    order = []
    for ev in _read_events(state):
        rid = ev.get('run_id')
        if not rid:
            continue
        if rid not in folded:
            folded[rid] = {'events': []}
            order.append(rid)
        folded[rid]['events'].append(ev)
    result = []
    for rid in order:
        events = folded[rid]['events']
        last = events[-1]
        prepared = next((e for e in events if e.get('event') == 'prepared'), None)
        plan = {}
        plan_path = Path(state) / 'runs' / rid / 'plan.json'
        if plan_path.exists():
            try:
                plan = read_plan(plan_path.parent)
            except (OSError, ValueError):
                plan = {}
        prepared_at = (prepared or {}).get('at') or plan.get('prepared_at')
        if not prepared_at:
            t = _id_time(rid)
            prepared_at = _iso(t) if t else last.get('at')
        status = last.get('event')
        if status == 'waiting':
            # Fail closed: an unreadable preparation time falls back to the run id's date, and a run whose
            # day cannot be read at all is treated as expired (it can never be sent).
            day = _prepared_day(prepared_at) or _prepared_day(rid[:15], '%Y%m%d-%H%M%S')
            if day is None or day < now.date():
                status = 'expired'
        detail = {k: v for k, v in last.items() if k not in ('run_id', 'script', 'event', 'at')}
        result.append({
            'run_id': rid, 'script': last.get('script'), 'status': status,
            'trigger': plan.get('trigger') or (prepared or {}).get('trigger'),
            'occurrence': plan.get('occurrence') or (prepared or {}).get('occurrence'),
            'at': last.get('at'), 'detail': detail, 'prepared_at': prepared_at,
        })
    result.sort(key=lambda r: (r['prepared_at'] or '', r['run_id']), reverse=True)
    return result


def can_send(state, run_id, now):
    """None when the run may be sent, otherwise a short human reason."""
    rec = next((r for r in runs(state, now) if r['run_id'] == run_id), None)
    if rec is None:
        return 'This run was not found.'
    if rec['status'] == 'expired':
        return 'This preview expired at midnight — run again.'
    if rec['status'] != 'waiting':
        return 'This run is not waiting for approval (it is %s).' % rec['status']
    run_dir = Path(state) / 'runs' / run_id
    try:
        plan = read_plan(run_dir)
    except (OSError, ValueError):
        return 'The plan for this run is missing — run again.'
    changed = changed_files(plan.get('fingerprints', []))
    if changed:
        return '%s changed after the preview — run again' % Path(changed[0]).name
    return None


# ---------------------------------------------------------------- lock

class AlreadyRunning(Exception):
    pass


def _pid_alive(pid):
    if pid <= 0:
        return False
    if os.name == 'nt':
        import ctypes
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.GetLastError() == 5  # access denied: it exists
        try:
            code = ctypes.c_ulong()
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return code.value == 259  # STILL_ACTIVE
            return True
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


UNREADABLE_LOCK_SECONDS = 60


def _read_lock(lock):
    """(text, pid or None, age in seconds) of an existing lock file; None when it is gone."""
    try:
        text = lock.read_text(encoding='utf-8').strip()
        age = time.time() - lock.stat().st_mtime
    except FileNotFoundError:
        return None
    try:
        pid = int(text)
    except ValueError:
        pid = None
    return text, (pid if pid and pid > 0 else None), age


@contextlib.contextmanager
def script_lock(state, script):
    lock = Path(state) / 'locks' / (script + '.lock')
    lock.parent.mkdir(parents=True, exist_ok=True)
    acquired = False
    for _ in range(3):
        try:
            fd = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            try:
                found = _read_lock(lock)
            except OSError:
                raise AlreadyRunning('%s is already running (its lock cannot be read).' % script)
            if found is None:
                continue  # released meanwhile: try again
            text, pid, age = found
            if pid is None:
                # Empty or unreadable: the holder may have just created it and not written its pid yet.
                if age < UNREADABLE_LOCK_SECONDS:
                    raise AlreadyRunning('%s is already running.' % script)
            elif _pid_alive(pid):
                raise AlreadyRunning('%s is already running (process %d).' % (script, pid))
            # Stale. Remove it only if it is still the lock judged stale (another process may have replaced it).
            try:
                again = lock.read_text(encoding='utf-8').strip()
            except FileNotFoundError:
                continue
            except OSError:
                raise AlreadyRunning('%s is already running (its lock cannot be read).' % script)
            if again != text:
                continue
            try:
                lock.unlink()
            except OSError:
                pass
            continue
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(str(os.getpid()))
        acquired = True
        break
    if not acquired:
        raise AlreadyRunning('%s is already running.' % script)
    try:
        yield
    finally:
        try:
            lock.unlink()
        except OSError:
            pass


# ---------------------------------------------------------------- sending

class _RecorderItem:
    def __init__(self, outlook):
        self._outlook = outlook
        self.To = self.CC = self.Subject = self.HTMLBody = ''
        self.attachments = []
        self.Attachments = self

    def Add(self, path):
        self.attachments.append(Path(path).name)

    def Send(self):
        record = {
            'to': [s.strip() for s in self.To.split(';') if s.strip()],
            'cc': [s.strip() for s in self.CC.split(';') if s.strip()],
            'subject': self.Subject, 'attachments': self.attachments,
            'html_file': self._outlook.current_html_file,
        }
        with open(str(self._outlook.path), 'a', encoding='utf-8') as f:
            f.write(json.dumps(record, ensure_ascii=False) + '\n')


class _RecorderOutlook:
    """Stands in for Outlook when PI_AUTOMATION_FAKE_OUTLOOK names a file: one JSON line per email."""

    def __init__(self, path):
        self.path = Path(path)
        self.current_html_file = None

    def note_email(self, email):
        self.current_html_file = email.get('html_file')

    def CreateItem(self, kind):
        return _RecorderItem(self)


def _default_outlook():
    fake = os.environ.get(FAKE_OUTLOOK_ENV)
    if fake:
        return _RecorderOutlook(fake)
    import win32com.client
    return win32com.client.Dispatch('Outlook.Application')


def fake_outlook_path(outlook=None):
    """The recorder file named by PI_AUTOMATION_FAKE_OUTLOOK when it replaces Outlook, else None."""
    if outlook is not None:
        return None
    return os.environ.get(FAKE_OUTLOOK_ENV) or None


def send_emails(plan, run_dir, outlook=None, results=None):
    """Send each planned email, in order. Stops at the first failure; unattempted emails are not listed.

    Each result is appended to `results` (a new list when None) as soon as that email is done, so a caller
    that passes its own list still sees what went out when an interruption (KeyboardInterrupt) ends the
    loop: the interrupted email is recorded as not sent and the interruption is raised again."""
    run_dir = Path(run_dir)
    results = [] if results is None else results
    try:
        if outlook is None:
            outlook = _default_outlook()
    except Exception as exc:
        first = plan['emails'][0]['id'] if plan.get('emails') else ''
        if first:
            results.append({'id': first, 'ok': False, 'error': str(exc)})
        return results
    note = getattr(outlook, 'note_email', None)
    for email in plan.get('emails', []):
        try:
            if note:
                note(email)
            item = outlook.CreateItem(0)
            item.To = '; '.join(email.get('to', []))
            item.CC = '; '.join(email.get('cc', []))
            item.Subject = email.get('subject', '')
            item.HTMLBody = (run_dir / email['html_file']).read_text(encoding='utf-8')
            for name in email.get('attachments', []):
                item.Attachments.Add(str((run_dir / name).resolve()))
            item.Send()
        except Exception as exc:
            results.append({'id': email['id'], 'ok': False, 'error': str(exc)})
            break
        except BaseException as exc:
            results.append({'id': email['id'], 'ok': False,
                            'error': 'Interrupted (%s)' % exc.__class__.__name__})
            raise
        results.append({'id': email['id'], 'ok': True, 'error': ''})
    return results


# ---------------------------------------------------------------- housekeeping

def prune_runs(state, now, keep_days=90):
    runs_dir = Path(state) / 'runs'
    if not runs_dir.is_dir():
        return 0
    cutoff = now - timedelta(days=keep_days)
    removed = 0
    for entry in runs_dir.iterdir():
        t = _id_time(entry.name)
        if entry.is_dir() and t is not None and t < cutoff:
            shutil.rmtree(str(entry), ignore_errors=True)
            removed += 1
    return removed
