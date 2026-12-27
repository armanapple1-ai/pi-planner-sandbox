"""CTO Approval: read the Stories listed in a basket entry/exit request, with their parent Change's
Customer, for the approval email. Read-only: never writes to Jira or to the local database."""
import json
import re
from jira_client import JiraError, PARENT_LINKS, TEAM_MAP, bulk_issues, normalize, values
from batch_create import cmdb_objects
from bug_mode import find_field

ISSUE_KEY = re.compile(r'[A-Za-z][A-Za-z0-9_]*-\d+')
MAX_KEYS = 100
CUSTOMER_FIELD = 'Customer'
STORY_FIELDS = {'summary', 'issuetype', 'status', 'issuelinks'}


def clean_keys(raw):
    """Trimmed, upper-cased, de-duplicated issue keys; raises JiraError for anything else."""
    if not isinstance(raw, list) or not raw:
        raise JiraError('Enter at least one issue key.')
    keys = list(dict.fromkeys(str(k).strip().upper() for k in raw if str(k).strip()))
    if not keys:
        raise JiraError('Enter at least one issue key.')
    if len(keys) > MAX_KEYS:
        raise JiraError(f'Add at most {MAX_KEYS} issue keys at a time.')
    wrong = [k for k in keys if not ISSUE_KEY.fullmatch(k)]
    if wrong:
        raise JiraError('Not an issue key: ' + ', '.join(wrong[:5]) + '.')
    return keys


def story_mapping(session, connection):
    """Field mappings and link rules as Refresh Jira uses them: saved settings over session defaults."""
    from jira_routes import upgrade_config
    with connection() as c:
        saved = c.execute('SELECT value FROM metadata WHERE key=?', ('jira_config',)).fetchone()
    config = upgrade_config(json.loads(saved[0]) if saved else {}, session['info'])
    mapping = {**(session['info'].get('mapping') or {}), **(config.get('mapping') or {})}
    return mapping, config.get('linkRules') or {}


def customer_text(raw):
    """A Customer value as people read it: CMDB object names, else plain text."""
    objects = cmdb_objects(raw)
    if objects:
        return ', '.join(dict.fromkeys(o['label'] for o in objects))
    try:
        return '; '.join(values(raw))
    except JiraError:
        return ''


def story_record(issue, mapping, rules, validate, team):
    """The Story's planning fields. The selected team is used when its Related Teams include it, so a
    Story that also lists analysis/test teams reads as the selected team's (as in Refresh Jira)."""
    listed = {TEAM_MAP[x.casefold()] for x in values((issue.get('fields') or {}).get(mapping.get('Related Teams', '')))
              if x.casefold() in TEAM_MAP}
    row = normalize(issue, mapping, rules, validate, selected_team=team if team in listed else None)
    return {'key': row['Issue Key'], 'summary': row['Summary'], 'devTime': row['Dev Time'], 'devStage': row['Dev Stage'],
            'basket': row['Basket'], 'team': row['Team'], 'change': row['Change'], 'changeSummary': row['Change Summary'], 'customer': ''}


def read_issues(client, info, keys, mapping, rules, validate, team=None):
    """One record per key, in the order given: the Story's fields, or {key, error}.
    Each parent Change is read once, for its summary (the Change column) and its Customer."""
    fields = sorted((set(v for v in mapping.values() if v) - {PARENT_LINKS}) | STORY_FIELDS)
    fetched = bulk_issues(client, keys, fields)
    issues = []
    for key in keys:
        issue = fetched.get(key)
        if not issue:
            issues.append({'key': key, 'error': 'Not found in Jira, or you don’t have permission to see it.'})
            continue
        try:
            issues.append(story_record(issue, mapping, rules, validate, team))
        except ValueError as error:
            issues.append({'key': key, 'error': str(error)})
    warnings = []
    changes = sorted({i['change'] for i in issues if i.get('change')})
    if changes:
        field = find_field(info.get('fields'), CUSTOMER_FIELD)
        if not field:
            warnings.append('Jira has no single field named “Customer”, so the Customer column is empty.')
        parents = bulk_issues(client, changes, ['summary'] + ([field['id']] if field else []))
        missing = [key for key in changes if key not in parents]
        if missing:
            warnings.append('Change not returned by Jira (unavailable or not permitted): ' + ', '.join(missing) + '.')
        for issue in issues:
            parent = parents.get(issue.get('change'))
            if parent:
                fields = parent.get('fields') or {}
                issue['changeSummary'] = fields.get('summary') or issue['changeSummary']
                if field:
                    issue['customer'] = customer_text(fields.get(field['id']))
    return issues, warnings


def handle(session, body, connection, validate):
    """POST /api/jira/cto-approval/issues. Runs under the Jira session lock."""
    keys = clean_keys(body.get('keys'))
    mapping, rules = story_mapping(session, connection)
    issues, warnings = read_issues(session['client'], session['info'], keys, mapping, rules, validate, body.get('team'))
    return {'issues': issues, 'warnings': warnings}
