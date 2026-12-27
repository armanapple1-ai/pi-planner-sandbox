"""Excel export: dependency levels as Excel outline groups (table-export.js withDependencyLevels)."""
import io, os, sys, unittest, zipfile
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'app'))
from excel_export import clean_view, export_stories

VIEW = {'columns': [{'id': 'dependency-level', 'label': 'Level'}, {'id': 'dependency-relation', 'label': 'Relation'},
                    {'id': 'dependency-parent', 'label': 'Dependency of'}, {'id': 'issue-key', 'label': 'Issue Key'}],
        'rows': [{'kind': 'group', 'key': '', 'cells': ['CHG-1']},
                 {'kind': 'story', 'key': 'A-1', 'level': 0, 'cells': [0, 'Story', '', 'A-1']},
                 {'kind': 'dependency', 'key': 'B-1', 'level': 1, 'cells': [1, 'Predecessor', 'A-1', 'B-1']},
                 {'kind': 'dependency', 'key': 'C-1', 'level': 2, 'cells': [2, 'Predecessor', 'B-1', 'C-1']},
                 {'kind': 'dependency', 'key': 'Z-1', 'level': 9, 'cells': [9, 'Predecessor', 'Y-1', 'Z-1']}],
        'levels': True}

class DependencyLevels(unittest.TestCase):
    def sheet(self, view):
        content = export_stories([{'Issue Key': 'A-1', 'Summary': 'x'}], {}, '2603', None, 'Framework', clean_view(view))
        return zipfile.ZipFile(io.BytesIO(content)).read('xl/worksheets/sheet1.xml').decode()

    def test_rows_carry_outline_levels(self):
        xml = self.sheet(VIEW)
        self.assertIn('<sheetPr><outlinePr summaryBelow="0"/></sheetPr>', xml)
        self.assertIn('outlineLevelRow="7"', xml)
        self.assertIn('<row r="3">', xml)                      # the Story itself: level 0, no outline
        self.assertIn('<row r="4" outlineLevel="1">', xml)
        self.assertIn('<row r="5" outlineLevel="2">', xml)
        self.assertIn('<row r="6" outlineLevel="7">', xml)     # Excel stops at 7; the Level cell keeps 9
        self.assertIn('<c r="A6" s="0"><v>9</v></c>', xml)

    def test_bad_levels_are_ignored(self):
        view = {**VIEW, 'rows': [{'kind': 'story', 'key': 'A-1', 'level': True, 'cells': [0, '', '', 'A-1']},
                                 {'kind': 'story', 'key': 'A-1', 'level': -2, 'cells': [0, '', '', 'A-1']},
                                 {'kind': 'group', 'key': '', 'level': 3, 'cells': ['G']}]}
        xml = self.sheet(view)
        self.assertNotIn('outlineLevel', xml)
        self.assertNotIn('outlinePr', xml)

if __name__ == '__main__':
    unittest.main()
