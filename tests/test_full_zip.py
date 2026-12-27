"""Packaging tests using disposable source trees. Never read or adopt live data."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'packaging'))
import build_full as builder


class FullZipTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.root, self.output = base / 'working copy', base / 'output'
        runtime = [n for n in builder.REQUIRED if n.startswith((builder.RUNTIME, builder.DESKTOP)) and not n.endswith('.js')]
        self.write('packaging/runtime-files.txt', '\n'.join(runtime))
        for name in builder.REQUIRED:
            self.write(name)
        self.write('desktop/electron/main/main.js', 'current desktop')
        for name, path in list(builder.contents(self.root)):
            if not path.exists():
                self.write(path.relative_to(self.root))
        self.write('app/release.json', '{"version":"2.3.4"}')
        self.write('packaging/access-policy.json', '{"owners":["default"]}')

    def write(self, name, value='test'):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value, encoding='utf-8')

    def test_build_uses_current_files_and_static_policy(self):
        for name in ('app/planner.sqlite3', 'app/.env', 'app/issue-story.local.json',
                     'app/web/media/VIDEO-INSTRUCTIONS.txt', 'app/web/backup.sqlite3-wal.js',
                     'app/web/private.json', 'app/web/backups/file.png', 'app/web/uploads/file.png',
                     'app/web/tests/foo.js', 'app/web/node_modules/code.js', 'app/web/old.zip',
                     'app/web/secret.local.js', 'automation/runtime/python/unlisted.py',
                     'app/access-policy.json', 'changelog/unreleased.md'):
            self.write(name, 'private')
        self.write('app/web/app.js', 'latest edit')
        with patch.object(builder, 'smoke_test') as smoke:
            archive = builder.build(self.output, self.root)
            smoke.assert_called_once()
        with ZipFile(archive) as bundle:
            prefix = 'PIPlanner-v2.3.4/'
            self.assertTrue(all(n.startswith(prefix) for n in bundle.namelist()))
            self.assertTrue(all(bundle.read(n) != b'private' for n in bundle.namelist()))
            self.assertEqual(bundle.read(prefix + 'app/web/app.js'), b'latest edit')
            self.assertEqual(bundle.read(prefix + builder.DESKTOP + 'resources/app/main/main.js'), b'current desktop')
            self.assertEqual(json.loads(bundle.read(prefix + 'app/access-policy.json')), {'owners': ['default']})
            self.assertIn(prefix + 'Start PI Planner.bat', bundle.namelist())
            self.assertIn(prefix + builder.RUNTIME + 'python312.zip', bundle.namelist())

    def test_missing_runtime_blocks_build(self):
        (self.root / builder.DESKTOP / 'PI Planner 5 Desktop.exe').unlink()
        with self.assertRaises(ValueError):
            builder.build(self.output, self.root)
        self.assertFalse(self.output.exists())

    def test_runtime_list_cannot_escape_or_include_data(self):
        for name in ('../outside.js', 'app/planner.sqlite3', builder.RUNTIME + '../../app/server.py',
                     builder.RUNTIME + 'history.db', builder.DESKTOP + 'settings.local.json'):
            self.write('packaging/runtime-files.txt', name)
            with self.subTest(name=name), self.assertRaises(ValueError):
                builder.checked_entries(self.root)

    def test_failed_start_preserves_existing_builds(self):
        self.output.mkdir()
        old = self.output / 'earlier.zip'
        old.write_bytes(b'earlier')
        with patch.object(builder, 'smoke_test', side_effect=RuntimeError('failed')):
            with self.assertRaisesRegex(RuntimeError, 'failed'):
                builder.build(self.output, self.root)
        self.assertEqual(list(self.output.iterdir()), [old])
        self.assertEqual(old.read_bytes(), b'earlier')

    def test_jarvis_sources_included_and_private_files_excluded(self):
        missing_binaries = [
            rel for rel in (
                builder.DESKTOP + 'PI Planner 5 Desktop.exe',
                builder.RUNTIME + 'python.exe',
            ) if not (builder.ROOT / rel).is_file()
        ]
        if missing_binaries:
            self.skipTest('Prebuilt runtime binaries not included in source-only checkout: ' + ', '.join(missing_binaries))
        expected = (
            'jarvis/src/jarvis/__main__.py',
            'jarvis/src/jarvis/ui/static/b-nazanin-bold.woff2',
            'jarvis/adapters/pi_planner/client.py',
            'jarvis/simulation/dataset.py',
        )
        forbidden_files = (
            'jarvis/tests/test_fake.py',
            'jarvis/installer/Jarvis.iss',
            'jarvis/build/out.py',
            'jarvis/release/pkg.py',
            'jarvis/src/jarvis/state.db',
            'jarvis/src/jarvis/state.sqlite',
            'jarvis/src/jarvis/state.sqlite3-wal',
            'jarvis/src/jarvis/app.log',
            'jarvis/src/jarvis/token.secret',
            'jarvis/src/jarvis/private.key',
            'jarvis/src/jarvis/archive.zip',
            'jarvis/src/jarvis/__pycache__/mod.pyc',
            'jarvis/src/jarvis/ui/static/leak.db',
            'jarvis/samples/leak.secret',
            'jarvis/scripts/debug.log',
            'jarvis/docs/notes.zip',
        )
        for name in forbidden_files:
            self.write(name, 'private')
        entries = builder.checked_entries(builder.ROOT)
        for name in expected:
            self.assertIn(name, entries)
        for name in entries:
            lower = name.lower()
            if name == builder.RUNTIME + 'python312.zip':
                continue
            self.assertFalse(lower.startswith(('jarvis/tests/', 'jarvis/installer/', 'jarvis/build/', 'jarvis/release/')), name)
            self.assertFalse(lower.endswith(('.db', '.sqlite', '.sqlite3', '.sqlite3-wal', '.sqlite3-shm', '.log', '.secret', '.key', '.pyc', '.zip')), name)
        with patch.object(builder, 'smoke_test'):
            archive = builder.build(self.output, self.root)
        with ZipFile(archive) as bundle:
            prefix = 'PIPlanner-v2.3.4/'
            names = set(bundle.namelist())
            for name in expected:
                self.assertIn(prefix + name, names)
            for name in forbidden_files:
                self.assertNotIn(prefix + name, names)
            self.assertTrue(all(bundle.read(n) != b'private' for n in names))


if __name__ == '__main__':
    unittest.main()

