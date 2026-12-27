"""Sprint view (Sprint screen), the Jira half: for one team, basket and sprint (a basket stage with dates in the
basket calendar), every worklog the team's people wrote during the sprint's dates, and the issues they are on.
The browser builds the Issue types and Work log tabs from these (sprint-view.js); the Delayed and Next sprints
tabs need no Jira. Read-only: never writes to Jira."""
import json
import re
import time
from datetime import date, timedelta
from jira_client import JiraError
from assignee_report import person, same_person, worklog_entries
from team_scope import TEAMS, canonical_team, team_filter

DEADLINE_SECONDS = 240
MAX_ISSUES = 3000
# "Last 3 baskets": the 3 baskets before the chosen one, and the chosen one up to today (about a year).
PERIOD_BASKETS = 3
PERIOD_DAYS = 400
PERIOD_DEADLINE_SECONDS = 420
PERIOD_MAX_ISSUES = 8000
# A person Jira's work-log search refuses (someone who left Jira) is left out of the next searches for a day.
UNKNOWN_AUTHOR_HOURS = 24
# The Iranian weekend: Thursday and Friday (Python weekday 3 and 4). The basket calendar's working-day counts agree.
WEEKEND = (3, 4)
STAGE = re.compile(r'\d+-\d{2}')
DAY = re.compile(r'\d{4}-\d{2}-\d{2}')


def sprint_dates(schedule, stage):
    """{'stage', 'start', 'end', 'sprintDay', 'workingDays'} for a stage of the basket calendar, or None."""
    for row in schedule or []:
        if isinstance(row, dict) and row.get('stage') == stage and DAY.fullmatch(str(row.get('gregorianStart') or '')) \
                and DAY.fullmatch(str(row.get('gregorianEnd') or '')):
            return {'stage': stage, 'start': row['gregorianStart'], 'end': row['gregorianEnd'],
                    'sprintDay': str(row.get('gregorianSprintDay') or ''), 'workingDays': row.get('workingDays')}
    return None


def jalali_to_gregorian(jy, jm, jd):
    """The Gregorian date of a Persian (Jalali) calendar date."""
    def number(y, m, d):
        y += 1595
        return 365 * y + (y // 33) * 8 + ((y % 33) + 3) // 4 + d + ((m - 1) * 31 if m < 7 else (m - 7) * 30 + 186)
    # Counted from a known day: 1405/07/01 is 2026-09-23 (basket 2603's calendar).
    return date(2026, 9, 23) + timedelta(days=number(jy, jm, jd) - number(1405, 7, 1))


def basket_start(basket):
    """A basket is a quarter of the Persian year (e.g. quarter 3 starting 1405/07/01 / 2026-09-23)."""
    if not re.fullmatch(r'\d{3}[1-4]', basket):
        return None
    return jalali_to_gregorian(1000 + int(basket[:3]), (int(basket[3]) - 1) * 3 + 1, 1)


def previous_basket(basket):
    year, quarter = int(basket[:3]), int(basket[3])
    return f'{year}{quarter - 1}' if quarter > 1 else f'{year - 1}4'


def basket_period(basket, count, today):
    """The `count` baskets before `basket`, and `basket` itself up to today: {'stage', 'start', 'end', 'baskets'}."""
    chain = [basket]
    for _ in range(count):
        chain.insert(0, previous_basket(chain[0]))
    rows = []
    for b in chain:
        start, after = basket_start(b), basket_start(next_basket(b))
        rows.append({'basket': b, 'start': start.isoformat(), 'end': min(after - timedelta(days=1), today).isoformat()})
    rows = [r for r in rows if r['start'] <= r['end']]
    if not rows:
        raise JiraError('These baskets have not started yet.')
    return {'stage': f'{rows[0]["basket"]} to {rows[-1]["basket"]}', 'start': rows[0]['start'], 'end': rows[-1]['end'],
            'sprintDay': '', 'workingDays': None, 'baskets': rows}


def next_basket(basket):
    year, quarter = int(basket[:3]), int(basket[3])
    return f'{year}{quarter + 1}' if quarter < 4 else f'{year + 1}1'


def days_of(start, end, max_days=62):
    """[{'day', 'weekday', 'working'}] for every day from start to end."""
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    if last < first or (last - first).days > max_days:
        raise JiraError('The sprint dates in the basket calendar are not valid.')
    out = []
    for n in range((last - first).days + 1):
        d = first + timedelta(days=n)
        out.append({'day': d.isoformat(), 'weekday': d.strftime('%a'), 'working': d.weekday() not in WEEKEND})
    return out


def resource_people(c, team, basket, session=None):
    """The team's people from Settings → Resources for the basket, or [] when none were imported."""
    from resource_capacity import visible_snapshot
    snapshot = visible_snapshot(c, team, basket, session)
    if not snapshot:
        return []
    try:
        return [{'id': str(p['id']), 'name': str(p.get('name') or p['id'])}
                for p in (snapshot.get('people') or []) if isinstance(p, dict) and p.get('id')]
    except (ValueError, TypeError, KeyError):
        return []


def search_issues(client, people, team, start, end, warnings, fields=None, also=''):
    """Issues with worklogs in the dates by the people (or, with no people, on the team's issues).
    fields: what to read (default: the Sprint tab's). also: a JQL clause added to the dates, such as
    'updated >= "-90m"' for an updates-only read (basket_planner.py)."""
    fields = fields or ['summary', 'issuetype', 'status', 'parent', 'worklog', 'updated']
    when = f'worklogDate >= "{start}" AND worklogDate <= "{end}"' + (f' AND {also}' if also else '')
    if not people:
        return client.search_all(team_filter(team) + ' AND ' + when, fields)
    def by(ids):
        return client.search_all(when + ' AND worklogAuthor in (' + ', '.join(json.dumps(i) for i in ids) + ')', fields)
    # People Jira refused before, kept on this person's Jira session, so each load is one search, not one per person.
    now = time.monotonic()
    unknown = {i: t for i, t in (getattr(client, '_unknown_authors', None) or {}).items() if now - t < UNKNOWN_AUTHOR_HOURS * 3600}
    missed = [p['name'] for p in people if p['id'] in unknown]
    asked = [p for p in people if p['id'] not in unknown]
    try:
        found = by([p['id'] for p in asked]) if asked else []
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED':
            raise
    else:
        if missed:
            warnings.append('Jira could not search the work logs of ' + ', '.join(missed) + '; their days show as missing.')
        return found
    # Jira refuses the whole query when one user is unknown to it: ask person by person.
    found = {}
    for p in asked:
        try:
            for issue in by([p['id']]):
                found.setdefault(issue['key'], issue)
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            missed.append(p['name'])
            # Jira itself refused the person (HTTP 400); not a passing failure (429, 503, a login page).
            if error.upstream == 400: unknown[p['id']] = now
    try: client._unknown_authors = unknown
    except AttributeError: pass
    if missed:
        warnings.append('Jira could not search the work logs of ' + ', '.join(missed) + '; their days show as missing.')
    return [found[k] for k in sorted(found)]


def build_sprint(client, team, basket, sprint, people, deadline_seconds=DEADLINE_SECONDS, max_issues=MAX_ISSUES, max_days=62):
    """The payload. `client` has search_all(jql, fields) and request(path). `people`: the team's resources, or []
    to take everyone who logged work on the team's issues."""
    warnings = []
    deadline = time.monotonic() + deadline_seconds
    days = days_of(sprint['start'], sprint['end'], max_days)
    working = sum(1 for d in days if d['working'])
    if isinstance(sprint.get('workingDays'), int) and sprint['workingDays'] != working:
        warnings.append(f'The basket calendar gives {sprint["workingDays"]} working days for {sprint["stage"]}, but the dates have '
                        f'{working} without Thursdays and Fridays: a holiday may show as a missing day.')
    known = [{**p, 'ids': [p['id'].casefold()]} for p in people]
    issues = search_issues(client, people, team, sprint['start'], sprint['end'], warnings)
    if len(issues) > max_issues:
        warnings.append(f'{len(issues) - max_issues} issues were not read (limit {max_issues}); hours may be low.')
        issues = issues[:max_issues]
    found_people, records, entries, seen = {}, {}, [], set()
    for issue in issues:
        key, f = issue['key'], issue.get('fields') or {}
        parent = f.get('parent') if isinstance(f.get('parent'), dict) else None
        status = f.get('status') or {}
        records[key] = {'key': key, 'summary': str(f.get('summary') or ''), 'type': str((f.get('issuetype') or {}).get('name') or 'Unknown'),
                        'status': str(status.get('name') or ''), 'statusCategory': str((status.get('statusCategory') or {}).get('key') or ''),
                        'parent': str(parent.get('key') or '') if parent else '',
                        'parentType': str((((parent or {}).get('fields') or {}).get('issuetype') or {}).get('name') or '') if parent else ''}
        for log in worklog_entries(client, key, f.get('worklog'), deadline, f.get('updated')):
            ident = str(log.get('id') or '')
            if ident and ident in seen:
                continue
            day = str(log.get('started') or '')[:10]
            if not DAY.fullmatch(day) or not sprint['start'] <= day <= sprint['end']:
                continue
            author = person(log.get('author'))
            if not author:
                continue
            if known:
                member = next((p for p in known if same_person(p, author)), None)
                if not member:
                    continue
            else:
                member = found_people.setdefault(author['id'], {'id': author['id'], 'name': author['name']})
            seconds = log.get('timeSpentSeconds')
            seconds = seconds if isinstance(seconds, (int, float)) and not isinstance(seconds, bool) and seconds > 0 else 0
            if ident:
                seen.add(ident)
            entries.append({'id': ident, 'issue': key, 'person': member['id'], 'day': day, 'hours': round(seconds / 3600, 4),
                            'comment': str(log.get('comment') or '')[:300]})
    used = {e['issue'] for e in entries}
    team_people = [{'id': p['id'], 'name': p['name']} for p in people] if people else \
        sorted(found_people.values(), key=lambda p: p['name'].casefold())
    entries.sort(key=lambda e: (e['day'], e['person'], e['issue'], e['id']))
    return {'team': team, 'basket': basket, 'sprint': sprint, 'days': days, 'people': team_people,
            'peopleSource': 'resources' if people else 'worklogs',
            'issues': {k: v for k, v in sorted(records.items()) if k in used}, 'worklogs': entries, 'warnings': warnings,
            'fetchedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}


def handle_sprint(session, body, connection, today=None):
    """POST /api/jira/sprint {team, basket, stage}, or {team, basket, period: 'baskets'} for the 3 baskets before
    this one and this one up to today."""
    from resource_capacity import load
    team, basket, stage = canonical_team(body.get('team')), str(body.get('basket') or ''), str(body.get('stage') or '')
    if team not in TEAMS or not re.fullmatch(r'\d+', basket):
        raise JiraError('Select a configured team and basket first.')
    import org_config
    team_label = org_config.format_team_name(team)
    if body.get('period') == 'baskets':
        if not basket_start(basket):
            raise JiraError(f'Basket {basket} is not a quarter of the Persian year, so the baskets before it are not known.')
        period = basket_period(basket, PERIOD_BASKETS, today or date.today())
        with connection() as c:
            people = resource_people(c, team, basket, session)
        result = build_sprint(session['client'], team, basket, period, people, deadline_seconds=PERIOD_DEADLINE_SECONDS,
                              max_issues=PERIOD_MAX_ISSUES, max_days=PERIOD_DAYS)
        count = len(result['worklogs'])
        result['message'] = f'Loaded {count} work log{"" if count == 1 else "s"} for {team_label} in baskets {period["stage"]}. Jira has not been changed.'
        return result
    if not STAGE.fullmatch(stage) or not stage.startswith(basket + '-'):
        raise JiraError('Select a sprint of basket ' + basket + '.')
    with connection() as c:
        sprint = sprint_dates(load(c, basket).get('schedule'), stage)
        people = resource_people(c, team, basket, session)
    if not sprint:
        raise JiraError(f'Basket {basket} has no dates for sprint {stage}, so its work logs cannot be read.', code='NO_SPRINT_DATES')
    result = build_sprint(session['client'], team, basket, sprint, people)
    count = len(result['worklogs'])
    result['message'] = f'Loaded {count} work log{"" if count == 1 else "s"} for {team_label} in sprint {stage}. Jira has not been changed.'
    return result
