import datetime
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'tools'))
import release  # noqa: E402

MENU_SOURCE = (ROOT / 'desktop' / 'pi-planner-menu.pyw').read_text(encoding='utf-8')


def load_version_text():
    """Only version_text() from the menu, without importing tkinter."""
    start = MENU_SOURCE.index('def version_text(')
    end = MENU_SOURCE.index('\ndef ', start + 1)
    scope = {'ROOT': ROOT}
    exec(MENU_SOURCE[start:end], scope)
    return scope['version_text']


def fake_tree(entries='## One change\n\nText.\n\n## Another\n'):
    root = Path(tempfile.mkdtemp())
    (root / 'app').mkdir()
    (root / 'changelog').mkdir()
    (root / 'app' / 'release.json').write_text(json.dumps(
        {'version': '1.31.0', 'defaultPort': 30, 'releaseDate': '2026-11-18', 'name': 'Old'}), encoding='utf-8')
    (root / 'CHANGELOG.md').write_text('Unreleased pointer.\n\n# v1.31.0 · 2026-11-18 · Old\n\n- old\n', encoding='utf-8')
    (root / 'changelog' / 'unreleased.md').write_text(entries, encoding='utf-8')
    return root


class ReleaseTests(unittest.TestCase):
    def test_next_version(self):
        self.assertEqual(release.next_version('1.31.0', 'patch'), '1.31.1')
        self.assertEqual(release.next_version('1.31.4', 'minor'), '1.32.0')
        self.assertEqual(release.next_version('1.31.4', 'major'), '2.0.0')
        with self.assertRaises(release.ReleaseError): release.next_version('1.31', 'patch')

    def test_stamp_moves_entries_into_history(self):
        root = fake_tree()
        result = release.stamp(root, 'minor', 'Desktop', datetime.date(2026, 12, 6))
        self.assertEqual(result['version'], '1.32.0')
        saved = json.loads((root / 'app' / 'release.json').read_text(encoding='utf-8'))
        self.assertEqual((saved['version'], saved['releaseDate'], saved['name'], saved['defaultPort']),
                         ('1.32.0', '2026-12-06', 'Desktop', 30))
        history = (root / 'CHANGELOG.md').read_text(encoding='utf-8')
        self.assertTrue(history.startswith('Unreleased pointer.\n\n# v1.32.0 · 2026-12-06 · Desktop\n\n### One change'))
        self.assertIn('# v1.31.0 · 2026-11-18 · Old', history)
        self.assertEqual((root / 'changelog' / 'unreleased.md').read_text(encoding='utf-8'), '')

    def test_stamp_refuses_empty_or_unnamed(self):
        with self.assertRaises(release.ReleaseError):
            release.stamp(fake_tree(''), 'patch', None, datetime.date.today())
        with self.assertRaises(release.ReleaseError):
            release.stamp(fake_tree(), 'minor', '', datetime.date.today())

    def test_menu_version_text(self):
        version_text = load_version_text()
        root = fake_tree()
        self.assertEqual(version_text(root),
                         'Version 1.31.0  ·  18 Nov 2026  ·  Old\n+ 2 unreleased changes since this version')
        (root / 'changelog' / 'unreleased.md').write_text('', encoding='utf-8')
        self.assertEqual(version_text(root), 'Version 1.31.0  ·  18 Nov 2026  ·  Old')
        (root / 'app' / 'release.json').unlink()
        self.assertIn('unknown', version_text(root))


if __name__ == '__main__':
    unittest.main()
