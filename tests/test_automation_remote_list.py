"""Remote list scripts: prepare builds the plan and sends nothing; clear empties columns C-D."""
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
import remote_list
from automation_fixtures import RecorderOutlook, make_remote_share

FOLDERS = ['team-A-Platform', 'team-WebPortal', 'team-ApiGateway', 'team-Payments', 'team-Missing']


def rows_of(path, sheet=None):
    wb = load_workbook(str(path), data_only=True)
    ws = wb[sheet] if sheet else wb.active
    rows = [list(r) for r in ws.iter_rows(values_only=True)]
    wb.close()
    return rows


class RemoteListTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.share = make_remote_share(self.tmp / 'share')
        self.run_dir = self.tmp / 'run'

    def prepare(self, kind):
        return remote_list.prepare(kind, self.run_dir, base_path=self.share, folders=FOLDERS)

    def test_daily_and_weekend_file_matching(self):
        folder = self.share / 'team-Payments'
        self.assertEqual(remote_list.find_list_file(folder, 'daily').name, 'payments-remote-list.xlsx')
        self.assertEqual(remote_list.find_list_file(folder, 'weekend').name, 'payments-weekend-remote list.xlsx')
        other = self.tmp / 'other'
        other.mkdir()
        (other / 'Team_Remote_List.XLSM').write_bytes(b'x')
        self.assertEqual(remote_list.find_list_file(other, 'daily').name, 'Team_Remote_List.XLSM')
        self.assertIsNone(remote_list.find_list_file(other, 'weekend'))
        self.assertIsNone(remote_list.find_list_file(self.tmp / 'nope', 'daily'))

    def test_two_matches_fail_naming_both(self):
        folder = self.tmp / 'two'
        folder.mkdir()
        (folder / 'a-remote-list.xlsx').write_bytes(b'x')
        (folder / 'b-Remote-List.xlsx').write_bytes(b'x')
        with self.assertRaises(remote_list.AmbiguousListFile) as ctx:
            remote_list.find_list_file(folder, 'daily')
        self.assertIn('a-remote-list.xlsx', str(ctx.exception))
        self.assertIn('b-Remote-List.xlsx', str(ctx.exception))

    def test_weekend_prepare_matches_todays_email(self):
        plan = self.prepare('weekend')
        self.assertEqual(plan['script'], 'weekend-remote')
        self.assertEqual(len(plan['emails']), 1)
        email = plan['emails'][0]
        self.assertEqual(email['id'], 'e1')
        self.assertEqual(email['label'], 'Weekend remote list')
        self.assertIsNone(email['group'])
        self.assertEqual(email['to'], ['manager@example.com'])
        self.assertEqual(email['cc'], [])
        self.assertEqual(email['subject'], 'لیست دورکاری آخر هفته')
        self.assertEqual(email['html_file'], 'email-1.html')
        self.assertEqual(email['attachments'], ['Combine.xlsx'])
        self.assertEqual(plan['blocked'], [])
        self.assertEqual(rows_of(self.run_dir / 'Combine.xlsx'), [
            ['لاین', 'تیم', 'نام و نام خانوادگی', 'علت'],
            ['پلتفرم', 'A-Platform', 'علی رضایی', 'بیماری'],
            ['کانال', 'WebPortal', 'سارا احمدی', 'مأموریت'],
        ])
        html = (self.run_dir / 'email-1.html').read_text(encoding='utf-8')
        self.assertIn('لیست دورکاری آخر هفته تقدیم حضورتان می گردد', html)
        self.assertIn('با سلام و درود', html)
        self.assertEqual((self.run_dir / 'plan.json').exists(), False)  # prepare does not write the plan

    def test_daily_subject(self):
        plan = self.prepare('daily')
        self.assertEqual(plan['script'], 'daily-remote')
        self.assertEqual(plan['emails'][0]['subject'], 'لیست دورکاری روزانه')
        self.assertEqual(plan['emails'][0]['label'], 'Daily remote list')
        html = (self.run_dir / 'email-1.html').read_text(encoding='utf-8')
        self.assertIn('لیست دورکاری روزانه تقدیم حضورتان می\u200cگردد', html)
        self.assertEqual(rows_of(self.run_dir / 'Combine.xlsx')[1:], [
            ['درگاه', 'ApiGateway', 'رضا کریمی', 'دورکاری'],
            ['پرداخت', 'Payments', 'مریم صادقی', 'روزانه'],
        ])

    def test_plan_schema_and_fingerprints(self):
        plan = self.prepare('weekend')
        for key in ('version', 'run_id', 'script', 'trigger', 'occurrence', 'prepared_at', 'answers',
                    'emails', 'blocked', 'clear', 'after_sending', 'fingerprints'):
            self.assertIn(key, plan)
        self.assertEqual(plan['trigger'], 'run-now')
        self.assertEqual(len(plan['fingerprints']), 3)  # A-Platform, WebPortal, Payments weekend
        self.assertEqual(len(plan['clear']), 3)
        self.assertEqual(plan['clear'][0]['kind'], 'remote-columns')
        self.assertEqual(plan['clear'][0]['sheet'], 'List')
        self.assertEqual(plan['clear'][0]['columns'], [3, 4])
        self.assertEqual(plan['after_sending'], ['Columns C and D are cleared in 3 team files.'])
        self.assertEqual(core.changed_files(plan['fingerprints']), [])

    def test_prepare_writes_nothing_to_share(self):
        before = {str(p): core.fingerprint([p])[0]['sha256'] for p in self.share.rglob('*.xlsx')}
        self.prepare('weekend')
        self.prepare('daily')
        after = {str(p): core.fingerprint([p])[0]['sha256'] for p in self.share.rglob('*.xlsx')}
        self.assertEqual(before, after)
        self.assertEqual(sorted(p.name for p in self.share.rglob('*') if p.is_file()),
                         sorted(Path(k).name for k in before))

    def test_clear_empties_c_and_d_keeps_a_b(self):
        plan = self.prepare('weekend')
        failed = remote_list.clear(plan)
        self.assertEqual(failed, [])
        rows = rows_of(self.share / 'team-A-Platform' / 'A-Platform-Weekend-Remote-List.xlsx', 'List')
        self.assertEqual(rows[0], ['لاین', 'تیم', 'نام و نام خانوادگی', 'علت'])
        self.assertEqual(rows[1], ['پلتفرم', 'A-Platform', None, None])
        self.assertEqual(rows[2], ['پلتفرم', 'A-Platform', None, None])
        # a daily file is not part of a weekend clear
        daily = rows_of(self.share / 'team-ApiGateway' / 'ApiGateway-Daily-Remote-List.xlsx', 'List')
        self.assertEqual(daily[1][2], 'رضا کریمی')

    def test_clear_reports_locked_file(self):
        plan = self.prepare('weekend')
        locked = str(self.share / 'team-WebPortal' / 'WebPortal-Weekend-Remote-List.xlsx')
        real_load = remote_list.load_workbook

        class Locked:
            def __init__(self, wb):
                self._wb = wb

            def __getattr__(self, name):
                return getattr(self._wb, name)

            def save(self, path):
                raise PermissionError('file is open in Excel')

        def fake_load(path, *a, **kw):
            wb = real_load(path, *a, **kw)
            return Locked(wb) if str(path) == locked else wb

        with mock.patch.object(remote_list, 'load_workbook', fake_load):
            failed = remote_list.clear(plan)
        self.assertEqual(len(failed), 1)
        self.assertIn('WebPortal-Weekend-Remote-List.xlsx', failed[0])
        self.assertEqual(rows_of(self.share / 'team-WebPortal' / 'WebPortal-Weekend-Remote-List.xlsx', 'List')[1][2], 'سارا احمدی')
        self.assertIsNone(rows_of(self.share / 'team-A-Platform' / 'A-Platform-Weekend-Remote-List.xlsx', 'List')[1][2])

    def test_no_valid_rows_raises(self):
        empty = self.tmp / 'empty'
        empty.mkdir()
        with self.assertRaises(RuntimeError) as ctx:
            remote_list.prepare('daily', self.run_dir, base_path=empty, folders=['team-A-Platform'])
        self.assertIn('No valid rows', str(ctx.exception))

    def test_unavailable_source_raises(self):
        with self.assertRaises(RuntimeError) as ctx:
            remote_list.prepare('daily', self.run_dir, base_path=self.tmp / 'gone', folders=FOLDERS)
        self.assertIn('Source folder unavailable', str(ctx.exception))

    def test_base_path_env_override(self):
        with mock.patch.dict(os.environ, {'PI_AUTOMATION_REMOTE_BASE': 'X:/fake'}):
            self.assertEqual(remote_list.default_base_path(), 'X:/fake')
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('PI_AUTOMATION_REMOTE_BASE', None)
            self.assertEqual(remote_list.default_base_path(), r'C:\SampleShares\APM\Remote List')
        self.assertEqual(len(remote_list.FOLDERS), 12)

    def test_prepare_fails_on_ambiguous_files(self):
        folder = self.share / 'team-WebPortal'
        (folder / 'Other-Weekend-Remote-List.xlsx').write_bytes(b'x')
        with self.assertRaises(RuntimeError) as ctx:
            self.prepare('weekend')
        self.assertIn('WebPortal-Weekend-Remote-List.xlsx', str(ctx.exception))
        self.assertIn('Other-Weekend-Remote-List.xlsx', str(ctx.exception))

    def test_prepare_fails_on_unreadable_team_file(self):
        bad = self.share / 'team-ApiGateway' / 'X-Weekend-Remote-List.xlsx'
        bad.write_bytes(os.urandom(64))
        before = {str(p): core.fingerprint([p])[0]['sha256'] for p in self.share.rglob('*.xlsx')}
        with self.assertRaises(RuntimeError) as ctx:
            self.prepare('weekend')
        self.assertIn(str(bad), str(ctx.exception))
        after = {str(p): core.fingerprint([p])[0]['sha256'] for p in self.share.rglob('*.xlsx')}
        self.assertEqual(before, after)

    def test_full_flow_with_recorder(self):
        plan = self.prepare('weekend')
        outlook = RecorderOutlook()
        results = core.send_emails(plan, self.run_dir, outlook=outlook)
        self.assertEqual([r['ok'] for r in results], [True])
        self.assertEqual(len(outlook.sent), 1)
        sent = outlook.sent[0]
        self.assertEqual(sent['To'], 'manager@example.com')
        self.assertEqual(sent['Subject'], 'لیست دورکاری آخر هفته')
        self.assertTrue(sent['attachments'][0].endswith('Combine.xlsx'))
        self.assertIn('تقدیم حضورتان', sent['HTMLBody'])
        self.assertEqual(remote_list.clear(plan), [])
        rows = rows_of(self.share / 'team-WebPortal' / 'WebPortal-Weekend-Remote-List.xlsx', 'List')
        self.assertEqual(rows[1], ['کانال', 'WebPortal', None, None])

    def test_fingerprint_detects_change_after_prepare(self):
        plan = self.prepare('weekend')
        path = self.share / 'team-WebPortal' / 'WebPortal-Weekend-Remote-List.xlsx'
        wb = load_workbook(str(path))
        wb['List']['C2'] = 'تغییر'
        wb.save(str(path))
        self.assertEqual([Path(p).name for p in core.changed_files(plan['fingerprints'])],
                         ['WebPortal-Weekend-Remote-List.xlsx'])


    def test_edit_between_read_and_fingerprint_is_detected(self):
        # A team file edited just after prepare read it: the plan's fingerprint is of the bytes that were read,
        # so the edit shows up as a change at send time.
        gateway = self.share / 'team-ApiGateway' / 'ApiGateway-Daily-Remote-List.xlsx'
        real_load = remote_list.load_workbook
        edited = []

        def load_then_edit(source, *args, **kwargs):
            wb = real_load(source, *args, **kwargs)
            if not edited:
                edited.append(True)
                other = real_load(str(gateway))
                other['List']['C2'] = 'ویرایش همزمان'
                other.save(str(gateway))
                other.close()
            return wb

        with mock.patch.object(remote_list, 'load_workbook', load_then_edit):
            plan = self.prepare('daily')
        self.assertEqual(edited, [True])
        self.assertIn('رضا کریمی', [r[2] for r in rows_of(self.run_dir / 'Combine.xlsx')])
        self.assertEqual(core.changed_files(plan['fingerprints']), [str(gateway)])


if __name__ == '__main__':
    unittest.main()
