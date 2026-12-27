"""Remote list scripts (daily and weekend): prepare builds the combined file and the email plan and
sends nothing; clear empties columns C and D of the team files after the email was sent.

Edit BASE_PATH (or set PI_AUTOMATION_REMOTE_BASE), FOLDERS and RECIPIENT below to change where the lists
are read from and who gets the email.
"""
from __future__ import annotations

import io
import os
import sys
import tempfile
from datetime import datetime
from pathlib import Path

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

import automation_core as core

# ----------------------------------------------------------------------
# Configuration (editable)
# ----------------------------------------------------------------------

DEFAULT_BASE_PATH = r"C:\SampleShares\APM\Remote List"
BASE_ENV = 'PI_AUTOMATION_REMOTE_BASE'


def default_base_path():
    return os.environ.get(BASE_ENV) or DEFAULT_BASE_PATH


BASE_PATH = default_base_path()

RECIPIENT = "manager@example.com"

FOLDERS = [
    "team-Framework", "team-A-Platform", "team-PlatformTest",
    "team-Payments", "team-A-Payments", "team-PaymentsTest",
    "team-WebPortal", "team-MobileApp", "team-ApiGateway",
    "team-BackOffice", "team-Analytics", "team-DataTest",
]

HEADERS = ["لاین", "تیم", "نام و نام خانوادگی", "علت"]

LISTS = {
    'daily': {
        'script': 'daily-remote',
        'label': 'Daily remote list',
        'subject': 'لیست دورکاری روزانه',
        'body_line': 'لیست دورکاری روزانه تقدیم حضورتان می\u200cگردد',
    },
    'weekend': {
        'script': 'weekend-remote',
        'label': 'Weekend remote list',
        'subject': 'لیست دورکاری آخر هفته',
        'body_line': 'لیست دورکاری آخر هفته تقدیم حضورتان می گردد',
    },
}

_HTML = """
        <html dir="rtl">

        <head>

        <meta charset="UTF-8">

        <style>

            body {
                font-family: 'B Nazanin', 'B Nazanin Bold', 'Tahoma', sans-serif;
                font-size: 14pt;
                direction: rtl;
            }

            p, div, span, li {
                font-family: 'B Nazanin', 'B Nazanin Bold', 'Tahoma', sans-serif;
                font-weight: normal;
            }

            b, strong, h1, h2, h3, h4, h5, h6 {
                font-family: 'B Nazanin', 'B Nazanin Bold', 'Tahoma', sans-serif;
                font-weight: bold;
            }

        </style>

        </head>

        <body>

        <p>با سلام و درود</p>

        <p>%s</p>

        <p>متشکرم.</p>

        </body>

        </html>

        """


class AmbiguousListFile(RuntimeError):
    """More than one remote-list file in one team folder."""


# ----------------------------------------------------------------------
# File matching
# ----------------------------------------------------------------------

def _normal_stem(name):
    return os.path.splitext(name)[0].lower().replace(' ', '-').replace('_', '-')


def _matches(name, kind):
    if name.startswith('~$') or not name.lower().endswith(('.xlsx', '.xlsm')):
        return False
    stem = _normal_stem(name)
    if kind == 'weekend':
        return stem.endswith('-weekend-remote-list')
    return stem.endswith('-remote-list') and not stem.endswith('-weekend-remote-list')


def find_list_file(folder, kind):
    """The team's list file for this kind, None when there is none; two matches raise AmbiguousListFile."""
    folder = Path(folder)
    if not folder.is_dir():
        return None
    found = sorted(p for p in folder.iterdir() if p.is_file() and _matches(p.name, kind))
    if len(found) > 1:
        raise AmbiguousListFile('More than one %s remote-list file in %s: %s' % (
            kind, folder, ' and '.join(p.name for p in found)))
    return found[0] if found else None


# ----------------------------------------------------------------------
# Prepare: combine into the run folder, send nothing, change nothing on the share
# ----------------------------------------------------------------------

def _border():
    side = Side(style='thin')
    return Border(left=side, right=side, top=side, bottom=side)


def _new_combine_workbook():
    wb = Workbook()
    ws = wb.active
    ws.title = "Combine"
    for col, header in enumerate(HEADERS, 1):
        cell = ws.cell(row=1, column=col, value=header)
        cell.font = Font(name='Calibri', size=11, bold=True, color='FFFFFF')
        cell.fill = PatternFill(start_color='4472C4', end_color='4472C4', fill_type='solid')
        cell.alignment = Alignment(horizontal='center', vertical='center')
        cell.border = _border()
    for letter, width in (('A', 15), ('B', 20), ('C', 30), ('D', 40)):
        ws.column_dimensions[letter].width = width
    return wb, ws


def prepare(kind, run_dir, base_path=None, folders=None, run_id=None, trigger='run-now',
            occurrence=None, now=None, log=None):
    """Build Combine.xlsx and the email body in run_dir and return the plan. Sends and clears nothing."""
    if kind not in LISTS:
        raise ValueError('Unknown remote list kind: %s' % kind)
    spec = LISTS[kind]
    base = Path(BASE_PATH if base_path is None else base_path)
    folders = FOLDERS if folders is None else folders
    now = now or datetime.now()
    run_dir = Path(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)
    say = log or (lambda text: None)

    if not base.is_dir():
        raise RuntimeError('Source folder unavailable: %s. Email cancelled.' % base)

    combined, ws = _new_combine_workbook()
    row_no = 2
    team_files = []
    fingerprints = []
    for folder_name in folders:
        file_path = find_list_file(base / folder_name, kind)
        if not file_path:
            say('No matching remote-list file found: %s' % folder_name)
            continue
        try:
            # Fingerprint the very bytes that are read, so an edit made after this read is seen at send time.
            mtime = file_path.stat().st_mtime
            data = file_path.read_bytes()
            fingerprints.append(core.fingerprint_bytes(file_path, data, mtime))
            wb = load_workbook(io.BytesIO(data), data_only=True)
            try:
                if 'List' in wb.sheetnames:
                    sheet, sheet_name = wb['List'], 'List'
                else:
                    sheet, sheet_name = wb.active, None
                    say("'List' sheet not found in %s, using active sheet" % folder_name)
                values = [r for r in sheet.iter_rows(min_row=2, values_only=True) if any(r)]
            finally:
                wb.close()
        except Exception as exc:
            raise RuntimeError("Could not read %s: %s" % (file_path, exc)) from exc
        team_files.append((file_path, sheet_name))
        for row in values:
            cells = [(str(v) if v else "") for v in row[:4]]
            cells += [""] * (4 - len(cells))
            if cells[2].strip() == "":
                continue  # a row without a name in column C is not sent
            for col_idx, value in enumerate(cells, 1):
                cell = ws.cell(row=row_no, column=col_idx, value=value)
                cell.font = Font(name='Calibri', size=11)
                cell.alignment = Alignment(horizontal='center', vertical='center')
                cell.border = _border()
            row_no += 1
        say('Processed: %s' % folder_name)

    valid_rows = row_no - 2
    say('Valid rows with a non-empty column C: %d' % valid_rows)
    if valid_rows == 0:
        combined.close()
        raise RuntimeError('No valid rows. Email and cleanup cancelled.')
    combined.save(str(run_dir / 'Combine.xlsx'))
    combined.close()
    (run_dir / 'email-1.html').write_text(_HTML % spec['body_line'], encoding='utf-8')

    run_id = run_id or '%s-%s' % (now.strftime('%Y%m%d-%H%M%S'), spec['script'])
    count = len(team_files)
    return {
        'version': 1,
        'run_id': run_id,
        'script': spec['script'],
        'trigger': trigger,
        'occurrence': occurrence,
        'prepared_at': now.isoformat(timespec='seconds'),
        'answers': {},
        'emails': [{
            'id': 'e1', 'label': spec['label'], 'group': None, 'to': [RECIPIENT], 'cc': [],
            'subject': spec['subject'], 'html_file': 'email-1.html', 'attachments': ['Combine.xlsx'],
        }],
        'blocked': [],
        'clear': [{'kind': 'remote-columns', 'file': str(p), 'sheet': s, 'columns': [3, 4]}
                  for p, s in team_files],
        'after_sending': ['Columns C and D are cleared in %d team file%s.' % (count, '' if count == 1 else 's')],
        'fingerprints': fingerprints,
    }


# ----------------------------------------------------------------------
# Clear: empty columns C and D (from row 2) of every team file
# ----------------------------------------------------------------------

def clear(plan, log=None):
    """Clear the team files named in the plan. Returns the files that could not be cleared."""
    say = log or (lambda text: None)
    failed = []
    for entry in plan.get('clear', []):
        if entry.get('kind') != 'remote-columns':
            continue
        path = entry['file']
        try:
            wb = load_workbook(path)
            try:
                ws = wb[entry['sheet']] if entry.get('sheet') in wb.sheetnames else wb.active
                for row in range(2, ws.max_row + 1):
                    for col in entry.get('columns', [3, 4]):
                        ws.cell(row=row, column=col).value = None
                wb.save(path)
            finally:
                wb.close()
            say('Cleared columns C-D: %s' % os.path.basename(path))
        except Exception as exc:
            say('Failed to clear %s: %s' % (path, exc))
            failed.append(path)
    return failed


# ----------------------------------------------------------------------
# Interactive console flow (the two script files call this)
# ----------------------------------------------------------------------

def main(kind):
    print('Starting remote list processing (%s)...' % kind)
    print('=' * 50)
    run_dir = Path(tempfile.mkdtemp(prefix='pi-planner-remote-'))
    try:
        plan = prepare(kind, run_dir, log=print)
    except (RuntimeError, AmbiguousListFile) as exc:
        print('Cannot continue: %s' % exc)
        return 1
    email = plan['emails'][0]
    print('\nTo: %s' % '; '.join(email['to']))
    print('Subject: %s' % email['subject'])
    wb = load_workbook(str(run_dir / 'Combine.xlsx'), data_only=True)
    for row in wb.active.iter_rows(min_row=2, values_only=True):
        print('  ' + ' | '.join(str(v) for v in row))
    wb.close()
    try:
        answer = input('\nSend? (y/N) ')
    except EOFError:
        answer = ''
    if answer.strip().lower() != 'y':
        print('Cancelled. Nothing was sent and nothing was cleared.')
        return 0
    changed = core.changed_files(plan['fingerprints'])
    if changed:
        print('%s changed after the preview. Nothing was sent. Run again.' % os.path.basename(changed[0]))
        return 1
    results = core.send_emails(plan, run_dir)
    if not results or not all(r['ok'] for r in results):
        error = results[-1]['error'] if results else 'Outlook is not available'
        print('Email failed to send: %s. Nothing was cleared.' % error)
        return 1
    print('Email sent.')
    failed = clear(plan, log=print)
    if failed:
        print('\nThe email was sent, but these files could not be cleared (close them in Excel and clear columns C-D by hand):')
        for path in failed:
            print('  ' + path)
        return 1
    print('\n' + ' '.join(plan['after_sending']))
    print('Process completed successfully.')
    return 0
