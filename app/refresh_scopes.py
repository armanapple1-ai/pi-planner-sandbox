"""Which Jira refreshes may run at the same time: one lock per team and basket, not one for the whole server.

Refreshes of different teams, or of different baskets of one team, run side by side; the Jira governor still
caps the server's total Jira traffic. Another person asking for the same team and basket while it is being
refreshed waits for that refresh instead of asking Jira again, and is then told it is done. They never get
the first person's reply, which holds that person's rows, warnings and errors: their screen reloads the
saved data, shown to them as to anyone else. Another person's good refresh of the last REUSE_SECONDS is
reused the same way; your own is not, since clicking again usually means you just changed something in Jira.

Preview, import and resource refreshes never join: one on an overlapping scope is refused, as before.
Team-wide work (a Settings preview with its own filter: basket TEAM_WIDE) overlaps every basket of its team.

The state lives in this process: one server process serves one database.
"""
from contextlib import contextmanager
import threading
import time

TEAM_WIDE = '*'
REUSE_SECONDS = 30
# A waiting person stops after this many failed refreshes of their scope, rather than queueing behind one
# failing refresh after another. Each refresh is bounded by its Jira job deadline, so waits are bounded too.
MAX_FAILURES = 2


class Busy(Exception):
    """Overlapping work is running. Nothing was sent to Jira."""


class JoinFailed(Exception):
    """The refreshes this person waited for failed. Nothing was sent to Jira for them."""


class Outcome:
    """kind: 'ran' (result is this person's own reply), 'joined' or 'recent' (result is None)."""
    __slots__ = ('kind', 'result', 'partial', 'age')

    def __init__(self, kind, result=None, partial=False, age=0):
        self.kind, self.result, self.partial, self.age = kind, result, partial, age


class Run:
    __slots__ = ('kind', 'followers', 'done', 'ok', 'partial')

    def __init__(self, kind):
        self.kind, self.followers, self.done, self.ok, self.partial = kind, 0, False, False, False


def overlaps(a, b):
    return a[0] == b[0] and (a[1] == b[1] or TEAM_WIDE in (a[1], b[1]))


class Scopes:
    def __init__(self, reuse_seconds=REUSE_SECONDS, clock=time.monotonic):
        self.cond = threading.Condition()
        self.reuse_seconds, self.clock = reuse_seconds, clock
        self.running = {}      # (team, basket) -> Run
        self.finished = {}     # (team, basket) -> (person, time) of the last complete refresh
        self.generations = {}  # (team, basket) -> how many times its stories were saved

    def _refuse_overlap(self, scope):
        if any(overlaps(scope, other) for other in self.running):
            raise Busy('Another Jira refresh of this team is running right now. Nothing was sent to Jira; '
                       'try again when it finishes.')

    def refresh(self, team, basket, person, work):
        """Run work() for this scope, or wait for the same scope's running refresh, or reuse a recent one."""
        scope, failures = (team, basket), 0
        with self.cond:
            while True:
                run = self.running.get(scope)
                if run and run.kind == 'refresh':
                    run.followers += 1
                    while not run.done: self.cond.wait()
                    if run.ok: return Outcome('joined', partial=run.partial)
                    failures += 1
                    if failures >= MAX_FAILURES:
                        raise JoinFailed('Refreshes of this team and basket failed while you waited. Nothing more '
                                         'was sent to Jira for you; try again in a moment.')
                    continue
                self._refuse_overlap(scope)
                last = self.finished.get(scope)
                if last and last[0] != person and self.clock() - last[1] < self.reuse_seconds:
                    return Outcome('recent', age=self.clock() - last[1])
                run = self.running[scope] = Run('refresh')
                break
        try:
            result = work()
            run.ok, run.partial = True, bool(isinstance(result, dict) and result.get('partial'))
            return Outcome('ran', result, run.partial)
        finally:
            with self.cond:
                del self.running[scope]
                # A failed or partial refresh is never reused: the next person asks Jira again.
                if run.ok and not run.partial: self.finished[scope] = (person, self.clock())
                else: self.finished.pop(scope, None)
                run.done = True
                self.cond.notify_all()

    @contextmanager
    def exclusive(self, team, basket):
        """Hold a scope for preview, import or resources; refused while anything overlapping runs."""
        scope = (team, basket)
        with self.cond:
            self._refuse_overlap(scope)
            run = self.running[scope] = Run('exclusive')
        try:
            yield
        finally:
            with self.cond:
                del self.running[scope]
                run.done = True
                self.cond.notify_all()

    def generation(self, team, basket):
        """Changes whenever stories overlapping this scope are saved: a preview taken before that is stale."""
        with self.cond:
            return sum(n for scope, n in self.generations.items() if overlaps(scope, (team, basket)))

    def bump(self, team, basket):
        with self.cond:
            self.generations[(team, basket)] = self.generations.get((team, basket), 0) + 1

    def status(self):
        """What is running now, and how many people wait for each."""
        with self.cond:
            return [{'team': team, 'basket': basket, 'kind': run.kind, 'followers': run.followers}
                    for (team, basket), run in self.running.items()]
