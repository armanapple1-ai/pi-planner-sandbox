import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from basket_history import basket_events, read_log


class BasketMovementTests(unittest.TestCase):
    def test_repeated_visits_clear_transfer_and_creation(self):
        field = 'customfield_12'
        issue = {'key':'S-1','fields':{'created':'2026-01-01',field:None}}
        changes = [('2603 (ASSET-1)','26030'), ('26030','۲۶۰۳ (ASSET-1)'), ('2603',None)]
        log = [{'id':str(i),'created':f'2026-02-0{i}','items':[{'fieldId':field,'fromString':a,'toString':b}]}
               for i,(a,b) in enumerate(changes,1)]
        def events(complete):
            return [(e['date'],e['action']) for e in basket_events(issue,log[::-1],complete,field,'Basket','2603')]
        self.assertEqual(events(True), [('2026-01-01','Entered'),('2026-02-01','Exited'),
                                        ('2026-02-02','Entered'),('2026-02-03','Exited')])
        self.assertEqual(events(False),events(True)[1:])

    def test_truncated_search_reads_all_pages(self):
        client=Mock()
        client.request.side_effect=[{'startAt':0,'total':2,'values':[{'id':'1'}]},
                                    {'startAt':1,'total':2,'values':[{'id':'2'}]}]
        issue={'key':'S-1','changelog':{'total':2,'histories':[{'id':'2'}]}}
        warnings=[]
        self.assertEqual(read_log(issue,client,warnings),([{'id':'1'},{'id':'2'}],True))
        self.assertEqual(warnings,[])
