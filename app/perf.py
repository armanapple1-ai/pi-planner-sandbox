"""In-process performance KPIs for PI Planner (Performance tab). No issue text, credentials or JQL.

Load is one local process with a handful of users, so everything lives in memory: each KPI keeps its
last PER_NAME samples, and samples that broke a budget or failed are kept in a separate SLOW list so
polling the dashboard can never push them out. Restarting the server clears everything.
"""
import math
import os
import re
import threading
import time
from collections import deque
from urllib.parse import urlsplit

LOCK = threading.Lock()
STARTED = time.monotonic()
PER_NAME = 300
SERIES = {}                    # name -> deque of samples
SLOW = deque(maxlen=60)        # samples over budget or failed, newest last
RECENT = deque(maxlen=40)
CLIENT_GAUGES = {}
MAX_INGEST = 80
PATH_KEY = re.compile(r'/[A-Za-z][A-Za-z0-9_]*-\d+(?=/|$)')
CLIENT_NAME = re.compile(r'^client\.[a-z][a-z0-9._]{0,60}$')

# Soft budgets in milliseconds. A KPI is slow when its p95 or its last value crosses the budget.
BUDGETS = {
    'workspace.load': 800,
    'workspace.read': 300,
    'workspace.visibility': 3000,
    'import.file': 3000,
    'export.xlsx': 4000,
    'outlook.search': 15000,
    'outlook.message': 8000,
    'jira.call': 3000,
    'sqlite.unit': 250,
    'client.render': 250,
    'client.search_render': 250,
    'client.workspace_load': 1500,
    'client.page_load': 3000,
    'client.ttfb': 500,
    'client.api': 800,
    'client.longtask': 200,
    'jira.refresh.total_refresh': 60000,
    'jira.refresh.story_fetch': 30000,
    'jira.refresh.dependency_fetch': 240000,
    'jira.refresh.sqlite_update': 2000,
}
# Local API requests. Jira and Outlook requests wait on those systems, so they get their budgets.
HTTP_BUDGETS = {
    '/api/jira/refresh': 60000, '/api/jira/preview': 60000, '/api/jira/import': 30000,
    '/api/jira/resources': 30000, '/api/jira/bugs': 60000, '/api/jira/connect': 5000,
    '/api/jira/batch/run': 60000, '/api/import': 3000, '/api/export.xlsx': 4000,
}
CLIENT_GAUGE_KEYS = ('heapMb', 'heapLimitMb', 'domNodes', 'stories', 'dependencies')


def reset():
    global STARTED
    with LOCK:
        SERIES.clear(); SLOW.clear(); RECENT.clear(); CLIENT_GAUGES.clear()
        STARTED = time.monotonic()


def normalize_path(path):
    path = urlsplit(path or '').path or '/'
    return PATH_KEY.sub('/:key', path)


def percentile(values, p):
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return round(ordered[0], 1)
    rank = (p / 100) * (len(ordered) - 1)
    lo, hi = math.floor(rank), math.ceil(rank)
    if lo == hi:
        return round(ordered[lo], 1)
    return round(ordered[lo] * (hi - rank) + ordered[hi] * (rank - lo), 1)


def http_budget(method, path):
    if path in HTTP_BUDGETS:
        return HTTP_BUDGETS[path]
    if path.startswith('/api/outlook/'):
        return 15000
    if path.startswith('/api/jira/'):
        return 5000
    return 500 if method == 'GET' else 800


def _clean(fields):
    allowed = {}
    for key, value in fields.items():
        if key in ('stories', 'dependencies', 'results', 'bytes', 'status', 'queryLength', 'people', 'retry', 'jiraCalls') \
                and isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            allowed[key] = int(max(0, value))
        elif key in ('method', 'path', 'code', 'op') and isinstance(value, str) and value:
            allowed[key] = value[:160]
        elif key == 'ok' and isinstance(value, bool):
            allowed[key] = value
    if 'path' in allowed:
        allowed['path'] = normalize_path(allowed['path'])
    return allowed


def group_key(sample):
    if sample['name'] == 'http':
        return f"http {sample.get('method', '?')} {sample.get('path', '/')}"
    if sample['name'] == 'jira.call':
        return f"jira {sample.get('op', 'other')}"
    return sample['name']


def budget_for(sample):
    if sample['name'] == 'http':
        return http_budget(sample.get('method', 'GET'), sample.get('path', '/'))
    return BUDGETS.get(sample['name'])


def failed(sample):
    return sample.get('ok') is False or sample.get('status', 0) >= 500


def record(name, duration_ms, **fields):
    if not isinstance(name, str) or not re.fullmatch(r'[a-z][a-z0-9._]{0,80}', name):
        return None
    try:
        duration = float(duration_ms)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(duration) or duration < 0 or duration > 600000:
        return None
    sample = {'name': name, 'durationMs': round(duration, 1), 't': time.time(), **_clean(fields)}
    budget = budget_for(sample)
    key = group_key(sample)
    with LOCK:
        SERIES.setdefault(key, deque(maxlen=PER_NAME)).append(sample)
        RECENT.append(sample)
        if failed(sample) or (budget and duration > budget):
            SLOW.append({**sample, 'budgetMs': budget})
    return sample


def ingest(body):
    samples = body.get('samples') if isinstance(body, dict) else None
    if not isinstance(samples, list):
        raise ValueError('Send a list of client samples.')
    if len(samples) > MAX_INGEST:
        raise ValueError(f'At most {MAX_INGEST} samples per request.')
    accepted = 0
    for item in samples:
        if not isinstance(item, dict):
            continue
        name = item.get('name')
        if not isinstance(name, str) or not CLIENT_NAME.fullmatch(name):
            continue
        extra = {k: item.get(k) for k in ('stories', 'queryLength', 'status', 'path', 'ok', 'code', 'bytes', 'method')}
        if record(name, item.get('durationMs'), **{k: v for k, v in extra.items() if v is not None}):
            accepted += 1
    gauges = body.get('gauges')
    if isinstance(gauges, dict):
        clean = {k: round(float(gauges[k]), 1) for k in CLIENT_GAUGE_KEYS
                 if isinstance(gauges.get(k), (int, float)) and not isinstance(gauges.get(k), bool)
                 and math.isfinite(gauges[k]) and 0 <= gauges[k] < 1e9}
        if clean:
            with LOCK:
                CLIENT_GAUGES.clear(); CLIENT_GAUGES.update(clean, at=time.time())
    return {'accepted': accepted}


def _summarize(key, items):
    durations = [x['durationMs'] for x in items]
    last = items[-1]
    budget = budget_for(last)
    p95 = percentile(durations, 95)
    errors = sum(1 for x in items if failed(x))
    slow = bool(budget and ((p95 is not None and p95 > budget) or last['durationMs'] > budget))
    summary = {
        'name': key, 'count': len(items), 'errors': errors,
        'lastMs': last['durationMs'], 'minMs': round(min(durations), 1), 'maxMs': round(max(durations), 1),
        'meanMs': round(sum(durations) / len(durations), 1),
        'p50Ms': percentile(durations, 50), 'p95Ms': p95, 'budgetMs': budget,
        'overBudget': sum(1 for d in durations if budget and d > budget),
        'health': 'error' if errors * 20 > len(items) else 'slow' if slow else 'ok',
        'lastAt': last['t'],
    }
    for field in ('stories', 'dependencies', 'bytes', 'results', 'status'):
        if field in last:
            summary[field] = last[field]
    return summary


def _rollup(items, budget=None):
    """Totals across a family of samples (all API requests, all Jira calls...)."""
    durations = [x['durationMs'] for x in items]
    errors = sum(1 for x in items if failed(x))
    over = sum(1 for x in items if (budget or budget_for(x)) and x['durationMs'] > (budget or budget_for(x)))
    return {'count': len(items), 'p50Ms': percentile(durations, 50), 'p95Ms': percentile(durations, 95),
            'maxMs': round(max(durations), 1) if durations else None,
            'totalMs': round(sum(durations), 1), 'errors': errors,
            'errorRate': round(errors / len(items) * 100, 1) if items else 0,
            'overBudget': over}


def tone(value, warn, bad):
    """Health of one overview number: good below warn, warn below bad, bad from there on."""
    if value is None:
        return 'idle'
    return 'bad' if value >= bad else 'warn' if value >= warn else 'good'


def jira_tiles(jira):
    """The governor's numbers: people turned away because Jira was busy, and Jira's own rate limit."""
    if not jira: return []
    busy = (jira.get('counts') or {}).get('denied', {}).get('busy', 0)
    rate = jira.get('jiraRateLimit') or {}
    left, limit = rate.get('lowestRemaining'), rate.get('limit')
    used = 1 - left / limit if left is not None and limit else None
    every = f" per {rate['intervalSeconds']} s" if rate.get('intervalSeconds') else ''
    return [
        {'id': 'jira_busy', 'label': 'Turned away: Jira busy', 'value': busy, 'unit': '',
         'hint': f"{jira.get('activeJobs', 0)} of {jira.get('limits', {}).get('maxJobs')} Jira actions running now",
         'tone': tone(busy, 1, 20)},
        {'id': 'jira_rate', 'label': 'Jira rate limit left', 'value': left, 'unit': '',
         'hint': f"Lowest seen · Jira allows {limit}{every}" if left is not None
                 else 'Jira sent no rate-limit numbers (its rate limiting may be off)',
         'tone': tone(used, 0.7, 0.9)},
    ]


def process_memory_mb():
    """Working set of this server process, or None where the platform does not say."""
    try:
        if os.name == 'nt':
            import ctypes
            from ctypes import wintypes

            class Counters(ctypes.Structure):
                _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD)] + [
                    (name, ctypes.c_size_t) for name in (
                        'PeakWorkingSetSize', 'WorkingSetSize', 'QuotaPeakPagedPoolUsage',
                        'QuotaPagedPoolUsage', 'QuotaPeakNonPagedPoolUsage', 'QuotaNonPagedPoolUsage',
                        'PagefileUsage', 'PeakPagefileUsage')]
            counters = Counters(); counters.cb = ctypes.sizeof(Counters)
            kernel = ctypes.WinDLL('kernel32')  # own instance: argtypes here never affect other ctypes users
            kernel.GetCurrentProcess.restype = wintypes.HANDLE
            kernel.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
            if not kernel.K32GetProcessMemoryInfo(kernel.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
                return None
            return {'workingSetMb': round(counters.WorkingSetSize / 1048576, 1),
                    'peakMb': round(counters.PeakWorkingSetSize / 1048576, 1)}
        import resource
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return {'workingSetMb': None, 'peakMb': round(peak / 1024, 1)}
    except Exception:
        return None


def snapshot(gauges=None):
    with LOCK:
        series = {key: list(items) for key, items in SERIES.items()}
        slow = list(SLOW)
        recent = list(RECENT)
        client = dict(CLIENT_GAUGES)
        uptime = time.monotonic() - STARTED
    kpis = [_summarize(key, items) for key, items in series.items() if items]
    rank = {'error': 0, 'slow': 1, 'ok': 2}
    kpis.sort(key=lambda row: (rank[row['health']], -row['count'], row['name']))
    family = lambda prefix: [x for key, items in series.items() if key.startswith(prefix) for x in items]
    api, jira, sqlite = family('http '), family('jira '), series.get('sqlite.unit', [])
    refresh = series.get('jira.refresh.total_refresh', [])
    render = series.get('client.render', [])
    longtasks = series.get('client.longtask', [])
    page = series.get('client.page_load', [])
    api_rollup, jira_rollup, sqlite_rollup = _rollup(api), _rollup(jira), _rollup(sqlite)
    sqlite_rollup['lockErrors'] = sum(1 for x in sqlite if x.get('code') == 'SQLITE_BUSY')
    jira_rollup['retries'] = sum(x.get('retry', 0) for x in jira)
    memory = (gauges or {}).get('memory') or {}
    overview = [
        {'id': 'api_p95', 'label': 'Local API p95', 'value': api_rollup['p95Ms'], 'unit': 'ms',
         'hint': f"{api_rollup['count']} requests · budget 500 ms reads",
         'tone': tone(api_rollup['p95Ms'], 500, 1500)},
        {'id': 'error_rate', 'label': 'Request error rate', 'value': api_rollup['errorRate'] if api else None, 'unit': '%',
         'hint': f"{api_rollup['errors']} failed (5xx)", 'tone': tone(api_rollup['errorRate'] if api else None, 1, 5)},
        {'id': 'jira_p95', 'label': 'Jira call p95', 'value': jira_rollup['p95Ms'], 'unit': 'ms',
         'hint': f"{jira_rollup['count']} calls · {jira_rollup['errors']} failed · {jira_rollup['retries']} retried",
         'tone': 'bad' if jira_rollup['errorRate'] >= 5 else tone(jira_rollup['p95Ms'], 3000, 10000)},
        {'id': 'refresh', 'label': 'Last Jira refresh', 'value': refresh[-1]['durationMs'] if refresh else None, 'unit': 'ms',
         'hint': ' · '.join(([f"{refresh[-1]['stories']} stories"] if 'stories' in refresh[-1] else [])
                            + ([f"{refresh[-1]['jiraCalls']} Jira calls"] if 'jiraCalls' in refresh[-1] else []))
                 if refresh and ('stories' in refresh[-1] or 'jiraCalls' in refresh[-1]) else 'Budget 60 s',
         'tone': tone(refresh[-1]['durationMs'] if refresh else None, 30000, 60000)},
        {'id': 'sqlite_p95', 'label': 'Database work p95', 'value': sqlite_rollup['p95Ms'], 'unit': 'ms',
         'hint': f"{sqlite_rollup['count']} units · {sqlite_rollup['lockErrors']} lock waits",
         'tone': 'bad' if sqlite_rollup['lockErrors'] else tone(sqlite_rollup['p95Ms'], 100, 250)},
        {'id': 'render_p95', 'label': 'Screen render p95', 'value': percentile([x['durationMs'] for x in render], 95), 'unit': 'ms',
         'hint': f"{len(render)} renders · needs Performance check mode" if not render else f"{len(render)} renders",
         'tone': tone(percentile([x['durationMs'] for x in render], 95), 100, 250)},
        {'id': 'page_load', 'label': 'Page load', 'value': page[-1]['durationMs'] if page else None, 'unit': 'ms',
         'hint': 'Last full page load in the browser', 'tone': tone(page[-1]['durationMs'] if page else None, 1500, 3000)},
        {'id': 'longtasks', 'label': 'Browser freezes', 'value': len(longtasks) if longtasks or render else None, 'unit': '',
         'hint': f"Long tasks over 50 ms · {round(sum(x['durationMs'] for x in longtasks))} ms blocked",
         'tone': tone(sum(1 for x in longtasks if x['durationMs'] > 200) if longtasks or render else None, 1, 5)},
        {'id': 'memory', 'label': 'Server memory', 'value': memory.get('workingSetMb') or memory.get('peakMb'), 'unit': 'MB',
         'hint': f"Peak {memory.get('peakMb')} MB" if memory.get('peakMb') else 'Not reported on this system',
         'tone': tone(memory.get('workingSetMb') or memory.get('peakMb'), 300, 800)},
    ]
    if client.get('heapMb') is not None:
        overview.append({'id': 'heap', 'label': 'Browser memory', 'value': client['heapMb'], 'unit': 'MB',
                         'hint': f"{int(client.get('domNodes', 0)):,} page elements",
                         'tone': tone(client['heapMb'], 300, 800)})
    overview += jira_tiles((gauges or {}).get('jira'))
    worst = {row['tone'] for row in overview}
    return {
        'uptimeSec': round(uptime, 1),
        'sampleCount': sum(len(items) for items in series.values()),
        'health': 'bad' if 'bad' in worst else 'warn' if 'warn' in worst else 'good' if 'good' in worst else 'idle',
        'overview': overview,
        'rollups': {'api': api_rollup, 'jira': jira_rollup, 'sqlite': sqlite_rollup},
        'kpis': [row for row in kpis if not row['name'].startswith(('http ', 'jira '))],
        'endpoints': [row for row in kpis if row['name'].startswith('http ')][:30],
        'jira': [row for row in kpis if row['name'].startswith('jira ') and not row['name'].startswith('jira.')],
        'slow': list(reversed(slow))[:30],
        'recent': list(reversed(recent))[:25],
        'gauges': {**(gauges or {}), 'client': client},
        'budgets': BUDGETS,
    }
