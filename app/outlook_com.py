"""Outlook bridge through pywin32 (win32com), used when pywin32 is installed (see outlook_search.py).

Takes the same requests and gives the same answers as outlook_bridge.ps1. It attaches to the Outlook that
is already running and never starts it. It reads the default mailbox only and changes nothing in it.
COM runs in the request's own thread. The deadline and a newer search are checked between folders, but
one stuck Outlook call can't be interrupted.
"""
import os
import time
import pythoncom  # ImportError without pywin32: outlook_search then uses PowerShell
import win32com.client

MK_E_UNAVAILABLE = -2147221021  # 0x800401E3: no running Outlook to attach to
MAIL_FOLDER = 0
# Deleted Items, Outbox, Drafts, Conflicts, Sync Issues, Local Failures, Server Failures, Junk, RSS Feeds
SKIPPED_FOLDERS = [3, 4, 16, 19, 20, 21, 22, 23, 25]
PR_ATTACH_CONTENT_ID = 'http://schemas.microsoft.com/mapi/proptag/0x3712001F'
COLUMNS = ['EntryID', 'Subject', 'SenderName', 'ReceivedTime', 'urn:schemas:httpmail:textdescription']


class Failure(Exception):
    def __init__(self, code, detail=''):
        super().__init__(code)
        self.code, self.detail = code, detail


def hresult(error):
    code = getattr(error, 'hresult', None)
    if code is None and getattr(error, 'args', None): code = error.args[0]
    return code if isinstance(code, int) else None


def date_text(value):
    try: return value.strftime('%Y-%m-%dT%H:%M:%S') if value else None
    except Exception: return None


def children(folder):
    try: return list(folder.Folders)
    except Exception: return []


def mapi_property(item, name):
    try: return item.PropertyAccessor.GetProperty(name)
    except Exception: return None


def read(item, name, default=''):
    try:
        value = getattr(item, name)
        return default if value is None else value
    except Exception: return default


class ComBridge:
    name = 'pywin32'

    def __init__(self, get_active=None, initialize=True):
        self.get_active = get_active or win32com.client.GetActiveObject
        self.initialize = initialize

    def run(self, request, timeout, cancelled=lambda: False):
        if self.initialize: pythoncom.CoInitialize()
        try:
            operation = {'search': self.search, 'message': self.message, 'attachment': self.attachment, 'open': self.open}[request['op']]
            return {'ok': True, **operation(request, time.monotonic() + timeout, cancelled)}
        except Failure as failure:
            return {'ok': False, 'code': failure.code, 'detail': failure.detail}
        except Exception:
            return {'ok': False, 'code': 'OUTLOOK_COM', 'detail': 'Outlook call failed.'}
        finally:
            if self.initialize: pythoncom.CoUninitialize()

    def session(self):
        try: app = self.get_active('Outlook.Application')
        except Exception as error:
            raise Failure('OUTLOOK_NOT_RUNNING' if hresult(error) == MK_E_UNAVAILABLE else 'OUTLOOK_COM', 'attach')
        try:
            namespace = app.Session
            return namespace, namespace.DefaultStore
        except Exception:
            raise Failure('OUTLOOK_PROFILE')

    def item(self, entry_id):
        namespace, _ = self.session()
        try: return namespace.GetItemFromID(entry_id)
        except Exception: raise Failure('OUTLOOK_NOT_FOUND')

    def search(self, request, deadline, cancelled):
        _, store = self.session()
        deadline = min(deadline, time.monotonic() + float(request['budget']))
        try: root = store.GetRootFolder()
        except Exception: raise Failure('OUTLOOK_MAILBOX')
        indexed = bool(read(store, 'IsInstantSearchEnabled', False))
        skipped = set()
        for kind in SKIPPED_FOLDERS:
            try: skipped.add(store.GetDefaultFolder(kind).EntryID)
            except Exception: pass
        messages, folders, partial = {}, 0, False
        queue = [(folder, 1) for folder in children(root)]
        while queue:
            if cancelled(): raise Failure('OUTLOOK_CANCELLED')
            if time.monotonic() > deadline or folders >= request['maxFolders'] or len(messages) >= request['maxMessages']:
                partial = True; break
            folder, depth = queue.pop(0)
            if read(folder, 'EntryID', None) in skipped: continue
            if depth < request['maxDepth']: queue.extend((child, depth + 1) for child in children(folder))
            if read(folder, 'DefaultItemType', None) != MAIL_FOLDER: continue
            folders += 1
            for query in request['queries']:
                try:
                    table = folder.GetTable(query['indexed' if indexed else 'scan'], 0)
                    table.Columns.RemoveAll()
                    for column in COLUMNS: table.Columns.Add(column)
                    rows = 0
                    while not table.EndOfTable and rows < request['maxRowsPerQuery']:
                        entry_id, subject, sender, received, preview = table.GetNextRow().GetValues()
                        rows += 1
                        found = messages.setdefault(entry_id, {'id': entry_id, 'subject': subject or '', 'senderName': sender or '',
                                                               'date': date_text(received), 'preview': (preview or '')[:300], 'queries': []})
                        if query['id'] not in found['queries']: found['queries'].append(query['id'])
                except Exception:
                    continue  # one unreadable folder doesn't stop the search
        return {'messages': list(messages.values()), 'folders': folders, 'partial': partial, 'indexed': indexed}

    def message(self, request, deadline, cancelled):
        """The email for reading in PI Planner: headers, text and HTML body, attachments. Inline images that
        the HTML shows (cid:) are saved as files in request['saveDir'], a folder the caller deletes."""
        item = self.item(request['id'])
        email = str(read(item, 'SenderEmailAddress'))
        if read(item, 'SenderEmailType') == 'EX':
            try: email = item.Sender.GetExchangeUser().PrimarySmtpAddress or email
            except Exception: pass
        html = str(read(item, 'HTMLBody'))[:request.get('htmlLimit', 3_000_000)]
        attachments, saved = [], 0
        try:
            for index in range(1, int(item.Attachments.Count) + 1):
                attachment = item.Attachments.Item(index)
                size = int(read(attachment, 'Size', 0) or 0)
                cid = str(mapi_property(attachment, PR_ATTACH_CONTENT_ID) or '').strip('<>')
                inline = bool(cid) and ('cid:' + cid).casefold() in html.casefold()
                entry = {'index': index, 'name': str(read(attachment, 'FileName')), 'size': size, 'contentId': cid, 'inline': inline}
                if inline and request.get('saveDir') and size <= request.get('inlineLimit', 0) and saved + size <= request.get('inlineTotal', 0):
                    try:
                        attachment.SaveAsFile(os.path.join(request['saveDir'], f'inline-{index}.bin'))
                        entry['file'] = f'inline-{index}.bin'; saved += size
                    except Exception: pass
                attachments.append(entry)
        except Exception: pass
        return {'message': {'subject': str(read(item, 'Subject')), 'from': str(read(item, 'SenderName')),
                            'fromEmail': email if '@' in email else '', 'to': str(read(item, 'To')), 'cc': str(read(item, 'CC')),
                            'date': date_text(read(item, 'ReceivedTime', None) or read(item, 'SentOn', None)),
                            'body': str(read(item, 'Body'))[:200_000], 'html': html, 'attachments': attachments}}

    def attachment(self, request, deadline, cancelled):
        """Saves one attachment to request['path'] (a file in a folder the caller deletes)."""
        item = self.item(request['id'])
        try: attachment = item.Attachments.Item(int(request['index']))
        except Exception: raise Failure('OUTLOOK_NOT_FOUND', 'attachment')
        try: attachment.SaveAsFile(request['path'])
        except Exception: raise Failure('OUTLOOK_COM', 'save attachment')
        return {'name': str(read(attachment, 'FileName')), 'size': int(read(attachment, 'Size', 0) or 0)}

    def open(self, request, deadline, cancelled):
        item = self.item(request['id'])
        try: item.Display(False)
        except Exception: raise Failure('OUTLOOK_COM', 'display')
        return {}
