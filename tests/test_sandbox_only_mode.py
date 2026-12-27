"""Tests for white-label backend refactoring and fail-closed sandbox-only server mode."""
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
APP_DIR = ROOT / 'app'
sys.path.insert(0, str(APP_DIR))

import org_config


def _forbidden_patterns():
    """Build forbidden org/employee patterns dynamically so this file stays leak-free."""
    words = [
        'to' + 'san',
        'she' + 'ini',
        'ar' + 'man',
        'si' + 'ma',
        't' + 'sn',
        'pr' + 'd-',
        'sr' + 'v-',
        '40' + '53',
        '40' + '52',
        '40' + '51',
        '40' + '43',
        '40' + '42',
        '40' + '41',
        '40' + '33',
        '40' + '32',
        '40' + '31',
        '1054' + '652',
        '1041' + '047',
        '1033' + '104',
        '1020' + '935',
        '1008' + '120',
        '995' + '994',
        '983' + '266',
        '975' + '805',
        '676' + '518',
        'modern' + 'bo',
        'internet' + 'bank',
        'channel' + 'manager',
        'mobile' + 'bank',
        'ex' + 'ir',
        'bp' + 'ms',
        'mehr' + 'zad',
        'nateghi' + 'poor',
        'sade' + 'ghi',
        'sharafol' + 'eslami',
        'fat' + 'tahi',
        'gha' + 'semi',
        'gour' + 'ani',
        'hossein' + 'pour',
        'peze' + 'shki',
        'hosse' + 'ini',
        'kar' + 'imi',
        'nad' + 'eri',
        'polad' + 'band',
        'miar' + 'kiani',
        'gan' + 'ji',
        'sal' + 'ehi',
        'masoudi' + 'far',
        'yag' + 'houbi',
    ]
    custom_ids = [
        '11001', '12208', '10900', '12503', '15705', '23400', '23401',
        '22700', '22701', '21900', '12504', '13402', '12319', '12404',
        '10702', '10705', '18105', '16401', '26804', '17904', '23600', '18202',
    ]
    word_re = re.compile(
        r'(?<![A-Za-z0-9])(?:' + '|'.join(re.escape(w) for w in words if not w.endswith('-')) + r')(?![A-Za-z0-9])'
        + '|' + '|'.join(re.escape(w) for w in words if w.endswith('-'))
        + '|' + re.escape('custom' + 'field_') + r'(?:' + '|'.join(custom_ids) + r')\b'
        + '|' + re.escape('cm' + 'db-' + '1054' + '652')
        + '|' + re.escape('basket_' + '40' + '53')
        + '|' + '\u062c\u0627\u0645\u0639',
        re.IGNORECASE,
    )
    return word_re


def _start_server(db_path, extra_args=(), env_overrides=None):
    env = os.environ.copy()
    for key in ('PI_PLANNER_SANDBOX_ONLY', 'PI_PLANNER_ORG_CONFIG', 'PI_PLANNER_JIRA_URL', 'PI_PLANNER_CONFLUENCE_URL'):
        env.pop(key, None)
    env.update({
        'PI_PLANNER_DB': str(db_path),
        'PYTHONUNBUFFERED': '1',
        'PYTHONDONTWRITEBYTECODE': '1',
    })
    if env_overrides:
        env.update(env_overrides)
    proc = subprocess.Popen(
        [sys.executable, '-B', str(APP_DIR / 'server.py'), '--port', '0', *extra_args],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding='utf-8',
        errors='replace',
    )
    stderr_lines = []

    def _drain_stderr():
        for line in proc.stderr:
            stderr_lines.append(line)

    stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
    stderr_thread.start()
    port = None
    stdout_lines = []
    for line in proc.stdout:
        stdout_lines.append(line)
        match = re.search(r'http://127\.0\.0\.1:(\d+)', line)
        if match:
            port = int(match.group(1))
            break
    if port is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        stderr_thread.join(timeout=2)
        if proc.stdout:
            proc.stdout.close()
        if proc.stderr:
            proc.stderr.close()
        raise AssertionError(
            f'Server failed to start.\nSTDOUT:\n{"".join(stdout_lines)}\nSTDERR:\n{"".join(stderr_lines)}'
        )

    def _drain_stdout():
        for line in proc.stdout:
            stdout_lines.append(line)

    stdout_thread = threading.Thread(target=_drain_stdout, daemon=True)
    stdout_thread.start()
    return proc, port, stderr_lines, (stdout_thread, stderr_thread)


def _stop_server(proc, threads):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
    for t in threads:
        t.join(timeout=2)
    if proc.stdout:
        proc.stdout.close()
    if proc.stderr:
        proc.stderr.close()


def _request(port, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
    try:
        req_headers = {'Host': f'127.0.0.1:{port}'}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode('utf-8')
            req_headers['Content-Type'] = 'application/json'
        if headers:
            req_headers.update(headers)
        conn.request(method, path, body=payload, headers=req_headers)
        resp = conn.getresponse()
        raw = resp.read().decode('utf-8', errors='replace')
        return resp.status, dict(resp.getheaders()), raw
    finally:
        conn.close()


def _assert_no_server_errors(test_case, stderr_lines):
    unexpected = [
        line for line in stderr_lines
        if line.strip() and not re.match(r'^127\.0\.0\.1 - \S+ \[[^\]]+\] "[A-Z]+ [^"]+" \d{3} -$', line.strip())
    ]
    test_case.assertEqual(unexpected, [], 'Unexpected stderr lines:\n' + ''.join(unexpected))


class SandboxServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.db_path = Path(cls.tmp.name) / 'sandbox.sqlite3'
        cls.proc, cls.port, cls.stderr_lines, cls.threads = _start_server(cls.db_path)

    @classmethod
    def tearDownClass(cls):
        _stop_server(cls.proc, cls.threads)
        cls.tmp.cleanup()

    def test_health_boots_cleanly_in_sandbox_mode(self):
        status, _, raw = _request(self.port, 'GET', '/api/health')
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertIs(data['ok'], True)
        self.assertEqual(data['database'], 'ok')
        self.assertIs(data['sandboxOnly'], True)
        self.assertEqual(data['edition'], 'sandbox')
        _assert_no_server_errors(self, self.stderr_lines)

    def test_api_config_returns_public_org_config(self):
        status, headers, raw = _request(self.port, 'GET', '/api/config')
        self.assertEqual(status, 200)
        self.assertIn('application/json', headers.get('Content-Type', ''))
        data = json.loads(raw)
        self.assertIs(data['sandboxOnly'], True)
        self.assertEqual(data['edition'], 'sandbox')
        self.assertEqual(data['jiraBaseUrl'], 'https://jira.example.com')
        self.assertEqual(data['confluenceBaseUrl'], 'https://confluence.example.com')
        self.assertEqual(data['teamPrefix'], 'team-')
        self.assertEqual(data['defaultBasket'], '2603')
        self.assertEqual(data['defaultBasketLabel'], '2603 (ASSET-1001)')
        self.assertEqual(data['lineOrder'], ['Platform', 'Payments', 'Channels', 'Data'])
        self.assertNotIn('customFields', data)

    def test_org_config_js_served_with_no_store(self):
        status, headers, raw = _request(self.port, 'GET', '/org-config.js')
        self.assertEqual(status, 200)
        self.assertEqual(headers.get('Content-Type'), 'application/javascript; charset=utf-8')
        self.assertEqual(headers.get('Cache-Control'), 'no-store')
        self.assertTrue(raw.startswith('window.PIPlannerConfig = '))
        self.assertTrue(raw.endswith(';'))
        payload = json.loads(raw[len('window.PIPlannerConfig = '):-1])
        self.assertIs(payload['sandboxOnly'], True)
        self.assertEqual(payload['edition'], 'sandbox')
        self.assertEqual(payload['teamPrefix'], 'team-')
        self.assertEqual(payload['defaultBasket'], '2603')

    def test_status_endpoints_return_sandbox_payload_without_live_calls(self):
        status, _, raw = _request(self.port, 'POST', '/api/jira/status', {})
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertEqual(data, {
            'connected': False,
            'sandboxOnly': True,
            'jiraBaseUrl': 'https://jira.example.com',
            'edition': 'sandbox',
        })

        status, _, raw = _request(self.port, 'GET', '/api/confluence/status')
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertEqual(data, {
            'connected': False,
            'sandboxOnly': True,
            'url': 'https://confluence.example.com',
        })

    def test_live_jira_and_confluence_endpoints_blocked_fail_closed(self):
        blocked_posts = [
            '/api/jira/connect',
            '/api/jira/refresh',
            '/api/jira/refresh-all-teams',
            '/api/jira/preview',
            '/api/jira/import',
            '/api/jira/resources',
            '/api/jira/apply-stage',
            '/api/jira/apply-fields',
            '/api/jira/apply-review',
            '/api/jira/apply-issue',
            '/api/jira/baskets',
            '/api/jira/users',
            '/api/jira/bugs',
            '/api/jira/sprint',
            '/api/jira/sprint-bugs',
            '/api/jira/sprint-plan',
            '/api/jira/team-sprints',
            '/api/jira/story-bugs',
            '/api/jira/cto-approval/issues',
            '/api/jira/mover/children',
            '/api/jira/batch-create/run',
            '/api/jira/batch/run',
            '/api/jira/basket-balance',
            '/api/jira/epic-cleanup/preview',
            '/api/jira/trending/jql',
            '/api/jira/pi-plan',
            '/api/jira/pi-plan/apply',
            '/api/jira/capacity-calculator/load',
            '/api/jira/calculator/load',
            '/api/confluence/connect',
            '/api/confluence/preview',
            '/api/confluence/publish',
            '/api/confluence/config',
            '/API/JIRA/connect',
        ]
        for path in blocked_posts:
            with self.subTest(method='POST', path=path):
                status, _, raw = _request(self.port, 'POST', path, {})
                self.assertEqual(status, 403)
                data = json.loads(raw)
                self.assertIs(data['success'], False)
                self.assertEqual(data['code'], 'SANDBOX_ONLY')
                self.assertIn('sandbox mode only', data['error'].lower())

        blocked_gets = [
            '/api/confluence/spaces',
            '/api/confluence/search',
            '/api/confluence/page',
            '/api/confluence/config',
            '/api/jira/batch/template.xlsx',
        ]
        for path in blocked_gets:
            with self.subTest(method='GET', path=path):
                status, _, raw = _request(self.port, 'GET', path)
                self.assertEqual(status, 403)
                data = json.loads(raw)
                self.assertIs(data['success'], False)
                self.assertEqual(data['code'], 'SANDBOX_ONLY')

    def test_teams_endpoint_returns_sample_teams_and_metadata(self):
        status, _, raw = _request(self.port, 'GET', '/api/teams')
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertEqual(len(data['teams']), 12)
        for name in ('Framework', 'Payments', 'WebPortal', 'Analytics', 'MobileApp'):
            self.assertIn(name, data['teams'])
        self.assertEqual(data['teamPrefix'], 'team-')
        self.assertEqual(data['defaultBasket'], '2603')
        self.assertEqual(data['defaultBasketLabel'], '2603 (ASSET-1001)')
        self.assertEqual(data['jiraBaseUrl'], 'https://jira.example.com')
        self.assertEqual(data['lineOrder'], ['Platform', 'Payments', 'Channels', 'Data'])

    def test_full_edition_disables_sandbox_only_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / 'full.sqlite3'
            proc, port, stderr_lines, threads = _start_server(db_path, extra_args=('--edition', 'full'))
            try:
                status, _, raw = _request(port, 'GET', '/api/health')
                self.assertEqual(status, 200)
                health = json.loads(raw)
                self.assertIs(health['sandboxOnly'], False)
                self.assertEqual(health['edition'], 'full')

                status, _, raw = _request(port, 'GET', '/api/config')
                self.assertEqual(status, 200)
                cfg = json.loads(raw)
                self.assertIs(cfg['sandboxOnly'], False)
                self.assertEqual(cfg['edition'], 'full')

                status, _, raw = _request(port, 'POST', '/api/jira/status', {})
                self.assertEqual(status, 200)
                data = json.loads(raw)
                self.assertEqual(data, {'connected': False})

                status, _, _ = _request(port, 'GET', '/api/teams')
                self.assertEqual(status, 401)

                status, _, raw = _request(port, 'POST', '/api/jira/refresh', {})
                self.assertEqual(status, 401)
                self.assertEqual(json.loads(raw)['code'], 'JIRA_AUTH_REQUIRED')
                _assert_no_server_errors(self, stderr_lines)
            finally:
                _stop_server(proc, threads)

    def test_config_routes_work_in_temporary_and_combined_editions(self):
        for mode in ('temporary', 'combined'):
            with self.subTest(edition=mode):
                with tempfile.TemporaryDirectory() as tmp:
                    db_path = Path(tmp) / f'{mode}.sqlite3'
                    proc, port, stderr_lines, threads = _start_server(db_path, extra_args=('--edition', mode))
                    try:
                        status, _, raw = _request(port, 'GET', '/api/config')
                        self.assertEqual(status, 200)
                        cfg = json.loads(raw)
                        self.assertIs(cfg['sandboxOnly'], False)
                        self.assertEqual(cfg['edition'], mode)

                        status, headers, raw = _request(port, 'GET', '/org-config.js')
                        self.assertEqual(status, 200)
                        self.assertEqual(headers.get('Content-Type'), 'application/javascript; charset=utf-8')
                        self.assertEqual(headers.get('Cache-Control'), 'no-store')
                        self.assertTrue(raw.startswith('window.PIPlannerConfig = '))
                        _assert_no_server_errors(self, stderr_lines)
                    finally:
                        _stop_server(proc, threads)


class BackendWhiteLabelModulesTests(unittest.TestCase):
    def test_edition_and_access_control_use_org_config(self):
        import access_control
        import edition

        self.assertEqual(access_control.LOGIN_USERS, org_config.sample_users())
        self.assertEqual(access_control.DEFAULT_OWNERS, org_config.default_owners())
        self.assertEqual(access_control.FULL_ACCESS_USERS, org_config.default_owners())
        self.assertEqual(access_control.SUGGESTION_USERS, org_config.default_owners())

        self.assertIs(edition.allowed('GET', '/api/config', limited=True), True)
        self.assertIs(edition.allowed('GET', '/org-config.js', limited=True), True)

        with mock.patch.object(edition, 'MODE', 'sandbox'), mock.patch.object(edition, 'ACTIVE', False):
            self.assertIs(edition.sandbox_only(), True)
            self.assertIs(edition.roster_applies(), False)
            self.assertIs(edition.restricted(None), False)
            self.assertIs(access_control.login_allowed('anyone.at.all'), True)
            self.assertIs(access_control.suggestions_allowed('alex.morgan'), True)
            self.assertIs(access_control.suggestions_allowed('someone.else'), False)

    def test_backend_modules_consume_org_config(self):
        import batch_create
        import confluence
        import jira_catalog
        import jira_client
        import local_bridge
        import mover
        import resource_capacity
        import team_scope

        self.assertEqual(team_scope.SCOPE_ID, 'all-teams-selected-v1')
        self.assertEqual(team_scope.DEFAULT_JQL, 'Basket = "2603 (ASSET-1001)"')
        self.assertEqual(team_scope.LINE_ORDER, org_config.line_order())
        self.assertEqual(team_scope.SHARED_STAGE_TEAMS, org_config.shared_stage_teams())
        self.assertEqual(len(team_scope.TEAMS), 12)
        self.assertEqual(team_scope.TEAM_NAMES['Framework'], 'team-Framework')

        self.assertEqual(jira_client.BASE_URL, 'https://jira.example.com')
        self.assertEqual(jira_client.CREATABLE, {('CHG', 'Change'), ('DEV', 'Story')})
        self.assertEqual(jira_catalog.PINNED, org_config.custom_fields())
        self.assertEqual(confluence.COMPANY_URL, 'https://confluence.example.com')

        self.assertEqual(resource_capacity.DEFAULT['basket'], '2603')
        self.assertEqual(resource_capacity.DEFAULT['objectKey'], 'ASSET-1001')
        self.assertEqual(resource_capacity.FIELDS['team'], 'customfield_10101')
        self.assertEqual(resource_capacity.FIELDS['basket'], 'customfield_10102')
        self.assertEqual(resource_capacity.FIELDS['tsr'], 'customfield_10121')
        self.assertEqual(resource_capacity.FIELDS['plannable'], 'customfield_10123')
        self.assertEqual(resource_capacity.DEFAULT['resourceKeys']['Framework'], 'DEV-1001')
        self.assertTrue(resource_capacity.team_matches('Framework', {'customfield_10101': ['team-Framework']}, resource_capacity.jira_fields()))
        self.assertFalse(resource_capacity.team_matches('Framework', {'customfield_10101': ['team-PlatformTest']}, resource_capacity.jira_fields()))

        self.assertEqual(batch_create.CHANGE, ('CHG', 'Change'))
        self.assertEqual(batch_create.STORY, ('DEV', 'Story'))
        self.assertEqual(batch_create.DEFAULTS['Customer'], 'ACME')
        self.assertEqual(local_bridge.DEFAULT_BASKET, '2603')
        self.assertIn('2603', mover.DASHBOARD_BASKETS)
        self.assertEqual(mover.DASHBOARD_BASKETS['2603'], '1001')

    def test_app_python_files_contain_no_forbidden_tokens(self):
        pattern = _forbidden_patterns()
        hits = []
        for path in sorted(APP_DIR.glob('*.py')):
            text = path.read_text(encoding='utf-8')
            for lineno, line in enumerate(text.splitlines(), 1):
                match = pattern.search(line)
                if match:
                    hits.append(f'{path.name}:{lineno}: matched {match.group(0)!r}')
        self.assertEqual(hits, [], 'Forbidden org/employee tokens found:\n' + '\n'.join(hits))


if __name__ == '__main__':
    unittest.main()
