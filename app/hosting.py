"""Shared-server mode: one PI Planner for many people, reached at one company address.

Desktop use is unchanged: without --public-url the server listens on 127.0.0.1 only and accepts
only http://127.0.0.1 and http://localhost. With --public-url the server
- accepts requests only for that address (Host header) and writes only from that origin,
- marks sign-in cookies Secure when the address is https,
- turns off desktop Outlook search, which would otherwise read the server's own mailbox,
- serves a fixed number of requests at a time, drops idle connections, and backs up the database,
- always applies access rules (access_store.load_state),
- can write its request log to one file a day (--log-dir), naming the browser's address that a reverse
  proxy on the same computer passes in X-Forwarded-For.
"""
import ssl
import sys
import threading
from datetime import date, timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import BoundedSemaphore
from urllib.parse import urlsplit

ACTIVE = False
PUBLIC_ORIGIN = ''
PUBLIC_HOST = ''
SECURE = False
OUTLOOK_OFF = ('Outlook search is turned off on the shared server: it would read the server\'s mailbox, '
               'not yours. Attach approval emails to the story instead.')
# Browsers keep using HTTPS for this address for 180 days once they have seen it over HTTPS.
HSTS = 'max-age=15552000'
LOOPBACK = ('127.0.0.1', '::1', '::ffff:127.0.0.1')
LOG_KEEP_DAYS = 30
LOG = {'dir': None, 'day': '', 'file': None}
LOG_LOCK = threading.Lock()


def configure(public_url):
    """Turn on shared-server mode for the given public address, such as https://planner.example.local."""
    global ACTIVE, PUBLIC_ORIGIN, PUBLIC_HOST, SECURE
    parts = urlsplit(public_url.strip())
    if parts.scheme not in ('http', 'https') or not parts.hostname or parts.path not in ('', '/') or parts.query:
        raise ValueError('--public-url must be an address like https://planner.example.local or https://planner.example.local:8443')
    ACTIVE = True
    SECURE = parts.scheme == 'https'
    PUBLIC_HOST = parts.netloc.lower()
    PUBLIC_ORIGIN = f'{parts.scheme}://{PUBLIC_HOST}'


def reset():
    """Back to desktop mode (tests)."""
    global ACTIVE, PUBLIC_ORIGIN, PUBLIC_HOST, SECURE
    ACTIVE, PUBLIC_ORIGIN, PUBLIC_HOST, SECURE = False, '', '', False
    configure_logs(None)


def configure_logs(folder):
    """Write the request log to requests-YYYYMMDD.log files in this folder (None: standard error, as before)."""
    with LOG_LOCK:
        if LOG['file']: LOG['file'].close()
        LOG.update(dir=Path(folder) if folder else None, day='', file=None)
        if LOG['dir']: LOG['dir'].mkdir(parents=True, exist_ok=True)


def prune_logs(folder, today):
    oldest = (today - timedelta(days=LOG_KEEP_DAYS)).strftime('%Y%m%d')
    for path in folder.glob('requests-*.log'):
        if path.stem[len('requests-'):] < oldest:
            try: path.unlink()
            except OSError: pass


def write_log(line):
    """One request line into today's file. Falls back to standard error with no folder, or when writing fails."""
    with LOG_LOCK:
        if LOG['dir'] is not None:
            try:
                today = date.today()
                day = today.strftime('%Y%m%d')
                if day != LOG['day'] or LOG['file'] is None:
                    if LOG['file']: LOG['file'].close()
                    LOG.update(file=open(LOG['dir'] / f'requests-{day}.log', 'a', encoding='utf-8'), day=day)
                    prune_logs(LOG['dir'], today)
                LOG['file'].write(line + '\n')
                LOG['file'].flush()
                return
            except OSError:
                LOG.update(file=None, day='')
    sys.stderr.write(line + '\n')


def client_address(handler):
    """The browser's address. Behind a reverse proxy on this computer, the last X-Forwarded-For entry is
    the address the proxy saw; from anywhere else the header could be made up, so it is ignored."""
    peer = handler.client_address[0]
    headers = getattr(handler, 'headers', None)
    if ACTIVE and peer in LOOPBACK and headers is not None:
        forwarded = (headers.get('X-Forwarded-For') or '').split(',')[-1].strip()
        forwarded = ''.join(ch for ch in forwarded if ch.isprintable() and not ch.isspace())[:64]
        if forwarded: return forwarded
    return peer


def allowed_host(host, port):
    if ACTIVE: return host.lower() == PUBLIC_HOST
    return host in (f'127.0.0.1:{port}', f'localhost:{port}')


def expected_origin(host):
    return PUBLIC_ORIGIN if ACTIVE else 'http://' + host


def address(port):
    return PUBLIC_ORIGIN if ACTIVE else f'http://127.0.0.1:{port}'


def cookie(value):
    """Sign-in cookies only travel over HTTPS when the public address is https."""
    return value + '; Secure' if SECURE and 'Secure' not in value else value


class PlannerServer(ThreadingHTTPServer):
    """At most `workers` requests run at once: server.Handler takes a slot per request, so kept-alive
    connections waiting for their next request hold none. At most `connections` connections are open at
    once; more wait in the operating system's queue."""
    daemon_threads = True
    request_queue_size = 128

    def __init__(self, address, handler, workers=32, tls=None, connections=None):
        self.slots = BoundedSemaphore(max(1, workers))
        self.connections = BoundedSemaphore(max(1, connections or max(256, workers * 8)))
        super().__init__(address, handler)
        if tls:
            context = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(*tls)
            # The handshake runs in the request's own thread, so one slow client cannot hold up the others.
            self.socket = context.wrap_socket(self.socket, server_side=True, do_handshake_on_connect=False)

    def process_request(self, request, client_address):
        self.connections.acquire()
        try: super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try: super().process_request_thread(request, client_address)
        finally: self.connections.release()
