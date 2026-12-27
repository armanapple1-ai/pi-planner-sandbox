"""Read-only PI Planner local bridge tests. Real loopback RunningServer on a throwaway SQLite DB;
no live Jira calls, no changes to live data."""
from datetime import datetime, timedelta, timezone
import http.client
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import desktop_status
import edition
import hosting
import jira_client
import server
from test_request_routing import RunningServer

TEST_TOKEN = 'test-bridge-token-0123456789abcdef'


def _iso_hours_ago(hours):
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat(timespec='seconds')


def _raw_call(running, method, path, headers=None, body=None):
    conn = http.client.HTTPConnection('127.0.0.1', running.http.server_port, timeout=5)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        raw = response.read()
        content_type = response.getheader('Content-Type') or ''
        payload = json.loads(raw) if raw and content_type.startswith('application/json') else raw
        resp_headers = {k.lower(): v for k, v in response.getheaders()}
        return response.status, payload, resp_headers
    finally:
        conn.close()


class LocalBridgeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.db_path = self.root / 'planner.sqlite3'
        policy = self.root / 'owners.json'
        policy.write_text('{"owners":["a"]}', encoding='utf-8')
        for item in (
            patch.object(server, 'DB', self.db_path),
            patch.object(server, 'LOCAL_BRIDGE_TOKEN', TEST_TOKEN, create=True),
            patch.object(hosting, 'ACTIVE', False),
            patch.dict(os.environ, {'PI_PLANNER_ACCESS_POLICY': str(policy),
                                    'PI_PLANNER_DESKTOP_STATE': str(self.root / 'state')}),
        ):
            item.start()
            self.addCleanup(item.stop)
        server.initialize()
        self.fresh_ts = _iso_hours_ago(1)
        self._seed_database()

    def _seed_database(self):
        stories = [
            {
                'Issue Key': 'DEV-101', 'Summary': 'Shared login bridge',
                'Team': 'Framework', 'Basket': '2603', 'Status': 'In Progress',
                'Dev Stage': '2603-01', 'Dev Time': 40, 'Issue Type': 'Story',
                'Predecessor': 'DEV-100', 'Successor': 'DEV-102', 'Relates': 'EXT-50',
            },
            {
                'Issue Key': 'DEV-102', 'Summary': 'Cancelled item',
                'Team': 'Framework', 'Basket': '2603', 'Status': 'Cancelled',
                'Dev Stage': '2603-02', 'Dev Time': 60, 'Issue Type': 'Story',
            },
            {
                'Issue Key': 'DEV-103', 'Summary': 'Follow-up work',
                'Team': 'Framework', 'Basket': '2603', 'Status': 'Open',
                'Dev Stage': '2603-03', 'Dev Time': 80, 'Issue Type': 'Story',
                'Predecessor': 'DEV-101',
            },
            {
                'Issue Key': 'DEV-100', 'Summary': 'ApiGateway foundation',
                'Team': 'ApiGateway', 'Basket': '2603', 'Status': 'Open',
                'Dev Stage': '2603-01', 'Dev Time': 30, 'Issue Type': 'Story',
            },
        ]
        ext_dep = {
            'Issue Key': 'EXT-50', 'Summary': 'External gateway readiness',
            'Team': 'Payments', 'Basket': '2603', 'Status': 'In Progress',
            'Dev Stage': '2603-01', 'Issue Type': 'Story',
        }
        snapshot = {
            'team': 'Framework', 'basket': '2603', 'resourceKey': 'RES-101',
            'tsrCapacity': 100, 'totalPlannable': 1, 'people': [], 'warnings': [],
            'importedAt': self.fresh_ts,
        }
        draft_data = json.dumps({
            'stage': {'Dev Stage': '2603-06'},
            'stageBaseline': {'Dev Stage': '2603-01'},
            'fields': {'Dev Time': 999, 'Root Cause Description': 'TOP-SECRET-DRAFT'},
            'lock': True,
            'basket': '2603',
        })
        with server.connection() as c:
            c.executemany('INSERT INTO stories VALUES (?,?)',
                          [(s['Issue Key'], json.dumps(s)) for s in stories])
            c.execute('INSERT INTO dependency_stories VALUES (?,?)',
                      (ext_dep['Issue Key'], json.dumps(ext_dep)))
            c.execute('INSERT INTO metadata VALUES (?,?)',
                      ('resource_snapshot:2603:Framework', json.dumps(snapshot)))
            c.execute('INSERT INTO metadata VALUES (?,?)',
                      ('jira_refreshed:Framework|2603', self.fresh_ts))
            c.execute('INSERT INTO metadata VALUES (?,?)',
                      ('jira_refreshed:ApiGateway|2603', self.fresh_ts))
            for owner in ('a', 'b'):
                c.execute(
                    "INSERT INTO private_story_drafts VALUES (?,?,?,?,'2026-12-26T10:00:00Z')",
                    (owner, 'DEV-101', draft_data, 1),
                )

    def _auth_headers(self, token=TEST_TOKEN):
        return {'Authorization': f'Bearer {token}'}

    def test_requires_bearer_token_and_rejects_origin_and_referer_headers(self):
        import local_bridge

        with RunningServer() as running:
            port = running.http.server_port
            # Missing token -> 401
            code, payload, headers = _raw_call(running, 'GET', '/api/local-bridge/status')
            self.assertEqual(code, 401, payload)
            self.assertNotIn('access-control-allow-origin', headers)

            # Wrong token -> 401
            code, payload, headers = _raw_call(running, 'GET', '/api/local-bridge/status',
                                               self._auth_headers('wrong-token'))
            self.assertEqual(code, 401, payload)
            self.assertNotIn('access-control-allow-origin', headers)

            # Empty configured token fails closed -> 401
            with patch.object(server, 'LOCAL_BRIDGE_TOKEN', ''):
                code, payload, _ = _raw_call(running, 'GET', '/api/local-bridge/status',
                                             self._auth_headers(''))
                self.assertEqual(code, 401, payload)

            # Origin headers (evil and loopback) -> 403
            for origin in ('http://evil.example', f'http://127.0.0.1:{port}'):
                code, payload, headers = _raw_call(
                    running, 'GET', '/api/local-bridge/status',
                    {**self._auth_headers(), 'Origin': origin},
                )
                self.assertEqual(code, 403, (origin, payload))
                self.assertNotIn('access-control-allow-origin', headers)

            # Referer header -> 403
            code, payload, headers = _raw_call(
                running, 'GET', '/api/local-bridge/status',
                {**self._auth_headers(), 'Referer': f'http://127.0.0.1:{port}/planner.html'},
            )
            self.assertEqual(code, 403, payload)
            self.assertNotIn('access-control-allow-origin', headers)

            # Write methods and HEAD -> 405
            for method in ('POST', 'PUT', 'DELETE', 'HEAD'):
                code, payload, headers = _raw_call(
                    running, method, '/api/local-bridge/status', self._auth_headers(),
                    body=b'{}' if method != 'HEAD' else None,
                )
                self.assertEqual(code, 405, (method, payload))
                self.assertNotIn('access-control-allow-origin', headers)

            # Non-loopback peer IP rejected by authorize()
            remote_handler = SimpleNamespace(
                headers={'Authorization': f'Bearer {TEST_TOKEN}'},
                client_address=('10.0.0.9', 55555),
                server=SimpleNamespace(server_port=port),
            )
            denied = local_bridge.authorize(remote_handler, TEST_TOKEN)
            self.assertIsNotNone(denied)
            self.assertEqual(denied[0], 403)

            # edition.allowed permits GET only in local mode
            self.assertTrue(edition.allowed('GET', '/api/local-bridge/status', True))
            self.assertFalse(edition.allowed('POST', '/api/local-bridge/status', True))
            with patch.object(hosting, 'ACTIVE', True):
                self.assertFalse(edition.allowed('GET', '/api/local-bridge/status', True))

    def test_disabled_when_hosting_active(self):
        with patch.object(hosting, 'ACTIVE', True), RunningServer() as running:
            code, payload, headers = _raw_call(running, 'GET', '/api/local-bridge/status',
                                               self._auth_headers())
            self.assertEqual(code, 403, payload)
            self.assertEqual(payload.get('code'), 'LOCAL_BRIDGE_DISABLED')
            self.assertNotIn('access-control-allow-origin', headers)

            code, payload, _ = _raw_call(running, 'POST', '/api/local-bridge/status',
                                         self._auth_headers(), body=b'{}')
            self.assertEqual(code, 403, payload)
            self.assertEqual(payload.get('code'), 'LOCAL_BRIDGE_DISABLED')

    def test_status_teams_capacity_dependencies_and_stories_return_shared_data_with_freshness(self):
        expected_db_id = desktop_status.database_id(self.db_path)
        with RunningServer() as running:
            # /status
            code, status, headers = _raw_call(running, 'GET', '/api/local-bridge/status',
                                              self._auth_headers())
            self.assertEqual(code, 200, status)
            self.assertNotIn('access-control-allow-origin', headers)
            self.assertIs(status['ok'], True)
            self.assertEqual(status['databaseId'], expected_db_id)
            self.assertEqual(status['activeBasket'], '2603')
            self.assertEqual(status['storyCount'], 4)
            self.assertEqual(status['dependencyCount'], 1)
            self.assertIs(status['fresh'], True)
            self.assertTrue(status['fetched_at_utc'])

            # /teams
            code, teams, _ = _raw_call(running, 'GET', '/api/local-bridge/teams',
                                       self._auth_headers())
            self.assertEqual(code, 200, teams)
            framework = next(t for t in teams['teams'] if t['id'] == 'Framework')
            self.assertEqual(framework['capacity_hours'], 100.0)
            self.assertIs(framework['fresh'], True)
            self.assertTrue(framework['fetched_at_utc'])

            # /capacity?basket=2603
            code, capacity, _ = _raw_call(running, 'GET', '/api/local-bridge/capacity?basket=2603',
                                          self._auth_headers())
            self.assertEqual(code, 200, capacity)
            self.assertIs(capacity['supported'], True)
            self.assertEqual(capacity['basket'], '2603')
            self.assertEqual(capacity['pi_name'], '2603')
            fw_cap = capacity['teams']['Framework']
            self.assertEqual(fw_cap['available'], 100.0)
            self.assertEqual(fw_cap['committed'], 120.0)  # 40 + 80; excludes cancelled 60 & draft 999
            self.assertEqual(fw_cap['capacity_pct'], 120.0)
            self.assertEqual(fw_cap['story_count'], 2)
            self.assertTrue(fw_cap['fetched_at_utc'])
            self.assertIs(fw_cap['fresh'], True)
            self.assertIsInstance(fw_cap['sprints'], list)
            self.assertIs(capacity['fresh'], True)
            self.assertTrue(capacity['fetched_at_utc'])

            # /stories/DEV-101/dependencies
            code, deps, _ = _raw_call(running, 'GET', '/api/local-bridge/stories/DEV-101/dependencies',
                                      self._auth_headers())
            self.assertEqual(code, 200, deps)
            self.assertIs(deps['found'], True)
            self.assertEqual(deps['story_key'], 'DEV-101')
            self.assertEqual(deps['story']['dev_time'], 40)
            self.assertEqual(deps['story']['dev_stage'], '2603-01')
            triples = {(d['key'], d['relation'], d['direction']) for d in deps['dependencies']}
            self.assertIn(('DEV-100', 'predecessor', 'outgoing'), triples)
            self.assertIn(('DEV-102', 'successor', 'outgoing'), triples)
            self.assertIn(('EXT-50', 'relates', 'outgoing'), triples)
            self.assertIn(('DEV-103', 'successor', 'reverse'), triples)
            dev100_dep = next(d for d in deps['dependencies'] if d['key'] == 'DEV-100')
            self.assertEqual(dev100_dep['team'], 'ApiGateway')
            for item in deps['dependencies']:
                self.assertTrue(item['fetched_at_utc'])
                self.assertIn('fresh', item)

            # Invalid issue key -> 400
            code, bad, _ = _raw_call(running, 'GET', '/api/local-bridge/stories/BAD..KEY/dependencies',
                                     self._auth_headers())
            self.assertEqual(code, 400, bad)

            # /stories?q=DEV-101
            code, search, _ = _raw_call(running, 'GET', '/api/local-bridge/stories?q=DEV-101',
                                        self._auth_headers())
            self.assertEqual(code, 200, search)
            self.assertEqual([s['key'] for s in search['stories']], ['DEV-101'])
            self.assertEqual(search['stories'][0]['dev_time'], 40)
            self.assertEqual(search['stories'][0]['dev_stage'], '2603-01')
            self.assertIs(search['fresh'], True)

    def test_private_drafts_and_locks_never_leak(self):
        endpoints = (
            '/api/local-bridge/status',
            '/api/local-bridge/teams',
            '/api/local-bridge/capacity?basket=2603',
            '/api/local-bridge/stories/DEV-101/dependencies',
            '/api/local-bridge/stories?q=DEV-101',
        )
        with RunningServer() as running:
            payloads = {}
            for path in endpoints:
                code, payload, _ = _raw_call(running, 'GET', path, self._auth_headers())
                self.assertEqual(code, 200, (path, payload))
                payloads[path] = payload
        combined = '\n'.join(json.dumps(p, ensure_ascii=False) for p in payloads.values())
        for secret in ('TOP-SECRET-DRAFT', '999', 'Planning Locked'):
            self.assertNotIn(secret, combined)
        # Check '2603-06' never leaks as a story stage anywhere (exclude basket calendar sprint names in /capacity).
        for path, payload in payloads.items():
            if path.startswith('/api/local-bridge/capacity'):
                stripped = json.loads(json.dumps(payload))
                for team_data in stripped['teams'].values():
                    team_data.pop('sprints', None)
                self.assertNotIn('2603-06', json.dumps(stripped, ensure_ascii=False))
            else:
                self.assertNotIn('2603-06', json.dumps(payload, ensure_ascii=False))
        self.assertEqual(payloads['/api/local-bridge/stories/DEV-101/dependencies']['story']['dev_stage'], '2603-01')
        self.assertEqual(payloads['/api/local-bridge/stories?q=DEV-101']['stories'][0]['dev_stage'], '2603-01')

    def test_stale_snapshot_marks_fresh_false_with_stale_reason(self):
        stale_ts = _iso_hours_ago(72)
        with server.connection() as c:
            c.execute("UPDATE metadata SET value=? WHERE key='jira_refreshed:Framework|2603'", (stale_ts,))
        with RunningServer() as running:
            code, capacity, _ = _raw_call(running, 'GET', '/api/local-bridge/capacity?basket=2603',
                                          self._auth_headers())
        self.assertEqual(code, 200, capacity)
        self.assertIs(capacity['fresh'], False)
        self.assertTrue(capacity.get('stale_reason'))
        fw = capacity['teams']['Framework']
        self.assertIs(fw['fresh'], False)
        self.assertTrue(fw.get('stale_reason'))

    def test_capacity_fresh_false_when_any_included_team_lacks_refresh_timestamp(self):
        with server.connection() as c:
            c.execute("DELETE FROM metadata WHERE key='jira_refreshed:ApiGateway|2603'")
        with RunningServer() as running:
            code, capacity, _ = _raw_call(running, 'GET', '/api/local-bridge/capacity?basket=2603',
                                          self._auth_headers())
        self.assertEqual(code, 200, capacity)
        self.assertIs(capacity['teams']['Framework']['fresh'], True)
        self.assertIs(capacity['teams']['ApiGateway']['fresh'], False)
        self.assertIsNone(capacity['teams']['ApiGateway']['fetched_at_utc'])
        self.assertIs(capacity['fresh'], False)
        self.assertTrue(capacity['fetched_at_utc'])
        self.assertIn('ApiGateway', capacity.get('stale_reason', ''))

    def test_zero_jira_calls_and_token_file_created_and_cleaned_up(self):
        import local_bridge

        endpoints = (
            '/api/local-bridge/status',
            '/api/local-bridge/teams',
            '/api/local-bridge/capacity?basket=2603',
            '/api/local-bridge/stories/DEV-101/dependencies',
            '/api/local-bridge/stories?q=DEV-101',
        )
        with patch.object(jira_client.Client, 'request', side_effect=AssertionError('Jira must not be called')), \
                RunningServer() as running:
            for path in endpoints:
                code, payload, _ = _raw_call(running, 'GET', path, self._auth_headers())
                self.assertEqual(code, 200, (path, payload))

        db_id = desktop_status.database_id(self.db_path)
        token_path = local_bridge.default_token_file(self.db_path)
        self.assertEqual(token_path, self.root / 'state' / f'bridge-{db_id}.json')

        seen_sizes_at_acl = []
        real_restrict = local_bridge._restrict_owner_only

        def tracking_restrict(path):
            seen_sizes_at_acl.append(Path(path).stat().st_size)
            return real_restrict(path)

        with patch.object(local_bridge, '_restrict_owner_only', side_effect=tracking_restrict):
            written = local_bridge.write_token_file(
                token_path, port=41234, database_id=db_id, token=TEST_TOKEN, pid=os.getpid()
            )
        self.assertEqual(seen_sizes_at_acl, [0])
        self.assertEqual(written, token_path)
        self.assertTrue(token_path.is_file())
        data = json.loads(token_path.read_text(encoding='utf-8'))
        self.assertEqual(data, {'port': 41234, 'databaseId': db_id, 'token': TEST_TOKEN, 'pid': os.getpid()})

        if sys.platform == 'win32':
            import win32api
            import win32con
            import win32security
            sd = win32security.GetNamedSecurityInfo(
                str(token_path),
                win32security.SE_FILE_OBJECT,
                win32security.DACL_SECURITY_INFORMATION,
            )
            dacl = sd.GetSecurityDescriptorDacl()
            self.assertIsNotNone(dacl)
            token_handle = win32security.OpenProcessToken(
                win32api.GetCurrentProcess(), win32con.TOKEN_QUERY
            )
            try:
                user_sid = win32security.GetTokenInformation(token_handle, win32security.TokenUser)[0]
            finally:
                win32api.CloseHandle(token_handle)
            ace_sids = [dacl.GetAce(i)[2] for i in range(dacl.GetAceCount())]
            self.assertEqual(ace_sids, [user_sid])

        local_bridge.remove_token_file(token_path)
        self.assertFalse(token_path.exists())
        # Calling again is a clean no-op
        local_bridge.remove_token_file(token_path)
        local_bridge.remove_token_file(None)

    def test_server_run_writes_and_cleans_bridge_token_file(self):
        import argparse
        import local_bridge

        token_path = self.root / 'run-bridge.json'
        observed = {}

        class FakeHttpServer:
            server_port = 50505

            def serve_forever(self):
                observed['exists_while_running'] = token_path.exists()
                observed['token_data'] = json.loads(token_path.read_text(encoding='utf-8'))
                observed['server_token'] = server.LOCAL_BRIDGE_TOKEN

            def server_close(self):
                observed['closed'] = True

        args = argparse.Namespace(
            port=0, host='127.0.0.1', tls_cert=None, tls_key=None, workers=4,
            backup_every=60, backup_keep=48, log_dir=None, jira_max_jobs=6,
            jira_traffic=None, upgrade_only=False, allow_new_database=False,
            retry_upgrade=False, exit_with_parent=False,
            bridge_token_file=str(token_path),
        )
        with patch.object(server, 'open_local_server', return_value=FakeHttpServer()), \
                patch('community_files.start_cleanup'):
            rc = server._run(args, self.root / 'backups')
        self.assertEqual(rc, 0)
        self.assertTrue(observed['exists_while_running'])
        self.assertEqual(observed['token_data']['port'], 50505)
        self.assertEqual(observed['token_data']['databaseId'], desktop_status.database_id(self.db_path))
        self.assertEqual(observed['token_data']['token'], observed['server_token'])
        self.assertGreaterEqual(len(observed['server_token']), 32)
        self.assertFalse(token_path.exists())
        self.assertEqual(server.LOCAL_BRIDGE_TOKEN, '')

    def test_restrict_windows_icacls_parses_principals_only(self):
        import local_bridge

        token_path = Path(r'C:\Users\alice\AppData\Local\PI Planner 5 Desktop\bridge-0123456789abcdef.json')
        whoami_out = '"DESKTOP\\alice","S-1-5-21-1000-2000-3000-1001"\n'

        def fake_run(verify_stdout):
            responses = [
                SimpleNamespace(stdout=whoami_out),
                SimpleNamespace(stdout='processed file\n'),
                SimpleNamespace(stdout=verify_stdout),
            ]
            return lambda *args, **kwargs: responses.pop(0)

        clean_stdout = (
            f'{token_path} DESKTOP\\alice:(F)\n'
            '\n'
            'Successfully processed 1 files; Failed processing 0 files\n'
        )
        with patch.object(local_bridge.subprocess, 'run', side_effect=fake_run(clean_stdout)):
            local_bridge._restrict_windows_icacls(token_path)

        # Username containing "users" as a substring is also allowed when it is not a broad group principal.
        substring_user_stdout = (
            f'{token_path} DESKTOP\\powerusers_alice:(F)\n'
            'Successfully processed 1 files; Failed processing 0 files\n'
        )
        with patch.object(local_bridge.subprocess, 'run', side_effect=fake_run(substring_user_stdout)):
            local_bridge._restrict_windows_icacls(token_path)

        for bad_ace in (
            'BUILTIN\\Users:(I)(RX)',
            'Everyone:(R)',
            'NT AUTHORITY\\Authenticated Users:(M)',
            'NT AUTHORITY\\ANONYMOUS LOGON:(R)',
            '*S-1-1-0:(F)',
            '*S-1-5-32-545:(RX)',
        ):
            with self.subTest(bad_ace=bad_ace):
                bad_stdout = (
                    f'{token_path} DESKTOP\\alice:(F)\n'
                    f'{" " * len(str(token_path))} {bad_ace}\n'
                    'Successfully processed 1 files; Failed processing 0 files\n'
                )
                with patch.object(local_bridge.subprocess, 'run', side_effect=fake_run(bad_stdout)):
                    with self.assertRaisesRegex(OSError, 'Broad principal ACE'):
                        local_bridge._restrict_windows_icacls(token_path)

    def test_naive_local_imported_at_converts_to_utc(self):
        import local_bridge

        local_dt = datetime.now().astimezone().replace(microsecond=0) - timedelta(hours=2)
        naive_local = local_dt.strftime('%Y-%m-%d %H:%M:%S')
        expected_utc = local_dt.astimezone(timezone.utc)
        self.assertEqual(local_bridge._parse_timestamp(naive_local), expected_utc)
        self.assertEqual(
            local_bridge._parse_timestamp('2026-12-26T12:00:00+02:00'),
            datetime(2026, 12, 26, 10, 0, 0, tzinfo=timezone.utc),
        )
        self.assertEqual(
            local_bridge._parse_timestamp('2026-12-26T12:00:00Z'),
            datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc),
        )

        # End-to-end fallback when jira_refreshed is absent.
        with server.connection() as c:
            c.execute("DELETE FROM metadata WHERE key='jira_refreshed:Framework|2603'")
            c.execute("UPDATE metadata SET value=? WHERE key='jira_refreshed:ApiGateway|2603'", (_iso_hours_ago(3),))
            row = c.execute("SELECT value FROM metadata WHERE key='resource_snapshot:2603:Framework'").fetchone()
            snap = json.loads(row['value'])
            snap['importedAt'] = naive_local
            c.execute(
                "UPDATE metadata SET value=? WHERE key='resource_snapshot:2603:Framework'",
                (json.dumps(snap),),
            )
        with RunningServer() as running:
            code, capacity, _ = _raw_call(running, 'GET', '/api/local-bridge/capacity?basket=2603',
                                          self._auth_headers())
        self.assertEqual(code, 200, capacity)
        self.assertEqual(capacity['fetched_at_utc'], expected_utc.isoformat(timespec='seconds'))
        self.assertEqual(capacity['teams']['Framework']['fetched_at_utc'], expected_utc.isoformat(timespec='seconds'))
        self.assertIs(capacity['fresh'], True)


if __name__ == '__main__':
    unittest.main()
