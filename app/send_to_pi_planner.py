"""Send the first selected Classic Outlook email to the local PI Planner."""
import argparse
import json
import re
import sys
import webbrowser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


def selected_email(app):
    explorer = app.ActiveExplorer()
    if explorer is None or explorer.Selection.Count == 0:
        raise ValueError('Select an email in Classic Outlook first.')
    mail = explorer.Selection.Item(1)
    if mail.Class != 43:
        raise ValueError('The selected item is not an email. Select an email first.')
    sender = str(mail.SenderEmailAddress or '')
    if mail.SenderEmailType == 'EX':
        try: sender = mail.Sender.GetExchangeUser().PrimarySmtpAddress or sender
        except Exception: pass
    payload = {'subject': str(mail.Subject or ''), 'sender': sender,
               'senderName': str(mail.SenderName or ''), 'body': str(mail.Body or ''),
               'receivedDate': mail.ReceivedTime.isoformat(), 'entryId': str(mail.EntryID or ''),
               'storeId': str(mail.Parent.StoreID or '')}
    payload['jiraKeys'] = list(dict.fromkeys(key.upper() for key in re.findall(
        r'\b[A-Z][A-Z0-9_]*-\d+\b', payload['subject'] + '\n' + payload['body'], re.I)))
    return payload


def send(payload, base_url):
    parts = urlsplit(base_url)
    if (parts.scheme != 'http' or parts.hostname not in ('localhost', '127.0.0.1')
            or parts.username or parts.password or parts.path not in ('', '/')
            or parts.query or parts.fragment):
        raise ValueError('--url must be a local HTTP address, such as http://localhost:3000.')
    base_url = base_url.rstrip('/')
    request = Request(base_url + '/api/outlook/import',
                      data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
                      headers={'Content-Type': 'application/json'}, method='POST')
    try:
        with urlopen(request, timeout=15) as response: result = json.load(response)
    except HTTPError as error:
        try: detail = json.load(error).get('error', str(error))
        except Exception: detail = str(error)
        raise ValueError('PI Planner rejected the email: ' + detail) from None
    except (URLError, TimeoutError):
        raise ValueError(f'PI Planner cannot be reached at {base_url}. Start it or set --url to its displayed address.') from None
    path = result.get('openPath', '')
    if not path.startswith('/outlook-import.html#'):
        raise ValueError('Unexpected response from PI Planner.')
    url = base_url + path
    if not webbrowser.open(url): print('Open this address to finish the import: ' + url)
    return result


def main():
    release = json.loads(Path(__file__).with_name('release.json').read_text(encoding='utf-8'))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default=f"http://127.0.0.1:{release['defaultPort']}")
    args = parser.parse_args()
    try:
        try:
            import pythoncom
            import win32com.client
        except ImportError:
            raise ValueError('Install the Classic Outlook bridge first: py -m pip install pywin32') from None
        pythoncom.CoInitialize()
        try:
            try: app = win32com.client.GetActiveObject('Outlook.Application')
            except Exception: raise ValueError('Open Classic Outlook and select an email first. New Outlook is not supported.') from None
            payload = selected_email(app)
        finally: pythoncom.CoUninitialize()
        result = send(payload, args.url)
        print('Sent to PI Planner. The browser will link it to ' +
              (', '.join(result['jiraKeys']) if result['jiraKeys'] else 'the issue you choose') + '.')
        return 0
    except Exception as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == '__main__': sys.exit(main())
