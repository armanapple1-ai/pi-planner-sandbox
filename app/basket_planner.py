"""Basket Planner tab, the Jira half: every work log the team's people wrote in the previous basket (the quarter
before the header's basket), with the issues they are on and those issues' parents. It is read from Jira once and
kept on this server per team, basket and person (each Jira account sees only what Jira shows it); later loads are
served from the saved copy. Refresh asks Jira only for what changed since the last read (`updated >= "-Nm"`, as the
planning refresh in jira_delta.py), adds or updates work logs by id and never deletes a saved one. People added to
the team since the last read get a full read of their own. The browser builds the analyses (basket-planner.js).
Read-only: never writes to Jira."""
import json
import math
import re
import time
from datetime import datetime, timedelta, timezone
from jira_client import JiraError, bulk_issues, RefreshClient, values
from assignee_report import person, same_person, worklog_entries
from bug_mode import find_field
from sprint_view import basket_start, next_basket, previous_basket, resource_people, search_issues
from team_scope import TEAMS, canonical_team

PREFIX = 'basket_planner:'
VERSION = 1
DEADLINE_SECONDS = 420
MAX_ISSUES = 8000
MARGIN_MINUTES = 5          # clock difference between this server and Jira, and Jira's index catching up
# Jira fields the analyses read, by name (pinned ids in jira_catalog.py): the basket a defect was released in,
# the environment it was found in (Alpha, ...), and the Severity (Blocker, Critical, Major ...).
DEFECT_RELEASE = 'Defected Release'
ENVIRONMENT = 'Environment Defected'
SEVERITY = 'Severity'
BASE_FIELDS = ['summary', 'issuetype', 'status', 'priority', 'parent', 'updated']
DAY = re.compile(r'\d{4}-\d{2}-\d{2}')


def stamp(at=None):
    return (at or datetime.now(timezone.utc)).strftime('%Y-%m-%dT%H:%M:%SZ')


def state_key(team, basket, who):
    return f'{PREFIX}{team}|{basket}|{who}'


def period_of(basket):
    """{'basket', 'start', 'end'} of the basket before this one (a quarter of the Persian year)."""
    if not basket_start(basket):
        raise JiraError(f'Basket {basket} is not a quarter of the Persian year, so the basket before it is not known.')
    previous = previous_basket(basket)
    return {'basket': previous, 'start': basket_start(previous).isoformat(),
            'end': (basket_start(next_basket(previous)) - timedelta(days=1)).isoformat()}


def field_ids(info):
    """{'defectRelease', 'environment', 'severity'} -> Jira field id, or '' when Jira has no single such field."""
    found = {}
    for name, label in ((DEFECT_RELEASE, 'defectRelease'), (ENVIRONMENT, 'environment'), (SEVERITY, 'severity')):
        field = find_field((info or {}).get('fields'), name)
        found[label] = str(field['id']) if field else ''
    return found


def _text(fields, field_id):
    if not field_id:
        return ''
    try:
        return '; '.join(values(fields.get(field_id)))
    except JiraError:
        return ''


def issue_record(issue, ids):
    f = issue.get('fields') or {}
    status = f.get('status') or {}
    parent = f.get('parent') if isinstance(f.get('parent'), dict) else None
    return {'key': issue['key'], 'summary': str(f.get('summary') or ''),
            'type': str((f.get('issuetype') or {}).get('name') or 'Unknown'),
            'status': str(status.get('name') or ''), 'statusCategory': str((status.get('statusCategory') or {}).get('key') or ''),
            'priority': str((f.get('priority') or {}).get('name') or ''),
            'severity': _text(f, ids['severity']), 'defectRelease': _text(f, ids['defectRelease']),
            'environment': _text(f, ids['environment']), 'parent': str(parent.get('key') or '') if parent else '',
            'updated': str(f.get('updated') or '')}


def load_saved(c, team, basket, who):
    row = c.execute('SELECT value FROM metadata WHERE key=?', (state_key(team, basket, who),)).fetchone()
    if not row:
        return None
    try:
        saved = json.loads(row[0])
    except ValueError:
        return None
    return saved if isinstance(saved, dict) and saved.get('version') == VERSION else None


def save(c, team, basket, who, payload):
    c.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              (state_key(team, basket, who), json.dumps(payload, separators=(',', ':'))))


def read(client, info, team, period, people, saved=None, now=None, deadline_seconds=DEADLINE_SECONDS, max_issues=MAX_ISSUES):
    """The payload for the period. saved: the last saved copy, to ask Jira only for updates; None reads everything.
    `client` has search_all(jql, fields) and request(path)."""
    now = now or datetime.now(timezone.utc)
    deadline = time.monotonic() + deadline_seconds
    ids = field_ids(info)
    warnings = []
    missing = [name for name, label in ((DEFECT_RELEASE, 'defectRelease'), (ENVIRONMENT, 'environment'), (SEVERITY, 'severity')) if not ids[label]]
    if missing:
        warnings.append('No single Jira field named ' + ', '.join(f'"{m}"' for m in missing) + ' was found, so analyses that need it show nothing.')
    fields = BASE_FIELDS + ['worklog'] + [i for i in ids.values() if i]
    start, end = period['start'], period['end']
    issues = dict((saved or {}).get('issues') or {})
    logs = {w['id']: w for w in (saved or {}).get('worklogs') or [] if w.get('id')}
    found_people = {p['id']: p for p in (saved or {}).get('people') or []} if not people else {}

    if saved:
        minutes = max(1, math.ceil((now - datetime.strptime(saved['readAt'], '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)).total_seconds() / 60)) + MARGIN_MINUTES
        known = {p['id'] for p in saved.get('people') or []}
        added = [p for p in people if p['id'] not in known]
        old = [p for p in people if p['id'] in known]
        changed = search_issues(client, old, team, start, end, warnings, fields, f'updated >= "-{minutes}m"') if old or not people else []
        changed += search_issues(client, added, team, start, end, warnings, fields) if added else []
    else:
        changed = search_issues(client, people, team, start, end, warnings, fields)
    if len(changed) > max_issues:
        warnings.append(f'{len(changed) - max_issues} issues were not read (limit {max_issues}); hours may be low.')
        changed = changed[:max_issues]
    members = [{**p, 'ids': [p['id'].casefold()]} for p in people]
    for issue in {i['key']: i for i in changed}.values():
        key, f = issue['key'], issue.get('fields') or {}
        issues[key] = issue_record(issue, ids)
        for log in worklog_entries(client, key, f.get('worklog'), deadline, f.get('updated')):
            ident = str(log.get('id') or '')
            day = str(log.get('started') or '')[:10]
            author = person(log.get('author'))
            if not ident or not author or not DAY.fullmatch(day) or not start <= day <= end:
                continue
            if members:
                member = next((p for p in members if same_person(p, author)), None)
                if not member:
                    continue
            else:
                member = found_people.setdefault(author['id'], {'id': author['id'], 'name': author['name']})
            seconds = log.get('timeSpentSeconds')
            seconds = seconds if isinstance(seconds, (int, float)) and not isinstance(seconds, bool) and seconds > 0 else 0
            logs[ident] = {'id': ident, 'issue': key, 'person': member['id'], 'day': day, 'hours': round(seconds / 3600, 4)}
    # Parents of subtasks: a subtask's work counts for its Story or Bug, which carries the defect fields.
    # bulk_issues serves unchanged parents from this person's saved copies (jira_cache.py), so this is updates-only too.
    parents = sorted({r['parent'] for r in issues.values() if r.get('parent')} - {i['key'] for i in changed})
    if parents and time.monotonic() < deadline:
        for key, issue in bulk_issues(RefreshClient(client), parents, BASE_FIELDS + [i for i in ids.values() if i]).items():
            issues[key] = issue_record(issue, ids)
    used = {w['issue'] for w in logs.values()}
    used |= {issues[k]['parent'] for k in used if k in issues and issues[k].get('parent')}
    team_people = [{'id': p['id'], 'name': p['name']} for p in people] if people else \
        sorted(found_people.values(), key=lambda p: p['name'].casefold())
    return {'version': VERSION, 'team': team, 'period': period, 'people': team_people,
            'peopleSource': 'resources' if people else 'worklogs', 'fields': ids,
            'issues': {k: issues[k] for k in sorted(used) if k in issues},
            'worklogs': sorted(logs.values(), key=lambda w: (w['day'], w['person'], w['issue'], w['id'])),
            'warnings': warnings, 'readAt': stamp(now), 'firstReadAt': (saved or {}).get('firstReadAt') or stamp(now),
            'updatesOnly': bool(saved), 'changedIssues': len(changed)}


def handle(session, body, connection, now=None):
    """POST /api/jira/basket-planner {team, basket, action}: 'saved' returns the saved copy (asks Jira nothing; null
    when there is none), 'load' returns it or reads Jira when there is none, 'refresh' asks Jira for updates."""
    team, basket, action = canonical_team(body.get('team')), str(body.get('basket') or ''), str(body.get('action') or 'load')
    if team not in TEAMS or not re.fullmatch(r'\d+', basket):
        raise JiraError('Select a configured team and basket first.')
    if action not in ('saved', 'load', 'refresh'):
        raise JiraError('Unknown Basket Planner action.')
    period = period_of(basket)
    who = str(session['info'].get('username') or '').casefold()
    with connection() as c:
        saved = load_saved(c, team, period['basket'], who)
        people = resource_people(c, team, period['basket'], session) or resource_people(c, team, basket, session)
    if action == 'saved' or (action == 'load' and saved):
        return {'data': saved, 'basket': basket, 'previous': period,
                'message': f'Saved work logs of basket {period["basket"]} read from Jira at {saved["readAt"]}.' if saved else ''}
    data = read(session['client'], session['info'], team, period, people, saved=saved if action == 'refresh' else None, now=now)
    with connection() as c:
        save(c, team, period['basket'], who, data)
    count = len(data['worklogs'])
    what = f'{data["changedIssues"]} changed issue{"" if data["changedIssues"] == 1 else "s"} read' if data['updatesOnly'] else 'read from Jira'
    import org_config
    return {'data': data, 'basket': basket, 'previous': period,
            'message': f'{count} work log{"" if count == 1 else "s"} of {org_config.format_team_name(team)} in basket {period["basket"]} ({what}). Jira has not been changed.'}
