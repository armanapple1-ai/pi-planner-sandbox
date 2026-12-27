"""Transient, read-only lookup of directly linked Bugs for Stories."""
import json

from jira_client import JiraError
from bug_mode import find_field, LINK_WORDS, SEVERITY_FIELD, ISSUE_KEY

MAX_STORIES = 200
READ_BATCH = 100


def _read(client, keys, fields):
    """Direct Jira searches deliberately bypass RefreshClient/jira_cache and IssueStore."""
    found = {}
    ordered = list(keys)
    for start in range(0, len(ordered), READ_BATCH):
        batch = ordered[start:start + READ_BATCH]
        jql = 'key in (' + ', '.join(json.dumps(key) for key in batch) + ')'
        for issue in client.search_all(jql, fields, validate=False):
            if issue.get('key') in batch:
                found[issue['key']] = issue
    return found


def _keys(body):
    keys = body.get('keys') if isinstance(body, dict) else None
    if not isinstance(keys, list):
        raise JiraError('keys must be a list of Jira issue keys.', code='INVALID_STORY_KEYS', status=400)
    if len(keys) > MAX_STORIES:
        raise JiraError(f'At most {MAX_STORIES} Stories may be looked up at once.',
                        code='TOO_MANY_STORIES', status=400)
    result = []
    seen = set()
    for key in keys:
        if not isinstance(key, str) or not ISSUE_KEY.fullmatch(key):
            raise JiraError('Every key must be a valid Jira issue key.', code='INVALID_STORY_KEYS', status=400)
        canonical = key.upper()
        if canonical not in seen:
            result.append(canonical)
            seen.add(canonical)
    return result


def handle(client, info, body, session=None):
    keys = _keys(body)
    if session is not None:
        from jira_visibility import account_visible_keys
        visible = account_visible_keys(session, set(keys))
        keys = [key for key in keys if key in visible]
    severity_field = find_field(info.get('fields'), SEVERITY_FIELD)
    fields = ['status', 'issuelinks', 'issuetype']
    if severity_field:
        fields.append(severity_field['id'])
    fields.append('priority')
    stories_read = _read(client, keys, fields)
    bug_keys = set()
    result = []
    unavailable = []
    for key in keys:
        issue = stories_read.get(key)
        if not issue or str((((issue.get('fields') or {}).get('issuetype') or {}).get('name')) or '').casefold() != 'story':
            unavailable.append(key)
            continue
        issue_fields = issue.get('fields') or {}
        status = str(((issue_fields.get('status') or {}).get('name')) or '')
        links = issue_fields.get('issuelinks') or []
        found = {}
        for link in links:
            if not isinstance(link, dict):
                continue
            link_type = link.get('type') if isinstance(link.get('type'), dict) else {}
            for direction in ('inward', 'outward'):
                other = link.get(direction + 'Issue')
                if not isinstance(other, dict):
                    continue
                bug_key = other.get('key')
                if isinstance(bug_key, str) and ISSUE_KEY.fullmatch(bug_key):
                    wording = str(link_type.get(direction) or '').strip().casefold()
                    entry = found.setdefault(bug_key, {'relations': set(), 'known_non_bug': False})
                    if wording:
                        entry['relations'].add(wording)
                    other_type = str((((other.get('fields') or {}).get('issuetype') or {}).get('name')) or '').strip().casefold()
                    if other_type and other_type != 'bug':
                        entry['known_non_bug'] = True
                    bug_keys.add(bug_key)
        result.append({'key': issue.get('key', key), 'status': status, 'bugs': found})
    bug_data = _read(client, sorted(bug_keys), fields) if bug_keys else {}
    for story in result:
        bugs = []
        unverified_links = []
        for bug_key, meta in story['bugs'].items():
            issue = bug_data.get(bug_key)
            if not issue:
                if (meta['relations'] & LINK_WORDS) and not meta['known_non_bug']:
                    unverified_links.append(bug_key)
                continue
            if str((((issue.get('fields') or {}).get('issuetype') or {}).get('name')) or '').casefold() != 'bug':
                continue
            f = issue.get('fields') or {} if issue else {}
            severity = None
            if severity_field and severity_field['id'] in f:
                raw = f.get(severity_field['id'])
                if isinstance(raw, dict):
                    raw = raw.get('value') if raw.get('value') is not None else raw.get('name')
                    severity = raw.strip() or None if isinstance(raw, str) else None
                elif isinstance(raw, list):
                    severity = None
                elif isinstance(raw, str):
                    severity = raw.strip() or None
            priority = (f.get('priority') or {}).get('name') if isinstance(f.get('priority'), dict) else None
            priority = priority.strip() or None if isinstance(priority, str) else None
            bug_status = (f.get('status') or {}).get('name') if isinstance(f.get('status'), dict) else None
            bug_status = bug_status.strip() or None if isinstance(bug_status, str) else None
            bugs.append({
                'key': bug_key,
                'severity': severity,
                'priority': priority or None,
                'status': bug_status or None,
                'relations': sorted(meta['relations']),
            })
        story['bugs'] = bugs
        if unverified_links:
            story['unverifiedLinks'] = sorted(unverified_links)
    response = {'stories': result}
    if unavailable:
        response['unavailable'] = unavailable
    return response
