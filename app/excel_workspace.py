"""Private account workbook, using the same snapshot validation as Combiner."""
import json
from combiner_workbooks import clean, table_snapshot
from jira_client import JiraError


def initialize(c):
    c.execute('CREATE TABLE IF NOT EXISTS excel_workbooks (username TEXT PRIMARY KEY, workbook TEXT NOT NULL, revision INTEGER NOT NULL)')


def read(c, username):
    row = c.execute('SELECT workbook,revision FROM excel_workbooks WHERE username=?', (username.casefold(),)).fetchone()
    return {'workbook': json.loads(row['workbook']) if row else table_snapshot([], []),
            'revision': row['revision'] if row else 0}


def save(c, username, body):
    snapshot = clean(body.get('workbook'))
    revision = body.get('revision')
    if type(revision) is not int or revision < 0:
        raise ValueError('A valid workbook revision is required.')
    c.execute('BEGIN IMMEDIATE')
    current = read(c, username)
    if current['revision'] != revision:
        raise JiraError('This workbook changed in another browser. Download a backup of your edits, then reload.', code='WORKBOOK_CHANGED', status=409)
    c.execute('INSERT INTO excel_workbooks VALUES (?,?,?) ON CONFLICT(username) DO UPDATE SET workbook=excluded.workbook,revision=excluded.revision',
              (username.casefold(), json.dumps(snapshot, ensure_ascii=False), revision + 1))
    return {'revision': revision + 1, 'message': 'Workbook saved.'}
