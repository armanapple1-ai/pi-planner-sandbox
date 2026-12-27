"""Excel export of the table exactly as shown: excel_export.clean_view and POST /api/export.xlsx."""
import http.client
import io
import json
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from excel_export import GroupRow, clean_view, export_stories, workbook

STORIES = [
    {'Issue Key': 'DEV-1', 'Summary': 'One', 'Assignee': 'Ana', 'Assignee ID': 'ana', 'Dev Time': 5, 'Dev Stage': '2603-01'},
    {'Issue Key': 'DEV-2', 'Summary': 'Two', 'Assignee': 'Ben', 'Assignee ID': 'ben', 'Dev Time': 8, 'Dev Stage': '2603-02'},
    {'Issue Key': 'DEV-3', 'Summary': 'Three', 'Assignee': 'Ana', 'Assignee ID': 'ana', 'Dev Time': 3, 'Dev Stage': '2603-01'},
]
VIEW = {'title': 'Framework', 'bugs': False,
        'columns': [{'id': 'summary', 'label': 'Summary'}, {'id': 'issue-key', 'label': 'Issue Key'}, {'id': 'dev-time', 'label': 'Dev Time'}],
        'rows': [{'kind': 'group', 'key': '', 'cells': ['Change A · 2 stories']},
                 {'kind': 'story', 'key': 'DEV-3', 'cells': ['Three', 'DEV-3', 3]},
                 {'kind': 'dependency', 'key': 'DEV-2', 'cells': ['Two', 'DEV-2', 8]},
                 {'kind': 'story', 'key': 'DEV-1', 'cells': ['One', 'DEV-1', 5]}]}


def parts(raw):
    with ZipFile(io.BytesIO(raw)) as z:
        return {name: z.read(name).decode() for name in z.namelist()}


def cells(xml):
    """Rows of a sheet as lists of (ref, style, value)."""
    out = []
    for row in re.findall(r'<row r="\d+">(.*?)</row>', xml):
        out.append([(m[0], m[1], m[2] or m[3]) for m in re.findall(r'<c r="([A-Z]+\d+)" s="(\d)"(?: t="inlineStr")?(?:/>|>(?:<v>([^<]*)</v>|<is><t xml:space="preserve">([^<]*)</t></is>)</c>)', row)])
    return out


class CleanViewTests(unittest.TestCase):
    def test_cells_are_padded_cut_and_typed(self):
        view = clean_view({'bugs': 1, 'columns': ['A', {'label': 'B'}], 'rows': [
            {'kind': 'story', 'key': 'K', 'cells': [1.5, None, 'extra']},
            {'kind': 'group', 'cells': [7, 'ignored']},
            {'kind': 'other', 'key': 3, 'cells': [True, float('inf')]},
            {'kind': 'row', 'cells': ['x' * 40000]}]})
        self.assertEqual(view['columns'], ['A', 'B'])
        self.assertIs(view['bugs'], False)
        rows = view['rows']
        self.assertEqual(rows[0], {'kind': 'story', 'key': 'K', 'cells': [1.5, ''], 'level': 0})
        self.assertEqual(rows[1], {'kind': 'group', 'key': '', 'cells': ['7'], 'level': 0})
        self.assertEqual(rows[2], {'kind': 'row', 'key': '', 'cells': ['True', 'inf'], 'level': 0})
        self.assertEqual((len(rows[3]['cells'][0]), rows[3]['cells'][1]), (32767, ''))

    def test_invalid_views_are_refused(self):
        for view in ([], 'x', {'columns': [], 'rows': []}, {'columns': ['x'] * 61, 'rows': []}, {'columns': ['x'], 'rows': {}},
                     {'columns': ['x'], 'rows': [{'cells': []}] * 20001}, {'columns': [1], 'rows': []},
                     {'columns': ['x'], 'rows': [{'cells': 'x'}]}, {'columns': ['x'], 'rows': [3]}):
            with self.subTest(view=str(view)[:60]), self.assertRaises(ValueError):
                clean_view(view)


class ViewExportTests(unittest.TestCase):
    def test_stories_sheet_is_the_table_with_merged_group_rows(self):
        sheets = parts(export_stories(STORIES, {}, '2603', None, 'Framework', clean_view(VIEW)))
        sheet = sheets['xl/worksheets/sheet1.xml']
        rows = cells(sheet)
        self.assertEqual([c[2] for c in rows[0]], ['Summary', 'Issue Key', 'Dev Time'])
        self.assertEqual(rows[1], [('A2', '2', 'Change A · 2 stories'), ('B2', '2', ''), ('C2', '2', '')])
        self.assertEqual([c[2] for c in rows[2]], ['Three', 'DEV-3', '3'])
        self.assertIn('<c r="C3" s="0"><v>3</v></c>', sheet)  # a number, not text
        self.assertIn('<autoFilter ref="A1:C5"/><mergeCells count="1"><mergeCell ref="A2:C2"/></mergeCells></worksheet>', sheet)
        self.assertNotIn('jira.example.com', sheet)
        styles = sheets['xl/styles.xml']
        self.assertIn('<cellXfs count="3">', styles)
        self.assertIn('<xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf>', styles)
        self.assertIn('<fgColor rgb="FFE4ECF5"/>', styles)

    def test_assignee_hours_count_only_the_shown_stories(self):
        sheets = parts(export_stories(STORIES, {}, '2603', None, 'Framework', clean_view(VIEW)))
        hours = cells(sheets['xl/worksheets/sheet2.xml'])
        # DEV-2 is shown only as a dependency row, so Ben's Story is not counted.
        self.assertEqual([r[0][2] for r in hours[1:]], ['Ana'])
        total = [c[2] for c in hours[0]].index('Total known hours')
        self.assertEqual(hours[1][total][2], '8.0')

    def test_bugs_view_is_one_bugs_sheet(self):
        view = clean_view({'bugs': True, 'columns': ['Issue Key'], 'rows': [{'kind': 'story', 'key': 'BUG-1', 'cells': ['BUG-1']}]})
        sheets = parts(export_stories(STORIES, {}, '2603', None, 'Framework', view))
        self.assertEqual(sorted(n for n in sheets if 'worksheets/' in n), ['xl/worksheets/sheet1.xml'])
        self.assertIn('<sheets><sheet name="Bugs" sheetId="1" r:id="rId1"/></sheets>', sheets['xl/workbook.xml'])

    def test_without_a_view_the_export_is_unchanged(self):
        sheets = parts(export_stories(STORIES, {}, '2603', None, 'Framework'))
        rows = cells(sheets['xl/worksheets/sheet1.xml'])
        self.assertEqual(rows[0][-1][2], 'Jira URL')
        self.assertEqual(rows[1][-1][2], 'https://jira.example.com/browse/DEV-1')
        self.assertEqual(len(rows), 4)
        self.assertNotIn('mergeCells', sheets['xl/worksheets/sheet1.xml'])

    def test_one_column_group_rows_are_not_merged(self):
        sheet = parts(workbook([('S', [['A'], GroupRow('g')])]))['xl/worksheets/sheet1.xml']
        self.assertIn('<c r="A2" s="2" t="inlineStr">', sheet)
        self.assertNotIn('mergeCells', sheet)

    def test_root_cause_description_is_wide(self):
        sheet = parts(workbook([('S', [['Root Cause Description']])]))['xl/worksheets/sheet1.xml']
        self.assertIn('<col min="1" max="1" width="45" customWidth="1"/>', sheet)




class ViewExportRouteTests(unittest.TestCase):
    """POST /api/export.xlsx through the real handler, against a disposable database."""
    def setUp(self):
        import tempfile
        import server
        self.server = server
        self.temp = tempfile.TemporaryDirectory()
        self.db_patch = patch.object(server, 'DB', Path(self.temp.name) / 'test.sqlite3')
        self.db_patch.start()
        server.initialize()
        with server.connection() as c:
            for s in STORIES:
                c.execute('INSERT INTO stories VALUES (?,?)', (s['Issue Key'], json.dumps({**s, 'Team': 'Framework', 'Basket': '2603', 'Source': 'Jira'})))

    def tearDown(self):
        self.db_patch.stop()
        self.temp.cleanup()

    def post(self, body, content_type='application/json'):
        raw = json.dumps(body).encode()
        handler = object.__new__(self.server.Handler)
        handler.path = '/api/export.xlsx'
        handler.headers = {'Content-Length': str(len(raw)), 'Content-Type': content_type}
        handler.rfile = io.BytesIO(raw)
        handler.wfile = io.BytesIO()
        handler.local_request = lambda: True
        result = []
        handler.reply = lambda status, data: result.append((status, data))
        handler.send_response = lambda status: result.append((status, None))
        handler.send_header = lambda *a: None
        handler.end_headers = lambda: None
        with patch('access_control.authorize', return_value={'username': 'test'}):
            handler.post_request()
        status, data = result[-1]
        return status, data if data is not None else handler.wfile.getvalue()

    def test_post_exports_the_view(self):
        status, raw = self.post({'team': 'Framework', 'basket': '2603', 'view': VIEW})
        self.assertEqual(status, 200, raw)
        sheets = parts(raw)
        rows = cells(sheets['xl/worksheets/sheet1.xml'])
        self.assertEqual([c[2] for c in rows[0]], ['Summary', 'Issue Key', 'Dev Time'])
        self.assertEqual(rows[1][0], ('A2', '2', 'Change A · 2 stories'))
        hours = cells(sheets['xl/worksheets/sheet2.xml'])
        self.assertEqual([r[0][2] for r in hours[1:]], ['Ana'])

    def test_bad_requests_are_refused(self):
        self.assertEqual(self.post({'team': 'Framework', 'basket': '2603', 'view': {'columns': [], 'rows': []}}),
                         (400, {'error': 'The table view needs 1 to 60 columns.'}))
        self.assertEqual(self.post({'team': 'Nope', 'basket': '2603', 'view': VIEW})[0], 400)
        self.assertEqual(self.post({'team': 'Framework', 'basket': 2603, 'view': VIEW})[0], 400)
        self.assertEqual(self.post([1])[0], 400)
        self.assertEqual(self.post({'team': 'Framework', 'basket': '2603'}, 'text/plain')[0], 415)


if __name__ == '__main__':
    unittest.main()
