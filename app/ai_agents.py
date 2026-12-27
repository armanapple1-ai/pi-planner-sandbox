"""AI Agents (Beta): read-only view of the issue-story agents' case folders (Hermes package, v0.3).

The agents write each case to a folder on this PC: brief.json, evidence/<ID>.json (one per lookup, with the
agent, round and reason), notes/<agent>.jsonl (findings, leads, questions, answers, candidates, verdicts) and,
when finished, report.json. This module only reads those files. Nothing is written, nothing reaches Jira.

Where: app/issue-story.local.json  {"cases_dir": "C:\\...\\hermes-project-control\\cases"}  (not committed).

GET /api/ai-agents/runs                      -> every run in cases_dir, newest first, with its state
GET /api/ai-agents/run?case=<case folder>     -> one run: brief, events (lookups + notes, oldest first), report
GET /api/ai-agents/evidence?case=..&id=..     -> one lookup's saved record

Desktop only (refused on the shared hosted website). Email content needs the `mail` permission.
"""
import json
import re
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SETTINGS = ROOT / 'issue-story.local.json'
CASE_NAME = re.compile(r'([A-Z][A-Z0-9_]*-[1-9][0-9]*)-\d{8}T\d{6}Z-[0-9a-f]{8}\Z')
EVIDENCE_ID = re.compile(r'(JR|PL|BB|BA|CF|OL)-\d{3,}\Z')
RUNNING_SECONDS = 15 * 60  # a run with activity this recent and no report counts as running
HIDDEN = 'Email evidence hidden (needs mail permission)'
SUMMARY_LIMIT, LIST_LIMIT, RECORD_LIMIT = 600, 200, 20


def cases_dir(settings=SETTINGS):
    """The configured cases folder, or None when the setting file is missing, invalid or points nowhere."""
    try:
        value = json.loads(Path(settings).read_text(encoding='utf-8-sig')).get('cases_dir')
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(value, str) or not value.strip():
        return None
    folder = Path(value.strip())
    return folder if folder.is_dir() else None


def _json(path):
    try:
        value = json.loads(Path(path).read_text(encoding='utf-8'))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def _case(root, name):
    if not isinstance(name, str) or not CASE_NAME.fullmatch(name):
        raise ValueError('Unknown case.')
    folder = (Path(root) / name).resolve()
    if folder.parent != Path(root).resolve() or not (folder / 'brief.json').is_file():
        raise FileNotFoundError('This run is not in the cases folder.')
    return folder


def _evidence(folder):
    out = []
    for path in sorted((folder / 'evidence').glob('*.json')):
        if EVIDENCE_ID.fullmatch(path.stem):
            record = _json(path)
            if record:
                out.append(record)
    return out


def _notes(folder):
    out = []
    for path in sorted((folder / 'notes').glob('ic-*.jsonl')):
        try:
            lines = path.read_text(encoding='utf-8').splitlines()
        except OSError:
            continue
        for line in lines:
            try:
                note = json.loads(line)
            except ValueError:
                continue
            if isinstance(note, dict) and isinstance(note.get('agent'), str):
                out.append(note)
    return out


def _latest_change(folder):
    latest = (folder / 'brief.json').stat().st_mtime
    for sub in ('evidence', 'notes', 'state'):
        for path in (folder / sub).glob('*'):
            try:
                latest = max(latest, path.stat().st_mtime)
            except OSError:
                pass
    return latest


def _mail_lookup(record):
    if record.get('source') == 'outlook' or record.get('operation') == 'emails':
        return True
    rows = (record.get('result') or {}).get('records') or []
    return any(isinstance(row, dict) and row.get('table') in ('basket_plan_emails', 'related_emails', 'issue_emails')
               for row in rows)


class MailFilter:
    def __init__(self, evidence, notes):
        # A missing Planner record cannot establish that its citation is safe to show.
        self.public_planner = {e['id'] for e in evidence if str(e.get('id', '')).startswith('PL-') and not _mail_lookup(e)}
        self.notes = set()
        self.labels = set()
        for n in sorted(notes, key=lambda n: str(n.get('utc') or '')):
            if (self.restricted(n) or 'ic-outlook' in (n.get('agent'), n.get('to'))
                    or n.get('reply_to') in self.notes or n.get('label') in self.labels):
                self.notes.add(f"{n['agent']}#{n.get('n')}")
                if n.get('label'):
                    self.labels.add(n['label'])

    def restricted(self, item):
        via = item.get('via') or []
        refs = [item.get('evidence'), item.get('id'), *(item.get('cites') or []), *(via if isinstance(via, list) else [via])]
        return (item.get('source') == 'outlook' or item.get('is_outlook') or item.get('label') in self.labels
                or any(ref.startswith('OL-') or (ref.startswith('PL-') and ref not in self.public_planner)
                       for ref in refs if isinstance(ref, str)))


def _redact_item(item):
    out = {'label': item.get('label'), 'withheld': True, 'text': HIDDEN, 'quote_free_text': HIDDEN, 'cites': []}
    if 'title' in item:
        out['title'] = HIDDEN
    return out


def _withhold_report(report, mail):
    report = dict(report)
    for key in ('headline', 'decision'):
        if isinstance(report.get(key), dict) and mail.restricted(report[key]):
            report[key] = _redact_item(report[key])
    report['facts'] = [(_redact_item(f) if mail.restricted(f) else f) for f in report.get('facts') or []]
    for field in ('timeline', 'evidence', 'not_checked'):
        report[field] = [row for row in report.get(field) or [] if not mail.restricted(row)
                         and not (row.get('kind') == 'open_item' and
                                  str(row.get('detail') or '').partition(' ')[0] in mail.notes)]
    return report


def _report_summary_headline(report):
    if not report:
        return None
    headline = report.get('headline')
    if isinstance(headline, dict) and headline.get('text'):
        return headline.get('text')
    first = next((f for f in report.get('facts') or [] if isinstance(f, dict)), None)
    return (first.get('title') or first.get('text') or None) if first else None


def _summary(folder, brief, evidence, notes, report, now):
    rounds = [e.get('round') or 1 for e in evidence]
    changed = _latest_change(folder)
    state = 'done' if report else ('running' if now - changed < RUNNING_SECONDS else 'stopped')
    return {'case': folder.name, 'key': brief.get('key', ''), 'summary': brief.get('summary', ''),
            'fictional': bool(brief.get('fictional')), 'state': state, 'round': max(rounds) if rounds else 0,
            'started': (evidence[0].get('requested_utc') if evidence else None),
            'updated': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(changed)) if changed else None,
            'lookups': len(evidence), 'findings': sum(n.get('kind') == 'finding' for n in notes),
            'messages': sum(1 for n in notes if n.get('to')),
            'headline': _report_summary_headline(report)}


def _case_keys(folder, evidence):
    """Include linked issues already read by the case server, including older evidence without a manifest."""
    keys = {key_of(folder.name)}
    manifest = folder / 'visible.json'
    if manifest.exists():
        visible = (_json(manifest) or {}).get('visible')
        if not isinstance(visible, list) or not all(isinstance(k, str) for k in visible):
            return set()
        keys.update(visible)
    for record in evidence:
        if record.get('source') == 'jira':
            keys.update((record.get('result') or {}).get('visible_keys') or [])
    return keys


def require_keys(keys, visible):
    if not keys or not keys <= visible(keys):
        raise FileNotFoundError('This investigation is unavailable to your Jira account.')


def visible_start_result(result, visible):
    if result.get('case'):
        root = cases_dir()
        if root is None:
            raise FileNotFoundError('The cases folder is unavailable.')
        folder = _case(root, result['case'])
        require_keys(_case_keys(folder, _evidence(folder)), visible)
    return result


def case_folders(root, key=None):
    return [folder for folder in Path(root).iterdir() if key_of(folder.name)
            and (key is None or key_of(folder.name) == key) and folder.is_dir()
            and folder.resolve().parent == Path(root).resolve()]


def runs(can_mail, root=None, now=None, visible=None, key=None):
    """Every run in the cases folder, newest first."""
    root = cases_dir() if root is None else root
    if root is None:
        return {'configured': False, 'runs': []}
    now = time.time() if now is None else now
    out = []
    scopes = {}
    for folder in case_folders(root, key):
        brief = _json(folder / 'brief.json')
        if not brief or brief.get('key') != key_of(folder.name):
            continue
        evidence, notes = _evidence(folder), _notes(folder)
        report = _json(folder / 'report.json')
        if report and not can_mail:
            report = _withhold_report(report, MailFilter(evidence, notes))
        out.append(_summary(folder, brief, evidence, notes, report, now))
        if visible:
            scopes[folder.name] = _case_keys(folder, evidence)
    if visible:
        allowed = visible(set().union(*scopes.values()))
        out = [r for r in out if scopes[r['case']] and scopes[r['case']] <= allowed]
    out.sort(key=lambda r: r['case'].split('-')[-2], reverse=True)
    return {'configured': True, 'runs': out[:LIST_LIMIT]}


def run(case_name, can_mail, root=None, now=None, visible=None):
    """One run: brief, every lookup and note in time order, the report when there is one."""
    root = cases_dir() if root is None else root
    if root is None:
        raise FileNotFoundError('AI Agents is not set up on this PC.')
    folder = _case(root, case_name)
    brief = _json(folder / 'brief.json') or {}
    if brief.get('key') != key_of(case_name):
        raise FileNotFoundError('This run has no matching brief.')
    evidence, notes = _evidence(folder), _notes(folder)
    mail_filter = None if can_mail else MailFilter(evidence, notes)
    events = []
    for e in evidence:
        result = e.get('result') if isinstance(e.get('result'), dict) else {}
        mail = mail_filter and _mail_lookup(e)
        summary = str(result.get('summary') or '').replace('Quoted source data: ', '')[:SUMMARY_LIMIT]
        events.append({'type': 'query', 't': e.get('requested_utc'), 'id': e.get('id'), 'agent': e.get('agent'),
                       'round': e.get('round') or 1, 'source': e.get('source'), 'op': e.get('operation'),
                       'args': {} if mail else e.get('args') or {}, 'why': HIDDEN if mail else e.get('why') or '',
                       'status': e.get('status'), 'error': None if mail else e.get('error'),
                       'records': len(result.get('records') or []), 'truncated': bool(e.get('truncated')),
                       'url': '' if mail else (e.get('url') or result.get('url') or ''),
                       'summary': HIDDEN if mail else summary})
    for n in notes:
        item = {k: n.get(k) for k in ('agent', 'n', 'kind', 'to', 'cites', 'reply_to', 'relevance', 'via',
                                       'label', 'title', 'verdict', 'wording', 'text')}
        item.update(type='note', t=n.get('utc'))
        if mail_filter and f"{n['agent']}#{n.get('n')}" in mail_filter.notes:
            item.update(text=HIDDEN, title=HIDDEN if n.get('title') else None,
                        wording=HIDDEN if n.get('wording') else None, withheld=True)
        events.append(item)
    events.sort(key=lambda x: str(x.get('t') or ''))
    report = _json(folder / 'report.json')
    if visible:
        require_keys(_case_keys(folder, evidence), visible)
    if report and mail_filter:
        report = _withhold_report(report, mail_filter)
    keep = ('key', 'summary', 'type', 'status', 'assignee', 'enabled_sources', 'budget_per_agent',
            'round1_budget_per_agent', 'budget_per_case', 'fictional')
    return {'case': folder.name, 'brief': {k: brief.get(k) for k in keep},
            'run': _summary(folder, brief, evidence, notes, report, time.time() if now is None else now),
            'events': events, 'report': report, 'can_mail': can_mail}


def evidence(case_name, evidence_id, can_mail, root=None, visible=None):
    """One saved lookup, trimmed for display."""
    root = cases_dir() if root is None else root
    if root is None:
        raise FileNotFoundError('AI Agents is not set up on this PC.')
    if not isinstance(evidence_id, str) or not EVIDENCE_ID.fullmatch(evidence_id):
        raise ValueError('Unknown evidence.')
    folder = _case(root, case_name)
    if visible:
        require_keys(_case_keys(folder, _evidence(folder)), visible)
    if evidence_id.startswith('OL-') and not can_mail:
        raise PermissionError(HIDDEN)
    record = _json(folder / 'evidence' / (evidence_id + '.json'))
    if not record:
        raise FileNotFoundError('This evidence is not in the run.')
    if not can_mail and _mail_lookup(record):
        raise PermissionError(HIDDEN)
    result = record.get('result') if isinstance(record.get('result'), dict) else {}
    return {'id': evidence_id, 'source': record.get('source'), 'operation': record.get('operation'),
            'agent': record.get('agent'), 'round': record.get('round'), 'why': record.get('why'),
            'args': record.get('args'), 'requested_utc': record.get('requested_utc'), 'url': record.get('url'),
            'status': record.get('status'), 'error': record.get('error'), 'truncated': record.get('truncated'),
            'summary': str(result.get('summary') or '').replace('Quoted source data: ', ''),
            'records': (result.get('records') or [])[:RECORD_LIMIT]}


def key_of(case_name):
    match = CASE_NAME.fullmatch(case_name or '')
    return match.group(1) if match else None
