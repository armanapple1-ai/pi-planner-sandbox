"""Remember an explicitly opted-in, verified Jira login on this Windows PC."""

import hashlib
import re
import sys

import hosting
from jira_client import JiraError
from windows_credentials import Vault
import windows_hello


def supported(handler):
    headers = handler.headers
    return (sys.platform == 'win32' and not hosting.ACTIVE
            and handler.server.server_address[0] == handler.client_address[0] == '127.0.0.1'
            and not any(headers.get(name) for name in ('Forwarded', 'X-Forwarded-For', 'X-Forwarded-Host', 'X-Forwarded-Proto'))
            and headers.get('Sec-Fetch-Site') == 'same-origin'
            and headers.get('Origin') == hosting.expected_origin(headers.get('Host', '')))


def target(key):
    if not isinstance(key, str) or not re.fullmatch(r'[0-9a-f]{64}', key):
        raise JiraError('This browser has no saved Jira account.', code='REMEMBERED_LOGIN_MISSING', status=409)
    # The filename identifies the browser without exposing its account key.
    return hashlib.sha256(key.encode('ascii')).hexdigest() + '.dpapi'


def unavailable():
    return JiraError('Saved Jira sign-in is unavailable. Enter your Jira password to sign in.',
                     code='REMEMBERED_LOGIN_UNAVAILABLE', status=409)


def settings(handler, body):
    if not supported(handler):
        return {'available': False}
    if not isinstance(body, dict) or body.get('action') not in ('status', 'forget'):
        raise ValueError('Choose a remembered sign-in action.')
    key = body.get('localAccountKey')
    if body['action'] == 'status' and not key:
        return {'available': True}
    name = target(key)
    try:
        vault = Vault()
        if body['action'] == 'forget':
            vault.delete(name)
            return {'available': True}
        entry = vault.read(name)
    except (OSError, ValueError):
        if body['action'] == 'status':
            return {'available': True}
        raise unavailable() from None
    if not entry:
        return {'available': True}
    hello = windows_hello.availability()
    return {'available': True, 'username': entry[0], 'hello': hello == 0,
            'canUseSaved': hello == 0 or (hello in (1, 2, 3) and not entry[2])}


def update(handler, body):
    """Called only after Jira and the application ACL accepted the typed credentials."""
    if not supported(handler) or not body.get('localAccountKey'):
        return None
    if body.get('rememberMe') is not True and body.get('rememberMe') is not False:
        return None
    try:
        name = target(body['localAccountKey'])
        vault = Vault()
        if body['rememberMe']:
            # Keep Hello required through transient device errors or a later loss of enrollment.
            try:
                old = vault.read(name)
            except (OSError, ValueError):
                old = None  # The user just verified fresh credentials and opted in again.
            hello = windows_hello.availability()
            required = hello not in (1, 2, 3) or bool(old and old[2])
            vault.write(name, body['username'].strip(), body['password'], required)
        else:
            vault.delete(name)
    except (JiraError, OSError, ValueError):
        return ('Signed in, but Windows could not save the Jira account.' if body['rememberMe'] else
                'Signed in, but Windows could not remove the saved Jira account.')
    return None


def unlock(handler, body):
    if not supported(handler):
        raise unavailable()
    name = target(body.get('localAccountKey'))
    try:
        vault = Vault()
        entry = vault.read(name)
    except (OSError, ValueError):
        raise unavailable() from None
    if not entry or body.get('username') != entry[0]:
        raise JiraError('The saved Jira account changed. Enter your Jira password or reload the page.',
                        code='REMEMBERED_LOGIN_MISSING', status=409)
    hello = windows_hello.availability()
    if hello == 0:
        if not windows_hello.verify():
            raise JiraError('Windows Hello could not verify you. Try again or enter your Jira password.',
                            code='WINDOWS_HELLO_NOT_VERIFIED', status=401)
        try:
            if vault.read(name) != entry:
                raise unavailable()
        except (OSError, ValueError):
            raise unavailable() from None
    elif hello not in (1, 2, 3) or entry[2]:
        raise unavailable()
    return {'username': entry[0], 'password': entry[1]}
