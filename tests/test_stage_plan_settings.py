"""Stage suggestion settings: defaults, validation, storage and who may change them. No Jira calls or live database."""
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import access_control
import edition
import jira_routes
import stage_plan_settings as plan_settings
from access_control import route_requirement
from jira_client import JiraError

CRITERIA = ['P01', 'P02', 'P03', 'P04', 'P05', 'P06']
RANGED = ['P02', 'P04', 'P05']


def database():
    c = sqlite3.connect(':memory:')
    c.row_factory = sqlite3.Row
    c.execute('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT)')
    return c


def frozen(source='history'):
    """Ranges as Settings › Stage suggestions sends them to be frozen: each criterion with where it came from."""
    return {name: {'lo': lo, 'hi': hi, 'source': source, 'sample': 34, 'baskets': ['2602', '2601']}
            for name, lo, hi in (('P02', 0, 120), ('P04', 2, 30), ('P05', 0.5, 24))}


class StagePlanSettingsTests(unittest.TestCase):
    def test_defaults_are_cc_01_to_06_cf_07_and_every_weight_100(self):
        saved = plan_settings.read(database())
        s = saved['settings']
        self.assertEqual([s['devFirstStage'], s['devLastStage'], s['testFirstStage'], s['testLastStage']], [1, 6, 2, 7])
        self.assertEqual(s['criteria'], {name: {'enabled': True, 'weight': 100} for name in CRITERIA})
        self.assertEqual(s['gapScores'], {'same': 0, 'one': 1, 'more': 0.5})
        self.assertEqual([saved['updatedAt'], saved['updatedBy']], [None, None])

    def test_defaults_include_overload_and_ranges(self):
        s = plan_settings.read(database())['settings']
        self.assertEqual(s['overloadFullAt'], 110)
        self.assertEqual(s['defaultRanges'], {'P02': {'lo': 0, 'hi': 200}, 'P04': {'lo': 0, 'hi': 40}, 'P05': {'lo': 0, 'hi': 40}})
        self.assertNotIn('normalization', s)
        self.assertNotIn('capacityScores', s)

    def test_old_saved_settings_still_load(self):
        c = database()
        old = {'settings': {'normalization': 'rank', 'capacityScores': {'veryHigh': 1, 'high': 1, 'medium': 1, 'low': 1, 'over': -0.5, 'far': -1},
                            'criteria': {'P02': {'enabled': True, 'weight': 40}}}, 'updatedBy': 'old'}
        c.execute('INSERT INTO metadata VALUES (?,?)', (plan_settings.KEY, json.dumps(old)))
        saved = plan_settings.read(c)
        s = saved['settings']
        self.assertEqual(s['criteria']['P02'], {'enabled': True, 'weight': 40}, 'what was saved before is kept')
        self.assertEqual(saved['updatedBy'], 'old', 'read as a saved value, not replaced by the defaults')
        self.assertNotIn('normalization', s)
        self.assertNotIn('capacityScores', s)
        self.assertEqual([s['overloadFullAt'], s['defaultRanges']['P02']], [110, {'lo': 0, 'hi': 200}], 'the new settings start at their defaults')
        self.assertNotIn('normalization', plan_settings.save(c, old['settings'], 'alex')['settings'], 'saving drops the old keys too')

    def test_invalid_overload_and_ranges_are_refused(self):
        overload = 'Overload costs one full weight at must be a whole number from 101 to 300.'
        for value in (100, 301, 150.5, True, float('nan'), float('inf'), '110'):
            with self.subTest(overloadFullAt=value):
                with self.assertRaises(ValueError) as caught:
                    plan_settings.normalize({'overloadFullAt': value})
                self.assertEqual(str(caught.exception), overload)
        for name in ('P02', 'P04', 'P05'):
            for value in ({'lo': 10, 'hi': 10}, {'lo': -1, 'hi': 5}, {'lo': 0, 'hi': 10001}, {'lo': 20, 'hi': 5}, {'lo': '0', 'hi': 5},
                          {'lo': False, 'hi': 5}, {'lo': 0, 'hi': float('nan')}, 'wide'):
                with self.subTest(name=name, range=value):
                    with self.assertRaises(ValueError) as caught:
                        plan_settings.normalize({'defaultRanges': {name: value}})
                    self.assertEqual(str(caught.exception), f'The {name} default range needs a low below its high, from 0 to 10000 hours.')
        with self.assertRaisesRegex(ValueError, 'default ranges'):
            plan_settings.normalize({'defaultRanges': [1]})
        s = plan_settings.normalize({'overloadFullAt': 101, 'defaultRanges': {'P02': {'lo': 0.5, 'hi': 10000}, 'P04': {'hi': 12.5}}})
        self.assertEqual([s['overloadFullAt'], s['defaultRanges']], [101, {'P02': {'lo': 0.5, 'hi': 10000}, 'P04': {'lo': 0, 'hi': 12.5}, 'P05': {'lo': 0, 'hi': 40}}],
                         'the limits are allowed, hours need not be whole, and a range not sent keeps its default')
        self.assertEqual(plan_settings.normalize({'overloadFullAt': 300})['overloadFullAt'], 300)

    def test_saved_settings_are_read_back_with_who_changed_them(self):
        c = database()
        c.execute("INSERT INTO metadata VALUES ('full_view','1')")
        body = {'devFirstStage': 2, 'devLastStage': 5, 'testFirstStage': 3, 'testLastStage': 8,
                'criteria': {'P02': {'enabled': False, 'weight': 40}, 'P06': {'weight': 0}},
                'gapScores': {'same': -1}, 'overloadFullAt': 150, 'defaultRanges': {'P04': {'lo': 5, 'hi': 60}}}
        result = plan_settings.save(c, body, 'alex')
        self.assertEqual(result, plan_settings.read(c))
        s = result['settings']
        self.assertEqual([s['devFirstStage'], s['devLastStage'], s['testFirstStage'], s['testLastStage']], [2, 5, 3, 8])
        self.assertEqual(s['criteria']['P02'], {'enabled': False, 'weight': 40})
        self.assertEqual(s['criteria']['P06'], {'enabled': True, 'weight': 0}, 'what was not sent keeps its default')
        self.assertEqual(s['criteria']['P01'], {'enabled': True, 'weight': 100})
        self.assertEqual(s['gapScores'], {'same': -1, 'one': 1, 'more': 0.5})
        self.assertEqual(s['overloadFullAt'], 150)
        self.assertEqual(s['defaultRanges'], {'P02': {'lo': 0, 'hi': 200}, 'P04': {'lo': 5, 'hi': 60}, 'P05': {'lo': 0, 'hi': 40}})
        self.assertEqual(result['updatedBy'], 'alex')
        self.assertRegex(result['updatedAt'], r'^\d{4}-\d{2}-\d{2}T')
        self.assertEqual(c.execute("SELECT value FROM metadata WHERE key='full_view'").fetchone()[0], '1')
        self.assertEqual(c.execute('SELECT COUNT(*) FROM metadata').fetchone()[0], 2)

    def test_a_second_save_replaces_the_first(self):
        c = database()
        plan_settings.save(c, {'devLastStage': 4}, 'a')
        result = plan_settings.save(c, {'devLastStage': 5}, 'b')
        self.assertEqual([result['settings']['devLastStage'], result['updatedBy']], [5, 'b'])

    def test_invalid_settings_are_refused_and_nothing_is_stored(self):
        cases = [
            ('not an object', ['x'], 'object'),
            ('weight above 100', {'criteria': {'P02': {'weight': 101}}}, 'P02'),
            ('negative weight', {'criteria': {'P03': {'weight': -1}}}, 'P03'),
            ('fractional weight', {'criteria': {'P04': {'weight': 1.5}}}, 'P04'),
            ('true is not a weight', {'criteria': {'P05': {'weight': True}}}, 'P05'),
            ('switch must be on or off', {'criteria': {'P06': {'enabled': 'yes'}}}, 'P06'),
            ('criteria must be an object', {'criteria': [1]}, 'criteria'),
            ('stage 0', {'devFirstStage': 0}, 'stage'),
            ('stage 9', {'testLastStage': 9}, 'stage'),
            ('stage as text', {'devLastStage': '6'}, 'stage'),
            ('Dev range backwards', {'devFirstStage': 5, 'devLastStage': 4}, 'CC'),
            ('Test range backwards', {'testFirstStage': 6, 'testLastStage': 5}, 'CF'),
            ('CF before the CC range', {'devFirstStage': 4, 'devLastStage': 6, 'testFirstStage': 2, 'testLastStage': 3}, 'CF'),
            ('gap score as text', {'gapScores': {'one': 'high'}}, 'score'),
            ('gap score out of bounds', {'gapScores': {'more': -11}}, 'score'),
            ('not a number', {'gapScores': {'same': float('nan')}}, 'score'),
            ('gap scores must be an object', {'gapScores': [1]}, 'gap scores'),
            ('overload at 100 %', {'overloadFullAt': 100}, 'Overload'),
            ('range backwards', {'defaultRanges': {'P05': {'lo': 30, 'hi': 20}}}, 'P05'),
        ]
        for name, body, word in cases:
            with self.subTest(name):
                c = database()
                with self.assertRaisesRegex(ValueError, word):
                    plan_settings.save(c, body, 'alex')
                self.assertEqual(c.execute('SELECT COUNT(*) FROM metadata').fetchone()[0], 0)

    def test_damaged_or_older_stored_values_fall_back_to_defaults(self):
        defaults = plan_settings.read(database())['settings']
        for stored in ['not json', json.dumps([1, 2]), json.dumps({'settings': {'devLastStage': 99}})]:
            with self.subTest(stored):
                c = database()
                c.execute('INSERT INTO metadata VALUES (?,?)', (plan_settings.KEY, stored))
                self.assertEqual(plan_settings.read(c)['settings'], defaults)
        c = database()
        c.execute('INSERT INTO metadata VALUES (?,?)', (plan_settings.KEY, json.dumps({'settings': {'devLastStage': 5}, 'updatedBy': 'old'})))
        saved = plan_settings.read(c)
        self.assertEqual([saved['settings']['devLastStage'], saved['settings']['testLastStage'], saved['updatedBy']], [5, 7, 'old'],
                         'a value saved before a setting existed is completed with that setting’s default')

    def test_defaults_cannot_be_changed_through_a_returned_copy(self):
        plan_settings.read(database())['settings']['criteria']['P01']['weight'] = 1
        self.assertEqual(plan_settings.read(database())['settings']['criteria']['P01']['weight'], 100)
        damaged = database()
        damaged.execute('INSERT INTO metadata VALUES (?,?)', (plan_settings.KEY, 'not json'))
        plan_settings.read(damaged)['settings']['criteria']['P01']['weight'] = 1
        self.assertEqual(plan_settings.read(damaged)['settings']['criteria']['P01']['weight'], 100, 'also when the stored value is damaged')

    def test_only_admins_change_them_and_the_temporary_edition_keeps_the_route(self):
        self.assertEqual(route_requirement('POST', '/api/stage-plan-settings'), ('manage_access', None))
        self.assertIsNone(route_requirement('GET', '/api/stage-plan-settings'), 'they are read with the workspace')
        with patch.object(edition, 'ACTIVE', True):
            self.assertTrue(edition.allowed('POST', '/api/stage-plan-settings'))
            self.assertTrue(edition.allowed('POST', '/api/stage-plan-ranges'), 'freezing ranges belongs with the settings')


class StagePlanRangesTests(unittest.TestCase):
    """Ranges an admin freezes for a basket: one shared metadata value, a basket entry always complete."""

    def database(self):
        c = database()
        self.addCleanup(c.close)
        return c

    def test_ranges_freeze_and_clear(self):
        c = self.database()
        self.assertEqual(plan_settings.read_ranges(c), {}, 'nothing frozen: the ranges are calculated')
        plan_settings.save_ranges(c, {'basket': '2602', 'ranges': frozen('basket')}, 'b')
        result = plan_settings.save_ranges(c, {'basket': '2603', 'ranges': frozen()}, 'alex')
        self.assertEqual(result, plan_settings.read_ranges(c))
        entry = result['2603']
        self.assertEqual({name: entry[name] for name in RANGED}, frozen())
        self.assertEqual(entry['frozenBy'], 'alex')
        self.assertRegex(entry['frozenAt'], r'^\d{4}-\d{2}-\d{2}T')
        self.assertEqual(sorted(entry), sorted(RANGED + ['frozenAt', 'frozenBy']))
        self.assertEqual([result['2602']['frozenBy'], result['2602']['P02']['source']], ['b', 'basket'], 'another basket is kept')
        result = plan_settings.save_ranges(c, {'basket': '2603', 'ranges': None}, 'alex')
        self.assertNotIn('2603', result, 'ranges: null removes that basket, overrides included')
        self.assertEqual(result['2602']['P02']['source'], 'basket', 'another basket is kept')
        self.assertEqual(plan_settings.read_ranges(c), result)
        self.assertEqual(plan_settings.save_ranges(c, {'basket': '2609', 'ranges': None}, 'alex'), result, 'clearing a basket with nothing frozen changes nothing')
        self.assertIsNone(plan_settings.read(c)['updatedBy'], 'the stage suggestion settings are a separate value')

    def test_ranges_keep_only_what_they_describe(self):
        c = self.database()
        sent = frozen('admin')
        sent['P02'].update({'sample': 7.0, 'note': 'typed'})
        sent['P01'] = {'lo': 0, 'hi': 1, 'source': 'admin', 'sample': 0, 'baskets': []}
        entry = plan_settings.save_ranges(c, {'basket': ' 2603 ', 'ranges': sent, 'frozenBy': 'someone else'}, 'alex')['2603']
        self.assertEqual(entry['P02'], {'lo': 0, 'hi': 120, 'source': 'admin', 'sample': 7, 'baskets': ['2602', '2601']})
        self.assertIsInstance(entry['P02']['sample'], int)
        self.assertNotIn('P01', entry)
        self.assertEqual(entry['frozenBy'], 'alex', 'who froze them is the signed-in account, never the request body')
        again = plan_settings.save_ranges(c, {'basket': '2603', 'ranges': frozen()}, 'b')['2603']
        self.assertEqual([again['P02']['source'], again['frozenBy']], ['history', 'b'], 'freezing again replaces the whole entry')

    def test_ranges_route_refuses_invalid_entries(self):
        def changed(name, **values):
            ranges = frozen()
            ranges[name] = {**ranges[name], **values}
            return {'basket': '2603', 'ranges': ranges}
        missing = 'Ranges must include P02, P04 and P05.'
        low_high = 'The {} range needs a low below its high, from 0 to 10000 hours.'
        cases = [
            ('missing P05', {'basket': '2603', 'ranges': {name: entry for name, entry in frozen().items() if name != 'P05'}}, missing),
            ('P05 null', {'basket': '2603', 'ranges': {**frozen(), 'P05': None}}, missing),
            ('ranges not sent', {'basket': '2603'}, missing),
            ('ranges not an object', {'basket': '2603', 'ranges': [1]}, missing),
            ('lo == hi', changed('P04', lo=30, hi=30), low_high.format('P04')),
            ('hi above 10000', changed('P02', hi=10001), low_high.format('P02')),
            ('lo not a number', changed('P05', lo=float('nan')), low_high.format('P05')),
            ('hi infinite', changed('P05', hi=float('inf')), low_high.format('P05')),
            ('lo negative', changed('P02', lo=-1), low_high.format('P02')),
            ('lo above hi', changed('P04', lo=31), low_high.format('P04')),
            ('lo as text', changed('P02', lo='0'), low_high.format('P02')),
            ('lo as a switch', changed('P02', lo=False), low_high.format('P02')),
            ('hi not sent', {'basket': '2603', 'ranges': {**frozen(), 'P04': {'lo': 0, 'source': 'admin', 'sample': 0, 'baskets': []}}}, low_high.format('P04')),
            ('entry not an object', {'basket': '2603', 'ranges': {**frozen(), 'P02': 'wide'}}, low_high.format('P02')),
            ('unknown source', changed('P02', source='guess'), 'The P02 range source must be history, basket, default or admin.'),
            ('negative sample', changed('P04', sample=-1), 'The P04 range sample must be a whole number of 0 or more.'),
            ('fractional sample', changed('P04', sample=1.5), 'The P04 range sample must be a whole number of 0 or more.'),
            ('sample as a switch', changed('P04', sample=True), 'The P04 range sample must be a whole number of 0 or more.'),
            ('baskets as text', changed('P05', baskets='2602'), 'The P05 range baskets must be a list of basket names.'),
            ('basket numbers', changed('P05', baskets=[2602]), 'The P05 range baskets must be a list of basket names.'),
            ('empty basket', {'basket': '', 'ranges': frozen()}, 'Choose a basket first.'),
            ('blank basket', {'basket': '  ', 'ranges': None}, 'Choose a basket first.'),
            ('no basket', {'ranges': frozen()}, 'Choose a basket first.'),
            ('basket as a number', {'basket': 2603, 'ranges': frozen()}, 'Choose a basket first.'),
            ('body not an object', ['2603'], 'Choose a basket first.'),
        ]
        for name, body, message in cases:
            with self.subTest(name):
                c = self.database()
                kept = plan_settings.save_ranges(c, {'basket': '2603', 'ranges': frozen('basket')}, 'b')
                with self.assertRaises(ValueError) as caught:
                    plan_settings.save_ranges(c, body, 'alex')
                self.assertEqual(str(caught.exception), message)
                self.assertEqual(plan_settings.read_ranges(c), kept, 'nothing is stored')

    def test_damaged_stored_ranges_are_left_out(self):
        for stored in ['not json', json.dumps([1, 2]), json.dumps('2603')]:
            with self.subTest(stored):
                c = self.database()
                c.execute('INSERT INTO metadata VALUES (?,?)', (plan_settings.RANGES_KEY, stored))
                self.assertEqual(plan_settings.read_ranges(c), {})
        c = self.database()
        good = {**frozen(), 'frozenAt': '2026-11-30T08:00:00+00:00', 'frozenBy': 'alex'}
        backwards = {**frozen(), 'P04': {**frozen()['P04'], 'lo': 50}, 'frozenAt': '2026-11-30T08:00:00+00:00', 'frozenBy': 'alex'}
        c.execute('INSERT INTO metadata VALUES (?,?)', (plan_settings.RANGES_KEY,
                  json.dumps({'2603': good, '2602': backwards, '2601': {'P02': frozen()['P02']}, '2600': 'wide'})))
        self.assertEqual(plan_settings.read_ranges(c), {'2603': good}, 'an entry that no longer validates is calculated again')
        self.assertEqual(sorted(plan_settings.save_ranges(c, {'basket': '2604', 'ranges': frozen()}, 'alex')), ['2603', '2604'])

    def test_ranges_route_needs_manage_access(self):
        self.assertEqual(route_requirement('POST', '/api/stage-plan-ranges'), route_requirement('POST', '/api/stage-plan-settings'))
        self.assertEqual(route_requirement('POST', '/api/stage-plan-ranges'), ('manage_access', None))
        self.assertIsNone(route_requirement('GET', '/api/stage-plan-ranges'), 'they are read with the workspace')
        self.assertIn(('POST', '/api/stage-plan-ranges'), access_control.SUGGESTION_ROUTES)

    def test_ranges_route_refuses_everyone_but_the_admin(self):
        handler = SimpleNamespace(path='/api/stage-plan-ranges')
        for suggestions in (False, True):
            access = {'username': 'x', 'permissions': list(access_control.ALL_IDS), 'suggestions': suggestions}
            with self.subTest(suggestions=suggestions), \
                 patch.object(jira_routes, 'current_session', return_value={'client': object(), 'info': {'username': 'x'}}), \
                 patch.object(jira_routes, 'revalidate', return_value=None), \
                 patch.object(access_control, 'access_for', return_value=access):
                if suggestions:
                    self.assertTrue(access_control.authorize(handler, 'POST', None)['suggestions'])
                    continue
                with self.assertRaises(JiraError) as refused:
                    access_control.authorize(handler, 'POST', None)
                self.assertEqual((refused.exception.status, refused.exception.code), (403, 'ACCESS_DENIED'), 'Manage access alone is not enough')


class StagePlanSettingsServerTests(unittest.TestCase):
    """The save route and the workspace payload, through the server's own request handling on a throwaway database."""

    def setUp(self):
        import hosting
        import server
        self.server = server
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        policy = root / 'owners.json'
        policy.write_text('{"owners":["a"]}', encoding='utf-8')
        for started in (patch.object(server, 'DB', root / 'planner.sqlite3'), patch.dict(os.environ, {'PI_PLANNER_ACCESS_POLICY': str(policy)}),
                        patch.object(hosting, 'ACTIVE', False), patch('jira_visibility.require_visible', return_value=None)):
            started.start()
            self.addCleanup(started.stop)
        server.initialize()

    def handler(self, path, body=None, admin=True):
        raw = json.dumps(body).encode() if body is not None else b''
        handler = object.__new__(self.server.Handler)
        handler.path = path
        handler.headers = {'Content-Type': 'application/json', 'Content-Length': str(len(raw))} if body is not None else {}
        handler.rfile = io.BytesIO(raw)
        handler.perf_bytes = 0
        handler.local_request = lambda: True
        handler.jira_session = {'info': {'username': 'a', 'fields': [], 'writeMapping': {}}, 'client': None}
        replies = []
        handler.reply = lambda status, payload: replies.append((status, payload))
        with patch('access_control.authorize', return_value={'username': 'a', 'suggestions': admin}):
            handler.post_request() if body is not None else handler.get_request()
        return replies[-1]

    def test_workspace_carries_the_defaults_then_what_an_admin_saved(self):
        status, payload = self.handler('/api/data')
        self.assertEqual(status, 200)
        before = payload['stagePlanSettings']
        self.assertEqual([before['settings']['devFirstStage'], before['settings']['devLastStage'], before['settings']['testLastStage'], before['updatedBy']], [1, 6, 7, None])
        status, payload = self.handler('/api/stage-plan-settings', {'settings': {'devLastStage': 5, 'criteria': {'P02': {'weight': 40}}}})
        self.assertEqual(status, 200)
        self.assertEqual(payload['stagePlanSettings']['settings']['criteria']['P02'], {'enabled': True, 'weight': 40})
        status, payload = self.handler('/api/data')
        after = payload['stagePlanSettings']
        self.assertEqual([after['settings']['devLastStage'], after['settings']['criteria']['P02']['weight'], after['settings']['criteria']['P01']['weight'], after['updatedBy']],
                         [5, 40, 100, 'a'], 'saved for everyone who reads the workspace next')

    def test_only_the_admin_receives_them_with_the_workspace(self):
        status, payload = self.handler('/api/data', admin=False)
        self.assertEqual(status, 200)
        self.assertIsNone(payload['stagePlanSettings'], 'suggestions are for the admin only')

    def test_invalid_settings_are_answered_with_the_reason_and_not_saved(self):
        for body in ({'settings': {'criteria': {'P02': {'weight': 500}}}}, {'settings': None}, {}):
            with self.subTest(body):
                status, payload = self.handler('/api/stage-plan-settings', body)
                self.assertEqual(status, 400)
                self.assertTrue(payload['error'])
        self.assertIsNone(self.handler('/api/data')[1]['stagePlanSettings']['updatedBy'])

    def test_workspace_carries_the_frozen_ranges_then_clears_them(self):
        status, payload = self.handler('/api/data')
        self.assertEqual((status, payload['stagePlanRanges']), (200, {}), 'nothing frozen yet')
        status, payload = self.handler('/api/stage-plan-ranges', {'basket': '2603', 'ranges': frozen()})
        self.assertEqual((status, payload['message']), (200, 'Ranges frozen for basket 2603.'))
        self.assertEqual([payload['stagePlanRanges']['2603']['P04'], payload['stagePlanRanges']['2603']['frozenBy']], [frozen()['P04'], 'a'])
        after = self.handler('/api/data')[1]['stagePlanRanges']
        self.assertEqual(after, payload['stagePlanRanges'], 'frozen for everyone with suggestions who reads the workspace next')
        self.assertIsNone(self.handler('/api/data', admin=False)[1]['stagePlanRanges'], 'suggestions are for the admin only')
        status, payload = self.handler('/api/stage-plan-ranges', {'basket': '2603', 'ranges': None})
        self.assertEqual((status, payload), (200, {'message': 'Ranges cleared for basket 2603.', 'stagePlanRanges': {}}))
        self.assertEqual(self.handler('/api/data')[1]['stagePlanRanges'], {})

    def test_invalid_ranges_are_answered_with_the_reason_and_not_saved(self):
        broken = frozen()
        broken['P02'] = {**broken['P02'], 'hi': 0}
        for body, message in (({'basket': '2603', 'ranges': broken}, 'The P02 range needs a low below its high, from 0 to 10000 hours.'),
                              ({'basket': '', 'ranges': frozen()}, 'Choose a basket first.'), ([], 'Choose a basket first.')):
            with self.subTest(body):
                self.assertEqual(self.handler('/api/stage-plan-ranges', body), (400, {'error': message}))
        self.assertEqual(self.handler('/api/data')[1]['stagePlanRanges'], {})


if __name__ == '__main__':
    unittest.main()
