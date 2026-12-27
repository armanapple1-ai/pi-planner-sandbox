"""On-call script: prepare builds the plan and sends nothing; clear empties columns E/J per bank."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'automation'))
sys.path.insert(0, str(ROOT / 'tests'))
import automation_core as core
import oncall_onsite_with_archive as oncall
from automation_fixtures import RecorderOutlook, make_oncall_folder

SEPAH = 'سپه'
MELLAT = 'ملت'


def excel_registered():
    if os.name != 'nt':
        return False
    try:
        import winreg
        winreg.CloseKey(winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, 'Excel.Application'))
        return True
    except OSError:
        return False


class OncallTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.folder = make_oncall_folder(self.tmp / 'share')
        self.run_dir = self.tmp / 'run'

    def answers(self, banks):
        return {'release': '2603', 'live_date': '12 تیر', 'banks': banks}

    def prepare(self, banks, folder=None):
        return oncall.prepare(self.answers(banks), self.run_dir, folder or self.folder)

    def test_prepare_one_bank_matches_todays_emails(self):
        plan = self.prepare([SEPAH])
        self.assertEqual(plan['script'], 'oncall')
        emails = plan['emails']
        self.assertEqual([e['id'] for e in emails], ['e1', 'e2', 'e3'])
        manager = emails[0]
        self.assertEqual(manager['to'], ['manager@example.com'])
        self.assertEqual(manager['cc'], [])
        self.assertEqual(manager['subject'], 'گزارش تجمیعی آنکال / آنسایت - سپه')
        self.assertEqual(manager['group'], SEPAH)
        self.assertEqual(manager['label'], 'Manager · سپه')
        self.assertEqual(len(manager['attachments']), 1)
        self.assertTrue((self.run_dir / manager['attachments'][0]).is_file())
        self.assertEqual(manager['html_file'], 'email-1.html')
        card, core_mail = emails[1], emails[2]
        self.assertEqual(card['label'], 'Card.xlsx · سپه')
        self.assertEqual(card['to'], ['ali@example.com'])
        self.assertEqual(card['cc'], ['mellat-lead@example.com'])
        self.assertEqual(card['subject'], 'ریلیز 2603 بانک سپه 12 تیر')
        self.assertEqual(card['attachments'], [])
        self.assertEqual(core_mail['to'], ['maryam@example.com'])
        self.assertEqual(core_mail['cc'], ['sepah-lead@example.com', 'ops@example.com'])
        self.assertEqual(plan['blocked'], [])
        for e in emails:
            self.assertEqual(e['group'], SEPAH)
            self.assertTrue((self.run_dir / e['html_file']).read_text(encoding='utf-8'))
        self.assertEqual(len(plan['clear']), 1)
        entry = plan['clear'][0]
        self.assertEqual(entry['kind'], 'oncall-bank')
        self.assertEqual(entry['bank'], SEPAH)
        self.assertEqual(sorted(Path(f).name for f in entry['files']), ['Card.xlsx', 'Core.xlsx'])
        self.assertEqual(entry['requires'], ['e1', 'e2', 'e3'])
        self.assertEqual(sorted(Path(f['path']).name for f in plan['fingerprints']), ['Card.xlsx', 'Core.xlsx'])
        self.assertTrue(any('سپه' in s for s in plan['after_sending']))
        self.assertTrue(list((self.folder / 'archive').glob('*.xlsx')))
        core.write_plan(self.run_dir, plan)  # must be JSON serialisable

    def test_prepare_sends_nothing(self):
        with mock.patch.object(oncall, 'win32') as win32:
            self.prepare('all')
        win32.Dispatch.assert_not_called()

    def test_all_banks(self):
        plan = self.prepare('all')
        banks = [e['bank'] for e in plan['clear']]
        self.assertEqual(banks, sorted([MELLAT, SEPAH]))
        groups = [e['group'] for e in plan['emails']]
        self.assertEqual(set(groups), {MELLAT, SEPAH})
        # manager first for every bank, ids are sequential
        self.assertEqual([e['id'] for e in plan['emails']], ['e%d' % i for i in range(1, len(plan['emails']) + 1)])
        for entry in plan['clear']:
            ids = [e['id'] for e in plan['emails'] if e['group'] == entry['bank']]
            self.assertEqual(entry['requires'], ids)
            first = next(e for e in plan['emails'] if e['id'] == ids[0])
            self.assertTrue(first['label'].startswith('Manager'))

    def test_blocked_team_listed_and_bank_not_cleared(self):
        folder = make_oncall_folder(self.tmp / 'blockedshare', blocked=True)
        plan = oncall.prepare(self.answers('all'), self.run_dir, folder)
        self.assertEqual(len(plan['blocked']), 1)
        blocked = plan['blocked'][0]
        self.assertEqual(blocked['label'], 'Core-Test.xlsx · سپه')
        self.assertEqual(blocked['reason'], 'No valid To email in column C')
        self.assertEqual(blocked['consequence'], 'Columns E and J for سپه will not be cleared in any file.')
        self.assertFalse(any(e['label'].startswith('Core-Test') for e in plan['emails']))
        after = ' '.join(plan['after_sending'])
        self.assertNotIn('cleared for %s' % SEPAH, after.replace('NOT cleared for %s' % SEPAH, ''))
        self.assertIn('NOT cleared for %s' % SEPAH, after)
        self.assertIn('cleared for %s in' % MELLAT, after)
        all_ids = {e['id'] for e in plan['emails']}
        with mock.patch.object(oncall, 'reset_columns_e_and_j', return_value=[]) as reset:
            messages = oncall.clear(plan, all_ids)
        banks_cleared = [c.args[1] for c in reset.call_args_list]
        self.assertEqual(banks_cleared, [MELLAT])
        self.assertTrue(any(SEPAH in m for m in messages))

    def test_missing_bank_fails(self):
        with self.assertRaises(RuntimeError) as ctx:
            self.prepare(['بانک ناموجود'])
        self.assertEqual(str(ctx.exception), "Bank بانک ناموجود was not found in today's lists")

    def test_arabic_letters_match_bank(self):
        # a data bank written with Persian ی matches a typed Arabic ي (and the other way round)
        wb = load_workbook(str(self.folder / 'Card.xlsx'))
        ws = wb['Sheet1']
        for row in (2, 3):
            ws.cell(row=row, column=10).value = ws.cell(row=row, column=10).value.replace('ملت', 'ملی')
        ws['E2'].value = ws['E2'].value.replace('ملت', 'ملی')
        wb.save(str(self.folder / 'Card.xlsx'))
        wb.close()
        plan = self.prepare(['ملي '])
        self.assertEqual([e['bank'] for e in plan['clear']], ['ملی'])
        plan = self.prepare(['  سپه  ', 'ملی'])
        self.assertEqual([e['bank'] for e in plan['clear']], sorted(['ملی', SEPAH]))
        self.assertEqual(oncall.normalize_bank('  ملي   كارت '), 'ملی کارت')

    def test_invalid_answers_rejected(self):
        for bad in ({'release': '40a', 'live_date': '12 تیر', 'banks': 'all'},
                    {'release': '2603', 'live_date': 'C:\\x', 'banks': 'all'}):
            with self.assertRaises(RuntimeError):
                oncall.prepare(bad, self.run_dir, self.folder)

    def test_missing_folder_and_no_data(self):
        with self.assertRaises(RuntimeError):
            oncall.prepare(self.answers('all'), self.run_dir, self.tmp / 'nope')
        empty = self.tmp / 'empty'
        empty.mkdir()
        with self.assertRaises(RuntimeError):
            oncall.prepare(self.answers('all'), self.run_dir, empty)

    def test_folder_from_environment(self):
        with mock.patch.dict(os.environ, {'PI_AUTOMATION_ONCALL_FOLDER': str(self.folder)}):
            plan = oncall.prepare(self.answers([SEPAH]), self.run_dir)
        self.assertEqual(len(plan['emails']), 3)

    def test_clear_requires_all_bank_emails_sent(self):
        plan = self.prepare([SEPAH])
        with mock.patch.object(oncall, 'reset_columns_e_and_j', return_value=[]) as reset:
            messages = oncall.clear(plan, {'e1', 'e2'})
            self.assertEqual(reset.call_count, 0)
            self.assertTrue(messages)
            messages = oncall.clear(plan, {'e1', 'e2', 'e3'})
            self.assertEqual(reset.call_count, 1)
            self.assertEqual(messages, [])
            self.assertEqual(reset.call_args.args[1], SEPAH)

    def test_clear_reports_files_not_updated(self):
        plan = self.prepare([SEPAH])
        failed = [plan['clear'][0]['files'][0]]
        with mock.patch.object(oncall, 'reset_columns_e_and_j', return_value=failed):
            messages = oncall.clear(plan, {'e1', 'e2', 'e3'})
        self.assertEqual(len(messages), 1)
        self.assertIn(Path(failed[0]).name, messages[0])

    def test_send_and_clear_with_recorder(self):
        plan = self.prepare([SEPAH])
        core.write_plan(self.run_dir, plan)
        outlook = RecorderOutlook()
        results = core.send_emails(plan, self.run_dir, outlook)
        self.assertEqual(len(results), 3)
        self.assertTrue(all(r['ok'] for r in results))
        self.assertEqual(outlook.sent[0]['To'], 'manager@example.com')
        self.assertEqual(len(outlook.sent[0]['attachments']), 1)

    def test_bank_with_extra_internal_spaces_gets_its_rows(self):
        # The data says «بانک  سپه» (two spaces); the chosen «بانک سپه» must get that bank's emails.
        for name in ('Card.xlsx', 'Core.xlsx'):
            wb = load_workbook(str(self.folder / name))
            ws = wb['Sheet1']
            for row in range(2, ws.max_row + 1):
                for col in (5, 10):
                    value = ws.cell(row=row, column=col).value
                    if value:
                        ws.cell(row=row, column=col).value = value.replace(SEPAH, 'بانک  سپه')
            wb.save(str(self.folder / name))
            wb.close()
        plan = self.prepare(['بانک سپه'])
        self.assertEqual([e['bank'] for e in plan['clear']], ['بانک سپه'])
        self.assertEqual(len(plan['emails']), 3)
        self.assertEqual(plan['clear'][0]['data_names'], ['بانک  سپه'])
        with mock.patch.object(oncall, 'reset_columns_e_and_j', return_value=[]) as reset:
            self.assertEqual(oncall.clear(plan, {'e1', 'e2', 'e3'}), [])
        # the files are cleared with the name as it is written in them
        self.assertEqual([c.args[1] for c in reset.call_args_list], ['بانک  سپه'])

    def test_chosen_bank_without_rows_stops_prepare(self):
        with mock.patch.object(oncall, '_match_banks', return_value=[SEPAH, 'بانک گمشده']):
            with self.assertRaises(RuntimeError) as ctx:
                self.prepare([SEPAH])
        self.assertIn('بانک گمشده', str(ctx.exception))


    def respell(self, name, rows):
        """Rewrite columns E and J of the given rows of a team file: {row: {old bank: new spelling}}."""
        wb = load_workbook(str(self.folder / name))
        ws = wb['Sheet1']
        for row, names in rows.items():
            for col in (5, 10):
                value = ws.cell(row=row, column=col).value
                for old, spelt in names.items():
                    value = value.replace(old, spelt)
                ws.cell(row=row, column=col).value = value
        wb.save(str(self.folder / name))
        wb.close()

    def test_mixed_spellings_give_one_bank_each(self):
        # Two team files spell the same banks differently (Arabic ي/ك, a double space): one bank each, no
        # duplicate emails, one clear entry per bank that clears every spelling.
        mellat_ar, mellat_fa = 'بانک ملي', 'بانک ملی'
        sepah_two, sepah_kaf = 'بانک  سپه', 'بانك سپه'
        self.respell('Card.xlsx', {2: {MELLAT: mellat_ar, SEPAH: sepah_two}, 3: {MELLAT: mellat_fa}})
        self.respell('Core.xlsx', {2: {SEPAH: sepah_kaf}})
        plans = {'all': self.prepare('all')}
        self.run_dir = self.tmp / 'run2'
        plans['chosen'] = self.prepare(['بانک ملی', 'بانک سپه'])
        for how, plan in plans.items():
            banks = [e['bank'] for e in plan['clear']]
            self.assertEqual(len(banks), 2, how)
            self.assertEqual(sorted(oncall.normalize_bank(b) for b in banks), sorted(['بانک ملی', 'بانک سپه']), how)
            labels = [e['label'].split(' · ')[0] for e in plan['emails']]
            # Mellat: manager + Card; Sepah: manager + Card + Core. No email twice.
            self.assertEqual(sorted(labels), sorted(['Manager', 'Card.xlsx', 'Manager', 'Card.xlsx', 'Core.xlsx']), how)
            self.assertEqual(len({(e['label'], e['group']) for e in plan['emails']}), 5, how)
            names = {oncall.normalize_bank(e['bank']): e['data_names'] for e in plan['clear']}
            self.assertEqual(names['بانک ملی'], sorted([mellat_ar, mellat_fa]), how)
            self.assertEqual(names['بانک سپه'], sorted([sepah_two, sepah_kaf]), how)
            for entry in plan['clear']:
                ids = [e['id'] for e in plan['emails'] if e['group'] == entry['bank']]
                self.assertEqual(entry['requires'], ids, how)
        strip = lambda plan: [(e['label'], e['to'], e['cc'], e['subject']) for e in plan['emails']]
        self.assertEqual(strip(plans['all']), strip(plans['chosen']))
        self.assertEqual([(e['bank'], e['data_names']) for e in plans['all']['clear']],
                         [(e['bank'], e['data_names']) for e in plans['chosen']['clear']])

    def test_match_banks_dedupes_spellings(self):
        available = ['بانک  سپه', 'بانک سپه', 'بانک ملي', 'بانک ملی']
        self.assertEqual(len(oncall._match_banks('all', available)), 2)
        self.assertEqual(len(oncall._match_banks(['بانک ملی'], ['بانک ملي', 'بانک ملی'])), 1)


    @unittest.skipUnless(excel_registered(), 'Excel is not installed')
    def test_clear_with_excel(self):
        plan = self.prepare([SEPAH])
        ids = {e['id'] for e in plan['emails']}
        self.assertEqual(oncall.clear(plan, ids), [])
        card = load_workbook(str(self.folder / 'Card.xlsx'))
        ws = card['Sheet1']
        # Ali: سپه removed from J, the ملت line stays in E
        self.assertEqual(str(ws['J2'].value).strip(), MELLAT)
        self.assertEqual(str(ws['E2'].value).strip(), 'ملت | On call')
        self.assertEqual(ws['A2'].fill.start_color.rgb[-6:], 'FFD700')
        self.assertEqual(str(ws['J3'].value).strip(), MELLAT)  # Sara untouched
        card.close()
        core_wb = load_workbook(str(self.folder / 'Core.xlsx'))
        ws = core_wb['Sheet1']
        self.assertIn(ws['E2'].value, (None, ''))
        self.assertIn(ws['J2'].value, (None, ''))
        self.assertEqual(ws['A2'].fill.start_color.rgb[-6:], '92D050')
        core_wb.close()


if __name__ == '__main__':
    unittest.main()
