"""Builds the bundled automation runtime: automation/runtime/python/ (embeddable Python 3.12, amd64)
plus pandas, openpyxl and pywin32 in its site-packages. Run once on a PC with internet access:

    py packaging/build_automation_runtime.py [--force]

Downloads are limited to python.org and files.pythonhosted.org, land in a new temporary folder, are
checked against the sha256 values in automation_runtime_pins.json and are never executed. Only the
assembled runtime is run (the final self-test). The self-test starts a hidden, separate Excel
instance and quits it, so Microsoft Excel must be installed on the PC that builds the runtime."""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PINS_PATH = Path(__file__).resolve().with_name('automation_runtime_pins.json')
RUNTIME_DIR = ROOT / 'automation' / 'runtime'
RUNTIME_PYTHON = RUNTIME_DIR / 'python' / 'python.exe'
ALLOWED_HOSTS = ('www.python.org', 'files.pythonhosted.org')
PTH_ENTRIES = (
    'site-packages',
    'site-packages\\win32',
    'site-packages\\win32\\lib',
    'site-packages\\Pythonwin',
)
SELF_TEST_TIMEOUT = 120
SELF_TEST = (
    "import pandas, openpyxl, pythoncom, win32com.client\n"
    "excel = win32com.client.DispatchEx('Excel.Application')\n"
    "try:\n"
    "    excel.Visible = False\n"
    "    excel.DisplayAlerts = False\n"
    "finally:\n"
    "    excel.Quit()\n"
)


def edit_pth(pth_path: Path) -> None:
    """Let the embeddable interpreter see site-packages (and the pywin32 folders) and run site."""
    lines = pth_path.read_text(encoding='utf-8').splitlines()
    lines = [line for line in lines if line.strip().lstrip('#').strip() != 'import site']
    for entry in PTH_ENTRIES:
        if entry not in lines:
            lines.append(entry)
    lines.append('import site')
    pth_path.write_text('\n'.join(lines) + '\n', encoding='utf-8')


def verify_sha256(path: Path, expected: str) -> None:
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    actual = digest.hexdigest()
    if actual != expected.lower():
        raise ValueError('sha256 mismatch for %s: expected %s, got %s' % (path.name, expected.lower(), actual))


def download(url: str, target: Path) -> None:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != 'https' or parsed.hostname not in ALLOWED_HOSTS:
        raise ValueError('Refusing to download from %s' % url)
    print('Downloading %s' % url)
    with urllib.request.urlopen(url, timeout=120) as response, open(target, 'wb') as handle:
        shutil.copyfileobj(response, handle)


def extract(zip_path: Path, destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    root = destination.resolve()
    with zipfile.ZipFile(zip_path) as archive:
        for member in archive.namelist():
            target = (destination / member).resolve()
            if target != root and root not in target.parents:
                raise ValueError('Unsafe path in %s: %s' % (zip_path.name, member))
        archive.extractall(destination)


def build(staging: Path, pins: dict) -> None:
    python_dir = staging / 'python'
    site_packages = python_dir / 'site-packages'
    items = [(pins['python']['url'], pins['python']['sha256'], pins['python']['url'].rsplit('/', 1)[-1], python_dir)]
    for wheel in pins['wheels']:
        items.append((wheel['url'], wheel['sha256'], wheel['filename'], site_packages))
    download_dir = Path(tempfile.mkdtemp(prefix='pi-planner-runtime-'))
    try:
        for url, sha256, filename, destination in items:
            archive = download_dir / filename
            download(url, archive)
            verify_sha256(archive, sha256)
            extract(archive, destination)
    finally:
        shutil.rmtree(download_dir, ignore_errors=True)
    pths = sorted(python_dir.glob('python*._pth'))
    if not pths:
        raise RuntimeError('The embeddable Python has no ._pth file')
    edit_pth(pths[0])
    for dll in (site_packages / 'pywin32_system32').glob('*.dll'):
        shutil.copy2(dll, python_dir / dll.name)


def excel_pids() -> set:
    result = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq EXCEL.EXE', '/FO', 'CSV', '/NH'],
                            capture_output=True, text=True)
    pids = set()
    for line in result.stdout.splitlines():
        parts = line.strip().strip('"').split('","')
        if len(parts) > 1 and parts[0].upper() == 'EXCEL.EXE':
            pids.add(parts[1])
    return pids


def self_test(python_exe: Path) -> None:
    before = excel_pids()
    try:
        result = subprocess.run([str(python_exe), '-I', '-c', SELF_TEST], capture_output=True, text=True,
                                timeout=SELF_TEST_TIMEOUT)
    except subprocess.TimeoutExpired:
        for pid in excel_pids() - before:  # only the Excel this test started, never the user's own
            subprocess.run(['taskkill', '/F', '/PID', pid], capture_output=True)
        raise RuntimeError('Runtime self-test timed out after %d seconds' % SELF_TEST_TIMEOUT)
    if result.returncode != 0:
        raise RuntimeError('Runtime self-test failed:\n%s%s' % (result.stdout, result.stderr))


def swap_in(staging: Path, runtime_dir: Path) -> None:
    """Replace runtime_dir with staging; the old runtime is only deleted once the new one is in place."""
    old = runtime_dir.with_name(runtime_dir.name + '.old')
    shutil.rmtree(old, ignore_errors=True)
    had_old = runtime_dir.exists()
    if had_old:
        runtime_dir.rename(old)
    try:
        staging.rename(runtime_dir)
    except Exception:
        if had_old:
            old.rename(runtime_dir)
        raise
    shutil.rmtree(old, ignore_errors=True)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='Build the bundled automation runtime.')
    parser.add_argument('--force', action='store_true', help='replace an existing runtime')
    args = parser.parse_args(argv)
    if RUNTIME_DIR.exists() and not args.force:
        print('%s already exists. Use --force to rebuild it.' % RUNTIME_DIR, file=sys.stderr)
        return 1
    pins = json.loads(PINS_PATH.read_text(encoding='utf-8'))
    staging = RUNTIME_DIR.with_name('runtime.building')
    shutil.rmtree(staging, ignore_errors=True)
    try:
        build(staging, pins)
        self_test(staging / 'python' / 'python.exe')
        swap_in(staging, RUNTIME_DIR)
    except Exception as error:
        shutil.rmtree(staging, ignore_errors=True)
        print('Automation runtime build failed: %s' % error, file=sys.stderr)
        return 1
    print('Automation runtime ready: %s' % RUNTIME_PYTHON)
    return 0


if __name__ == '__main__':
    sys.exit(main())
