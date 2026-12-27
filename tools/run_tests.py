"""Run every PI Planner test suite with one command and print one summary.

Usage (from anywhere):
    py tools/run_tests.py              # Python unit tests + Node unit tests (*.test.cjs) + Jarvis tests
    py tools/run_tests.py --browser    # also the headless-Edge browser tests (*.browser.cjs)
    py tools/run_tests.py --only node  # just one group: python, node, jarvis or browser
    py tools/run_tests.py -k team      # only test files whose name contains "team"

Browser tests need Microsoft Edge, and most of them need the development server on port 30
(set TEMPORARY_TEST_URL to use another address); some also need the playwright npm package.
Jarvis tests run from jarvis/ with PYTHONPATH=src;. and skip cleanly if optional packages
(win32pipe, jdatetime, requests) are missing.
Standard library only. Exit code 0 means every selected test passed.
"""
import argparse
import importlib.util
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TESTS = ROOT / 'tests'
JARVIS = ROOT / 'jarvis'
JARVIS_OPTIONAL_PACKAGES = ('win32pipe', 'jdatetime', 'requests')
# A test that can't load playwright is reported as skipped (an environment gap), not as failed.
MISSING_PLAYWRIGHT = "Cannot find module 'playwright'"


def run(cmd, timeout, cwd=ROOT, env_extra=None):
    """Run one command (default: from the project root); return (ok, seconds, combined output)."""
    started = time.monotonic()
    env = {**os.environ, 'PYTHONDONTWRITEBYTECODE': '1', **(env_extra or {})}
    try:
        done = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding='utf-8',
                              errors='replace', timeout=timeout, env=env)
        return done.returncode == 0, time.monotonic() - started, (done.stdout or '') + (done.stderr or '')
    except subprocess.TimeoutExpired as expired:
        out = expired.stdout or ''
        out = out.decode('utf-8', 'replace') if isinstance(out, bytes) else out
        return False, time.monotonic() - started, out + f'\nTimed out after {timeout} s.'


def tail(text, lines=25):
    return '\n'.join(text.rstrip().splitlines()[-lines:])


def python_group(match, timeout):
    files = sorted(TESTS.glob('test_*.py'))
    if match:
        files = [f for f in files if match in f.name]
    if not files:
        return []
    if not match:
        cmd = [sys.executable, '-B', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py']
        return [('python: all test_*.py', *run(cmd, timeout))]
    return [(f'python: {f.name}', *run([sys.executable, '-B', '-m', 'unittest', 'discover', '-s', 'tests', '-p', f.name], timeout))
            for f in files]


def jarvis_missing_packages():
    return [name for name in JARVIS_OPTIONAL_PACKAGES if importlib.util.find_spec(name) is None]


def jarvis_group(match, timeout):
    tests_dir = JARVIS / 'tests'
    files = sorted(tests_dir.glob('test_*.py'))
    if match:
        files = [f for f in files if match in f.name]
    if not files:
        return []
    missing = jarvis_missing_packages()
    if missing:
        reason = f"SKIP_JARVIS_DEPS: missing {', '.join(missing)}"
        if not match:
            return [('jarvis: all test_*.py', False, 0.0, reason)]
        return [(f'jarvis: {f.name}', False, 0.0, reason) for f in files]
    env_extra = {'PYTHONPATH': f'src{os.pathsep}.'}
    if not match:
        cmd = [sys.executable, '-B', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py']
        return [('jarvis: all test_*.py', *run(cmd, timeout, cwd=JARVIS, env_extra=env_extra))]
    return [(f'jarvis: {f.name}',
             *run([sys.executable, '-B', '-m', 'unittest', 'discover', '-s', 'tests', '-p', f.name],
                  timeout, cwd=JARVIS, env_extra=env_extra))
            for f in files]


def node_group(pattern, match, timeout):
    files = sorted(TESTS.glob(pattern))
    if match:
        files = [f for f in files if match in f.name]
    label = 'browser' if 'browser' in pattern else 'node'
    return [(f'{label}: {f.name}', *run(['node', str(f.relative_to(ROOT))], timeout)) for f in files]


def main(argv=None):
    parser = argparse.ArgumentParser(description='Run PI Planner tests.')
    parser.add_argument('--browser', action='store_true', help='also run the headless-Edge browser tests')
    parser.add_argument('--only', choices=('python', 'node', 'jarvis', 'browser'), help='run one group only')
    parser.add_argument('-k', dest='match', default='', help='only test files whose name contains this text')
    parser.add_argument('--timeout', type=int, default=600, help='seconds allowed per command (default 600)')
    args = parser.parse_args(argv)

    groups = [args.only] if args.only else ['python', 'node', 'jarvis'] + (['browser'] if args.browser else [])
    results, skipped = [], []
    for group in groups:
        print(f'== {group} ==', flush=True)
        if group == 'python':
            batch = python_group(args.match, args.timeout)
        elif group == 'jarvis':
            batch = jarvis_group(args.match, args.timeout)
        else:
            batch = node_group('*.test.cjs' if group == 'node' else '*.browser.cjs', args.match, args.timeout)
        for name, ok, seconds, output in batch:
            if not ok and MISSING_PLAYWRIGHT in output:
                print(f'  SKIP  {name}  (needs the playwright npm package)', flush=True)
                skipped.append(name)
                continue
            if not ok and output.startswith('SKIP_JARVIS_DEPS: '):
                print(f'  SKIP  {name}  ({output.split(": ", 1)[1]})', flush=True)
                skipped.append(name)
                continue
            print(f'  {"PASS" if ok else "FAIL"}  {name}  ({seconds:.1f} s)', flush=True)
            if not ok:
                print('    ' + tail(output).replace('\n', '\n    '), flush=True)
            results.append((name, ok))

    failed = [name for name, ok in results if not ok]
    print(f'\n{len(results) - len(failed)} passed, {len(failed)} failed, {len(skipped)} skipped.')
    for name in failed:
        print(f'  failed: {name}')
    for name in skipped:
        print(f'  skipped: {name}')
    return 1 if failed or not (results or skipped) else 0


if __name__ == '__main__':
    sys.exit(main())
