"""Unit and integration tests for the isolated Hermes chat worker and process pool."""
from __future__ import annotations

import ast
import http.server
import json
import os
from pathlib import Path
import socketserver
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest.mock import patch

APP_DIR = Path(__file__).resolve().parents[1] / 'app'
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

import hermes_chat  # noqa: E402


FAKE_WORKER_SOURCE = textwrap.dedent("""\
    import json
    import os
    from pathlib import Path
    import sys
    import threading
    import time

    _OUT = sys.stdout
    sys.stdout = sys.stderr
    _LOCK = threading.Lock()
    _STATE = {'active_id': None, 'cancelled': set(), 'event': None, 'run_thread': None}

    def emit(obj):
        with _LOCK:
            _OUT.write(json.dumps(obj, ensure_ascii=False) + '\\n')
            _OUT.flush()

    def scan_secret_in_dir(root, secret):
        if not secret or not root or not Path(root).exists():
            return False
        for path in Path(root).rglob('*'):
            if path.is_file():
                try:
                    if secret in path.read_text(encoding='utf-8', errors='ignore'):
                        return True
                except OSError:
                    pass
        return False

    def handle_run(req_id, params):
        mode = os.environ.get('FAKE_WORKER_MODE', 'normal')
        iso_root = os.environ.get('PI_PLANNER_HERMES_ISOLATED_ROOT', '')
        hermes_home = os.environ.get('HERMES_HOME', '')
        api_key = str(params.get('api_key') or '')
        cancel_ev = threading.Event()
        with _LOCK:
            _STATE['active_id'] = req_id
            _STATE['event'] = cancel_ev
        try:
            if mode == 'bad_run_tools':
                emit({
                    'id': req_id,
                    'ok': False,
                    'error_code': 'HERMES_ISOLATION_FAILED',
                    'error': 'Unexpected attached tools before run: [terminal]',
                    'tools_attached': ['terminal'],
                })
                return

            if mode == 'secret_check':
                leaked_env = [
                    k for k in (
                        'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LITELLM_API_KEY',
                        'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
                        'XAI_API_KEY', 'GROQ_API_KEY', 'HERMES_CUSTOM_LEAK',
                    )
                    if k in os.environ
                ]
                secret_in_env = bool(api_key and any(api_key in v for v in os.environ.values()))
                secret_in_files = scan_secret_in_dir(iso_root, api_key)
                if leaked_env or secret_in_env or secret_in_files:
                    emit({
                        'id': req_id,
                        'ok': False,
                        'error_code': 'AI_ERROR',
                        'error': f'LEAK leaked_env={leaked_env} in_env={secret_in_env} in_files={secret_in_files}',
                    })
                    return
                sys.stderr.write(f'stderr boom key={api_key}\\n')
                sys.stderr.flush()
                emit({
                    'id': req_id,
                    'ok': False,
                    'error_code': 'AI_ERROR',
                    'error': f'Upstream rejected key={api_key} at iso={iso_root}',
                })
                return

            if mode == 'reused_secret_leak':
                if api_key == 'sk-run1-secret-aaa111':
                    sys.stderr.write(f'run1 stderr leak={api_key}\\n')
                    sys.stderr.flush()
                    with _LOCK:
                        _OUT.write(f'malformed stdout leak={api_key}\\n')
                        _OUT.flush()
                    time.sleep(0.05)
                    emit({
                        'id': req_id, 'ok': True, 'reply': 'run1 ok', 'model': 'fake-m',
                        'evidence': [], 'retrieval': None, 'evidenceCoverage': 'not_available',
                        'hermes_version': 'fake-1.0', 'tools_attached': [], 'duration_ms': 5,
                    })
                    return
                sys.stderr.write('run2 clean crash\\n')
                sys.stderr.flush()
                time.sleep(0.05)
                os._exit(2)

            if mode == 'block_cancel':
                emit({'id': req_id, 'event': 'status', 'phase': 'thinking', 'activity': 'Waiting...'})
                if cancel_ev.wait(timeout=15.0):
                    emit({
                        'id': req_id,
                        'ok': False,
                        'error_code': 'AI_CANCELLED',
                        'error': 'Cancelled cooperatively.',
                    })
                    return
                emit({'id': req_id, 'ok': True, 'reply': 'too late', 'model': 'fake-m',
                      'evidence': [], 'retrieval': None, 'evidenceCoverage': 'not_available',
                      'hermes_version': 'fake-1.0', 'tools_attached': [], 'duration_ms': 10})
                return

            if mode == 'hang_cancel':
                emit({'id': req_id, 'event': 'status', 'phase': 'thinking', 'activity': 'Hung...'})
                time.sleep(30.0)
                return

            if mode == 'hold_slot':
                emit({'id': req_id, 'event': 'status', 'phase': 'thinking', 'activity': 'Holding slot...'})
                if cancel_ev.wait(timeout=15.0):
                    emit({'id': req_id, 'ok': False, 'error_code': 'AI_CANCELLED', 'error': 'Cancelled.'})
                    return
                emit({'id': req_id, 'ok': True, 'reply': 'done', 'model': 'fake-m',
                      'evidence': [], 'retrieval': None, 'evidenceCoverage': 'not_available',
                      'hermes_version': 'fake-1.0', 'tools_attached': [], 'duration_ms': 5})
                return

            emit({'id': req_id, 'event': 'status', 'phase': 'tool_call',
                  'tool': 'get_planning_metrics', 'activity': 'Checking planning metrics…'})
            time.sleep(0.08)
            emit({'id': req_id, 'event': 'delta', 'text': 'Overload '})
            time.sleep(0.08)
            emit({'id': req_id, 'event': 'delta', 'text': 'found [EV-CAPACITY-0001].'})
            time.sleep(0.05)
            emit({
                'id': req_id,
                'ok': True,
                'reply': 'Overload found [EV-CAPACITY-0001].',
                'model': str(params.get('model') or 'fake-model'),
                'evidence': [{'id': 'EV-CAPACITY-0001', 'citation': '[EV-CAPACITY-0001]', 'fact': 'S1 overloaded', 'keys': ['DEMO-1'], 'omittedKeys': 0}],
                'retrieval': {'mode': 'tools', 'limited': False},
                'evidenceCoverage': 'cited',
                'hermes_version': 'fake-0.23.6',
                'tools_attached': ['get_planning_metrics', 'search_planning_stories'],
                'hermes_home': hermes_home,
                'duration_ms': 210,
            })
        finally:
            with _LOCK:
                if _STATE['active_id'] == req_id:
                    _STATE['active_id'] = None
                    _STATE['event'] = None

    def main():
        mode = os.environ.get('FAKE_WORKER_MODE', 'normal')
        iso_root = os.environ.get('PI_PLANNER_HERMES_ISOLATED_ROOT', '')
        hermes_home = os.environ.get('HERMES_HOME', '')
        for raw in sys.stdin:
            line = raw.strip()
            if not line:
                continue
            msg = json.loads(line)
            req_id = str(msg.get('id') or '')
            method = str(msg.get('method') or '')
            params = msg.get('params') or {}
            if method == 'probe':
                cfg = Path(hermes_home) / 'config.yaml'
                if not cfg.is_file() or 'tool_search' not in cfg.read_text(encoding='utf-8'):
                    emit({'id': req_id, 'ok': False, 'error_code': 'HERMES_ISOLATION_FAILED',
                          'error': 'Missing tool_search off config.yaml'})
                    continue
                if mode == 'escaped_home':
                    emit({'id': req_id, 'ok': True, 'hermes_version': 'fake-0.23.6',
                          'hermes_home': str(Path(iso_root).parent / 'escaped'),
                          'attached_tools': []})
                    continue
                if mode == 'unexpected_tools':
                    emit({'id': req_id, 'ok': True, 'hermes_version': 'fake-0.23.6',
                          'hermes_home': hermes_home,
                          'attached_tools': ['terminal']})
                    continue
                emit({'id': req_id, 'ok': True, 'hermes_version': 'fake-0.23.6',
                      'hermes_home': hermes_home,
                      'attached_tools': []})
            elif method == 'run':
                t = threading.Thread(target=handle_run, args=(req_id, params), daemon=True)
                _STATE['run_thread'] = t
                t.start()
            elif method == 'cancel':
                target = str(params.get('target_id') or '')
                marker = os.environ.get('FAKE_WORKER_CANCEL_LOG', '')
                if marker:
                    with open(marker, 'a', encoding='utf-8') as f:
                        f.write(target + '\\n')
                if mode == 'hang_cancel':
                    continue
                with _LOCK:
                    ev = _STATE['event'] if _STATE['active_id'] == target else None
                if ev is not None:
                    ev.set()
                emit({'id': req_id, 'ok': True, 'interrupted': ev is not None})
            elif method == 'shutdown':
                with _LOCK:
                    ev = _STATE['event']
                if ev is not None:
                    ev.set()
                emit({'id': req_id, 'ok': True})
                return 0
            else:
                emit({'id': req_id, 'ok': False, 'error_code': 'INVALID_RPC', 'error': f'Unknown {method}'})
        return 0

    if __name__ == '__main__':
        raise SystemExit(main())
""")


def _sample_payload(**overrides):
    base = {
        'base_url': 'http://127.0.0.1:4000/v1',
        'api_key': 'sk-test-default-key-123456',
        'key_header': 'Authorization',
        'model': 'fake-model',
        'system_prompt': 'You are a helpful planner assistant.',
        'messages': [{'role': 'user', 'content': 'Check capacity.'}],
        'max_tokens': 512,
        'temperature': 0.2,
        'timeout_seconds': 20.0,
        'thinking_mode': 'server',
        'planning_tools': True,
        'snapshot': None,
        'context_used': False,
        'allow_repair': True,
    }
    base.update(overrides)
    return base


def _sample_snapshot():
    return {
        'stageOrder': ['S1', 'S2'],
        'capacities': [
            {
                'stage': 'S1',
                'technology': 'Backend',
                'plannedHours': 40,
                'capacityHours': 30,
                'missingEstimates': 0,
            }
        ],
        'stories': [
            {
                'key': 'DEMO-101',
                'summary': 'Overloaded backend story',
                'stage': 'S1',
                'hours': 40,
                'status': 'To Do',
                'assignee': 'Sara',
                'change': 'CHG-1',
                'service': 'API',
                'technology': 'Backend',
                'predecessors': '',
                'successors': '',
                'cancelled': False,
            }
        ],
    }


def _dir_snapshot(path: Path):
    if not path.exists():
        return None
    out = {}
    for item in sorted(path.rglob('*')):
        try:
            st = item.stat()
            out[str(item.relative_to(path))] = (st.st_size, st.st_mtime_ns)
        except OSError:
            pass
    return out


class _MockOpenAIServer:
    """Local OpenAI-compatible HTTP server supporting SSE streaming and JSON responses."""

    def __init__(self, handler_fn):
        self.requests = []
        self.lock = threading.Lock()
        self.handler_fn = handler_fn
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, format, *args):
                return

            def do_POST(self):
                length = int(self.headers.get('Content-Length') or 0)
                raw = self.rfile.read(length) if length else b'{}'
                if self.path != '/v1/chat/completions':
                    self.send_response(404)
                    self.send_header('Content-Length', '0')
                    self.send_header('Connection', 'close')
                    self.end_headers()
                    return
                body = json.loads(raw.decode('utf-8'))
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                with parent.lock:
                    idx = len(parent.requests)
                    parent.requests.append({'path': self.path, 'headers': hdrs, 'body': body})
                parent.handler_fn(self, idx, hdrs, body)

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        self.server = Server(('127.0.0.1', 0), Handler)
        self.port = self.server.server_address[1]
        self.base_url = f'http://127.0.0.1:{self.port}/v1'
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2.0)

    @staticmethod
    def send_sse_events(handler, events):
        handler.send_response(200)
        handler.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        handler.send_header('Cache-Control', 'no-cache')
        handler.send_header('Connection', 'close')
        handler.end_headers()
        for ev in events:
            data = f'data: {json.dumps(ev, ensure_ascii=False)}\n\n'.encode('utf-8')
            handler.wfile.write(data)
            handler.wfile.flush()
        handler.wfile.write(b'data: [DONE]\n\n')
        handler.wfile.flush()

    @staticmethod
    def send_json(handler, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        handler.send_response(200)
        handler.send_header('Content-Type', 'application/json; charset=utf-8')
        handler.send_header('Content-Length', str(len(raw)))
        handler.send_header('Connection', 'close')
        handler.end_headers()
        handler.wfile.write(raw)
        handler.wfile.flush()


class HermesChatTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.fake_repo = self.root / 'fake_repo'
        self.fake_repo.mkdir()
        (self.fake_repo / 'run_agent.py').write_text('# stub\n', encoding='utf-8')
        self.fake_worker = self.root / 'fake_worker.py'
        self.fake_worker.write_text(FAKE_WORKER_SOURCE, encoding='utf-8')
        self.addCleanup(self._reset_manager)

    def _reset_manager(self):
        hermes_chat.MANAGER.shutdown()
        hermes_chat.MANAGER.reset_for_tests()

    def _use_fake_worker(self, **kwargs):
        hermes_chat.MANAGER.reset_for_tests(
            repo_path=self.fake_repo,
            python_path=Path(sys.executable),
            worker_script=self.fake_worker,
            **kwargs,
        )

    def test_worker_probe_and_isolation_enforcement(self):
        # 1. Escaped HERMES_HOME rejected on probe.
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'escaped_home'}):
            with self.assertRaises(hermes_chat.HermesChatError) as ctx:
                hermes_chat.MANAGER.run_sync(owner='alice', mode='live', payload=_sample_payload())
            self.assertEqual(ctx.exception.code, 'HERMES_ISOLATION_FAILED')
            self.assertEqual(ctx.exception.status, 503)
            self.assertEqual(hermes_chat.MANAGER.health()['state'], 'isolation_failed')
            self.assertFalse(hermes_chat.MANAGER.health()['isolationVerified'])

        # 2. Unexpected attached tools rejected on probe.
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'unexpected_tools'}):
            with self.assertRaises(hermes_chat.HermesChatError) as ctx:
                hermes_chat.MANAGER.run_sync(owner='alice', mode='live', payload=_sample_payload())
            self.assertEqual(ctx.exception.code, 'HERMES_ISOLATION_FAILED')
            self.assertEqual(ctx.exception.status, 503)
            self.assertEqual(hermes_chat.MANAGER.health()['state'], 'isolation_failed')

        # 3. Unexpected attached tools reported during run also fail isolation and recycle worker.
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'bad_run_tools'}):
            with self.assertRaises(hermes_chat.HermesChatError) as ctx:
                hermes_chat.MANAGER.run_sync(owner='alice', mode='live', payload=_sample_payload())
            self.assertEqual(ctx.exception.code, 'HERMES_ISOLATION_FAILED')
            self.assertEqual(hermes_chat.MANAGER.health()['state'], 'isolation_failed')

    def test_worker_unavailable_when_paths_missing(self):
        missing_repo = self.root / 'no-such-repo'
        missing_py = self.root / 'no-such-python.exe'
        self.assertEqual(
            hermes_chat.discover_hermes_paths(repo_override=missing_repo, python_override=missing_py),
            (None, None),
        )
        with patch.dict(
            os.environ,
            {'PI_PLANNER_HERMES_REPO': str(missing_repo), 'PI_PLANNER_HERMES_PYTHON': str(missing_py)},
        ):
            self.assertEqual(hermes_chat.discover_hermes_paths(), (None, None))
            hermes_chat.MANAGER.reset_for_tests()
            self.assertEqual(hermes_chat.MANAGER.health()['state'], 'unavailable')
            with self.assertRaises(hermes_chat.HermesChatError) as ctx:
                hermes_chat.MANAGER.run_sync(owner='alice', mode='live', payload=_sample_payload())
            self.assertEqual(ctx.exception.code, 'HERMES_UNAVAILABLE')
            self.assertEqual(ctx.exception.status, 503)
            with self.assertRaises(hermes_chat.HermesChatError) as ctx2:
                hermes_chat.MANAGER.submit_job(owner='alice', mode='live', payload=_sample_payload())
            self.assertEqual(ctx2.exception.code, 'HERMES_UNAVAILABLE')
            self.assertEqual(ctx2.exception.status, 503)

    def test_async_job_lifecycle_progress_and_completion(self):
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'normal'}):
            started = hermes_chat.MANAGER.submit_job(
                owner='alice', mode='live', payload=_sample_payload(context_used=True)
            )
            self.assertEqual(started['status'], 'running')
            self.assertEqual(started['engine'], 'hermes')
            self.assertTrue(started['jobId'])
            self.assertTrue(started['createdAt'])
            job_id = started['jobId']

            saw_activity = False
            saw_partial = False
            deadline = time.monotonic() + 10.0
            final = None
            while time.monotonic() < deadline:
                snap = hermes_chat.MANAGER.get_job(job_id, owner='alice', mode='live')
                self.assertIsNotNone(snap)
                if snap['status'] in ('queued', 'running'):
                    if snap.get('activity') and 'planning metrics' in snap['activity'].lower():
                        saw_activity = True
                    if snap.get('partialReply'):
                        saw_partial = True
                    self.assertIn('elapsedMs', snap)
                    self.assertIn('toolCalls', snap)
                    time.sleep(0.02)
                    continue
                final = snap
                break

            self.assertIsNotNone(final)
            self.assertEqual(final['status'], 'completed')
            self.assertTrue(saw_activity)
            self.assertTrue(saw_partial)
            self.assertEqual(final['reply'], 'Overload found [EV-CAPACITY-0001].')
            self.assertEqual(final['model'], 'fake-model')
            self.assertTrue(final['contextUsed'])
            self.assertEqual(final['engine'], 'hermes')
            self.assertEqual(final['hermesVersion'], 'fake-0.23.6')
            self.assertEqual(final['evidenceCoverage'], 'cited')
            self.assertEqual(final['retrieval'], {'mode': 'tools', 'limited': False})
            self.assertEqual(final['toolsAttached'], ['get_planning_metrics', 'search_planning_stories'])
            self.assertEqual(final['evidence'][0]['id'], 'EV-CAPACITY-0001')
            self.assertIsInstance(final['durationMs'], int)

    def test_job_cancel_interrupts_worker_and_recycles_on_hang(self):
        # Part A: cooperative cancel sends cancel RPC and transitions to cancelled.
        cancel_log = self.root / 'cancels.txt'
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'block_cancel', 'FAKE_WORKER_CANCEL_LOG': str(cancel_log)}):
            started = hermes_chat.MANAGER.submit_job(owner='alice', mode='live', payload=_sample_payload())
            job_id = started['jobId']
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                st = hermes_chat.MANAGER.get_job(job_id, owner='alice', mode='live')
                if st and st.get('phase') == 'thinking':
                    break
                time.sleep(0.02)
            cancelled = hermes_chat.MANAGER.cancel_job(job_id, owner='alice', mode='live')
            self.assertIsNotNone(cancelled)
            self.assertEqual(cancelled['status'], 'cancelled')
            self.assertEqual(cancelled['code'], 'AI_CANCELLED')
            self.assertTrue(cancel_log.read_text(encoding='utf-8').strip())

        # Part B: hung worker ignoring cancel is forcefully terminated within ~2s and temp dir removed.
        self._use_fake_worker(cancel_grace_seconds=0.6)
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'hang_cancel'}):
            started = hermes_chat.MANAGER.submit_job(owner='alice', mode='live', payload=_sample_payload())
            job_id = started['jobId']
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                st = hermes_chat.MANAGER.get_job(job_id, owner='alice', mode='live')
                if st and st.get('phase') == 'thinking':
                    break
                time.sleep(0.02)
            t0 = time.monotonic()
            cancelled = hermes_chat.MANAGER.cancel_job(job_id, owner='alice', mode='live')
            elapsed = time.monotonic() - t0
            self.assertIsNotNone(cancelled)
            self.assertEqual(cancelled['status'], 'cancelled')
            self.assertEqual(cancelled['code'], 'AI_CANCELLED')
            self.assertLess(elapsed, 2.5)
            # Forced hang-cancel must not poison pool health to 'unavailable'.
            self.assertEqual(hermes_chat.MANAGER.health()['state'], 'ready')
            # Ensure temp dirs created by worker pool are gone after shutdown.
            tracked_roots = list(hermes_chat.MANAGER._pool._known_roots_for_tests())
            hermes_chat.MANAGER.shutdown()
            self.assertEqual(hermes_chat.MANAGER.health()['state'], 'stopped')
            for d in tracked_roots:
                self.assertFalse(Path(d).exists(), f'Temp dir leaked: {d}')

        # Part C: shutdown() while a job is active keeps pool state 'stopped' (not 'unavailable').
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'block_cancel'}):
            started = hermes_chat.MANAGER.submit_job(owner='alice', mode='live', payload=_sample_payload())
            job_id = started['jobId']
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                st = hermes_chat.MANAGER.get_job(job_id, owner='alice', mode='live')
                if st and st.get('phase') == 'thinking':
                    break
                time.sleep(0.02)
            hermes_chat.MANAGER.shutdown()
            self.assertEqual(hermes_chat.MANAGER.health()['state'], 'stopped')

        # Closed stdin raises HermesChatError(HERMES_UNAVAILABLE) rather than ValueError.
        class _ClosedPipe:
            def write(self, _data):
                raise ValueError('I/O operation on closed file.')
            def flush(self):
                raise ValueError('I/O operation on closed file.')
            def close(self):
                raise ValueError('already closed')

        class _FakeProc:
            stdin = _ClosedPipe()
            stdout = None
            stderr = None
            def poll(self):
                return 0
            def wait(self, timeout=None):
                return 0

        inst = hermes_chat._WorkerInstance(self.fake_worker, self.fake_repo, Path(sys.executable))
        try:
            inst._proc = _FakeProc()
            with self.assertRaises(hermes_chat.HermesChatError) as ctx_closed:
                inst._write_frame({'id': 'x', 'method': 'cancel', 'params': {'target_id': 'y'}})
            self.assertEqual(ctx_closed.exception.code, 'HERMES_UNAVAILABLE')
            inst.destroy(graceful=True)
        finally:
            inst.destroy(graceful=False)

    def test_job_ownership_and_mode_isolation(self):
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'hold_slot'}):
            jobs = []
            for i in range(hermes_chat.MAX_AT_ONCE):
                owner = 'alice' if i == 0 else f'user{i}'
                mode = 'live' if i < 3 else 'sandbox'
                jobs.append((owner, mode, hermes_chat.MANAGER.submit_job(
                    owner=owner, mode=mode, payload=_sample_payload()
                )['jobId']))

            alice_job = jobs[0][2]
            self.assertIsNone(hermes_chat.MANAGER.get_job(alice_job, owner='bob', mode='live'))
            self.assertIsNone(hermes_chat.MANAGER.cancel_job(alice_job, owner='bob', mode='live'))
            self.assertIsNone(hermes_chat.MANAGER.get_job(alice_job, owner='alice', mode='sandbox'))
            self.assertIsNone(hermes_chat.MANAGER.cancel_job(alice_job, owner='alice', mode='sandbox'))
            self.assertIsNone(hermes_chat.MANAGER.get_job(alice_job, owner='sandbox', mode='sandbox'))
            self.assertIsNone(hermes_chat.MANAGER.get_job(alice_job, owner='', mode='live'))

            # 5th concurrent job hits MAX_AT_ONCE limit.
            with self.assertRaises(hermes_chat.HermesChatError) as ctx:
                hermes_chat.MANAGER.submit_job(owner='eve', mode='live', payload=_sample_payload())
            self.assertEqual(ctx.exception.code, 'AI_BUSY')
            self.assertEqual(ctx.exception.status, 429)
            self.assertEqual(ctx.exception.retry_after, 5)

            for owner, mode, jid in jobs:
                res = hermes_chat.MANAGER.cancel_job(jid, owner=owner, mode=mode)
                self.assertEqual(res['status'], 'cancelled')

        # Slots released after cancellation.
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'normal'}):
            res = hermes_chat.MANAGER.run_sync(owner='alice', mode='live', payload=_sample_payload())
            self.assertEqual(res['reply'], 'Overload found [EV-CAPACITY-0001].')

    def test_secret_redaction_and_shutdown_cleanup(self):
        # Verify neither module imports ai_assistant at top level.
        for mod_name in ('hermes_chat.py', 'hermes_chat_worker.py'):
            src = (APP_DIR / mod_name).read_text(encoding='utf-8')
            tree = ast.parse(src, filename=mod_name)
            for node in tree.body:
                if isinstance(node, ast.Import):
                    self.assertFalse(any(a.name == 'ai_assistant' for a in node.names), mod_name)
                elif isinstance(node, ast.ImportFrom):
                    self.assertNotEqual(node.module, 'ai_assistant', mod_name)

        secret = 'sk-test-ultra-secret-987654321'
        self._use_fake_worker()
        scrubbed_env = {
            'FAKE_WORKER_MODE': 'secret_check',
            'OPENAI_API_KEY': 'should-be-scrubbed',
            'ANTHROPIC_API_KEY': 'should-be-scrubbed',
            'LITELLM_API_KEY': 'should-be-scrubbed',
            'OPENROUTER_API_KEY': 'should-be-scrubbed',
            'GEMINI_API_KEY': 'should-be-scrubbed',
            'GOOGLE_API_KEY': 'should-be-scrubbed',
            'XAI_API_KEY': 'should-be-scrubbed',
            'GROQ_API_KEY': 'should-be-scrubbed',
            'HERMES_CUSTOM_LEAK': 'should-be-scrubbed',
        }
        with patch.dict(os.environ, scrubbed_env):
            with self.assertRaises(hermes_chat.HermesChatError) as ctx:
                hermes_chat.MANAGER.run_sync(owner='alice', mode='live', payload=_sample_payload(api_key=secret))
            err_msg = str(ctx.exception)
            self.assertNotIn(secret, err_msg)
            self.assertNotIn('LEAK', err_msg)
            self.assertNotIn(secret, hermes_chat.MANAGER.health()['error'])

            tracked_roots = list(hermes_chat.MANAGER._pool._known_roots_for_tests())
            self.assertTrue(tracked_roots)
            hermes_chat.MANAGER.shutdown()
            for d in tracked_roots:
                self.assertFalse(Path(d).exists(), f'Isolated temp dir survived shutdown: {d}')
            self.assertEqual(hermes_chat.MANAGER.health()['state'], 'stopped')

        # Cross-request redaction on reused warm worker: Run 1's key written to stderr and
        # malformed stdout must never appear in Run 2's crash error.
        run1_secret = 'sk-run1-secret-aaa111'
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'reused_secret_leak'}):
            r1 = hermes_chat.MANAGER.run_sync(owner='alice', mode='live', payload=_sample_payload(api_key=run1_secret))
            self.assertEqual(r1['reply'], 'run1 ok')
            with self.assertRaises(hermes_chat.HermesChatError) as ctx2:
                hermes_chat.MANAGER.run_sync(
                    owner='bob', mode='live', payload=_sample_payload(api_key='sk-run2-other-bbb222')
                )
            self.assertEqual(ctx2.exception.code, 'HERMES_UNAVAILABLE')
            self.assertNotIn(run1_secret, str(ctx2.exception))
            self.assertNotIn(run1_secret, hermes_chat.MANAGER.health()['error'])

        # Post-run sessions/ purge executes even when _run_turn raises inside worker.
        import hermes_chat_worker
        iso_dir = self.root / 'iso_purge_test'
        hh = iso_dir / 'hermes_home'
        sess = hh / 'sessions'
        sess.mkdir(parents=True)
        (sess / 'dump.json').write_text('{"secret": true}', encoding='utf-8')
        emitted = []
        with patch.dict(os.environ, {
            'PI_PLANNER_HERMES_ISOLATED_ROOT': str(iso_dir),
            'HERMES_HOME': str(hh),
        }), patch.object(hermes_chat_worker, '_run_turn', side_effect=RuntimeError('boom')), \
                patch.object(hermes_chat_worker, '_emit', side_effect=emitted.append):
            hermes_chat_worker._handle_run('req_purge', {
                'base_url': 'http://127.0.0.1:9/v1',
                'api_key': 'sk-purge-key-123',
                'model': 'm',
                'messages': [{'role': 'user', 'content': 'hi'}],
                'snapshot': None,
                'planning_tools': False,
            }, 'test')
        self.assertFalse(sess.exists(), 'sessions/ was not purged after _run_turn exception')
        self.assertTrue(emitted and emitted[-1].get('ok') is False)

    def test_real_hermes_planning_tools_and_zero_tool_isolation(self):
        repo_path, py_path = hermes_chat.discover_hermes_paths()
        if repo_path is None or py_path is None:
            self.skipTest('Local Hermes Agent runtime is not installed.')

        hermes_chat.MANAGER.reset_for_tests()
        personal_hermes = Path.home() / '.hermes'
        local_sessions = Path(os.environ.get('LOCALAPPDATA') or (Path.home() / 'AppData' / 'Local')) / 'hermes' / 'sessions'
        before_personal = _dir_snapshot(personal_hermes)
        before_sessions = _dir_snapshot(local_sessions)

        cancel_started = threading.Event()
        cancel_release = threading.Event()
        mode_box = {'mode': 'tools'}

        def handle_openai(handler, idx, hdrs, body):
            stream = bool(body.get('stream'))
            cur_mode = mode_box['mode']

            if cur_mode == 'cancel':
                cancel_started.set()
                if stream:
                    handler.send_response(200)
                    handler.send_header('Content-Type', 'text/event-stream; charset=utf-8')
                    handler.send_header('Cache-Control', 'no-cache')
                    handler.send_header('Connection', 'close')
                    handler.end_headers()
                    for _ in range(80):
                        if cancel_release.is_set():
                            break
                        try:
                            chunk = {
                                'id': 'chatcmpl-cancel',
                                'object': 'chat.completion.chunk',
                                'model': body.get('model') or 'mock-model',
                                'choices': [{'index': 0, 'delta': {'content': '.'}, 'finish_reason': None}],
                            }
                            handler.wfile.write(f'data: {json.dumps(chunk)}\n\n'.encode('utf-8'))
                            handler.wfile.flush()
                        except OSError:
                            return
                        time.sleep(0.1)
                    try:
                        handler.wfile.write(b'data: [DONE]\n\n')
                        handler.wfile.flush()
                    except OSError:
                        pass
                else:
                    cancel_release.wait(timeout=8.0)
                return

            if cur_mode == 'tools':
                tools = body.get('tools') or []
                tool_names = sorted(t.get('function', {}).get('name', '') for t in tools if isinstance(t, dict))
                if idx == 0:
                    self.assertEqual(tool_names, ['get_planning_metrics', 'search_planning_stories'])
                    if stream:
                        _MockOpenAIServer.send_sse_events(handler, [
                            {
                                'id': 'chatcmpl-1',
                                'object': 'chat.completion.chunk',
                                'model': body.get('model') or 'mock-model',
                                'choices': [{
                                    'index': 0,
                                    'delta': {
                                        'role': 'assistant',
                                        'tool_calls': [
                                            {
                                                'index': 0,
                                                'id': 'call_metrics_1',
                                                'type': 'function',
                                                'function': {'name': 'get_planning_metrics', 'arguments': '{"kind": "capacity"}'},
                                            },
                                            {
                                                'index': 1,
                                                'id': 'call_search_1',
                                                'type': 'function',
                                                'function': {'name': 'search_planning_stories', 'arguments': '{"search": "DEMO-101"}'},
                                            },
                                        ],
                                    },
                                    'finish_reason': None,
                                }],
                            },
                            {
                                'id': 'chatcmpl-1',
                                'object': 'chat.completion.chunk',
                                'model': body.get('model') or 'mock-model',
                                'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls'}],
                            },
                        ])
                    else:
                        _MockOpenAIServer.send_json(handler, {
                            'id': 'chatcmpl-1',
                            'object': 'chat.completion',
                            'model': body.get('model') or 'mock-model',
                            'choices': [{
                                'index': 0,
                                'message': {
                                    'role': 'assistant',
                                    'content': None,
                                    'tool_calls': [
                                        {
                                            'id': 'call_metrics_1',
                                            'type': 'function',
                                            'function': {'name': 'get_planning_metrics', 'arguments': '{"kind": "capacity"}'},
                                        },
                                        {
                                            'id': 'call_search_1',
                                            'type': 'function',
                                            'function': {'name': 'search_planning_stories', 'arguments': '{"search": "DEMO-101"}'},
                                        },
                                    ],
                                },
                                'finish_reason': 'tool_calls',
                            }],
                        })
                    return

                answer = 'S1 Backend is overloaded by 10 hours [EV-CAPACITY-0001].'
                if stream:
                    _MockOpenAIServer.send_sse_events(handler, [
                        {
                            'id': 'chatcmpl-2',
                            'object': 'chat.completion.chunk',
                            'model': body.get('model') or 'mock-model',
                            'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': answer}, 'finish_reason': None}],
                        },
                        {
                            'id': 'chatcmpl-2',
                            'object': 'chat.completion.chunk',
                            'model': body.get('model') or 'mock-model',
                            'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}],
                        },
                    ])
                else:
                    _MockOpenAIServer.send_json(handler, {
                        'id': 'chatcmpl-2',
                        'object': 'chat.completion',
                        'model': body.get('model') or 'mock-model',
                        'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': answer}, 'finish_reason': 'stop'}],
                    })
                return

            # Zero-tool + custom key_header check
            answer = 'No tools attached.'
            if stream:
                _MockOpenAIServer.send_sse_events(handler, [
                    {
                        'id': 'chatcmpl-z',
                        'object': 'chat.completion.chunk',
                        'model': body.get('model') or 'mock-model',
                        'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': answer}, 'finish_reason': None}],
                    },
                    {
                        'id': 'chatcmpl-z',
                        'object': 'chat.completion.chunk',
                        'model': body.get('model') or 'mock-model',
                        'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}],
                    },
                ])
            else:
                _MockOpenAIServer.send_json(handler, {
                    'id': 'chatcmpl-z',
                    'object': 'chat.completion',
                    'model': body.get('model') or 'mock-model',
                    'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': answer}, 'finish_reason': 'stop'}],
                })

        with _MockOpenAIServer(handle_openai) as srv:
            # 1. Real Hermes planning tools + evidence citation
            res = hermes_chat.MANAGER.run_sync(
                owner='alice',
                mode='live',
                payload=_sample_payload(
                    base_url=srv.base_url,
                    api_key='sk-mock-tools-key-111',
                    model='mock-model',
                    messages=[{'role': 'user', 'content': 'Is S1 Backend overloaded?'}],
                    snapshot=_sample_snapshot(),
                    planning_tools=True,
                    context_used=True,
                    timeout_seconds=45.0,
                ),
                timeout=60.0,
            )
            self.assertEqual(res['engine'], 'hermes')
            self.assertEqual(sorted(res['toolsAttached']), ['get_planning_metrics', 'search_planning_stories'])
            self.assertEqual(res['retrieval'], {'mode': 'tools', 'limited': False})
            self.assertEqual(res['evidenceCoverage'], 'cited')
            self.assertEqual([e['id'] for e in res['evidence']], ['EV-CAPACITY-0001'])
            self.assertIn('EV-CAPACITY-0001', res['reply'])
            self.assertGreaterEqual(len(srv.requests), 2)
            tool_msgs = [m for m in srv.requests[1]['body'].get('messages', []) if m.get('role') == 'tool']
            self.assertGreaterEqual(len(tool_msgs), 2)
            joined_tools = ' '.join(str(m.get('content')) for m in tool_msgs)
            self.assertIn('EV-CAPACITY-0001', joined_tools)
            self.assertIn('DEMO-101', joined_tools)

            # 2. Zero tools + custom key_header: api-key (no Authorization header at all)
            mode_box['mode'] = 'zero'
            req_start = len(srv.requests)
            custom_secret = 'sk-custom-hdr-secret-555'
            res_zero = hermes_chat.MANAGER.run_sync(
                owner='alice',
                mode='live',
                payload=_sample_payload(
                    base_url=srv.base_url,
                    api_key=custom_secret,
                    key_header='api-key',
                    model='mock-model',
                    messages=[{'role': 'user', 'content': 'Say hello.'}],
                    snapshot=None,
                    planning_tools=False,
                    context_used=False,
                    timeout_seconds=45.0,
                ),
                timeout=60.0,
            )
            self.assertEqual(res_zero['toolsAttached'], [])
            self.assertEqual(res_zero['evidenceCoverage'], 'not_available')
            self.assertIsNone(res_zero['retrieval'])
            zero_req = srv.requests[req_start]
            self.assertFalse(zero_req['body'].get('tools'))
            self.assertEqual(zero_req['headers'].get('api-key'), custom_secret)
            self.assertNotIn('authorization', zero_req['headers'])

            # 2b. Keyless request also sends no Authorization header
            req_start_keyless = len(srv.requests)
            res_keyless = hermes_chat.MANAGER.run_sync(
                owner='alice',
                mode='live',
                payload=_sample_payload(
                    base_url=srv.base_url,
                    api_key='',
                    key_header='Authorization',
                    model='mock-model',
                    messages=[{'role': 'user', 'content': 'Say hello without key.'}],
                    snapshot=None,
                    planning_tools=False,
                    context_used=False,
                    timeout_seconds=45.0,
                ),
                timeout=60.0,
            )
            self.assertEqual(res_keyless['toolsAttached'], [])
            self.assertNotIn('authorization', srv.requests[req_start_keyless]['headers'])

            # 3. Mid-run cancel interrupts real Hermes cleanly
            mode_box['mode'] = 'cancel'
            started = hermes_chat.MANAGER.submit_job(
                owner='alice',
                mode='live',
                payload=_sample_payload(
                    base_url=srv.base_url,
                    api_key='sk-mock-cancel-key-222',
                    model='mock-model',
                    messages=[{'role': 'user', 'content': 'Take forever.'}],
                    snapshot=None,
                    planning_tools=False,
                    timeout_seconds=45.0,
                ),
            )
            self.assertTrue(cancel_started.wait(timeout=20.0), 'Mock server never received cancel test request')
            t0 = time.monotonic()
            try:
                cancelled = hermes_chat.MANAGER.cancel_job(started['jobId'], owner='alice', mode='live')
            finally:
                cancel_release.set()
            self.assertIsNotNone(cancelled)
            self.assertEqual(cancelled['status'], 'cancelled')
            self.assertLess(time.monotonic() - t0, 5.0)

        tracked_roots = list(hermes_chat.MANAGER._pool._known_roots_for_tests())
        hermes_chat.MANAGER.shutdown()
        for d in tracked_roots:
            self.assertFalse(Path(d).exists(), f'Real Hermes temp dir leaked: {d}')
        self.assertEqual(_dir_snapshot(personal_hermes), before_personal)
        self.assertEqual(_dir_snapshot(local_sessions), before_sessions)


class HermesRouteIntegrationTests(unittest.TestCase):
    def setUp(self):
        import contextlib
        import sqlite3

        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.db_path = self.root / 'test.sqlite3'
        conn = sqlite3.connect(self.db_path)
        conn.execute('CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)')
        conn.close()

        self.fake_repo = self.root / 'fake_repo'
        self.fake_repo.mkdir()
        (self.fake_repo / 'run_agent.py').write_text('# stub\n', encoding='utf-8')
        self.fake_worker = self.root / 'fake_worker.py'
        self.fake_worker.write_text(FAKE_WORKER_SOURCE, encoding='utf-8')

        self.providers_file = self.root / 'ai-providers.local.json'
        self.providers_file.write_text(json.dumps({
            'active': 'live_prov',
            'sandbox': 'sb_prov',
            'providers': {
                'live_prov': {
                    'label': 'Live Test',
                    'baseUrl': 'http://127.0.0.1:4000/v1',
                    'model': 'live-model',
                    'models': ['live-model', 'live-model-2'],
                    'apiKey': 'sk-live-secret-999999',
                },
                'sb_prov': {
                    'label': 'Sandbox Test',
                    'baseUrl': 'http://127.0.0.1:4000/v1',
                    'model': 'sb-model',
                    'apiKey': 'sk-sandbox-secret-888888',
                },
            },
        }), encoding='utf-8')

        self.env_patch = patch.dict(os.environ, {'PI_PLANNER_AI_PROVIDERS_FILE': str(self.providers_file)})
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        self.addCleanup(self._reset_manager)

        @contextlib.contextmanager
        def _connection():
            c = sqlite3.connect(self.db_path)
            c.row_factory = sqlite3.Row
            try:
                with c:
                    yield c
            finally:
                c.close()

        self.connection = _connection

    def _reset_manager(self):
        hermes_chat.MANAGER.shutdown()
        hermes_chat.MANAGER.reset_for_tests()

    def _use_fake_worker(self, **kwargs):
        hermes_chat.MANAGER.reset_for_tests(
            repo_path=self.fake_repo,
            python_path=Path(sys.executable),
            worker_script=self.fake_worker,
            **kwargs,
        )

    def _write_providers(self, data):
        self.providers_file.write_text(json.dumps(data), encoding='utf-8')

    def test_access_control_ai_job_routes(self):
        import access_control
        import edition
        import server

        valid_id = '0123456789abcdef' * 2
        self.assertEqual(access_control.route_requirement('POST', '/api/ai/chat/jobs'), ('view', None))
        self.assertEqual(access_control.route_requirement('GET', f'/api/ai/chat/jobs/{valid_id}'), ('view', None))
        self.assertEqual(access_control.route_requirement('POST', f'/api/ai/chat/jobs/{valid_id}/cancel'), ('view', None))

        bad_ids = ('short', 'G' * 32, '0' * 31, '0' * 33, valid_id + '/extra', '../' + valid_id)
        for bad in bad_ids:
            self.assertIsNone(access_control.route_requirement('GET', f'/api/ai/chat/jobs/{bad}'))
            self.assertIsNone(access_control.route_requirement('POST', f'/api/ai/chat/jobs/{bad}/cancel'))
            self.assertFalse(access_control.is_public_route('GET', f'/api/sandbox/ai/chat/jobs/{bad}'))
            self.assertFalse(access_control.is_public_route('POST', f'/api/sandbox/ai/chat/jobs/{bad}/cancel'))

        self.assertTrue(access_control.is_public_route('POST', '/api/sandbox/ai/chat/jobs'))
        self.assertTrue(access_control.is_public_route('GET', f'/api/sandbox/ai/chat/jobs/{valid_id}'))
        self.assertTrue(access_control.is_public_route('POST', f'/api/sandbox/ai/chat/jobs/{valid_id}/cancel'))
        self.assertFalse(access_control.is_public_route('POST', '/api/ai/chat/jobs'))
        self.assertFalse(access_control.is_public_route('GET', f'/api/ai/chat/jobs/{valid_id}'))
        self.assertFalse(access_control.is_public_route('POST', f'/api/ai/chat/jobs/{valid_id}/cancel'))

        # Public sandbox job routes pass authorize() without a session.
        for method, path in (
            ('POST', '/api/sandbox/ai/chat/jobs'),
            ('GET', f'/api/sandbox/ai/chat/jobs/{valid_id}'),
            ('POST', f'/api/sandbox/ai/chat/jobs/{valid_id}/cancel'),
        ):
            handler = type('H', (), {'path': path, 'headers': {}})()
            self.assertIsNone(access_control.authorize(handler, method, self.connection))

        # Malformed sandbox job ID fails closed in authorize() without a session.
        from jira_client import JiraAuthError
        bad_handler = type('H', (), {
            'path': '/api/sandbox/ai/chat/jobs/not-a-hex-id',
            'headers': {},
            'server': type('S', (), {'server_port': 12345})(),
        })()
        with self.assertRaises(JiraAuthError):
            access_control.authorize(bad_handler, 'GET', self.connection)

        # Malformed live job ID returns 404 API_NOT_FOUND with a valid session.
        from jira_client import JiraError
        fake_session = {'info': {'username': 'alex.morgan', 'displayName': 'Alex'}}
        bad_live = type('H', (), {'path': '/api/ai/chat/jobs/not-a-hex-id', 'headers': {}})()
        with patch('jira_routes.current_session', return_value=fake_session), \
                patch('jira_routes.revalidate', return_value=None):
            with self.assertRaises(JiraError) as ctx:
                access_control.authorize(bad_live, 'GET', self.connection)
            self.assertEqual((ctx.exception.status, ctx.exception.code), (404, 'API_NOT_FOUND'))

        # Server prefix dispatch and temporary-edition boundary.
        self.assertIs(server.find_route(server.GET_ROUTES, server.GET_PREFIXES, f'/api/ai/chat/jobs/{valid_id}'), server.Handler.get_ai)
        self.assertIs(server.find_route(server.GET_ROUTES, server.GET_PREFIXES, f'/api/sandbox/ai/chat/jobs/{valid_id}'), server.Handler.get_sandbox_ai_status)
        self.assertIs(server.find_route(server.POST_ROUTES, server.POST_PREFIXES, '/api/sandbox/ai/chat/jobs'), server.Handler.post_sandbox_ai)
        self.assertIs(server.find_route(server.POST_ROUTES, server.POST_PREFIXES, f'/api/sandbox/ai/chat/jobs/{valid_id}/cancel'), server.Handler.post_sandbox_ai)
        self.assertFalse(edition.allowed('POST', '/api/ai/chat/jobs', True))
        self.assertFalse(edition.allowed('GET', f'/api/ai/chat/jobs/{valid_id}', True))
        self.assertFalse(edition.allowed('POST', '/api/sandbox/ai/chat/jobs', True))

        # Handler.get_ai forwards verified username and catches JiraError; Handler.get_sandbox_ai_status catches JiraError.
        replies = []
        fake_h = type('H', (), {
            'path': f'/api/ai/chat/jobs/{valid_id}',
            'reply': lambda self, s, d: replies.append((s, d)),
        })()
        with patch('ai_assistant.handle_get', return_value=(200, {'ok': True})) as get_mock:
            server.Handler.get_ai(fake_h, {'username': 'alice'})
            self.assertEqual(get_mock.call_args.kwargs['actor'], 'alice')
            self.assertEqual(replies[-1], (200, {'ok': True}))
        with patch('ai_assistant.handle_get', side_effect=JiraError('boom', code='AI_JOB_NOT_FOUND', status=404)):
            server.Handler.get_ai(fake_h, {'username': 'alice'})
            self.assertEqual(replies[-1][0], 404)
            self.assertEqual(replies[-1][1]['code'], 'AI_JOB_NOT_FOUND')
        sb_h = type('H', (), {
            'path': f'/api/sandbox/ai/chat/jobs/{valid_id}',
            'reply': lambda self, s, d: replies.append((s, d)),
        })()
        with patch('ai_assistant.handle_sandbox', side_effect=JiraError('off', code='AI_NOT_CONFIGURED', status=503)):
            server.Handler.get_sandbox_ai_status(sb_h, None)
            self.assertEqual(replies[-1][0], 503)
            self.assertEqual(replies[-1][1]['code'], 'AI_NOT_CONFIGURED')

    def test_status_and_admin_view_report_hermes_health(self):
        import ai_assistant

        for state, expected_ready in (
            ('ready', True),
            ('stopped', True),
            ('starting', True),
            ('unavailable', False),
            ('isolation_failed', False),
        ):
            mock_health = {
                'engine': 'hermes',
                'state': state,
                'version': 'v0.23.6' if state == 'ready' else 'unknown',
                'isolationVerified': state == 'ready',
                'error': 'broken' if not expected_ready else '',
            }
            with patch.object(hermes_chat.MANAGER, 'health', return_value=mock_health):
                s_code, s_body = ai_assistant.handle_get('/api/ai/status', self.connection, self.db_path, actor='alice')
                self.assertEqual(s_code, 200)
                self.assertTrue(s_body['enabled'])
                self.assertEqual(s_body['ready'], expected_ready, state)
                self.assertEqual(s_body['engine'], 'hermes')
                self.assertEqual(s_body['hermes'], {
                    'state': mock_health['state'],
                    'version': mock_health['version'],
                    'isolationVerified': mock_health['isolationVerified'],
                    'error': mock_health['error'],
                })

                sb_code, sb_body = ai_assistant.handle_sandbox('GET', '/api/sandbox/ai/status', None, self.connection, self.db_path)
                self.assertEqual(sb_code, 200)
                self.assertEqual(sb_body['ready'], expected_ready, state)
                self.assertEqual(sb_body['engine'], 'hermes')
                self.assertEqual(sb_body['hermes'], s_body['hermes'])

                c_code, c_body = ai_assistant.handle_get('/api/ai/config', self.connection, self.db_path, actor='admin')
                self.assertEqual(c_code, 200)
                self.assertEqual(c_body['ready'], expected_ready, state)
                self.assertEqual(c_body['engine'], 'hermes')
                self.assertEqual(c_body['hermes'], mock_health)

        # Sandbox without configured provider returns disabled status on /status and 503 on job lookup.
        self._write_providers({'providers': {}})
        sb_code, sb_body = ai_assistant.handle_sandbox('GET', '/api/sandbox/ai/status', None, self.connection, self.db_path)
        self.assertEqual(sb_code, 200)
        self.assertFalse(sb_body['enabled'])
        self.assertFalse(sb_body['ready'])
        self.assertEqual(sb_body['engine'], 'hermes')
        self.assertIn('state', sb_body['hermes'])
        with self.assertRaises(ai_assistant.AIError) as ctx:
            ai_assistant.handle_sandbox('GET', f'/api/sandbox/ai/chat/jobs/{"a" * 32}', None, self.connection, self.db_path)
        self.assertEqual((ctx.exception.status, ctx.exception.code), (503, 'AI_NOT_CONFIGURED'))

    def test_live_and_sandbox_job_http_flow_and_cross_user_isolation(self):
        import ai_assistant

        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'normal'}):
            # Capture submitted payload to confirm overview/brief guidance is not duplicated in system_prompt.
            real_submit = hermes_chat.MANAGER.submit_job
            captured = []

            def spy_submit(*, owner, mode, payload):
                captured.append({'owner': owner, 'mode': mode, 'payload': payload})
                return real_submit(owner=owner, mode=mode, payload=payload)

            with patch.object(hermes_chat.MANAGER, 'submit_job', side_effect=spy_submit):
                req_body = {
                    'messages': [{'role': 'user', 'content': 'Check capacity'}],
                    'context': {'issueKey': 'DEMO-101', 'text': 'Story summary', 'snapshot': _sample_snapshot()},
                }
                status_code, started = ai_assistant.handle_post('/api/ai/chat/jobs', req_body, self.connection, self.db_path, 'alice')
                self.assertEqual(status_code, 202)
                self.assertEqual(started['status'], 'running')
                self.assertEqual(started['engine'], 'hermes')
                live_id = started['jobId']
                self.assertRegex(live_id, r'^[0-9a-f]{32}$')
                self.assertNotIn('Calculated evidence preview:', captured[0]['payload']['system_prompt'])
                self.assertNotIn('Visible story overview', captured[0]['payload']['system_prompt'])

                # Cross-user and cross-mode isolation while running.
                for code, body in (
                    ai_assistant.handle_get(f'/api/ai/chat/jobs/{live_id}', self.connection, self.db_path, actor='bob'),
                    ai_assistant.handle_post(f'/api/ai/chat/jobs/{live_id}/cancel', {}, self.connection, self.db_path, 'bob'),
                    ai_assistant.handle_sandbox('GET', f'/api/sandbox/ai/chat/jobs/{live_id}', None, self.connection, self.db_path),
                    ai_assistant.handle_sandbox('POST', f'/api/sandbox/ai/chat/jobs/{live_id}/cancel', {}, self.connection, self.db_path),
                ):
                    self.assertEqual((code, body.get('code')), (404, 'AI_JOB_NOT_FOUND'))

                # Poll alice's live job to completion.
                deadline = time.monotonic() + 10.0
                final = None
                while time.monotonic() < deadline:
                    code, snap = ai_assistant.handle_get(f'/api/ai/chat/jobs/{live_id}', self.connection, self.db_path, actor='alice')
                    self.assertEqual(code, 200)
                    if snap['status'] == 'completed':
                        final = snap
                        break
                    time.sleep(0.02)
                self.assertIsNotNone(final)
                self.assertEqual(final['reply'], 'Overload found [EV-CAPACITY-0001].')
                self.assertEqual(final['engine'], 'hermes')

                # Sandbox job isolated from live user.
                sb_code, sb_started = ai_assistant.handle_sandbox(
                    'POST', '/api/sandbox/ai/chat/jobs',
                    {'messages': [{'role': 'user', 'content': 'Sandbox question'}]},
                    self.connection, self.db_path,
                )
                self.assertEqual(sb_code, 202)
                sb_id = sb_started['jobId']
                for code, body in (
                    ai_assistant.handle_get(f'/api/ai/chat/jobs/{sb_id}', self.connection, self.db_path, actor='alice'),
                    ai_assistant.handle_post(f'/api/ai/chat/jobs/{sb_id}/cancel', {}, self.connection, self.db_path, 'alice'),
                ):
                    self.assertEqual((code, body.get('code')), (404, 'AI_JOB_NOT_FOUND'))

                deadline = time.monotonic() + 10.0
                sb_final = None
                while time.monotonic() < deadline:
                    code, snap = ai_assistant.handle_sandbox('GET', f'/api/sandbox/ai/chat/jobs/{sb_id}', None, self.connection, self.db_path)
                    self.assertEqual(code, 200)
                    if snap['status'] == 'completed':
                        sb_final = snap
                        break
                    time.sleep(0.02)
                self.assertIsNotNone(sb_final)
                self.assertEqual(sb_final['engine'], 'hermes')

            # Malformed job IDs return 404 AI_JOB_NOT_FOUND directly.
            for code, body in (
                ai_assistant.handle_get('/api/ai/chat/jobs/not-hex', self.connection, self.db_path, actor='alice'),
                ai_assistant.handle_post('/api/ai/chat/jobs/not-hex/cancel', {}, self.connection, self.db_path, 'alice'),
                ai_assistant.handle_sandbox('GET', '/api/sandbox/ai/chat/jobs/not-hex', None, self.connection, self.db_path),
                ai_assistant.handle_sandbox('POST', '/api/sandbox/ai/chat/jobs/not-hex/cancel', {}, self.connection, self.db_path),
            ):
                self.assertEqual((code, body.get('code')), (404, 'AI_JOB_NOT_FOUND'))

            # Bad snapshot rejected synchronously BEFORE MANAGER.submit_job is invoked.
            with patch.object(hermes_chat.MANAGER, 'submit_job') as submit_mock:
                with self.assertRaises(ValueError):
                    ai_assistant.handle_post(
                        '/api/ai/chat/jobs',
                        {'messages': [{'role': 'user', 'content': 'Hi'}], 'context': {'text': 'ctx', 'snapshot': {'stories': 'bad'}}},
                        self.connection, self.db_path, 'alice',
                    )
                submit_mock.assert_not_called()

        # Cooperative cancel works through live route (reset pool so worker inherits block_cancel env).
        self._use_fake_worker()
        with patch.dict(os.environ, {'FAKE_WORKER_MODE': 'block_cancel'}):
            code, started = ai_assistant.handle_post(
                '/api/ai/chat/jobs', {'messages': [{'role': 'user', 'content': 'Wait'}]},
                self.connection, self.db_path, 'alice',
            )
            self.assertEqual(code, 202)
            jid = started['jobId']
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                _, st = ai_assistant.handle_get(f'/api/ai/chat/jobs/{jid}', self.connection, self.db_path, actor='alice')
                if st.get('phase') == 'thinking':
                    break
                time.sleep(0.02)
            c_code, c_body = ai_assistant.handle_post(f'/api/ai/chat/jobs/{jid}/cancel', {}, self.connection, self.db_path, 'alice')
            self.assertEqual(c_code, 200)
            self.assertEqual(c_body['status'], 'cancelled')

    def test_sync_chat_test_and_community_use_hermes_without_fallback(self):
        import ai_assistant

        self._use_fake_worker()
        fake_result = {
            'reply': 'Answer cites [EXP-0142].',
            'model': 'live-model',
            'durationMs': 42,
            'contextUsed': False,
            'evidence': [],
            'retrieval': None,
            'evidenceCoverage': 'not_available',
            'engine': 'hermes',
            'hermesVersion': 'fake-0.23.6',
            'toolsAttached': [],
        }
        with patch.object(hermes_chat.MANAGER, 'run_sync', return_value=fake_result) as run_mock, \
                patch('urllib.request.build_opener', side_effect=AssertionError('Direct urllib fallback forbidden')), \
                patch('perf.record') as perf_mock:
            # 1. Live sync chat
            code, body = ai_assistant.handle_post(
                '/api/ai/chat', {'messages': [{'role': 'user', 'content': 'Hello'}]},
                self.connection, self.db_path, 'alice',
            )
            self.assertEqual(code, 200)
            self.assertEqual(body['engine'], 'hermes')
            self.assertEqual(body['hermesVersion'], 'fake-0.23.6')
            self.assertEqual(body['toolsAttached'], [])
            self.assertEqual(run_mock.call_args.kwargs['owner'], 'alice')
            self.assertEqual(run_mock.call_args.kwargs['mode'], 'live')
            self.assertEqual(perf_mock.call_args.args[0], 'ai.chat')
            self.assertNotIn('Hello', repr(perf_mock.call_args))
            self.assertNotIn('sk-live-secret-999999', repr(perf_mock.call_args))

            # 2. Sandbox sync chat
            sb_code, sb_body = ai_assistant.handle_sandbox(
                'POST', '/api/sandbox/ai/chat', {'messages': [{'role': 'user', 'content': 'Sandbox hi'}]},
                self.connection, self.db_path,
            )
            self.assertEqual(sb_code, 200)
            self.assertEqual(sb_body['engine'], 'hermes')
            self.assertEqual(run_mock.call_args.kwargs['owner'], 'sandbox')
            self.assertEqual(run_mock.call_args.kwargs['mode'], 'sandbox')

            # 3. Admin test uses zero-tool Hermes with allow_repair=False
            t_code, t_body = ai_assistant.handle_post(
                '/api/ai/test', {'baseUrl': 'http://127.0.0.1:4000/v1', 'model': 'live-model'},
                self.connection, self.db_path, 'admin',
            )
            self.assertEqual(t_code, 200)
            self.assertTrue(t_body['ok'])
            self.assertFalse(run_mock.call_args.kwargs['payload']['planning_tools'])
            self.assertFalse(run_mock.call_args.kwargs['payload']['allow_repair'])

            # 4. community_chat uses zero-tool Hermes and records ai.community perf event
            with self.connection() as c:
                cfg = ai_assistant.load_config(c, self.db_path)
            cfg['communityContext'] = True
            cm = ai_assistant.community_chat(
                cfg, self.db_path, 'What happened?',
                [{'number': 'EXP-0142', 'title': 'Note', 'text': 'Details'}],
            )
            self.assertEqual(cm['sources'], ['EXP-0142'])
            self.assertFalse(run_mock.call_args.kwargs['payload']['planning_tools'])
            self.assertEqual(perf_mock.call_args.args[0], 'ai.community')
            self.assertNotIn('What happened?', repr(perf_mock.call_args))

        # When Hermes is unavailable, every Ask AI path raises HERMES_UNAVAILABLE (503) without urllib.
        missing_repo = self.root / 'missing-repo'
        missing_py = self.root / 'missing-python.exe'
        with patch.dict(os.environ, {
            'PI_PLANNER_HERMES_REPO': str(missing_repo),
            'PI_PLANNER_HERMES_PYTHON': str(missing_py),
        }), patch('urllib.request.build_opener', side_effect=AssertionError('Direct urllib fallback forbidden')):
            hermes_chat.MANAGER.reset_for_tests()
            with self.assertRaises(ai_assistant.AIError) as ctx1:
                ai_assistant.handle_post('/api/ai/chat', {'messages': [{'role': 'user', 'content': 'Hi'}]}, self.connection, self.db_path, 'alice')
            self.assertEqual((ctx1.exception.code, ctx1.exception.status), ('HERMES_UNAVAILABLE', 503))

            with self.assertRaises(ai_assistant.AIError) as ctx2:
                ai_assistant.handle_post('/api/ai/chat/jobs', {'messages': [{'role': 'user', 'content': 'Hi'}]}, self.connection, self.db_path, 'alice')
            self.assertEqual((ctx2.exception.code, ctx2.exception.status), ('HERMES_UNAVAILABLE', 503))

            with self.assertRaises(ai_assistant.AIError) as ctx3:
                ai_assistant.handle_post('/api/ai/test', {'baseUrl': 'http://127.0.0.1:4000/v1', 'model': 'live-model'}, self.connection, self.db_path, 'admin')
            self.assertEqual((ctx3.exception.code, ctx3.exception.status), ('HERMES_UNAVAILABLE', 503))

            with self.connection() as c:
                cfg = ai_assistant.load_config(c, self.db_path)
            cfg['communityContext'] = True
            with self.assertRaises(ai_assistant.AIError) as ctx4:
                ai_assistant.community_chat(cfg, self.db_path, 'Q', [])
            self.assertEqual((ctx4.exception.code, ctx4.exception.status), ('HERMES_UNAVAILABLE', 503))

    def test_startup_warmup_skips_malformed_ai_config(self):
        import contextlib
        import io
        import server

        self._write_providers({
            'active': 'bad',
            'providers': {
                'bad': {
                    'baseUrl': 'ftp://not-http.example/v1',
                    'model': 'bad-model',
                },
            },
        })
        buf = io.StringIO()
        with patch.object(hermes_chat, 'warmup_async') as warm_mock, contextlib.redirect_stdout(buf):
            warmed = server._maybe_warmup_hermes(conn_factory=self.connection, db_path=self.db_path)
        self.assertFalse(warmed)
        warm_mock.assert_not_called()
        self.assertIn('ValueError', buf.getvalue())
        self.assertNotIn('ftp://not-http.example', buf.getvalue())


if __name__ == '__main__':
    unittest.main()
