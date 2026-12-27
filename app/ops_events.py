"""Protection events that must survive a restart (risk R13): Jira rate limits, Jira outages, the traffic
switch, job limits, sessions that ended and refused sign-ins. Small and bounded. Never issue text, JQL, email
content, passwords or tokens: only the kind of event, a person's Jira username where it matters, and numbers.
Shown in the Performance tab's data (/api/perf) and /api/ops/status.
"""
from collections import deque
from datetime import datetime, timezone
import json
import threading

LOCK = threading.Lock()
RECENT = deque(maxlen=200)
KEEP = 5000
SCHEMA = ('CREATE TABLE IF NOT EXISTS ops_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, '
          'kind TEXT NOT NULL, detail TEXT NOT NULL)')
_connection = None
_writes = 0


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def initialize(c):
    c.execute(SCHEMA)


def configure(connection):
    """Store events through connection() from now on, and show the last ones kept from before a restart."""
    global _connection
    with connection() as c:
        initialize(c)
        rows = c.execute('SELECT at,kind,detail FROM ops_events ORDER BY id DESC LIMIT ?', (RECENT.maxlen,)).fetchall()
    with LOCK:
        RECENT.clear()
        for at, kind, detail in reversed(rows): RECENT.append({'at': at, 'kind': kind, **json.loads(detail)})
    _connection = connection


def clean(detail):
    kept = {}
    for key, value in detail.items():
        if isinstance(value, bool) or value is None: kept[key] = value
        elif isinstance(value, (int, float)): kept[key] = round(value, 1)
        elif isinstance(value, str): kept[key] = value[:200]
    return kept


def record(kind, **detail):
    global _writes
    entry = {'at': now(), 'kind': kind, **clean(detail)}
    with LOCK: RECENT.append(entry)
    print('Protection event: ' + kind + ''.join(f' {k}={v}' for k, v in clean(detail).items()), flush=True)
    if _connection is None: return entry
    try:
        with _connection() as c:
            c.execute('INSERT INTO ops_events (at,kind,detail) VALUES (?,?,?)',
                      (entry['at'], kind, json.dumps(clean(detail), ensure_ascii=False)))
            _writes += 1
            if _writes % 100 == 0:
                c.execute('DELETE FROM ops_events WHERE id <= (SELECT MAX(id) FROM ops_events) - ?', (KEEP,))
    except Exception:
        print('Protection event could not be stored', flush=True)
    return entry


def recent(limit=50):
    with LOCK: return list(reversed(RECENT))[:limit]
