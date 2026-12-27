"""Review one dashboard Change, then confirm the reviewed action once under the Jira session lock."""
import re
import secrets
import time
import unicodedata
from difflib import SequenceMatcher

from bug_mode import find_field
from cto_approval import MAX_KEYS, story_mapping
from jira_client import JiraError, display_text, PARENT_LINKS
from mover import KEY, clean_key, eligible_stories, epic_key, move, production_group_field, production_group_teams
from team_scope import TEAM_NAMES, canonical_team


def summary_parts(text):
    text = unicodedata.normalize('NFKC', text).casefold().translate(str.maketrans(
        'آأإيىكة۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩', 'اااییکه01234567890123456789'))
    text = ''.join(c for c in text if not unicodedata.combining(c) and c not in 'ـ\u200d')
    words = re.findall(r'[^\W_]+', text)
    future = 'اتی' in words
    core = ''.join(w for w in words if w != 'اتی' and not re.fullmatch(r'4\d{3}', w))
    return core, future


def suggest(summary, candidates):
    base, _ = summary_parts(summary)
    best, score = None, 0
    for candidate in candidates:
        core, future = summary_parts(candidate['summary'])
        if not base or not core:
            continue
        similarity = SequenceMatcher(None, base, core, autojunk=False).ratio()
        rank = similarity + (0.25 if future else 0)
        if similarity >= 0.62 and rank > score:
            best, score = candidate, rank
    return best


def read_parent(client, key, field, pg_field=None):
    wanted = f'issuetype,summary,{field}' + (f',{pg_field}' if pg_field else '')
    issue = client.request(f'/issue/{key}?fields={wanted}')
    fields = issue.get('fields') or {}
    kind = display_text(fields.get('issuetype')).casefold()
    if issue.get('key', key) != key or kind not in ('change', 'epic'):
        raise JiraError('The issue key or type changed. Refresh Change Conflicts.')
    epic = epic_key(fields[field]) if field in fields else None
    if kind == 'change' and epic is None:
        raise JiraError(f'Cannot verify Epic Link for {key}. Check the field and your Jira permissions.')
    parent = {'key': key, 'type': kind, 'summary': str(fields.get('summary') or ''), 'epic': epic}
    if pg_field:
        parent['productionGroups'] = sorted(production_group_teams(fields.get(pg_field)))
    return parent


def conversion(client, key):
    actions = client.request(f'/issue/{key}/transitions').get('transitions') or []
    matches = [a for a in actions if re.sub(r'\s+', ' ', a.get('name', '').strip().casefold()) == 'convert to epic'
               and re.fullmatch(r'[0-9]{1,18}', str(a.get('id', '')))]
    return str(matches[0]['id']) if len(matches) == 1 else ''


def review(session, connection, body):
    client = session['client']
    key = clean_key(body.get('source'), 'source')
    team = canonical_team(body.get('team'))
    if team not in TEAM_NAMES:
        raise JiraError('Select a planner team.')
    field = (find_field(session['info'].get('fields') or [], 'Epic Link') or {}).get('id')
    if not field:
        raise JiraError('Epic Link is missing or ambiguous in Jira.')
    pg_field = production_group_field(session.get('info'))
    if not pg_field:
        raise JiraError('ProductionGroup is missing or ambiguous in Jira.')
    source = read_parent(client, key, field, pg_field)
    source_groups = source.pop('productionGroups')
    if source['type'] == 'epic':
        return {'action': 'clean', 'source': source}
    if team not in source_groups:
        raise JiraError(f'{key} does not belong to {TEAM_NAMES[team]} (ProductionGroup). Refresh Change Conflicts.')
    epic = source['epic']
    if epic != body.get('epic'):
        raise JiraError('Epic Link changed. Refresh Change Conflicts and review again.')
    if not client.search_all(f'key = {key} AND project = Service AND statusCategory != Done '
                             'AND status != "Environment Confirm"', ['issuetype']):
        raise JiraError('The source is no longer an open Service Change. Refresh Change Conflicts.')
    query = f'issueFunction in linkedIssuesOf("key = {key}", "child") AND ' + eligible_stories()
    mapping, _ = story_mapping(session, connection)
    basket = mapping.get('Basket')
    if not basket or basket == PARENT_LINKS:
        raise JiraError('Map Basket in Jira settings before resolving conflicts.')
    team_field = mapping.get('Related Teams')
    if team_field == PARENT_LINKS:
        team_field = None
    story_fields = ['summary', 'status', 'issuetype', basket, *([team_field] if team_field else [])]
    stories = []
    for issue in client.search_all(query, story_fields):
        # A recently edited field can already disagree with the Jira search index.
        fields = issue.get('fields') or {}
        status = display_text(fields.get('status')).casefold()
        if (basket not in fields or fields[basket] not in (None, '', [])
                or display_text(fields.get('issuetype')).casefold() != 'story'
                or not status or status in ('cancelled', 'canceled')):
            raise JiraError(f'Cannot confirm an active unbasketed Story for {issue["key"]}. Refresh and review again.')
        stories.append({
            'key': issue['key'],
            'summary': str(fields.get('summary') or ''),
            'team': display_text(fields.get(team_field)) if team_field else '',
        })
    if not stories:
        raise JiraError('No eligible unbasketed Stories remain under this Change. Refresh Change Conflicts.')
    if not epic:
        transition = conversion(client, key)
        return {'action': 'convert' if transition else 'manual', 'source': source, 'transition': transition}
    if len(stories) > MAX_KEYS:
        raise JiraError(f'More than {MAX_KEYS} Stories match. Use Mover to move them in smaller groups.')
    if body.get('target'):
        target = read_parent(client, clean_key(body['target'], 'destination'), field)
        if target['key'] == key or target['type'] != 'change' or target['epic'] != epic:
            raise JiraError(f'Choose a different Change linked to {epic}.')
    else:
        candidates = client.search_all(f'"Epic Link" = {epic} AND issuetype = Change AND key != {key} '
                                       'AND statusCategory != Done', ['summary'])
        target = suggest(source['summary'], [
            {'key': i['key'], 'summary': str(i['fields'].get('summary') or ''), 'type': 'change', 'epic': epic}
            for i in candidates if i['key'] != key and KEY.fullmatch(i['key'])])
    return {'action': 'move', 'source': source, 'target': target, 'stories': stories, 'selectable': True}


def preview(session, connection, body):
    plan = review(session, connection, body)
    session.pop('conflictPreview', None)
    if plan['action'] in ('manual', 'clean') or (plan['action'] == 'move' and not plan['target']):
        return plan
    token = secrets.token_urlsafe(24)
    intent = {'team': body['team'], 'source': plan['source']['key'], 'epic': plan['source']['epic'],
              'target': (plan.get('target') or {}).get('key')}
    session['conflictPreview'] = (token, time.monotonic(), intent, plan)
    return {**plan, 'token': token}


def apply(session, connection, body):
    saved = session.get('conflictPreview')
    if not saved or saved[0] != body.get('token') or time.monotonic() - saved[1] > 900:
        raise JiraError('This review expired or was replaced. Review the Change again.')
    _, _, intent, plan = session.pop('conflictPreview')
    if review(session, connection, intent) != plan:
        raise JiraError('The reviewed details changed in Jira. Review again before continuing.')
    key = intent['source']
    if plan['action'] == 'convert':
        client = session['client']
        client.request(f'/issue/{key}/transitions', {'transition': {'id': plan['transition']}}, method='POST')
        issue = client.request(f'/issue/{key}?fields=issuetype')
        if issue.get('key', key) != key or display_text((issue.get('fields') or {}).get('issuetype')).casefold() != 'epic':
            raise JiraError('Jira has not confirmed an Epic. Check the issue in Jira before continuing.')
        return {'action': 'clean', 'source': plan['source']}
    selected = body.get('keys')
    reviewed = [s['key'] for s in plan['stories']]
    if (not isinstance(selected, list) or not selected or len(selected) > len(reviewed)
            or any(k not in reviewed for k in selected) or len(set(selected)) != len(selected)):
        raise JiraError('Choose one or more Stories from this review.')
    return move(session, connection, {'from': key, 'to': intent['target'],
                                      'keys': [k for k in reviewed if k in selected]})
