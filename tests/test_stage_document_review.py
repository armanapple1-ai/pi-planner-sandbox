import json
import sqlite3
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import access_store
import stage_plan_review as review


class BasketReview(unittest.TestCase):
    def setUp(self):
        self.c = sqlite3.connect(':memory:')
        self.addCleanup(self.c.close)
        access_store.ensure(self.c, {})
        for user in ['first','second','observer']:
            access_store.put_person(self.c,dict(username=user,roles=[],block=[],allow=[review.PERMISSION] if user!='observer' else []))
        self.c.execute('CREATE TABLE stories(key TEXT PRIMARY KEY,data TEXT)')
        self.c.execute("INSERT INTO stories VALUES ('A-1',?)",(json.dumps({'Basket':'2603'}),))
        review.migrate(self.c)
        self.c.commit()
        self.stages={'A-1':dict.fromkeys(review.FIELDS,'2603-03')}
        self.actor=patch.object(review,'load_owners',return_value=['admin'])
        self.actor.start()
        self.addCleanup(self.actor.stop)

    def call(self, fn, body, actor):
        with self.c:
            return fn(self.c,{'basket':'2603',**body},actor)

    def freeze(self,n,**extra):
        return self.call(review.snapshot,dict(stages=self.stages,number=n,**extra),'admin')

    def test_snapshot_keeps_entered_stages(self):
        confirmed = {'Basket': '2603', 'Analysis Stage': '2602-07', 'UX Stage': '2603-01'}
        with self.c:
            self.c.execute('UPDATE stories SET data=? WHERE key=?', (json.dumps(confirmed), 'A-1'))
        self.stages['A-1']['Analysis Stage'] = '2602-07'
        for value in (None, '2603-02'):
            with self.subTest(value=value):
                self.stages['A-1']['UX Stage'] = value
                with self.assertRaisesRegex(ValueError, 'entered in Jira is fixed'):
                    self.freeze(1)
                self.assertIsNone(review.latest(self.c, '2603'))
        self.stages['A-1']['UX Stage'] = '2603-01'
        self.stages['A-1']['Test Stage'] = '2602-06'
        with self.assertRaisesRegex(ValueError, 'Invalid snapshot stage'):
            self.freeze(1)
        self.stages['A-1']['Test Stage'] = '2603-04'
        frozen = self.freeze(1)
        self.assertEqual(frozen['stages'], self.stages)
        self.assertEqual(self.freeze(1), frozen)

        edit = {'key': 'A-1', 'field': 'UX Stage', 'stage': '2603-02'}
        with self.assertRaisesRegex(ValueError, 'entered in Jira is fixed'):
            self.call(review.review, {'edit': edit}, 'first')

        # A concurrent Jira refresh after snapshot 1 anchors the current stage for snapshot 2.
        with self.c:
            confirmed['Test Stage'] = '2603-05'
            self.c.execute('UPDATE stories SET data=? WHERE key=?', (json.dumps(confirmed), 'A-1'))
            elapsed = datetime.now(timezone.utc) - timedelta(days=3)
            self.c.execute('UPDATE stage_plan_snapshots SET created=?', (elapsed.isoformat(),))
        with self.assertRaisesRegex(ValueError, 'entered in Jira is fixed'):
            self.freeze(2)
        self.assertEqual(review.latest(self.c, '2603')['number'], 1)
        self.stages['A-1']['Test Stage'] = '2603-05'
        self.assertEqual(self.freeze(2)['stages'], self.stages)

    def test_approval_workflow(self):
        self.freeze(1)
        self.freeze(1)
        with self.assertRaisesRegex(ValueError,'three-day'): self.freeze(2)
        edit={'key':'A-1','field':'Dev Stage','stage':'2603-04'}
        self.call(review.review,{'edit':edit},'first')
        self.c.execute('UPDATE stage_plan_snapshots SET created=?',((datetime.now(timezone.utc)-timedelta(days=3)).isoformat(),))
        self.c.commit()
        self.stages['A-1']['Dev Stage']='2603-04'
        final=self.freeze(2,edits={'A-1':{'Dev Stage':'2603-04'}})
        self.assertEqual(final['pending'],['first','second'])
        with self.assertRaises(ValueError): self.call(review.review,{'approve':True},'observer')
        for _ in range(2): self.call(review.review,{'approve':True},'first')
        with self.assertRaises(ValueError): review.approved_values(self.c,'2603','A-1','admin')
        self.call(review.review,{'approve':True},'second')
        with self.assertRaises(ValueError): review.approved_values(self.c,'2603','A-1','second')
        self.assertEqual(review.approved_values(self.c,'2603','A-1','admin'),self.stages['A-1'])

if __name__=='__main__': unittest.main()
