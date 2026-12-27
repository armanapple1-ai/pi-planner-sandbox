"""Permanent repo-wide zero-leak audit gate for the white-labeled sandbox.

Constructs its denylist dynamically (base64-encoded entries) so this file itself
contains zero literal legacy brand, employee, team, basket, or domain strings.
"""
import base64
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

BINARY_EXTENSIONS = {
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.mp4',
    '.woff', '.woff2', '.ttf', '.eot', '.otf', '.pdf', '.zip',
    '.exe', '.dll', '.so', '.dylib', '.sqlite', '.sqlite3',
    '.db', '.pyc', '.pptx', '.xlsx', '.docx', '.bin',
}

EXCLUDED_PREFIXES = (
    'app/web/vendor/',
    'docs/superpowers/',
)

SELF_REL = 'tests/test_whitelabel_audit.py'
RTO_BUNDLES = {
    'app/web/rto-train.js',
    'app/web/rto-charge.js',
}


def _d(encoded: str) -> str:
    return base64.b64decode(encoded).decode('utf-8')


def _build_full_patterns() -> dict[str, re.Pattern[str]]:
    brand_terms = [
        _d('dG9zYW4='),
        _d('2KrZiNiz2YY='),
        _d('dG9zYW4tc29sdXRpb25z'),
        _d('dG9zYW4tc29sb3V0aW9ucw=='),
        _d('dG9zYW4taW50cm8='),
        _d('dG9zYW4tbG9nby1yZWZpbmVk'),
        _d('XFx0b3Nhbi1zb2x1dGlvbnM='),
    ]
    surname_terms = [
        _d('c2hlaW5p'), _d('YXJtYW4='), _d('bWVocnphZA=='), _d('bmF0ZWdoaXBvb3I='),
        _d('c2FkZWdoaQ=='), _d('c2hhcmFmb2xlc2xhbWk='), _d('ZmF0dGFoaQ=='),
        _d('Z2hhc2VtaQ=='), _d('Z291cmFuaQ=='), _d('aG9zc2VpbnBvdXI='),
        _d('cGV6ZXNoa2k='), _d('aG9zc2Vpbmk='), _d('a2FyaW1p'), _d('bmFkZXJp'),
        _d('cG9sYWRiYW5k'), _d('bWlhcmtpYW5p'), _d('Z2Fuamk='), _d('c2FsZWhp'),
        _d('bWFzb3VkaWZhcg=='), _d('eWFnaG91Ymk='),
    ]
    product_exact = [
        _d('RXhpcg=='), _d('RXhpclVJ'), _d('QnJhbmNod2F5'), _d('QmFuY29Db3Jl'),
        _d('QmFuazJi'), _d('QmFua3dheQ=='), _d('Q2hha2F2YWs='), _d('Q2hhcGFy'),
        _d('UGF5YQ=='), _d('U2F0bmE='), _d('U2VwYW50YQ=='), _d('U2lwYQ=='),
        _d('TWFoYW4='), _d('TW9kZXJuQm8='), _d('SW50ZXJCYW5rQk8='),
        _d('SW50ZXJuZXRCYW5r'), _d('Q2hhbm5lbE1hbmFnZXI='), _d('TW9iaWxlQmFuaw=='),
        _d('U2ltYQ=='), _d('VFNO'),
    ]
    basket_alt = '|'.join([_d('NDA1WzIzNF0='), _d('NDA0Mw=='), _d('NDA2MQ==')])
    cmdb_ids = [
        _d('Q01EQi0xMDU0NjUy'),
        _d('Q01EQi0xMDU0NjUz'),
    ]
    return {
        'brand': re.compile('|'.join(re.escape(t) for t in brand_terms), re.IGNORECASE),
        'employee_surname': re.compile(r'\b(?:' + '|'.join(re.escape(t) for t in surname_terms) + r')\b', re.IGNORECASE),
        'product_or_team': re.compile(r'\b(?:' + '|'.join(re.escape(t) for t in product_exact) + r')\b', re.IGNORECASE),
        'legacy_id': re.compile(
            '(?:' + '|'.join(re.escape(t) for t in cmdb_ids)
            + '|' + re.escape(_d('YmFza2V0Xw==')) + '(?:' + basket_alt + '))',
            re.IGNORECASE,
        ),
        'legacy_basket': re.compile(r'\b(?:' + basket_alt + r')\b'),
        'legacy_team_prefix': re.compile(r'(?<![A-Za-z0-9])' + re.escape(_d('cHJkLQ==')), re.IGNORECASE),
        'legacy_story_key': re.compile(r'(?<![A-Za-z0-9])' + re.escape(_d('UFJELQ==')) + r'\d*', re.IGNORECASE),
        'legacy_change_key': re.compile(r'(?<![A-Za-z0-9])' + re.escape(_d('U1JWLQ==')) + r'\d*', re.IGNORECASE),
    }


def _build_rto_pattern() -> re.Pattern[str]:
    # Word-bounded basket check avoids false positives on GLSL floating-point constants.
    parts = [
        re.escape(_d('RVhJUg==')),
        re.escape(_d('dG9zYW4=')),
        re.escape(_d('2KrZiNiz2YY=')),
        r'\b' + _d('NDA1WzIzNF0=') + r'\b',
        r'\b' + re.escape(_d('cHJkLQ==')) + r'[A-Za-z0-9]',
        re.escape(_d('c2hlaW5p')),
        r'\b' + re.escape(_d('YXJtYW4=')) + r'\b',
    ]
    return re.compile('(?:' + '|'.join(parts) + ')', re.IGNORECASE)


def _forbidden_filenames() -> set[str]:
    return {
        _d('dG9zYW4tbG9nby1yZWZpbmVkLnBuZw=='),
        _d('dG9zYW4taW50cm8ubXA0'),
        _d('dG9zYW4taW50cm8uanM='),
        _d('dG9zYW4taW50cm8uY3Nz'),
        _d('YmFza2V0XzQwNTNfc2NoZWR1bGUuanNvbg=='),
        'planner.sqlite3',
    }


def _git_files(*args: str) -> list[str]:
    out = subprocess.check_output(['git', 'ls-files', '-z', *args], cwd=ROOT)
    return [entry for entry in out.decode('utf-8', errors='replace').split('\0') if entry]


class WhiteLabelAuditTest(unittest.TestCase):
    def test_no_forbidden_tracked_or_unignored_files(self):
        forbidden = _forbidden_filenames()
        violations = []
        for rel in _git_files() + _git_files('--others', '--exclude-standard'):
            name = Path(rel).name.lower()
            if name in forbidden or rel.lower().endswith('.pptx') or rel.lower().startswith('archive/'):
                violations.append(rel)
        self.assertEqual(sorted(set(violations)), [], f'Forbidden files present: {violations}')

    def test_zero_legacy_leaks_across_tracked_text_files(self):
        full_patterns = _build_full_patterns()
        rto_pattern = _build_rto_pattern()
        leaks: list[str] = []

        for rel in _git_files():
            if rel == SELF_REL or rel.startswith(EXCLUDED_PREFIXES):
                continue
            path = ROOT / rel
            if not path.is_file() or path.suffix.lower() in BINARY_EXTENSIONS:
                continue
            raw = path.read_bytes()
            if b'\x00' in raw[:4096]:
                continue
            text = raw.decode('utf-8', errors='replace')
            if rel in RTO_BUNDLES:
                matches = sorted(set(m.group(0) for m in rto_pattern.finditer(text)))
                if matches:
                    leaks.append(f'{rel} [rto]: {matches}')
                continue
            for category, pattern in full_patterns.items():
                matches = sorted(set(m.group(0) for m in pattern.finditer(text)))
                if matches:
                    leaks.append(f'{rel} [{category}]: {matches[:8]}')

        self.assertEqual(leaks, [], 'Legacy tokens found:\n  ' + '\n  '.join(leaks))


if __name__ == '__main__':
    unittest.main()
