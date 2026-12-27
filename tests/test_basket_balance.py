"""Offline basket balance tests: the slow refresh's pacing, its 429 handling and the per-team balance. No live Jira."""
import json
import sqlite3
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import basket_balance as bb
from access_control import route_requirement
from jira_client import JiraError
from team_scope import TEAMS, TEAM_GROUPS

A, B, C = bb.DEV_TEAMS[0], bb.DEV_TEAMS[1], bb.DEV_TEAMS[2]
ANALYSIS = next(t for t in TEAMS if TEAM_GROUPS[t] == 'Analysis')
FIELDS = {'tsr': 'cf_tsr', 'teams': ['cf_teams'], 'baskets': ['cf_basket']}
LABEL = '2603 (ASSET-1001)'


def story(key, teams, dev_time, status='Open'):
    return {'key': key, 'fields': {'cf_related': [f'team-{t}' for t in teams], 'cf_dev': dev_time, 'status': {'name': status}}}


def team_issue(key, team, tsr):
    return {'key': key, 'fields': {'summary': f'team-{team}', 'cf_tsr': tsr, 'cf_teams': [f'team-{team}'], 'cf_basket': [LABEL]}}


class FakeClient:
    """Answers /search from canned issues, page by page; can answer 429 a given number of times first."""
    def __init__(self, stories, teams, limited=0):
        self.stories, self.teams, self.limited, self.calls = stories, teams, limited, []

    def request(self, path, payload=None, method=None):
        self.calls.append(payload)
        if self.limited:
            self.limited -= 1
            raise JiraError('Slow down', code='JIRA_RATE_LIMITED', status=429, retry_after=7, upstream=429)
        pool = self.teams if 'issuetype = Team' in payload['jql'] or 'key in' in payload['jql'] else self.stories
        start, size = payload['startAt'], payload['maxResults']
        return {'startAt': start, 'total': len(pool), 'issues': pool[start:start + size]}


class Database:
    def __init__(self):
        self.db = sqlite3.connect(':memory:', check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript('CREATE TABLE stories (key TEXT PRIMARY KEY, data TEXT NOT NULL);'
                              'CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);'
                              'CREATE TABLE capacities (team TEXT, basket TEXT, sprint TEXT, hours REAL);'
                              'CREATE TABLE technology_capacities (team TEXT, basket TEXT, sprint TEXT, technology TEXT, hours REAL);')

    @contextmanager
    def __call__(self):
        yield self.db
        self.db.commit()


class GentleSearchTests(unittest.TestCase):
    def test_pages_are_small_and_paused(self):
        client = FakeClient([story(f'S-{i:03}', [A], 1) for i in range(250)], [])
        waits, state = [], {}
        found = bb.gentle_search(client, 'Basket = 1', ['status'], sleep=waits.append, rate_limit=lambda: None, state=state)
        self.assertEqual(len(found), 250)
        self.assertEqual([c['maxResults'] for c in client.calls], [bb.PAGE_SIZE] * 3)
        self.assertEqual(waits, [bb.PAUSE_SECONDS] * 2)            # a pause between requests, none before the first
        self.assertEqual(client.calls[0]['fields'], ['status'])     # only the fields asked for
        bb.gentle_search(client, 'Basket = 1', ['status'], sleep=waits.append, rate_limit=lambda: None, state=state)
        self.assertEqual(len(waits), 5)                            # a later search of the same refresh pauses first too

    def test_pause_grows_when_jira_allowance_is_low(self):
        self.assertEqual(bb.pause_seconds({'remaining': 10, 'limit': 100}), bb.PAUSE_SECONDS * bb.SLOW_PAUSE_FACTOR)
        self.assertEqual(bb.pause_seconds({'remaining': 80, 'limit': 100}), bb.PAUSE_SECONDS)
        self.assertEqual(bb.pause_seconds(None), bb.PAUSE_SECONDS)

    def test_rate_limit_waits_and_retries_the_page(self):
        client = FakeClient([story('S-1', [A], 1)], [], limited=2)
        waits = []
        self.assertEqual(len(bb.gentle_search(client, 'x', ['status'], sleep=waits.append, rate_limit=lambda: None)), 1)
        self.assertEqual(waits, [7, 7])

    def test_rate_limit_gives_up_after_retries(self):
        client = FakeClient([story('S-1', [A], 1)], [], limited=bb.RATE_LIMIT_RETRIES + 1)
        with self.assertRaises(JiraError):
            bb.gentle_search(client, 'x', ['status'], sleep=lambda s: None, rate_limit=lambda: None)


class BalanceTests(unittest.TestCase):
    def test_tally_counts_each_story_once_and_skips_cancelled(self):
        issues = [story('S-1', [A], '10'), story('S-2', [A, B], 5), story('S-3', [B], None), story('S-4', [B], 8, 'Cancelled'),
                  story('S-5', [], 3)]
        teams, skipped, cancelled = bb.tally(issues, 'cf_related', 'cf_dev', {'S-2': B})
        self.assertEqual((teams[A]['devTimeHours'], teams[A]['storyCount']), (10, 1))
        self.assertEqual((teams[B]['devTimeHours'], teams[B]['storyCount'], teams[B]['missingDevTime']), (5, 2, 1))
        self.assertEqual((skipped, cancelled), (1, 1))

    def test_only_development_teams(self):
        self.assertTrue(bb.DEV_TEAMS and all(TEAM_GROUPS[t] == 'Development' for t in bb.DEV_TEAMS))
        teams, skipped, _ = bb.tally([story('S-1', [ANALYSIS, A], 4), story('S-2', [ANALYSIS], 9)], 'cf_related', 'cf_dev', {'S-1': ANALYSIS})
        self.assertEqual((teams[A]['devTimeHours'], skipped, ANALYSIS in teams), (4, 1, False))

    def test_lines_group_teams(self):
        db = Database()
        db.db.execute('CREATE TABLE trending_lines (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
        db.db.execute('INSERT INTO trending_lines VALUES (?,?)', ('1', json.dumps({'name': 'Core line', 'teams': [A, ANALYSIS]})))
        db.db.execute('INSERT INTO trending_lines VALUES (?,?)', ('2', json.dumps({'name': 'Test only', 'teams': [ANALYSIS]})))
        with db() as c: self.assertEqual(bb.lines(c), [{'name': 'Core line', 'teams': [A]}])
        self.assertEqual(bb.lines(Database().db), [])   # no lines table yet

    def test_refresh_saves_balance_per_team(self):
        db = Database()
        db.db.execute('INSERT INTO stories VALUES (?,?)', ('S-2', json.dumps({'Team': B})))
        client = FakeClient([story('S-1', [A], 300), story('S-2', [A, B], 50)], [team_issue('T-1', A, 200), team_issue('T-2', B, 400)])
        session = {'info': {'username': 'admin', 'displayName': 'Admin'}}
        config = {'enabled': True, 'stageDays': [7] * 8, 'devWorkDays': 56, 'resourceKeys': {}}
        with patch('jira_routes.basket_value', return_value=LABEL), \
             patch('jira_routes.read_config', return_value=({'Related Teams': 'cf_related', 'Dev Time': 'cf_dev'}, {})), \
             patch('jira_routes.resource_fields', return_value=FIELDS), patch('resource_capacity.load', return_value=config):
            result = bb.refresh(client, db, session, {'basket': '2603'}, sleep=lambda s: None)
        teams = {t['team']: t for t in result['snapshot']['teams']}
        self.assertEqual((teams[A]['devTimeHours'], teams[A]['capacityHours']), (300, 200))   # over capacity
        self.assertEqual((teams[B]['devTimeHours'], teams[B]['capacityHours']), (50, 400))    # within it
        self.assertEqual((teams[C]['storyCount'], teams[C]['capacityHours']), (0, None))      # no stories, no Team issue
        self.assertTrue(all('cf_related' in c['fields'] for c in client.calls if 'Story' in c['jql']))
        self.assertEqual(len(client.calls), 2)                                                  # one Team search, one Story search
        with db() as c: self.assertEqual(bb.read(c, '2603')['teams'], result['snapshot']['teams'])
        self.assertEqual(bb.get_response('/api/basket-balance?basket=2603', db)[1]['snapshot']['basket'], '2603')

    def test_legacy_disabled_mode_uses_jira(self):
        config = {'enabled': False, 'stageDays': [7] * 8, 'devWorkDays': 56}
        result = bb.capacities(config, '2603', LABEL, FIELDS, lambda *_: [team_issue('T-1', A, 200)])
        self.assertEqual(result[A]['capacityHours'], 200)
        self.assertIsNone(result[B]['capacityHours'])


class AccessTests(unittest.TestCase):
    def test_admin_only(self):
        self.assertEqual(route_requirement('GET', '/api/basket-balance'), ('manage_access', None))
        self.assertEqual(route_requirement('POST', '/api/jira/basket-balance'), ('manage_access', None))


if __name__ == '__main__':
    unittest.main()
