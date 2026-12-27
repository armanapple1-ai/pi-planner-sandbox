"""Assignee Performance Report, for one team and basket, read live from Jira: each Story with its current
Assignee, Dev Time, status and reopen count; the worklogs that Assignee logged on it and on its subtasks
assigned to them; and the Bugs linked to it whose
Related Teams include the team. Jira's own status list is read too, so every status can be shown.
The browser groups and totals these (assignee-report.js). Read-only: never writes to Jira."""
import json
import re
import time
from jira_client import JiraError, PARENT_LINKS, RefreshClient, bulk_issues, resolve_parent, status_list, values
from team_scope import canonical_team, team_filter

ISSUE_KEY = re.compile(r'[A-Za-z][A-Za-z0-9_]*-\d+')
WORKLOG_PAGE = 1000
DEADLINE_SECONDS = 240
MAX_BUGS = 2000
CATEGORY_ORDER = {'new': 0, 'indeterminate': 1, 'done': 2}


def person(user):
    """{'id', 'name', 'ids'} for a Jira user, or None. `ids` holds every identifier Jira gave (key, name,
    accountId), so a worklog author matches the assignee whichever identifier the two records share."""
    if not isinstance(user, dict):
        return None
    ids = sorted({str(user[k]).strip().casefold() for k in ('key', 'name', 'accountId') if user.get(k)})
    if not ids:
        return None
    ident = str(user.get('key') or user.get('accountId') or user.get('name'))
    return {'id': ident, 'name': str(user.get('displayName') or user.get('name') or ident), 'ids': ids}


def same_person(a, b):
    return bool(a and b and set(a['ids']) & set(b['ids']))


def hours_of(value):
    """A number of hours from a Jira field value, or None when it is empty or not a number."""
    try:
        found = [x for x in values(value) if x]
    except JiraError:
        return None
    if len(found) != 1:
        return None
    try:
        number = float(found[0])
    except ValueError:
        return None
    return number if number == number and abs(number) != float('inf') and number >= 0 else None


def status_of(fields):
    status = fields.get('status') or {}
    category = status.get('statusCategory') or {}
    return {'name': str(status.get('name') or ''), 'id': str(status.get('id') or ''),
            'category': str(category.get('key') or '')}


def bug_link_types(fields):
    """[{'key', 'link'}] for every Bug linked to an issue, in either direction and by any link type, with
    Jira's wording read from this issue's side ("is blocked by", "relates to"). Each key and wording once."""
    found = []
    for link in fields.get('issuelinks') or []:
        kind = link.get('type') or {}
        for direction, side in (('outwardIssue', 'outward'), ('inwardIssue', 'inward')):
            other = link.get(direction)
            if not isinstance(other, dict):
                continue
            issue_type = str(((other.get('fields') or {}).get('issuetype') or {}).get('name', '')).strip().casefold()
            key = str(other.get('key', ''))
            wording = str(kind.get(side) or kind.get('name') or 'linked').strip()
            if issue_type == 'bug' and ISSUE_KEY.fullmatch(key) and {'key': key, 'link': wording} not in found:
                found.append({'key': key, 'link': wording})
    return found


def linked_bugs(fields):
    """Keys of every Bug linked to an issue, in either direction and by any link type, each once."""
    found = []
    for link in fields.get('issuelinks') or []:
        for direction in ('outwardIssue', 'inwardIssue'):
            other = link.get(direction)
            if not isinstance(other, dict):
                continue
            kind = str(((other.get('fields') or {}).get('issuetype') or {}).get('name', '')).strip().casefold()
            key = str(other.get('key', ''))
            if kind == 'bug' and ISSUE_KEY.fullmatch(key) and key not in found:
                found.append(key)
    return found


def teams_of(fields, team_field):
    """Canonical team names in a Related Teams value (team-Framework and Framework are the same team)."""
    if not team_field:
        return []
    try:
        names = values(fields.get(team_field))
    except JiraError:
        return []
    return sorted({canonical_team(n) for n in names if n})


def worklog_entries(client, key, embedded, deadline, updated=None):
    """Every worklog on an issue. The search returns the first ones only (Jira's default is 20); when there
    are more, the issue's worklog list is read page by page. Each worklog appears once, by id.
    updated: the issue's `updated` time. Logging work updates the issue, so a full list this person read
    before at the same `updated` time is used again without asking Jira (jira_cache)."""
    from jira_cache import store_of
    embedded = embedded if isinstance(embedded, dict) else {}
    logs = list(embedded.get('worklogs') or [])
    total = embedded.get('total')
    store = store_of(client) if type(total) is int and total > len(logs) else None
    saved = store.derived('worklogs', key, updated) if store else None
    if isinstance(saved, list):
        logs, total = saved, len(saved)
    if type(total) is int and total > len(logs):
        logs, start = [], 0
        while True:
            if time.monotonic() > deadline:
                raise JiraError('Reading worklogs from Jira took too long. Try again.')
            page = client.request(f'/issue/{key}/worklog?startAt={start}&maxResults={WORKLOG_PAGE}')
            batch = page.get('worklogs') if isinstance(page, dict) else None
            if not isinstance(batch, list):
                raise JiraError('Jira returned an invalid worklog list.')
            logs.extend(batch)
            start += len(batch)
            page_total = page.get('total') if type(page.get('total')) is int else start
            if not batch or start >= page_total:
                break
        # Only a whole list is kept: one cut short by an empty page is read again next time.
        if store and start >= page_total: store.save_derived('worklogs', key, updated, logs)
    unique, seen = [], set()
    for log in logs:
        if not isinstance(log, dict):
            continue
        ident = str(log.get('id') or '')
        marker = ident or json.dumps(log, sort_keys=True, default=str)
        if marker in seen:
            continue
        seen.add(marker)
        unique.append(log)
    return unique


def remember_worklog(story, record, author, source):
    """Keep every worklog on a Story or its subtasks, whoever logged it, for Worklog mode. False when this
    worklog was already kept (the same id), so it is never counted twice."""
    seen = story.setdefault('_seen', set())
    if record['id'] and record['id'] in seen:
        return False
    if record['id']:
        seen.add(record['id'])
    story['allWorklogs'].append({**record, 'source': source, 'on': 'story' if source == story['key'] else 'subtask',
                                 'authorId': author['id'] if author else '', 'author': author['name'] if author else 'Unknown'})
    return True


def add_worklogs(client, story, assignee, source, embedded, deadline, bucket, updated=None):
    """Add the worklogs on one issue (the Story or one of its subtasks) to the Story: the Assignee's own
    into `bucket`, anybody else's into otherHours. Each worklog counts once."""
    for log in worklog_entries(client, source, embedded, deadline, updated):
        record, author = worklog_record(log)
        if not remember_worklog(story, record, author, source):
            continue
        if assignee and same_person(author, assignee):
            record['source'] = source
            story['worklogs'].append(record)
            story[bucket] += record['hours']
        else:
            story['otherHours'] += record['hours']


def worklog_record(log):
    seconds = log.get('timeSpentSeconds')
    seconds = seconds if isinstance(seconds, (int, float)) and not isinstance(seconds, bool) and seconds > 0 else 0
    author = person(log.get('author'))
    return {'id': str(log.get('id') or ''), 'author': author['name'] if author else '',
            'started': str(log.get('started') or ''), 'hours': round(seconds / 3600, 4),
            'comment': str(log.get('comment') or '')[:300]}, author


def severity_of(fields, severity_field):
    """A Bug's Severity as text ('' when empty or unreadable)."""
    try:
        return '; '.join(x for x in values(fields.get(severity_field)) if x)
    except JiraError:
        return ''


def jira_statuses(client, warnings):
    """Every status Jira has, in workflow order (to do, in progress, done), then by name."""
    try:
        found = status_list(client)
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED':
            raise
        warnings.append('Jira’s status list could not be read, so only the statuses of these Stories are shown: ' + str(error))
        return []
    statuses, seen = [], set()
    for status in found if isinstance(found, list) else []:
        if not isinstance(status, dict) or not status.get('name'):
            continue
        name = str(status['name'])
        if name.casefold() in seen:
            continue
        seen.add(name.casefold())
        category = status.get('statusCategory') or {}
        statuses.append({'name': name, 'id': str(status.get('id') or ''), 'category': str(category.get('key') or '')})
    return sorted(statuses, key=lambda s: (CATEGORY_ORDER.get(s['category'], 1), s['name'].casefold()))


def build_report(client, team, basket, label, mapping, deadline_seconds=DEADLINE_SECONDS, max_bugs=MAX_BUGS, severity_field=''):
    """The report payload. `client` has search(jql, fields), search_all(jql, fields) and request(path)."""
    dev_field, team_field = mapping.get('Dev Time') or '', mapping.get('Related Teams') or ''
    warnings = []
    if not dev_field:
        warnings.append('Dev Time is not mapped to a Jira field, so estimates show as missing.')
    deadline = time.monotonic() + deadline_seconds
    parent_field = mapping.get('Parent') or ''
    fields = [f for f in ['summary', 'status', 'assignee', 'issuetype', 'issuelinks', 'worklog', 'updated', 'subtasks', dev_field,
                          parent_field if parent_field != PARENT_LINKS else ''] if f]
    jql = 'Basket = ' + json.dumps(label, ensure_ascii=False) + ' AND ' + team_filter(team)
    issues = client.search(jql, fields)
    stories, bug_keys, owners, embedded = [], set(), {}, {}
    seen_stories, updated_at = set(), {}  # Jira `updated` per issue, so saved reopen counts are reused while unchanged
    for issue in issues:
        key = issue['key']
        if key in seen_stories:
            continue
        seen_stories.add(key)
        f = issue.get('fields') or {}
        updated_at[key] = f.get('updated')
        assignee = person(f.get('assignee'))
        bugs = linked_bugs(f)
        bug_keys.update(bugs)
        status = status_of(f)
        # The parent Change, as the planner reads it, for Worklog mode's Change → Story tree.
        try:
            change, change_summary, _ = resolve_parent(f, parent_field)
        except JiraError as error:
            change, change_summary = '', ''
            warnings.append(f'{key}: parent Change unclear ({error}); shown under No Change.')
        subtask_keys = sorted({str(t.get('key')) for t in f.get('subtasks') or []
                               if isinstance(t, dict) and ISSUE_KEY.fullmatch(str(t.get('key') or ''))})
        story = {'key': key, 'summary': str(f.get('summary') or ''), 'status': status['name'],
                 'statusId': status['id'], 'statusCategory': status['category'],
                 'change': change, 'changeSummary': str(change_summary or ''),
                 'assignee': {'id': assignee['id'], 'name': assignee['name']} if assignee else None,
                 'devTime': hours_of(f.get(dev_field)) if dev_field else None,
                 'worklogs': [], 'storyHours': 0.0, 'subtaskHours': 0.0, 'loggedHours': 0.0, 'otherHours': 0.0,
                 'subtasks': [], 'bugs': bugs, 'bugLinks': bug_link_types(f), 'allWorklogs': [], 'reopenCount': None}
        # Logged work on the Story itself: only what its current Assignee logged.
        add_worklogs(client, story, assignee, key, f.get('worklog'), deadline, 'storyHours', f.get('updated'))
        stories.append(story)
        owners[key] = (story, assignee)
        for sub in subtask_keys:
            embedded.setdefault(sub, []).append(key)

    # Logged work on subtasks: a subtask belongs to the person it is assigned to, so it counts toward the
    # Story's Assignee only when it is assigned to them, and only the worklogs they logged on it.
    if embedded:
        try:
            fetched = bulk_issues(RefreshClient(client), sorted(embedded), ['summary', 'status', 'assignee', 'issuetype', 'worklog', 'updated'])
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            warnings.append('Subtasks could not be read from Jira, so their logged work is missing: ' + str(error))
            fetched = {}
        else:
            missing = len(set(embedded) - set(fetched))
            if missing:
                warnings.append(f'{missing} subtask{"s" if missing != 1 else ""} could not be read (deleted or not visible to you); their logged work is not counted.')
        for sub_key in sorted(fetched):
            sub = fetched[sub_key]
            f = sub.get('fields') or {}
            sub_assignee = person(f.get('assignee'))
            for story_key in embedded[sub_key]:
                story, assignee = owners[story_key]
                counted = bool(assignee and same_person(sub_assignee, assignee))
                before = story['subtaskHours']
                other_before = story['otherHours']
                if counted:
                    add_worklogs(client, story, assignee, sub_key, f.get('worklog'), deadline, 'subtaskHours', f.get('updated'))
                else:
                    for log in worklog_entries(client, sub_key, f.get('worklog'), deadline, f.get('updated')):
                        record, author = worklog_record(log)
                        if remember_worklog(story, record, author, sub_key):
                            story['otherHours'] += record['hours']
                story['subtasks'].append({'key': sub_key, 'summary': str(f.get('summary') or ''), 'status': status_of(f)['name'],
                                          'statusCategory': status_of(f)['category'],
                                          'assignee': sub_assignee['name'] if sub_assignee else '', 'counted': counted,
                                          'hours': round(story['subtaskHours'] - before, 4),
                                          'otherHours': round(story['otherHours'] - other_before, 4)})
    for story in stories:
        story['worklogs'].sort(key=lambda r: (r['started'], r['id']))
        story['allWorklogs'].sort(key=lambda r: (r['started'], r['id']))
        story.pop('_seen', None)
        story['loggedHours'] = round(story['storyHours'] + story['subtaskHours'], 4)
        for name in ('storyHours', 'subtaskHours', 'otherHours'):
            story[name] = round(story[name], 4)

    # How many times each Story was moved to Reopen, from its Jira history: read again only for Stories
    # updated since this person last counted them (the counts Bug mode keeps too).
    from bug_mode import saved_reopen_counts
    if stories:
        try:
            counts, notes = saved_reopen_counts(client, [s['key'] for s in stories], updated_at)
            for story in stories:
                story['reopenCount'] = counts.get(story['key'], 0)
            warnings.extend(notes)
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            warnings.append('Reopen counts could not be read from Jira: ' + str(error))
    stories.sort(key=lambda s: s['key'])

    # Linked Bugs count only when their Related Teams include this team.
    bugs, other_bugs, excluded, unread = {}, {}, 0, 0
    keys = sorted(bug_keys)
    if len(keys) > max_bugs:
        warnings.append(f'{len(keys) - max_bugs} linked bugs were not read (limit {max_bugs}); bug counts may be low.')
        keys = keys[:max_bugs]
    if keys and not team_field:
        warnings.append('Related Teams is not mapped to a Jira field, so linked bugs cannot be checked for this team.')
    elif keys:
        try:
            fetched = bulk_issues(RefreshClient(client), keys, [f for f in ['summary', 'status', 'issuetype', 'assignee', 'priority', 'updated', team_field, severity_field] if f])
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            warnings.append('Linked bugs could not be read from Jira: ' + str(error))
            fetched = {}
            keys = []
        for key in keys:
            issue = fetched.get(key)
            if not issue:
                unread += 1
                continue
            f = issue.get('fields') or {}
            teams = teams_of(f, team_field)
            status = status_of(f)
            record = {'key': key, 'summary': str(f.get('summary') or ''), 'status': status['name'],
                      'statusCategory': status['category'], 'relatedTeams': teams,
                      'assignee': (person(f.get('assignee')) or {}).get('name', ''),
                      # Severity (Blocker, Critical, Major...) and Priority, for the person breakdown in Worklog mode.
                      'priority': str((f.get('priority') or {}).get('name') or ''),
                      'severity': severity_of(f, severity_field) if severity_field else None}
            # Other teams' Bugs are kept apart: shown in Worklog mode's total, never counted for the team.
            if team not in teams:
                excluded += 1
                other_bugs[key] = record
                continue
            bugs[key] = record
            updated_at[key] = f.get('updated')
    # How many times each counted Bug was moved to Reopen, from its Jira history, like the Stories.
    if bugs:
        try:
            counts, notes = saved_reopen_counts(client, sorted(bugs), updated_at)
            for key, record in bugs.items():
                record['reopenCount'] = counts.get(key, 0)
            warnings.extend(notes)
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            warnings.append('Reopen counts of linked bugs could not be read from Jira: ' + str(error))
    if unread:
        warnings.append(f'{unread} linked bug{"s" if unread != 1 else ""} could not be read (deleted or not visible to you) and {"are" if unread != 1 else "is"} not counted.')
    for story in stories:
        # Every Bug linked to the Story, any team (or unreadable), for Worklog mode's total.
        story['allBugs'] = list(story['bugs'])
        story['allBugLinks'] = list(story['bugLinks'])
        story['bugs'] = [k for k in story['bugs'] if k in bugs]
        story['bugLinks'] = [b for b in story['bugLinks'] if b['key'] in bugs]

    statuses = jira_statuses(client, warnings)
    known = {s['name'].casefold() for s in statuses}
    for story in stories:
        if story['status'] and story['status'].casefold() not in known:
            known.add(story['status'].casefold())
            statuses.append({'name': story['status'], 'id': story['statusId'], 'category': story['statusCategory']})
    return {'team': team, 'basket': basket, 'basketLabel': label, 'stories': stories, 'bugs': bugs, 'otherBugs': other_bugs,
            'statuses': statuses, 'excludedBugs': excluded, 'warnings': warnings,
            'fetchedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}


def team_members(c, team, basket, stories, session=None):
    """The selected team's people for Worklog mode: the team's imported Resources for the basket (Settings →
    resources), else, when none were imported, the Assignees of the team's Stories in this report."""
    from resource_capacity import visible_snapshot
    snapshot = visible_snapshot(c, team, basket, session)
    people = []
    if snapshot:
        try:
            people = [{'id': str(p['id']), 'name': str(p.get('name') or p['id'])}
                      for p in (snapshot.get('people') or []) if isinstance(p, dict) and p.get('id')]
        except (ValueError, TypeError, KeyError):
            people = []
    if people:
        return {'source': 'resources', 'people': people}
    seen = {}
    for story in stories:
        if story.get('assignee'):
            seen.setdefault(story['assignee']['id'], story['assignee']['name'])
    return {'source': 'assignees', 'people': [{'id': k, 'name': v} for k, v in sorted(seen.items(), key=lambda kv: kv[1].casefold())]}


# "Last 3 baskets": the 3 baskets before the chosen one and the chosen one so far, as on the Sprint tab
# (sprint_view.basket_period). Only what the per-basket table needs is kept of each Story.
PERIOD_BASKETS = 3
PERIOD_STORY_FIELDS = ('key', 'summary', 'status', 'statusCategory', 'assignee', 'devTime', 'storyHours', 'subtaskHours',
                       'loggedHours', 'bugs', 'reopenCount', 'change', 'changeSummary')


def build_period(client, team, baskets, label_of, mapping, deadline_seconds=DEADLINE_SECONDS):
    """The report of each basket in `baskets` (oldest first), slimmed: {'baskets': [{basket, label, stories, bugs,
    excludedBugs}], 'statuses', 'warnings'}. `label_of(basket)` gives Jira's Basket value; a basket Jira does not
    know is listed with no Stories and a warning."""
    out, warnings, statuses = [], [], {}
    for basket in baskets:
        try:
            label = label_of(basket)
            report = build_report(client, team, basket, label, mapping, deadline_seconds=deadline_seconds)
        except JiraError as error:
            if error.code == 'JIRA_AUTH_REQUIRED':
                raise
            warnings.append(f'Basket {basket}: {error}')
            out.append({'basket': basket, 'label': '', 'stories': [], 'bugs': {}, 'excludedBugs': 0, 'missing': True})
            continue
        warnings.extend(f'Basket {basket}: {w}' for w in report['warnings'])
        for status in report['statuses']:
            statuses.setdefault(status['name'].casefold(), status)
        out.append({'basket': basket, 'label': label, 'excludedBugs': report['excludedBugs'],
                    'stories': [{k: s.get(k) for k in PERIOD_STORY_FIELDS} for s in report['stories']],
                    'bugs': {k: {'key': b['key'], 'summary': b['summary'], 'status': b['status'], 'reopenCount': b.get('reopenCount')}
                             for k, b in report['bugs'].items()}})
    return {'baskets': out, 'statuses': list(statuses.values()), 'warnings': warnings}


def handle_period(session, team, basket, mapping, basket_label, today=None):
    from datetime import date
    from sprint_view import basket_period, basket_start
    if not basket_start(basket):
        raise JiraError(f'Basket {basket} is not a quarter of the Persian year, so the baskets before it are not known.')
    period = basket_period(basket, PERIOD_BASKETS, today or date.today())
    result = build_period(session['client'], team, [b['basket'] for b in period['baskets']],
                          lambda b: basket_label(b, ''), mapping)
    found = sum(len(b['stories']) for b in result['baskets'])
    import org_config
    team_label = org_config.format_team_name(team)
    result.update({'team': team, 'basket': basket, 'period': 'baskets', 'dates': period['baskets'],
                   'fetchedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                   'message': f'Loaded {found} {"story" if found == 1 else "stories"} for {team_label} in baskets {period["stage"]}. Jira has not been changed.'})
    return result


def handle_report(session, body, connection, basket_label):
    """POST /api/jira/report {team, basket, basketLabel?}, or {team, basket, period: 'baskets'} for the 3 baskets
    before this one and this one so far. `basket_label(basket, requested)` gives Jira's Basket value for the basket number."""
    from bug_mode import scope
    try:
        team, basket = scope(body.get('team'), body.get('basket'))
    except ValueError as error:
        raise JiraError(str(error))
    with connection() as c:
        saved = c.execute('SELECT value FROM metadata WHERE key=?', ('jira_config',)).fetchone()
    mapping = {**session['info'].get('mapping', {}),
               **{k: v for k, v in ((json.loads(saved[0]) if saved else {}).get('mapping') or {}).items() if v}}
    if body.get('period') == 'baskets':
        return handle_period(session, team, basket, mapping, basket_label)
    label = basket_label(basket, str(body.get('basketLabel') or ''))
    from bug_mode import SEVERITY_FIELD, find_field
    severity = find_field(session['info'].get('fields'), SEVERITY_FIELD)
    report = build_report(session['client'], team, basket, label, mapping, severity_field=severity['id'] if severity else '')
    if not severity:
        report['warnings'].append(f'No single Jira field named "{SEVERITY_FIELD}" was found, so bug severity shows as unknown.')
    with connection() as c:
        report['teamMembers'] = team_members(c, team, basket, report['stories'], session)
    import org_config
    count = len(report['stories'])
    report['message'] = f'Loaded {count} {"story" if count == 1 else "stories"} for {org_config.format_team_name(team)} in basket {basket}. Jira has not been changed.'
    return report
