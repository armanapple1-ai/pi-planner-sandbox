"""The bundled automation runtime builder: ._pth editing, download verification and the pin file.
No network: nothing here downloads anything."""
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'packaging'))
import build_automation_runtime as builder

REQUIRED_WHEELS = {'pandas', 'numpy', 'openpyxl', 'et_xmlfile', 'pywin32', 'python_dateutil', 'pytz', 'tzdata', 'six'}


class EditPthTests(unittest.TestCase):
    def test_edit_pth_adds_site_packages_and_pywin32_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            pth = Path(tmp) / 'python312._pth'
            pth.write_text('python312.zip\n.\n#import site\n', encoding='utf-8')
            builder.edit_pth(pth)
            first = pth.read_text(encoding='utf-8')
            lines = first.splitlines()
            for entry in ('site-packages', 'site-packages\\win32', 'site-packages\\win32\\lib',
                          'site-packages\\Pythonwin', 'import site'):
                self.assertIn(entry, lines)
            self.assertNotIn('#import site', lines)
            builder.edit_pth(pth)
            self.assertEqual(pth.read_text(encoding='utf-8'), first)


class VerifySha256Tests(unittest.TestCase):
    def test_verify_sha256_rejects_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'file.bin'
            path.write_bytes(b'abc')
            builder.verify_sha256(path, hashlib.sha256(b'abc').hexdigest())
            builder.verify_sha256(path, hashlib.sha256(b'abc').hexdigest().upper())
            with self.assertRaises(ValueError):
                builder.verify_sha256(path, '0' * 64)


class SwapTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.runtime = base / 'runtime'
        self.staging = base / 'runtime.building'
        self.runtime.mkdir()
        (self.runtime / 'old.txt').write_text('old', encoding='utf-8')
        self.staging.mkdir()
        (self.staging / 'new.txt').write_text('new', encoding='utf-8')

    def failing_rename(self):
        real = Path.rename
        staging = self.staging

        def rename(path, target):
            if path == staging:
                raise PermissionError('locked')
            return real(path, target)
        return patch.object(Path, 'rename', rename)

    def test_swap_replaces_old_runtime(self):
        builder.swap_in(self.staging, self.runtime)
        self.assertTrue((self.runtime / 'new.txt').exists())
        self.assertFalse((self.runtime / 'old.txt').exists())
        self.assertFalse(self.runtime.with_name('runtime.old').exists())

    def test_failed_swap_restores_old_runtime(self):
        with self.failing_rename():
            with self.assertRaises(PermissionError):
                builder.swap_in(self.staging, self.runtime)
        self.assertTrue((self.runtime / 'old.txt').exists())
        self.assertFalse(self.runtime.with_name('runtime.old').exists())

    def test_main_reports_failed_swap_without_traceback(self):
        with patch.object(builder, 'RUNTIME_DIR', self.runtime),                 patch.object(builder, 'build'), patch.object(builder, 'self_test'),                 self.failing_rename(), patch('builtins.print'):
            self.assertEqual(builder.main(['--force']), 1)
        self.assertTrue((self.runtime / 'old.txt').exists())


class PinsTests(unittest.TestCase):
    def setUp(self):
        self.pins = json.loads((ROOT / 'packaging' / 'automation_runtime_pins.json').read_text(encoding='utf-8'))

    def test_pins_cover_required_packages(self):
        python = self.pins['python']
        self.assertIn('python-3.12', python['url'])
        self.assertIn('embed', python['url'])
        self.assertIn('amd64', python['url'])
        self.assertRegex(python['sha256'], r'^[0-9a-f]{64}$')
        names = {w['name'].replace('-', '_') for w in self.pins['wheels']}
        self.assertEqual(names, REQUIRED_WHEELS)
        for wheel in self.pins['wheels']:
            self.assertTrue(wheel['url'].startswith('https://files.pythonhosted.org/'), wheel['url'])
            self.assertRegex(wheel['sha256'], r'^[0-9a-f]{64}$')
            filename = wheel['filename']
            self.assertTrue(filename.endswith('.whl'))
            if wheel['name'] in ('pandas', 'numpy', 'pywin32'):
                self.assertIn('cp312', filename)
                self.assertIn('win_amd64', filename)
            else:
                self.assertIn('none-any', filename)
        self.assertTrue(python['url'].startswith('https://www.python.org/'))


if __name__ == '__main__':
    unittest.main()
