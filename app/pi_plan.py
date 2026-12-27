"""PI Plan: a team's Candidate = Yes Stories that have no Basket yet, and the Stories already in the target basket.

load() is read-only: it never writes Jira, and its rows are not stored in the shared stories table (they are
returned to the caller only). Rows come straight from Jira, so they carry no account's pending drafts.

apply() is the only Jira write: it sets the Basket of chosen Stories to the target basket (clearing a Dev Stage
of another basket in the same write), one Story at a time, and confirms each write by reading it back. A write
Jira didn't confirm is never sent again (the issue_write_state gate). Nothing is written to the shared stories
table; Planning picks the moved Stories up on its next refresh.
"""
import json
import math
import re
import time

import jira_client
import org_config
from jira_client import (ISSUE_KEY_RE, TEAM_MAP, JiraError, RefreshClient, fetch_change_fields, fetch_dependencies,
                         normalize, one, values)

TARGET = re.compile(r'[0-9]{3}[1-4]')  # ASCII digits only: '۴۰۶1' is not a basket.
DEFAULT_BASKET = org_config.get('secondaryBasket', '2604')
READ_FIELDS = {'summary', 'issuetype', 'status', 'priority', 'issuelinks', 'labels', 'assignee'}


def field_ids(session, mapping):
    """Jira field ids PI Plan reads and writes: Basket and Related Teams from the field mapping, the single
    Candidate field Jira has, and the mapped Dev Stage ('' when unmapped)."""
    from bug_mode import find_field
    basket = mapping.get('Basket')
    if not basket: raise JiraError('Map Basket in Settings → Jira field mapping.')
    teams = mapping.get('Related Teams')
    if not teams: raise JiraError('Map Related Teams in Settings → Jira field mapping.')
    candidate = find_field((session.get('info') or {}).get('fields') or [], 'Candidate')
    if not candidate: raise JiraError('Jira has no single Candidate field.')
    return {'basket': basket, 'candidate': str(candidate['id']), 'teams': teams, 'stage': mapping.get('Dev Stage') or ''}


def clause(field_id):
    """JQL name of a field: cf[<n>] for customfield_<n>, else the id itself (a system field)."""
    found = re.fullmatch(r'customfield_(\d+)', field_id)
    return f'cf[{found[1]}]' if found else field_id


def _candidate_text(item, field):
    """Keep the Jira option for display, independent of eligibility and basket membership."""
    try: return one((item.get('fields') or {}).get(field), 'Candidate')
    except JiraError: return ''


def _rows(issues, mapping, rules, validate, team, warnings, candidate_field):
    """Normalized rows for the team; a row that fails is left out and named in warnings."""
    rows, seen = [], set()
    for item in issues:
        key = str(item.get('key') or 'Unknown')
        if key in seen: continue
        seen.add(key)
        try:
            row = normalize(item, mapping, rules, validate, selected_team=team)
            row['Candidate'] = _candidate_text(item, candidate_field)
            rows.append(row)
        except ValueError as error: warnings.append(f'{key}: {error}')
    return rows


def _still_candidate(item, field):
    """Jira's search said Candidate = Yes; a row whose returned Candidate value says otherwise is not a candidate."""
    fields = item.get('fields') or {}
    if field not in fields: return True
    try: return one(fields[field], 'Candidate').casefold() == 'yes'
    except JiraError: return False


def request(body):
    """(team, basket) from the request body, validated before anything is read."""
    from team_scope import TEAMS, canonical_team
    team = canonical_team(body.get('team'))
    if team not in TEAMS: raise JiraError('Select a configured team for PI Plan.')
    basket = str(body.get('basket') or DEFAULT_BASKET).strip()
    if not TARGET.fullmatch(basket): raise JiraError('Choose a target basket such as 2604 (four digits ending in 1 to 4).')
    return team, basket


def _optional_numeric_field(session, label):
    """Unique customfield_<n> id for a numeric Jira field label, or '' when absent/ambiguous."""
    matches = []
    for f in (session.get('info') or {}).get('fields') or []:
        fid = str(f.get('id') or '')
        schema = f.get('schema')
        if (str(f.get('name') or '').casefold() == label.casefold()
                and re.fullmatch(r'customfield_\d+', fid)
                and (not isinstance(schema, dict) or not schema.get('type') or schema.get('type') == 'number')):
            matches.append(fid)
    return matches[0] if len(matches) == 1 else ''


def _nonneg_float(raw):
    if raw in (None, '') or isinstance(raw, bool):
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) and value >= 0 else None


def _resource_totals(client, issue_key, subtasks, plannable_field):
    """Count non-archived Resource subtasks and sum their Plannable from Jira, or (None, None) on miss."""
    if not isinstance(subtasks, list) or not subtasks or len(subtasks) > 500:
        return None, None
    keys = [str(s.get('key') or '') for s in subtasks if isinstance(s, dict) and re.fullmatch(ISSUE_KEY_RE, str(s.get('key') or ''), re.ASCII)]
    if not keys:
        return None, None
    try:
        children = jira_client.bulk_issues(client, keys, ['parent', 'issuetype', 'status', plannable_field], fresh=True)
    except JiraError:
        return None, None
    if not isinstance(children, dict) or not set(keys).issubset(children):
        return None, None
    members, total_plannable, saw_plannable = 0, 0.0, False
    for key in keys:
        sf = (children.get(key) or {}).get('fields') or {}
        if ((sf.get('parent') or {}).get('key') != issue_key
                or str((sf.get('issuetype') or {}).get('name') or '').strip().casefold() != 'resource'):
            continue
        if str((sf.get('status') or {}).get('name') or '').strip().casefold() == 'archived':
            continue
        members += 1
        val = _nonneg_float(sf.get(plannable_field))
        if val is not None:
            total_plannable += val
            saw_plannable = True
    if not members:
        return 0, 0.0
    return members, (round(total_plannable, 4) if saw_plannable else None)


def _team_capacity(client, session, connection, team, basket, label, mapping):
    """Read the team's BasketTSR, Bug, Buffer, Total Capacity, and Resource counts from its Jira Team issue."""
    from resource_capacity import TEAM_JQL, jira_fields, load as read_config, team_matches, visible_snapshot
    fields = jira_fields(mapping)
    tsr_field = _optional_numeric_field(session, 'TSRCapacity') or fields['tsr']
    total_field = _optional_numeric_field(session, 'Capacity')
    basket_bug_field = _optional_numeric_field(session, 'BasketBugCapacity')
    bug_field = _optional_numeric_field(session, 'BugCapacity')
    buffer_field = _optional_numeric_field(session, 'BufferCapacity')
    plannable_field = _optional_numeric_field(session, 'Plannable') or fields['plannable']
    wanted = [f for f in dict.fromkeys(['summary', 'subtasks', tsr_field, total_field, basket_bug_field, bug_field,
                                        buffer_field, *fields['teams'], *fields['baskets']]) if f]
    empty_team = lambda issue_key, warning: {
        'teamIssue': issue_key, 'tsr': None, 'bug': None, 'basketBug': None, 'bugOnly': None,
        'buffer': None, 'total': None, 'members': None, 'totalPlannable': None, 'warning': warning,
    }
    try:
        with connection() as c:
            key = (read_config(c, basket).get('resourceKeys') or {}).get(team) or ''
        if key:
            issues = client.search_all(f'key = {key}', wanted)
        else:
            jql = f'{TEAM_JQL} AND {clause(fields["baskets"][0])} = ' + json.dumps(label, ensure_ascii=False)
            issues = [i for i in client.search_all(jql, wanted) if team_matches(team, i.get('fields') or {}, fields)]
    except JiraError as error:
        msg = str(error)
        return {'hours': None, 'teamIssue': '', 'warning': msg}, empty_team('', msg)
    import org_config
    team_label = org_config.format_team_name(team)
    if not issues:
        msg = f'No Team issue for {team_label} in basket {basket}.'
        return {'hours': None, 'teamIssue': '', 'warning': msg}, empty_team('', msg)
    if len(issues) > 1:
        msg = f'{len(issues)} Team issues match {team_label} in basket {basket}.'
        return {'hours': None, 'teamIssue': '', 'warning': msg}, empty_team('', msg)
    issue = issues[0]
    issue_key = str(issue.get('key') or '')
    issue_fields = issue.get('fields') or {}
    raw_tsr = issue_fields.get(tsr_field)
    warning = ''
    tsr_hours = None
    if raw_tsr in (None, ''):
        warning = f'{issue_key} has no TSRCapacity.'
    else:
        tsr_hours = _nonneg_float(raw_tsr)
        if tsr_hours is None:
            warning = f'{issue_key} has invalid TSRCapacity.'
    basket_bug = _nonneg_float(issue_fields.get(basket_bug_field)) if basket_bug_field else None
    bug_only = _nonneg_float(issue_fields.get(bug_field)) if bug_field else None
    bug_total = (basket_bug or 0.0) + (bug_only or 0.0) if (basket_bug is not None or bug_only is not None) else None
    buffer_hours = _nonneg_float(issue_fields.get(buffer_field)) if buffer_field else None
    total_hours = _nonneg_float(issue_fields.get(total_field)) if total_field else None
    members, total_plannable = _resource_totals(client, issue_key, issue_fields.get('subtasks'), plannable_field)
    if members is None:
        with connection() as c:
            snap = visible_snapshot(c, team, basket, session)
        if snap and snap.get('resourceKey') == issue_key:
            members = len(snap.get('people') or [])
            snap_plannable = _nonneg_float(snap.get('totalPlannable'))
            total_plannable = round(snap_plannable, 4) if snap_plannable is not None else None
    tsr_cap = {'hours': tsr_hours, 'teamIssue': issue_key, 'warning': warning}
    team_cap = {
        'teamIssue': issue_key, 'tsr': tsr_hours, 'bug': bug_total, 'basketBug': basket_bug, 'bugOnly': bug_only,
        'buffer': buffer_hours, 'total': total_hours, 'members': members, 'totalPlannable': total_plannable,
        'warning': warning,
    }
    return tsr_cap, team_cap


MAX_MANUAL_CHANGES = 25


def _manual_change_keys(raw):
    """Validate optional manualChanges list from the request body, preserving order without duplicates."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_MANUAL_CHANGES:
        raise JiraError(f'Add at most {MAX_MANUAL_CHANGES} Changes at a time.', code='PI_PLAN_INVALID', status=400)
    seen, out = set(), []
    for item in raw:
        key = _key(item)
        if key not in seen:
            seen.add(key)
            out.append(key)
    return out


def _optional_key_set(raw, allowed):
    """Validate optional manualKeys list on Apply; every key must be an ASCII issue key in `allowed`."""
    if raw is None:
        return set()
    if not isinstance(raw, list):
        raise JiraError('Invalid manual issue keys.', code='APPLY_INVALID', status=400)
    out = set()
    for item in raw:
        key = _key(item)
        if key not in allowed:
            raise JiraError('Invalid manual issue keys.', code='APPLY_INVALID', status=400)
        out.add(key)
    return out


def _normalize_sibling(item, change, team, basket, mapping, rules, ids, validate, warnings, *, manual=False):
    """Normalize a sibling Story under a Change (including other-team, non-candidate, and already-basketed ones).

    Already-basketed siblings are kept read-only (falling back to dependency_snapshot if a strict planning field
    fails). Unbasketed stories that fail normalize() are skipped and reported in warnings.
    """
    from jira_client import dependency_snapshot
    key = str(item.get('key') or 'Unknown')
    f = item.get('fields') or {}
    raw_teams = [v for v in values(f.get(ids['teams'])) if v]
    item_teams = list(dict.fromkeys(TEAM_MAP[v.casefold()] for v in raw_teams if v.casefold() in TEAM_MAP))
    try:
        has_basket = bool(one(f.get(ids['basket']), 'Basket'))
    except JiraError:
        has_basket = False
    row = None
    if team in item_teams:
        try: row = normalize(item, mapping, rules, validate, selected_team=team)
        except ValueError as error:
            if has_basket: row = dependency_snapshot(item, mapping, rules, validate)
            else:
                warnings.append(f'{key}: {error}')
                return None
    elif item_teams:
        try: row = normalize(item, mapping, rules, validate, selected_team=item_teams[0])
        except ValueError as error:
            if has_basket: row = dependency_snapshot(item, mapping, rules, validate)
            else:
                warnings.append(f'{key}: {error}')
                return None
    else:
        row = dependency_snapshot(item, mapping, rules, validate)
    row['Candidate'] = _candidate_text(item, ids['candidate'])
    if not row.get('Change'):
        row['Change'] = change['key']
        row['Change Summary'] = change['summary']
    row_teams = {row.get('Team')} | set(row.get('Teams') or [])
    row['Other Team'] = team not in row_teams
    if not row.get('Team') and raw_teams:
        row['External Team Label'] = '; '.join(raw_teams)
    if row.get('Basket') or row.get('Basket Label'):
        row['Old Dev Stage'] = ''
        row['Not Candidate'] = False
    else:
        stage = str(row.get('Dev Stage') or '')
        row['Old Dev Stage'] = stage if stage and not stage.startswith(basket + '-') else ''
        row['Not Candidate'] = not _still_candidate(item, ids['candidate'])
    if manual:
        row['Manual Added'] = True
    else:
        row['Change Sibling'] = True
    return row


def _enrich_dependencies(dependencies, team, basket):
    """Mark Story dependencies with Other Team and Old Dev Stage so pickable unbasketed ones can be selected."""
    for dep in dependencies:
        if dep.get('Dependency Unavailable') or str(dep.get('Issue Type') or 'Story').strip().casefold() != 'story':
            continue
        dep_teams = {dep.get('Team')} | set(dep.get('Teams') or [])
        dep['Other Team'] = team not in dep_teams
        if not (dep.get('Basket') or dep.get('Basket Label')):
            stage = str(dep.get('Dev Stage') or '')
            dep['Old Dev Stage'] = stage if stage and not stage.startswith(basket + '-') else ''


def _expand_seed_changes(client, stories, team, basket, mapping, rules, ids, fields, validate, warnings):
    """For every Change that has a seed Candidate = Yes Story, fetch all sibling Stories under it in batch."""
    from mover import child_keys
    seed_changes = list(dict.fromkeys(row['Change'] for row in stories if row.get('Change')))
    if not seed_changes:
        return
    try:
        change_issues = jira_client.bulk_issues(
            client, seed_changes, ['summary', 'issuetype', 'status', 'issuelinks'], fresh=True)
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED': raise
        warnings.append(f'Could not load sibling stories for candidate Changes: {error}')
        return
    seen_keys = {row['Issue Key'] for row in stories}
    pairs, missing_keys = [], []
    for ck in seed_changes:
        citem = (change_issues or {}).get(ck)
        if not citem:
            continue
        cf = citem.get('fields') or {}
        change_info = {'key': ck, 'summary': str(cf.get('summary') or '')}
        for child_key in child_keys(list(cf.get('issuelinks') or [])):
            if child_key in seen_keys:
                continue
            seen_keys.add(child_key)
            pairs.append((change_info, child_key))
            missing_keys.append(child_key)
    if not missing_keys:
        return
    try:
        fetched = jira_client.bulk_issues(client, missing_keys, fields, fresh=True)
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED': raise
        warnings.append(f'Could not load {len(missing_keys)} sibling stories: {error}')
        return
    for change_info, child_key in pairs:
        item = (fetched or {}).get(child_key)
        if not item:
            continue
        f = item.get('fields') or {}
        if str((f.get('issuetype') or {}).get('name') or '').strip().casefold() != 'story':
            continue
        row = _normalize_sibling(item, change_info, team, basket, mapping, rules, ids, validate, warnings, manual=False)
        if row is not None:
            stories.append(row)


def _read_change_stories(client, key, team, basket, mapping, rules, ids, fields, validate, warnings):
    """Read one Change/Epic and return (change, all_story_children, skipped_counts).

    Returns ALL child Stories (own-team and other-team, unbasketed and read-only already-basketed), marking
    `Manual Added`, `Other Team`, and `Not Candidate`. `alreadyBasketed` and `otherTeam` are informational
    counts of returned stories; `nonStory` and `unreadable` are excluded.
    """
    from mover import child_keys, read_change
    raw_client = client.client if isinstance(client, RefreshClient) else client
    change = read_change(raw_client, key)
    keys = child_keys(change.pop('links'))
    fetched = jira_client.bulk_issues(client, keys, fields, fresh=True) if keys else {}
    skipped = {'alreadyBasketed': 0, 'otherTeam': 0, 'nonStory': 0, 'unreadable': 0}
    rows, seen = [], set()
    for ck in keys:
        if ck in seen:
            continue
        seen.add(ck)
        item = fetched.get(ck)
        if not item:
            skipped['unreadable'] += 1
            continue
        f = item.get('fields') or {}
        if str((f.get('issuetype') or {}).get('name') or '').strip().casefold() != 'story':
            skipped['nonStory'] += 1
            continue
        row = _normalize_sibling(item, change, team, basket, mapping, rules, ids, validate, warnings, manual=True)
        if row is None:
            continue
        if row.get('Other Team'):
            skipped['otherTeam'] += 1
        if row.get('Basket') or row.get('Basket Label'):
            skipped['alreadyBasketed'] += 1
        rows.append(row)
    return change, rows, skipped


def load_change(session, body, connection, validate):
    """POST /api/jira/pi-plan/change {team, basket, key}: read one Change/Epic and all its child Stories."""
    import jira_routes as routes
    body = body or {}
    team, basket = request(body)
    raw_key = str(body.get('key') or '').strip()
    if not re.fullmatch(ISSUE_KEY_RE, raw_key, re.ASCII):
        raise JiraError('Enter a Change key, such as CHG-1001.', code='PI_PLAN_BAD_KEY', status=400)
    key = raw_key.upper()
    client = RefreshClient(session['client'])
    mapping, rules = routes.read_config(session, connection)
    ids = field_ids(session, mapping)
    fields = sorted((set(mapping.values()) - {routes.PARENT_LINKS, '', None}) | READ_FIELDS | {ids['candidate']})
    warnings = []
    change, stories, skipped = _read_change_stories(client, key, team, basket, mapping, rules, ids, fields, validate, warnings)
    if stories:
        dependencies, dependency_warnings = fetch_dependencies(client, stories, mapping, rules, validate)
        _enrich_dependencies(dependencies, team, basket)
        warnings += [str(w) for w in dependency_warnings]
        warnings += [str(w) for w in fetch_change_fields(client, stories, session['info']['fields'])]
    else:
        dependencies = []
    return {'team': team, 'basket': basket, 'change': change, 'stories': stories, 'dependencies': dependencies,
            'skipped': skipped, 'warnings': warnings}


def load(session, body, connection, validate):
    import jira_routes as routes
    from team_scope import team_filter
    body = body or {}
    team, basket = request(body)
    manual_keys = _manual_change_keys(body.get('manualChanges'))
    client = RefreshClient(session['client'])
    label = routes.basket_value(client, connection, session, basket, str(body.get('basketLabel') or ''))
    mapping, rules = routes.read_config(session, connection)
    ids = field_ids(session, mapping)
    fields = sorted((set(mapping.values()) - {routes.PARENT_LINKS, '', None}) | READ_FIELDS | {ids['candidate']})
    warnings = []
    jql = (team_filter(team) + f' AND {clause(ids["candidate"])} = "Yes" AND {clause(ids["basket"])} is EMPTY'
           ' AND issuetype = Story')
    stories = []
    issues = [item for item in client.search_all(jql, fields) if _still_candidate(item, ids['candidate'])]
    for row in _rows(issues, mapping, rules, validate, team, warnings, ids['candidate']):
        # Cancelled candidates cannot bring in a Change. They can still appear
        # as siblings when another candidate on this team qualifies it.
        if str(row.get('Status') or '').strip().casefold() in ('cancelled', 'canceled'):
            continue
        # Jira's search said the Basket is empty; a row that has one anyway is not a candidate.
        if row.get('Basket') or row.get('Basket Label'): continue
        stage = str(row.get('Dev Stage') or '')
        row['Old Dev Stage'] = stage if stage and not stage.startswith(basket + '-') else ''
        stories.append(row)
    _expand_seed_changes(client, stories, team, basket, mapping, rules, ids, fields, validate, warnings)
    manual_loaded = []
    if manual_keys:
        seen_keys = {row['Issue Key'] for row in stories}
        for ck in manual_keys:
            try:
                change, extra, skipped = _read_change_stories(client, ck, team, basket, mapping, rules, ids, fields, validate, warnings)
            except JiraError as error:
                if error.code == 'JIRA_AUTH_REQUIRED': raise
                warnings.append(f'Manual Change {ck}: {error}')
                continue
            added = 0
            for row in extra:
                if row['Issue Key'] not in seen_keys:
                    seen_keys.add(row['Issue Key'])
                    stories.append(row)
                    added += 1
            manual_loaded.append({'key': change['key'], 'summary': change['summary'], 'type': change['type'],
                                  'added': added, 'skipped': skipped})
    dependencies, dependency_warnings = fetch_dependencies(client, stories, mapping, rules, validate)
    _enrich_dependencies(dependencies, team, basket)
    warnings += [str(w) for w in dependency_warnings]
    warnings += [str(w) for w in fetch_change_fields(client, stories, session['info']['fields'])]
    filled_jql = 'Basket = ' + json.dumps(label, ensure_ascii=False) + ' AND ' + team_filter(team) + ' AND issuetype = Story'
    filled = [row for row in _rows(client.search_all(filled_jql, fields), mapping, rules, validate, team, warnings, ids['candidate'])
              if row.get('Basket') == basket]
    tsr, team_cap = _team_capacity(client, session, connection, team, basket, label, mapping)
    return {'team': team, 'basket': basket, 'basketLabel': label, 'stories': stories, 'dependencies': dependencies,
            'filled': filled, 'tsrCapacity': tsr, 'teamCapacity': team_cap, 'manualChanges': manual_loaded,
            'warnings': warnings}


MAX_KEYS = 100
BASKET_NOT_SETTABLE = ("Jira doesn't let PI Planner set Basket on this story. "
                       "Ask your Jira administrator to add Basket to the Story edit screen.")
EARLIER_UNCONFIRMED = 'An earlier save of this issue is unconfirmed. Check it in Jira first.'
NOT_SENT = 'Not sent: an earlier story failed'
UNCONFIRMED = "Jira hasn't confirmed this save. Check the story in Jira; PI Planner won't send it again."
UNEXPECTED = 'Unexpected error reading this story; nothing more was sent for it.'
# Errors that every later story would meet too (signed out, Publish removed, Jira traffic stopped or unreachable).
STOP_CODES = frozenset({'JIRA_AUTH_REQUIRED', 'ACCESS_DENIED', 'JIRA_QUEUE_FULL', 'JIRA_STOPPED', 'JIRA_WRITES_STOPPED',
                        'JIRA_RATE_LIMITED', 'JIRA_CIRCUIT_OPEN', 'JIRA_BUSY', 'JIRA_UNAVAILABLE'})
BASKET_TEXT = re.compile(r'([0-9]+)(?:\s*\([^)]*\))?')
# Governor refusals: raised before the request is sent.
NOT_SENT_CODES = frozenset({'JIRA_QUEUE_FULL', 'JIRA_STOPPED', 'JIRA_WRITES_STOPPED', 'JIRA_RATE_LIMITED',
                            'JIRA_CIRCUIT_OPEN', 'JIRA_BUSY'})
# Words in an Insight/Assets field's schema.custom, as the batch creator's write (batch_create.field_kind).
ASSETS_WORDS = ('insight', 'rlabs', 'cmdb', 'assets')


def _result(key, outcome, reason='', cleared=''):
    return {'key': key, 'outcome': outcome, 'reason': reason, 'clearedStage': cleared}


def _key(value):
    """One issue key: ASCII only, and one spelling per issue for the gate, the journal and Jira (p-1 is P-1)."""
    if not isinstance(value, str) or not re.fullmatch(ISSUE_KEY_RE, value, re.ASCII):
        raise JiraError('Invalid issue key.', code='APPLY_INVALID', status=400)
    return value.upper()


def _keys(body):
    keys = body.get('keys')
    if not isinstance(keys, list) or not 1 <= len(keys) <= MAX_KEYS:
        raise JiraError(f'Apply between 1 and {MAX_KEYS} stories at a time.', code='APPLY_LIMIT', status=400)
    keys = [_key(k) for k in keys]
    if len(set(keys)) != len(keys): raise JiraError('Duplicate issue keys.', code='APPLY_INVALID', status=400)
    return keys


def _refused(error):
    """True when Jira (or PI Planner before sending) clearly refused the write, so nothing was saved: an HTTP
    3xx/4xx answer (429 included), sign-in or Publish refused, or the traffic governor. Anything else (a server
    error, no answer, an unreadable answer) may have been saved."""
    upstream = getattr(error, 'upstream', None)
    if isinstance(upstream, int) and 300 <= upstream < 500: return True
    return error.code in ('JIRA_AUTH_REQUIRED', 'ACCESS_DENIED') or error.code in NOT_SENT_CODES


def _dict(value):
    return value if isinstance(value, dict) else {}


def _basket_value(meta, object_key):
    """The Basket write: a list of object keys for an Insight/Assets field (or an array schema), else one object."""
    schema = _dict(meta.get('schema'))
    custom = str(schema.get('custom') or '').casefold()
    value = {'key': object_key}
    return [value] if schema.get('type') == 'array' or any(word in custom for word in ASSETS_WORDS) else value


def _read(client, key, ids):
    """The Story's Basket, Candidate, Related Teams and Dev Stage as Jira has them now."""
    wanted = [ids[name] for name in ('basket', 'candidate', 'teams', 'stage') if ids[name]]
    result = client.request('/issue/' + key + '?fields=issuetype,' + ','.join(wanted))
    fields = result.get('fields') if isinstance(result, dict) else None
    if (not isinstance(fields, dict) or str(result.get('key') or '').upper() != key.upper()
            or str(_dict(fields.get('issuetype')).get('name', '')).casefold() != 'story'):
        raise JiraError('Jira did not confirm the Story identity.')
    if any(fid not in fields for fid in wanted): raise JiraError('Jira omitted requested fields; nothing was sent.')
    return fields


def _skip_reason(fields, ids, team, allow_non_candidate=False, allow_other_team=False):
    basket = one(fields[ids['basket']], 'Basket')
    if basket:
        found = BASKET_TEXT.fullmatch(basket)
        return 'already in basket ' + (found[1] if found else basket)
    if not allow_non_candidate and one(fields[ids['candidate']], 'Candidate').casefold() != 'yes': return 'no longer a candidate'
    if not allow_other_team and team not in {TEAM_MAP.get(v.casefold()) for v in values(fields[ids['teams']])}: return 'team removed'
    return ''


def _in_target(raw, target):
    """True when Jira's Basket is the target basket: its number, or the Assets object PI Planner set."""
    from batch_create import cmdb_objects
    found = BASKET_TEXT.fullmatch(one(raw, 'Basket'))
    if found and found[1] == target['basket']: return True
    return [o['key'] for o in cmdb_objects(raw)] == [target['key']]


def saved_matches(client, key, saved):
    """One read of the Basket (and Dev Stage) only: True when Jira shows the basket a PI Plan save (its journal
    entry) sent, and an empty Dev Stage when it cleared one. Also used by jira_apply.check_status."""
    basket_field, stage_field = saved.get('basketField'), saved.get('stageField') or ''
    cleared = saved.get('clearedStage') or ''
    if not basket_field or not saved.get('basket') or (cleared and not stage_field): return False
    wanted = [basket_field] + ([stage_field] if cleared else [])
    result = client.request('/issue/' + key + '?fields=issuetype,' + ','.join(wanted))
    fields = result.get('fields') if isinstance(result, dict) else None
    if (not isinstance(fields, dict) or str(result.get('key') or '').upper() != key.upper()
            or str(_dict(fields.get('issuetype')).get('name', '')).casefold() != 'story'):
        raise JiraError('Jira did not confirm the Story identity.')
    if any(fid not in fields for fid in wanted): return False
    try:
        return (_in_target(fields[basket_field], {'basket': saved['basket'], 'key': saved.get('objectKey') or ''})
                and not (cleared and one(fields[stage_field], 'Dev Stage')))
    except JiraError:
        return False  # several values: not the save that was sent


def _confirm(client, key, saved):
    """Read the Story back up to twice, 0.5 s apart."""
    for attempt in range(2):
        try:
            if saved_matches(client, key, saved): return True
        except JiraError as error:
            if not error.retryable or attempt: raise
        if not attempt: time.sleep(0.5)
    return False


def _earlier_save(client, connection, owner, key, target, gate):
    """A key whose earlier save is unconfirmed is never written again. This account's own PI Plan save is checked
    by reading Jira; when Jira shows it, it is recorded as verified."""
    from jira_apply import record
    from private_drafts import journal_key
    with connection() as c:
        found = c.execute('SELECT value FROM metadata WHERE key=?', (journal_key(owner, key),)).fetchone()
    prior = json.loads(found['value']) if found else {}
    blocked = _result(key, 'failed', EARLIER_UNCONFIRMED)
    if gate['owner'] != owner or prior.get('source') != 'pi-plan' or prior.get('state') not in ('sending', 'unconfirmed'):
        return blocked, False
    try:
        if not saved_matches(client, key, prior): return blocked, False
    except JiraError as error:
        return blocked, error.code in STOP_CODES  # the journal stays as it is
    record(connection, key, 'verified', owner, **{k: v for k, v in prior.items() if k != 'state'})
    if prior['basket'] != target['basket']: return _result(key, 'skipped', 'already in basket ' + prior['basket']), False
    return _result(key, 'moved', 'Confirmed an earlier save', prior.get('clearedStage') or ''), False


def _apply_one(client, connection, owner, key, team, target, ids, sent, allow_non_candidate=False, allow_other_team=False):
    """One Story: (result, stop). stop: every later Story would fail the same way, so send nothing more.
    sent['saved'] is set just before the write goes to Jira, so apply() knows an unexpected error came after it."""
    from jira_apply import record
    from jira_writeback import encode_stage
    with connection() as c:
        gate = c.execute('SELECT owner,state FROM issue_write_state WHERE issue_key=?', (key,)).fetchone()
    if gate and gate['state'] in ('sending', 'unconfirmed'): return _earlier_save(client, connection, owner, key, target, gate)
    fields = _read(client, key, ids)
    reason = _skip_reason(fields, ids, team, allow_non_candidate=allow_non_candidate, allow_other_team=allow_other_team)
    if reason: return _result(key, 'skipped', reason), False
    stage = one(fields[ids['stage']], 'Dev Stage') if ids['stage'] else ''
    clear = bool(stage) and not stage.startswith(target['basket'] + '-')
    # An edit screen Jira returns in another shape counts as one without the fields.
    edit = _dict(_dict(client.request('/issue/' + key + '/editmeta')).get('fields'))
    basket_meta = _dict(edit.get(ids['basket']))
    operations = basket_meta.get('operations')
    if not isinstance(operations, list) or 'set' not in operations:
        return _result(key, 'failed', BASKET_NOT_SETTABLE), True
    payload = {ids['basket']: _basket_value(basket_meta, target['key'])}
    if clear:
        stage_meta = edit.get(ids['stage'])
        if isinstance(stage_meta, dict) and stage_meta.get('required'):
            return _result(key, 'skipped', f"Dev Stage {stage} can't be cleared (Jira requires it)"), False
        if (not isinstance(stage_meta, dict) or not isinstance(stage_meta.get('operations', []), list)
                or not isinstance(stage_meta.get('schema') or {}, dict)):
            return _result(key, 'failed', f"Dev Stage {stage} can't be cleared: Jira's edit screen doesn't offer Dev Stage."), False
        payload[ids['stage']] = encode_stage(stage_meta, '', 'Dev Stage')
    # Everything needed to check this save later without the request: by PI Plan (_earlier_save) and by
    # Check Jira save status (jira_apply.check_status).
    saved = {'source': 'pi-plan', 'basket': target['basket'], 'objectKey': target['key'], 'basketField': ids['basket'],
             'stageField': ids['stage'], 'clearedStage': stage if clear else '', 'fields': payload,
             'before': {'Dev Stage': stage}}
    record(connection, key, 'sending', owner, **saved)
    sent['saved'] = saved
    try:
        client.request('/issue/' + key, {'fields': payload}, method='PUT')
    except JiraError as error:
        # A clear refusal saved nothing, so the issue isn't blocked. Anything else (no answer, a server error,
        # an unreadable answer) may still mean Jira saved it: unconfirmed, and never sent again.
        refused = _refused(error)
        record(connection, key, 'failed' if refused else 'unconfirmed', owner, **saved)
        result = _result(key, 'failed', str(error)) if refused else _result(key, 'unconfirmed', UNCONFIRMED + ' ' + str(error))
        return result, error.code in STOP_CODES
    try: confirmed = _confirm(client, key, saved)
    except JiraError: confirmed = False
    if not confirmed:
        record(connection, key, 'unconfirmed', owner, **saved)
        return _result(key, 'unconfirmed', UNCONFIRMED), False
    record(connection, key, 'verified', owner, **saved)
    return _result(key, 'moved', '', saved['clearedStage']), False


def _unexpected(connection, owner, key, saved, error):
    """The result for a Story that raised something other than JiraError. Only the error's type and stack are
    logged, never its message, which can carry issue text. After the write was sent, Jira may have saved it:
    unconfirmed, and never sent again."""
    import sys, traceback
    from jira_apply import record
    print(f'PI Plan apply: unexpected {type(error).__name__} for one story\n'
          + ''.join(traceback.format_tb(error.__traceback__)).rstrip(), file=sys.stderr, flush=True)
    if not saved: return _result(key, 'failed', UNEXPECTED)
    try: record(connection, key, 'unconfirmed', owner, **saved)
    except Exception:
        pass  # The gate still says 'sending' from before the write, which blocks a resend just the same.
    return _result(key, 'unconfirmed', UNCONFIRMED)


def check_status(session, body, connection):
    """POST /api/jira/pi-plan/status {key}: Check save status of this account's PI Plan save of one Story.
    PI Plan Stories are not in the shared stories table, so this is not a story route (no require_story); the
    key must be visible to the caller and have this account's PI Plan journal entry. Reads Jira only."""
    from jira_apply import check_pi_plan_save
    from jira_governor import apply_slot
    from jira_visibility import require_visible
    from private_drafts import account, journal_key
    key = _key((body if isinstance(body, dict) else {}).get('key'))
    require_visible(session, key)
    owner = account(session['info'].get('username'))
    with apply_slot():
        with connection() as c:
            found = c.execute('SELECT value FROM metadata WHERE key=?', (journal_key(owner, key),)).fetchone()
        saved = json.loads(found['value']) if found else {}
        if not isinstance(saved, dict) or saved.get('source') != 'pi-plan':
            raise JiraError(f'No PI Plan save to check for {key}.', code='PI_PLAN_NO_SAVE', status=400)
        return check_pi_plan_save(session, connection, key, owner, saved)


def apply(session, body, connection):
    """POST /api/jira/pi-plan/apply {team, basket, keys, manualKeys?, otherTeamKeys?}: set each Story's Basket to the target basket, in order."""
    import jira_routes as routes
    from batch_create import cmdb_objects
    from jira_governor import apply_slot
    from private_drafts import account
    body = body if isinstance(body, dict) else {}
    team, basket = request(body)
    keys = _keys(body)
    manual_keys = _optional_key_set(body.get('manualKeys'), set(keys))
    other_team_keys = _optional_key_set(body.get('otherTeamKeys'), set(keys))
    owner = account(session['info'].get('username'))
    client = session['client']
    # The Assets object written comes from basket labels the server knows, never from the request body.
    label = routes.basket_value(RefreshClient(client), connection, session, basket)
    objects = cmdb_objects(label)
    if len(objects) != 1:
        raise JiraError(f"Basket {basket} has no Jira Assets object, so PI Planner can't set it. Nothing was sent.")
    mapping, _ = routes.read_config(session, connection)
    ids = field_ids(session, mapping)
    target = {'basket': basket, 'key': objects[0]['key']}
    results, stopped = [], False
    for key in keys:
        if stopped:
            results.append(_result(key, 'skipped', NOT_SENT))
            continue
        sent = {}
        try:
            # Gate check to journal, one Story at a time across the server, like Planning's Apply.
            with apply_slot():
                result, stopped = _apply_one(client, connection, owner, key, team, target, ids, sent,
                                             allow_non_candidate=(key in manual_keys),
                                             allow_other_team=(key in other_team_keys))
        except JiraError as error:
            # Nothing was sent for this Story (a write's own errors are handled in _apply_one).
            result, stopped = _result(key, 'failed', str(error)), error.code in STOP_CODES
        except Exception as error:
            # A bug or an answer of a shape nobody expected: this Story only. The results gathered so far are still
            # returned, so the browser doesn't mislabel Stories already moved.
            result = _unexpected(connection, owner, key, sent.get('saved'), error)
        results.append(result)
    return {'results': results, 'basket': basket}
