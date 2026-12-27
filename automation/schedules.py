"""Schedules for the automation scripts, the same-day rules, Persian dates and Task Scheduler.

Standard library only, Python 3.8 compatible.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from datetime import date, datetime, timedelta
from pathlib import Path
from xml.sax.saxutils import escape

import automation_core as core

TASK_ROOT = "\\PI Planner 5"
SCRIPT_IDS = ('daily-remote', 'weekend-remote', 'oncall')
DAYS = ('sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri')
_WEEKDAY = {'mon': 0, 'tue': 1, 'wed': 2, 'thu': 3, 'fri': 4, 'sat': 5, 'sun': 6}
_DAY_ELEMENT = {'sat': 'Saturday', 'sun': 'Sunday', 'mon': 'Monday', 'tue': 'Tuesday',
                'wed': 'Wednesday', 'thu': 'Thursday', 'fri': 'Friday'}
LOOKBACK = timedelta(days=7)
ISO = '%Y-%m-%dT%H:%M:%S'

# Copied from oncall_onsite_with_archive.py (that module needs pandas, so it is not imported).
PERSIAN_MONTHS = (
    "فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور",
    "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند"
)
_WEEKDAYS = (
    r"شنبه|یک[‌ -]?شنبه|دو[‌ -]?شنبه|سه[‌ -]?شنبه|"
    r"چهار[‌ -]?شنبه|پنج[‌ -]?شنبه|جمعه"
)
RELEASE_RE = re.compile(r"[0-9۰-۹]{1,10}")
LIVE_DATE_RE = re.compile(
    r"^(?:(?:%s)\s+)?[0-9۰-۹]{1,2}\s+(?:%s)(?:\s+[0-9۰-۹]{4})?$"
    % (_WEEKDAYS, "|".join(map(re.escape, PERSIAN_MONTHS)))
)
_FORBIDDEN_DATE_CHARS = re.compile(r"[\\/:;|<>\"'`$&]")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


# ---------------------------------------------------------------- storage

def load(state):
    path = Path(state) / 'schedules.json'
    if not path.exists():
        return {}
    with open(str(path), encoding='utf-8') as f:
        return json.load(f)


def save(state, schedules):
    path = Path(state) / 'schedules.json'
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(schedules, f, ensure_ascii=False, indent=2)
        os.replace(tmp, str(path))
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


# ---------------------------------------------------------------- validation

def _time_parts(text):
    return int(text[:2]), int(text[3:5])


def validate(schedule, now):
    errors = []
    repeat = schedule.get('repeat')
    time_ok = bool(TIME_RE.match(str(schedule.get('time') or '')))
    if not time_ok:
        errors.append('Time must be HH:MM (24-hour).')
    if schedule.get('script') not in SCRIPT_IDS:
        errors.append('Choose a script.')
    if repeat == 'weekly':
        days = schedule.get('days') or []
        if not days or any(d not in DAYS for d in days):
            errors.append('Choose at least one day.')
    elif repeat == 'once':
        try:
            d = datetime.strptime(str(schedule.get('date')), '%Y-%m-%d').date()
        except ValueError:
            errors.append('Choose a date.')
        else:
            if time_ok:
                h, m = _time_parts(schedule['time'])
                if datetime(d.year, d.month, d.day, h, m) <= now:
                    errors.append('The date and time are in the past.')
    elif repeat != 'daily':
        errors.append('Choose how often to repeat.')
    if schedule.get('script') == 'oncall':
        errors.extend(validate_answers(schedule.get('answers')))
    return errors


def validate_answers(answers):
    """Errors in the on-call answers {release, live_date, banks}; empty when they are fine."""
    if not isinstance(answers, dict):
        return ['On-call answers are required: release number, date of live and banks.']
    errors = []
    release = str(answers.get('release') or '').strip()
    if not RELEASE_RE.fullmatch(release):
        errors.append('Release number: digits only (up to 10).')
    live = ' '.join(str(answers.get('live_date') or '').split())
    if not LIVE_DATE_RE.match(live) or _FORBIDDEN_DATE_CHARS.search(live):
        errors.append('Date of live: use a form like «۱۲ تیر» or «جمعه ۱۶ مرداد».')
    banks = answers.get('banks')
    all_banks = isinstance(banks, str) and banks.strip().lower() == 'all'
    named = isinstance(banks, (list, tuple)) and any(str(b).strip() for b in banks)
    if not (all_banks or named):
        errors.append('Banks: choose All banks or at least one bank.')
    return errors


# ---------------------------------------------------------------- occurrences

def occurrences(schedule, start, end):
    """Occurrences with start <= occurrence <= end, oldest first."""
    h, m = _time_parts(schedule['time'])
    repeat = schedule['repeat']
    out = []
    if repeat == 'once':
        d = datetime.strptime(schedule['date'], '%Y-%m-%d').date()
        occ = datetime(d.year, d.month, d.day, h, m)
        return [occ] if start <= occ <= end else []
    wanted = set(_WEEKDAY[d] for d in schedule.get('days') or []) if repeat == 'weekly' else None
    day = start.date()
    while day <= end.date():
        if wanted is None or day.weekday() in wanted:
            occ = datetime(day.year, day.month, day.day, h, m)
            if start <= occ <= end:
                out.append(occ)
        day += timedelta(days=1)
    return out


def next_run(schedule, now):
    """First occurrence strictly after now, or None."""
    horizon = datetime.max if schedule['repeat'] == 'once' else now + timedelta(days=8)
    for occ in occurrences(schedule, now, horizon):
        if occ > now:
            return occ
    return None


def pending(schedule, handled, now):
    """Unhandled occurrences: ('run', occ) today at or before now, ('missed', occ) on earlier days."""
    since = now - LOOKBACK
    created = schedule.get('created_at')
    if created:
        try:
            since = max(since, datetime.fromisoformat(created))
        except ValueError:
            pass
    out = []
    for occ in occurrences(schedule, since, now):
        if occ.strftime(ISO) in handled:
            continue
        out.append(('run' if occ.date() == now.date() else 'missed', occ))
    return out


# ---------------------------------------------------------------- Persian dates

_DIGITS = '۰۱۲۳۴۵۶۷۸۹'


def _persian_digits(n):
    return ''.join(_DIGITS[int(c)] for c in str(n))


def _to_jalali(gy, gm, gd):
    g_d_m = (0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334)
    gy2 = gy + 1 if gm > 2 else gy
    days = (355666 + 365 * gy + (gy2 + 3) // 4 - (gy2 + 99) // 100 + (gy2 + 399) // 400
            + gd + g_d_m[gm - 1])
    jy = -1595 + 33 * (days // 12053)
    days %= 12053
    jy += 4 * (days // 1461)
    days %= 1461
    if days > 365:
        jy += (days - 1) // 365
        days = (days - 1) % 365
    if days < 186:
        jm = 1 + days // 31
        jd = 1 + days % 31
    else:
        jm = 7 + (days - 186) // 30
        jd = 1 + (days - 186) % 30
    return jy, jm, jd


def persian_date(d, year=False):
    jy, jm, jd = _to_jalali(d.year, d.month, d.day)
    text = '%s %s' % (_persian_digits(jd), PERSIAN_MONTHS[jm - 1])
    if year:
        text += ' ' + _persian_digits(jy)
    return text


# ---------------------------------------------------------------- Task Scheduler XML

_XML_HEAD = '<?xml version="1.0" encoding="UTF-16"?>\n'
_TASK_OPEN = '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n'


def _common(command, arguments, workdir):
    return (
        '  <Principals>\n'
        '    <Principal id="Author">\n'
        '      <LogonType>InteractiveToken</LogonType>\n'
        '      <RunLevel>LeastPrivilege</RunLevel>\n'
        '    </Principal>\n'
        '  </Principals>\n'
        '  <Settings>\n'
        '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n'
        '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n'
        '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n'
        '    <StartWhenAvailable>true</StartWhenAvailable>\n'
        '    <Enabled>true</Enabled>\n'
        '    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>\n'
        '  </Settings>\n'
        '  <Actions Context="Author">\n'
        '    <Exec>\n'
        '      <Command>%s</Command>\n'
        '      <Arguments>%s</Arguments>\n'
        '      <WorkingDirectory>%s</WorkingDirectory>\n'
        '    </Exec>\n'
        '  </Actions>\n'
        '</Task>\n' % (escape(str(command)), escape(str(arguments)), escape(str(workdir)))
    )


def task_xml(schedule, command, arguments, workdir):
    h, m = _time_parts(schedule['time'])
    if schedule['repeat'] == 'once':
        boundary = '%sT%02d:%02d:00' % (schedule['date'], h, m)
        trigger = (
            '    <TimeTrigger>\n'
            '      <StartBoundary>%s</StartBoundary>\n'
            '      <Enabled>true</Enabled>\n'
            '    </TimeTrigger>\n' % boundary
        )
    else:
        boundary = '%sT%02d:%02d:00' % (date.today().isoformat(), h, m)
        if schedule['repeat'] == 'weekly':
            days = ''.join('<%s />' % _DAY_ELEMENT[d] for d in DAYS if d in schedule.get('days', []))
            recurrence = ('      <ScheduleByWeek>\n'
                          '        <DaysOfWeek>%s</DaysOfWeek>\n'
                          '        <WeeksInterval>1</WeeksInterval>\n'
                          '      </ScheduleByWeek>\n' % days)
        else:
            recurrence = ('      <ScheduleByDay>\n'
                          '        <DaysInterval>1</DaysInterval>\n'
                          '      </ScheduleByDay>\n')
        trigger = (
            '    <CalendarTrigger>\n'
            '      <StartBoundary>%s</StartBoundary>\n'
            '      <Enabled>true</Enabled>\n'
            '%s'
            '    </CalendarTrigger>\n' % (boundary, recurrence)
        )
    return _XML_HEAD + _TASK_OPEN + '  <Triggers>\n' + trigger + '  </Triggers>\n' + _common(
        command, arguments, workdir)


def _current_user():
    user = os.environ.get('USERNAME') or os.environ.get('USER') or ''
    domain = os.environ.get('USERDOMAIN') or ''
    return '%s\\%s' % (domain, user) if domain else user


def logon_task_xml(command, arguments, workdir):
    trigger = (
        '    <LogonTrigger>\n'
        '      <Enabled>true</Enabled>\n'
        '      <UserId>%s</UserId>\n'
        '    </LogonTrigger>\n' % escape(_current_user())
    )
    return _XML_HEAD + _TASK_OPEN + '  <Triggers>\n' + trigger + '  </Triggers>\n' + _common(
        command, arguments, workdir)


# ---------------------------------------------------------------- schtasks

_NO_WINDOW = 0x08000000  # CREATE_NO_WINDOW


def _task_name(root, name):
    return '%s\\%s\\%s' % (TASK_ROOT, core.folder_hash(root), name)


def _schtasks(args):
    done = subprocess.run(['schtasks'] + list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          stdin=subprocess.DEVNULL, creationflags=_NO_WINDOW)
    out = done.stdout.decode('mbcs', 'replace') if os.name == 'nt' else done.stdout.decode('utf-8', 'replace')
    err = done.stderr.decode('mbcs', 'replace') if os.name == 'nt' else done.stderr.decode('utf-8', 'replace')
    return done.returncode, out, err


def _create(name, xml):
    fd, path = tempfile.mkstemp(suffix='.xml')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(xml.encode('utf-16'))  # BOM + UTF-16 LE
        code, out, err = _schtasks(['/Create', '/XML', path, '/TN', name, '/F'])
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    if code != 0:
        raise RuntimeError((err or out).strip())


def _pythonw(python):
    return Path(python).parent / 'pythonw.exe'


def _run_py(root):
    return Path(root) / 'automation' / 'run.py'


def install(root, schedule, python):
    command = _pythonw(python)
    arguments = '-B "%s" scheduled %s' % (_run_py(root), schedule['script'])
    workdir = Path(root) / 'automation'
    _create(_task_name(root, schedule['script']), task_xml(schedule, command, arguments, workdir))


def installed(root, script):
    return _schtasks(['/Query', '/TN', _task_name(root, script)])[0] == 0


def uninstall(root, script):
    name = _task_name(root, script)
    if not installed(root, script):
        return
    code, out, err = _schtasks(['/Delete', '/TN', name, '/F'])
    if code != 0:
        raise RuntimeError((err or out).strip())


def ensure_catch_up(root, python):
    command = _pythonw(python)
    arguments = '-B "%s" catch-up' % _run_py(root)
    _create(_task_name(root, 'catch-up'), logon_task_xml(command, arguments, Path(root) / 'automation'))


def remove_catch_up_if_unused(root, schedules):
    if not schedules:
        uninstall(root, 'catch-up')
