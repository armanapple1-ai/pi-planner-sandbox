"""One gate for every Jira call this server makes, sign-in included.

No person has their own allowance and reads are never paced or queued: while Jira is healthy, calls go
straight through. What protects Jira is one ceiling for the whole server, counted in actions (a refresh, a
bug refresh, a story page, one Apply step): at most maxJobs actions talk to Jira at once. An action takes its
place at its first Jira call and keeps it until it ends, so an action that has started always finishes. A new
action that finds no place is refused at once (JIRA_BUSY); the person keeps their saved data and tries again
a moment later. Calls inside an action run one after another, so the ceiling also bounds the calls in flight.
Writes go to Jira one at a time across the server; a write waits up to writeWaitSeconds for the one before it.
Apply also runs one issue at a time (apply_slot).

Jira's 429 answer starts a cooldown for that person for Retry-After seconds; when two people are limited
within a minute the whole server cools down. Repeated outages (5xx, network, TLS) open a circuit: no calls
for circuitOpenSeconds, then one probe call decides whether to close it or wait twice as long. The rate-limit
numbers Jira sends with its answers (X-RateLimit-*) are kept, so operators can see how close the planner gets.

The traffic switch (on, reads only, off) is the operator's and survives a restart (server.py). The jira-stop
file beside the server (or PI_PLANNER_JIRA_STOP_FILE) stops all traffic while it exists, whatever the switch says.

Nothing here retries. Client.request retries one safe read after an outage, and that retry passes this gate
again. The limits are starting points to agree with Jira operations; maxJobs is server.py's --jira-max-jobs.
Separate server processes or desktop installations do not share this gate.
"""
from collections import deque
from contextlib import contextmanager
import os
from pathlib import Path
import threading
import time

DEFAULTS = {
    'maxJobs': 6,                 # actions talking to Jira at once, whole server; no per-person limit, no pacing
    'defaultRetryAfterSeconds': 30, 'maxRetryAfterSeconds': 600,
    'circuitFailures': 5, 'circuitOpenSeconds': 30, 'circuitMaxOpenSeconds': 300,
    'jobDeadlineSeconds': 300, 'jobMaxRequests': 2000,
    'writeWaitSeconds': 30,
}
MODES = ('on', 'reads', 'off')
MODE_LABELS = {'on': 'Jira traffic on', 'reads': 'Reads only: writes to Jira stopped', 'off': 'All Jira traffic stopped'}
OUTAGE_CODES = ('JIRA_UNAVAILABLE', 'JIRA_TLS_ERROR')
# Room for offline tests that run many actions at once.
TEST_LIMITS = {'maxJobs': 50}
RATE_HEADERS = {'limit': 'X-RateLimit-Limit', 'remaining': 'X-RateLimit-Remaining', 'fillRate': 'X-RateLimit-FillRate',
                'intervalSeconds': 'X-RateLimit-Interval-Seconds'}


def _error(message, code, status, retry_after=None):
    from jira_client import JiraError
    return JiraError(message, code=code, status=status, retry_after=retry_after)


def stop_file():
    # STORY_PLANNER_*: the variable name from before the PI Planner rename, still honoured.
    return Path(os.environ.get('PI_PLANNER_JIRA_STOP_FILE') or os.environ.get('STORY_PLANNER_JIRA_STOP_FILE')
                or str(Path(__file__).with_name('jira-stop')))


class Ticket:
    __slots__ = ('person', 'write', 'probe', 'solo')

    def __init__(self, person, write, probe, solo):
        self.person, self.write, self.probe, self.solo = person, write, probe, solo


class Job:
    """One user action's Jira budget: a deadline and a request count, across all the calls it makes."""
    def __init__(self, name, deadline, max_requests):
        self.name, self.deadline, self.max_requests, self.requests = name, deadline, max_requests, 0
        self.placed = False   # holds one of the server's maxJobs places (from its first Jira call)

    def spend(self):
        self.requests += 1
        if self.requests > self.max_requests:
            raise _error(f'This Jira task reached its limit of {self.max_requests:,} Jira requests and was stopped. '
                         'Narrow the filter or ask an operator to check the limits.', 'JIRA_JOB_LIMIT', 503)
        if time.monotonic() > self.deadline:
            raise _error('This Jira task ran out of time and was stopped. Nothing else will be sent to Jira for it. '
                         'Retry, or narrow the filter.', 'JIRA_JOB_DEADLINE', 503)


class Governor:
    def __init__(self, settings=None):
        self.cond = threading.Condition()
        self.local = threading.local()
        self.writes = threading.Lock()
        self.mode = 'on'
        self.mode_by, self.mode_at = '', ''
        self.reset(settings)

    def reset(self, settings=None):
        """New limits and empty counters; the traffic switch keeps its position."""
        with self.cond:
            self.settings = {**DEFAULTS, **(settings or {})}
            s = self.settings
            self.in_flight, self.active_jobs = 0, 0
            self.rate_limit = None                # Jira's X-RateLimit-* numbers, last seen
            self.cooldowns = {}                   # scope ('*' or a person) -> (until monotonic, seconds)
            self.limited = deque(maxlen=20)       # (monotonic, person) of Jira 429 answers
            self.failures = deque(maxlen=50)      # monotonic times of outages
            self.circuit = {'state': 'closed', 'until': 0.0, 'probe': False, 'openSeconds': s['circuitOpenSeconds']}
            self.counts = {'admitted': 0, 'denied': {}, 'rateLimited': 0, 'outages': 0}
            self.cond.notify_all()

    # ---- Admission -----------------------------------------------------------------------------------

    def _deny(self, reason, message, code, status, retry_after=None):
        self.counts['denied'][reason] = self.counts['denied'].get(reason, 0) + 1
        raise _error(message, code, status, retry_after)

    def _check(self, person, write, now):
        if self.mode == 'off' or stop_file().exists():
            self._deny('stopped', 'Jira traffic is stopped by an operator. Nothing was sent to Jira; try again later.',
                       'JIRA_STOPPED', 503)
        if self.mode == 'reads' and write:
            self._deny('writes_stopped', 'Writing to Jira is stopped by an operator. Nothing was sent; your changes stay queued.',
                       'JIRA_WRITES_STOPPED', 503)
        for scope in (person, '*'):
            until = self.cooldowns.get(scope)
            if until and until[0] > now:
                seconds = max(1, int(until[0] - now + 0.999))
                self._deny('cooldown', f'Jira asked the planner to slow down. Nothing was sent; try again in {seconds} s.',
                           'JIRA_RATE_LIMITED', 429, seconds)
        circuit = self.circuit
        if circuit['state'] == 'open':
            if circuit['until'] > now:
                seconds = max(1, int(circuit['until'] - now + 0.999))
                self._deny('circuit', f'Jira is not answering, so the planner paused Jira calls. Try again in {seconds} s.',
                           'JIRA_CIRCUIT_OPEN', 503, seconds)
            circuit.update(state='half-open', probe=False)
        if circuit['state'] == 'half-open' and circuit['probe']:
            self._deny('circuit', 'Jira is being checked after an outage. Try again in a few seconds.', 'JIRA_CIRCUIT_OPEN', 503, 5)

    def check(self, person='', write=False):
        """Refuse now if a call could not be sent (switch, stop file, cooldown, circuit). Sends nothing."""
        with self.cond: self._check((person or '').casefold() or '?', write, time.monotonic())

    def _write_turn(self, person):
        """The one Jira write in flight: wait for the write before this one, refusing if traffic stops meanwhile."""
        deadline = time.monotonic() + self.settings['writeWaitSeconds']
        while not self.writes.acquire(timeout=0.1):
            self.check(person, write=True)
            if time.monotonic() >= deadline:
                with self.cond:
                    self._deny('write_wait', 'Another Jira write took too long. Nothing was sent; try again.', 'JIRA_BUSY', 503, 5)

    def admit(self, person, write=False):
        """Let the call through now, or raise a JiraError that says why nothing was sent. Reads never wait."""
        person = (person or '').casefold() or '?'
        job = getattr(self.local, 'job', None)
        if job: job.spend()
        if write: self._write_turn(person)
        try:
            with self.cond:
                self._check(person, write, time.monotonic())
                solo = job is None
                if solo or not job.placed:
                    if self.active_jobs >= self.settings['maxJobs']:
                        self._deny('busy', 'Jira is busy with other planner work right now. Nothing was sent to Jira; '
                                   'try again in a moment.', 'JIRA_BUSY', 503, 5)
                    self.active_jobs += 1
                    if job: job.placed = True
                self.in_flight += 1
                probe = self.circuit['state'] == 'half-open'
                if probe: self.circuit['probe'] = True
                self.counts['admitted'] += 1
        except BaseException:
            if write: self.writes.release()
            raise
        return Ticket(person, write, probe, solo)

    def note_rate_limit(self, headers):
        """Keep the rate-limit numbers Jira sent with an answer (none when Jira's rate limiting is off)."""
        if headers is None: return
        seen = {}
        for name, header in RATE_HEADERS.items():
            try: value = float(headers.get(header))
            except (TypeError, ValueError): continue
            if 0 <= value < float('inf'): seen[name] = int(value) if value.is_integer() else value
        if not seen: return
        with self.cond:
            previous = self.rate_limit or {}
            lowest = min([v for v in (previous.get('lowestRemaining'), seen.get('remaining')) if v is not None], default=None)
            self.rate_limit = {**previous, **seen, 'lowestRemaining': lowest, 'at': time.strftime('%Y-%m-%dT%H:%M:%S')}

    def release(self, ticket, error=None):
        """The call ended; learn from how Jira answered."""
        events = []
        if ticket.write: self.writes.release()
        with self.cond:
            self.in_flight -= 1
            if ticket.solo: self.active_jobs -= 1
            now = time.monotonic()
            code = getattr(error, 'code', None)
            circuit = self.circuit
            if code in OUTAGE_CODES:
                self.counts['outages'] += 1
                self.failures.append(now)
                recent = sum(1 for t in self.failures if now - t <= 60)
                s = self.settings
                if ticket.probe or circuit['state'] == 'half-open':
                    circuit.update(state='open', probe=False, openSeconds=min(circuit['openSeconds'] * 2, s['circuitMaxOpenSeconds']))
                    circuit['until'] = now + circuit['openSeconds']
                    events.append(('jira.circuit_open', {'seconds': circuit['openSeconds'], 'after': 'probe failed'}))
                elif circuit['state'] == 'closed' and recent >= s['circuitFailures']:
                    circuit.update(state='open', probe=False, until=now + circuit['openSeconds'])
                    events.append(('jira.circuit_open', {'seconds': circuit['openSeconds'], 'failures': recent}))
            else:
                # Jira answered (even "no", "not found" or "slow down"): it is reachable.
                if circuit['state'] != 'closed':
                    events.append(('jira.circuit_closed', {}))
                circuit.update(state='closed', probe=False, openSeconds=self.settings['circuitOpenSeconds'])
                self.failures.clear()
            if code == 'JIRA_RATE_LIMITED' and getattr(error, 'upstream', None) == 429:
                self.counts['rateLimited'] += 1
                seconds = error.retry_after or self.settings['defaultRetryAfterSeconds']
                self.cooldowns[ticket.person] = (now + seconds, seconds)
                self.limited.append((now, ticket.person))
                people = {p for t, p in self.limited if now - t <= 60}
                events.append(('jira.rate_limited', {'person': ticket.person, 'seconds': seconds}))
                if len(people) >= 2:
                    current = self.cooldowns.get('*')
                    if not current or current[0] < now + seconds:
                        self.cooldowns['*'] = (now + seconds, seconds)
                        events.append(('jira.rate_limited', {'person': '*', 'seconds': seconds, 'people': len(people)}))
            self.cond.notify_all()
        if events:
            import ops_events
            for kind, detail in events: ops_events.record(kind, **detail)

    # ---- Jobs, switch and status ---------------------------------------------------------------------

    @contextmanager
    def job(self, name, deadline_seconds=None, max_requests=None):
        """Budget for one user action. Nested jobs share the outermost one's budget."""
        if getattr(self.local, 'job', None) is not None:
            yield self.local.job
            return
        s = self.settings
        job = Job(name, time.monotonic() + (deadline_seconds or s['jobDeadlineSeconds']), max_requests or s['jobMaxRequests'])
        self.local.job = job
        try:
            yield job
        except Exception as error:
            if getattr(error, 'code', None) in ('JIRA_JOB_LIMIT', 'JIRA_JOB_DEADLINE'):
                import ops_events
                ops_events.record('jira.job_stopped', job=name, requests=job.requests, reason=error.code)
            raise
        finally:
            self.local.job = None
            if job.placed:
                with self.cond:
                    self.active_jobs -= 1
                    self.cond.notify_all()

    def current_job(self):
        return getattr(self.local, 'job', None)

    def set_mode(self, mode, actor='', at=''):
        if mode not in MODES: raise ValueError('Choose on, reads or off.')
        with self.cond:
            changed = mode != self.mode
            self.mode, self.mode_by, self.mode_at = mode, actor, at
            self.cond.notify_all()
        return changed

    def snapshot(self):
        now = time.monotonic()
        stopped = stop_file().exists()
        with self.cond:
            cooldowns = [{'scope': scope, 'secondsLeft': round(until - now)} for scope, (until, _) in self.cooldowns.items()
                         if until > now]
            circuit = self.circuit
            return {'mode': self.mode, 'modeLabel': MODE_LABELS[self.mode], 'modeBy': self.mode_by, 'modeAt': self.mode_at,
                    'stopFile': stopped,
                    'inFlight': self.in_flight, 'activeJobs': self.active_jobs,
                    'jiraRateLimit': dict(self.rate_limit) if self.rate_limit else None,
                    'cooldowns': sorted(cooldowns, key=lambda c: c['scope']),
                    'circuit': {'state': circuit['state'] if circuit['state'] != 'open' or circuit['until'] > now else 'half-open',
                                'secondsLeft': max(0, round(circuit['until'] - now)) if circuit['state'] == 'open' else 0},
                    'counts': {**self.counts, 'denied': dict(self.counts['denied'])},
                    'limits': {k: self.settings[k] for k in ('maxJobs', 'jobDeadlineSeconds', 'jobMaxRequests')}}


GOVERNOR = Governor()
APPLY_QUEUE = threading.BoundedSemaphore(8)
APPLY_LOCK = threading.Lock()


@contextmanager
def apply_slot():
    """Apply runs one issue at a time across the server; at most eight more wait, each for up to 30 s."""
    from jira_client import JiraError
    if not APPLY_QUEUE.acquire(blocking=False):
        raise JiraError('Apply queue is full. Try later.', code='JIRA_QUEUE_FULL', status=503)
    acquired = False
    try:
        acquired = APPLY_LOCK.acquire(timeout=30)
        if not acquired:
            raise JiraError('Apply queue wait expired.', code='JIRA_QUEUE_FULL', status=503)
        GOVERNOR.check(write=True)
        yield
    finally:
        if acquired: APPLY_LOCK.release()
        APPLY_QUEUE.release()
