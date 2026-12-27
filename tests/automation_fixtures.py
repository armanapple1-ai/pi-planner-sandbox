"""Fake share folders and a recording Outlook for the automation tests. Nothing here touches a real share."""
from pathlib import Path

from openpyxl import Workbook

LIST_HEADERS = ['لاین', 'تیم', 'نام و نام خانوادگی', 'علت']


def _write_list(path, rows, sheet='List'):
    wb = Workbook()
    ws = wb.active
    ws.title = sheet
    ws.append(LIST_HEADERS)
    for row in rows:
        ws.append(row)
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(str(path))
    wb.close()


def make_remote_share(root):
    """The fake share used in tests: weekend files for A-Platform (one named row, one empty row) and WebPortal,
    a daily file for ApiGateway, and both a daily and a weekend file in Payments."""
    root = Path(root)
    _write_list(root / 'team-A-Platform' / 'A-Platform-Weekend-Remote-List.xlsx', [
        ['پلتفرم', 'A-Platform', 'علی رضایی', 'بیماری'],
        ['پلتفرم', 'A-Platform', None, 'بدون نام'],
    ])
    _write_list(root / 'team-WebPortal' / 'WebPortal-Weekend-Remote-List.xlsx', [
        ['کانال', 'WebPortal', 'سارا احمدی', 'مأموریت'],
    ])
    _write_list(root / 'team-ApiGateway' / 'ApiGateway-Daily-Remote-List.xlsx', [
        ['درگاه', 'ApiGateway', 'رضا کریمی', 'دورکاری'],
    ])
    _write_list(root / 'team-Payments' / 'payments-remote-list.xlsx', [
        ['پرداخت', 'Payments', 'مریم صادقی', 'روزانه'],
    ])
    _write_list(root / 'team-Payments' / 'payments-weekend-remote list.xlsx', [
        ['پرداخت', 'Payments', None, 'آخر هفته'],
    ])
    return root


def make_oncall_folder(root, blocked=False):
    """On-call team files (Card, Core) with their banks sheets. blocked=True adds a Core-Test.xlsx whose
    سپه row has an empty column C."""
    from openpyxl import Workbook as _Workbook
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    headers = ['نام', 'تیم', 'ایمیل', 'D', 'وضعیت', 'F', 'G', 'محصول', 'I', 'بانک']

    def team(name, rows, banks):
        wb = _Workbook()
        ws = wb.active
        ws.title = 'Sheet1'
        ws.append(headers)
        for row in rows:
            ws.append(row)
        bs = wb.create_sheet('banks')
        for row in banks:
            bs.append(row)
        wb.save(str(root / name))
        wb.close()

    team('Card.xlsx', [
        ['علی', 'کارت', 'ali@example.com', None, 'ملت | On call\nسپه | On site', None, None, 'کارت', None, 'ملت, سپه'],
        ['سارا', 'کارت', 'sara@example.com', None, 'On site', None, None, 'کارت', None, 'ملت'],
        ['رضا', 'کارت', 'reza@example.com', None, None, None, None, 'کارت', None, None],
    ], [['bank', 'email'], ['ملت', 'mellat-lead@example.com']])
    team('Core.xlsx', [
        ['مریم', 'کور', 'maryam@example.com', None, 'سپه | On call', None, None, 'کور', None, 'سپه'],
    ], [['bank', 'email'], ['سپه', 'sepah-lead@example.com; ops@example.com']])
    if blocked:
        team('Core-Test.xlsx', [
            ['حسین', 'کور', None, None, 'سپه | On call', None, None, 'کور', None, 'سپه'],
        ], [['bank', 'email'], ['سپه', 'sepah-lead@example.com']])
    return root


class _Attachments:
    def __init__(self, item):
        self._item = item

    def Add(self, path):
        self._item.attachments.append(str(path))


class _Item:
    def __init__(self, outlook):
        self._outlook = outlook
        self.To = self.CC = self.Subject = self.HTMLBody = ''
        self.attachments = []
        self.Attachments = _Attachments(self)

    def Send(self):
        outlook = self._outlook
        outlook.attempts += 1
        if outlook.fail_on is not None and outlook.attempts == outlook.fail_on:
            raise RuntimeError('Outlook refused to send')
        if outlook.interrupt_on is not None and outlook.attempts == outlook.interrupt_on:
            raise KeyboardInterrupt()
        outlook.sent.append({
            'To': self.To, 'CC': self.CC, 'Subject': self.Subject, 'HTMLBody': self.HTMLBody,
            'attachments': list(self.attachments),
        })


class RecorderOutlook:
    """Mimics outlook.CreateItem(0); fail_on=N makes the Nth Send raise RuntimeError, interrupt_on=N makes it
    raise KeyboardInterrupt (as Ctrl+C would)."""

    def __init__(self, fail_on=None, interrupt_on=None):
        self.fail_on = fail_on
        self.interrupt_on = interrupt_on
        self.attempts = 0
        self.sent = []

    def CreateItem(self, kind):
        return _Item(self)
