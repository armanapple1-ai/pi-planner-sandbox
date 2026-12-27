"""Combiner file explorer: one file per collection and team (that team's workbook), read-only.

This is the explorer's data source. Another source (for example Google Drive) can feed the same page by
returning the same file shape; nothing here writes.
"""
import json
from urllib.parse import quote

import combiner_store as store


def sheet_names(snapshot):
    """Worksheet names in workbook order; a missing or odd workbook counts as one Sheet1."""
    try:
        sheets, order = snapshot['sheets'], snapshot['sheetOrder']
        names = [str(sheets[key].get('name') or key)[:120] for key in order if isinstance(sheets.get(key), dict)]
    except (KeyError, TypeError, AttributeError):
        names = []
    return names or ['Sheet1']


def files(c, collections, can_manage):
    """Files of the given collections (already filtered by what the viewer may open), newest first."""
    out = []
    for collection in collections:
        rows = store.rows_of(c, collection['id'])
        statuses = store.team_status(collection, rows, store.validate(collection['settings'], rows))
        saved = {r['team']: r for r in c.execute('SELECT team, snapshot, version FROM combiner_workbooks WHERE collection=?', (collection['id'],))}
        template = collection['settings'].get('workbook')
        for status in statuses:
            team = status['team']
            book = saved.get(team)
            try: snapshot = json.loads(book['snapshot']) if book else template
            except ValueError: snapshot = None
            out.append({
                'id': f"{collection['id']}/{team}", 'collection': collection['id'], 'name': collection['title'],
                'description': collection['description'], 'team': team, 'owner': collection['owner'],
                'created': collection['created'], 'updated': status['updated'] or collection['updated'],
                'updatedBy': status['updatedBy'], 'rows': status['rows'], 'invalid': status['invalid'],
                'sheets': sheet_names(snapshot), 'saved': bool(book), 'archived': collection['archived'],
                'canManage': can_manage(collection), 'url': f"/combiner/{collection['id']}#team={quote(team, safe='')}"})
    out.sort(key=lambda f: f['updated'], reverse=True)
    return out
