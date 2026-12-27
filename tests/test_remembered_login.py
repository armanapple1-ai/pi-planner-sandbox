import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import remembered_login as login
import jira_routes
from jira_client import JiraError
from windows_credentials import Vault


class RememberedLoginTests(unittest.TestCase):
    def setUp(self):
        self.key = 'a' * 64
        self.handler = SimpleNamespace(client_address=('127.0.0.1', 12345),
                                       server=SimpleNamespace(server_address=('127.0.0.1', 30)),
                                       headers={'Host': '127.0.0.1:30', 'Origin': 'http://127.0.0.1:30',
                                                'Sec-Fetch-Site': 'same-origin'})
        self.body = {'username': 'fixture.user', 'password': 'fixture-secret',
                     'localAccountKey': self.key, 'rememberMe': True}
        self.enterContext(patch.object(login, 'sys', SimpleNamespace(platform='win32')))
        self.enterContext(patch.object(login.hosting, 'ACTIVE', False))
        self.vault = self.enterContext(patch.object(login, 'Vault')).return_value
        self.vault.read.return_value = None
        self.hello = self.enterContext(patch.object(login, 'windows_hello'))
        self.hello.availability.return_value = 0

    def test_only_direct_windows_loopback_browser_has_access(self):
        self.assertTrue(login.supported(self.handler))
        with patch.object(login.hosting, 'ACTIVE', True):
            self.assertFalse(login.supported(self.handler))
        with patch.object(self.handler.server, 'server_address', ('0.0.0.0', 30)):
            self.assertFalse(login.supported(self.handler))
        for header, value in [('Origin', 'https://other.example'), ('Sec-Fetch-Site', 'same-site'),
                              ('X-Forwarded-For', '192.0.2.1')]:
            with self.subTest(header=header), patch.dict(self.handler.headers, {header: value}):
                self.assertEqual(login.settings(self.handler, {'action': 'status'}), {'available': False})
                self.assertIsNone(login.update(self.handler, self.body))
                with self.assertRaises(JiraError):
                    login.unlock(self.handler, self.body)
        self.vault.read.assert_not_called()
        self.vault.write.assert_not_called()

    def test_save_status_and_forget(self):
        self.assertIsNone(login.update(self.handler, self.body))
        self.vault.write.assert_called_once_with(login.target(self.key), 'fixture.user', 'fixture-secret', True)
        self.vault.read.return_value = ('fixture.user', 'fixture-secret', True)
        status = login.settings(self.handler, {'action': 'status', 'localAccountKey': self.key})
        self.assertEqual(status, {'available': True, 'username': 'fixture.user', 'hello': True, 'canUseSaved': True})
        login.settings(self.handler, {'action': 'forget', 'localAccountKey': self.key})
        self.vault.delete.assert_called_once_with(login.target(self.key))

    def test_password_is_saved_only_after_normal_jira_sign_in_succeeds(self):
        self.handler.path = '/api/jira/connect'
        with patch.object(jira_routes, 'disconnect'), patch.object(jira_routes, 'token_from'), \
                patch.object(jira_routes, 'connect') as connect:
            connect.side_effect = JiraError('Bad credentials')
            with self.assertRaises(JiraError):
                jira_routes._handle(self.handler, self.body, None, None)
            self.vault.write.assert_not_called()
            connect.side_effect = None
            connect.return_value = {'connected': True}
            self.assertEqual(jira_routes._handle(self.handler, self.body, None, None), {'connected': True})
            self.vault.write.assert_called_once()

    def test_hello_must_verify_and_still_match_saved_entry(self):
        entry = ('fixture.user', 'fixture-secret', True)
        self.vault.read.return_value = entry
        self.hello.verify.return_value = False
        with self.assertRaisesRegex(JiraError, 'could not verify'):
            login.unlock(self.handler, self.body)
        self.hello.verify.return_value = True
        self.assertEqual(login.unlock(self.handler, self.body),
                         {'username': 'fixture.user', 'password': 'fixture-secret'})
        self.vault.read.side_effect = [entry, None]
        with self.assertRaisesRegex(JiraError, 'unavailable'):
            login.unlock(self.handler, self.body)

    def test_hello_enrollment_does_not_downgrade(self):
        self.hello.availability.return_value = 2
        self.vault.read.return_value = ('fixture.user', 'fixture-secret', False)
        self.assertEqual(login.unlock(self.handler, self.body)['username'], 'fixture.user')
        self.hello.verify.assert_not_called()
        self.vault.read.return_value = ('fixture.user', 'fixture-secret', True)
        with self.assertRaisesRegex(JiraError, 'unavailable'):
            login.unlock(self.handler, self.body)

    @unittest.skipUnless(os.name == 'nt', 'Windows DPAPI is required')
    def test_encrypted_windows_storage_survives_new_instance(self):
        with tempfile.TemporaryDirectory() as folder:
            name = login.target(self.key)
            Vault(folder).write(name, 'fixture.user', 'fixture-secret', True)
            sealed = (Path(folder) / name).read_bytes()
            self.assertNotIn(b'fixture.user', sealed)
            self.assertNotIn(b'fixture-secret', sealed)
            self.assertEqual(Vault(folder).read(name), ('fixture.user', 'fixture-secret', True))
            Vault(folder).delete(name)
            self.assertIsNone(Vault(folder).read(name))
