"""Story page (/story/KEY): one Jira issue read live for the planning cockpit. Read-only: nothing is
written to Jira or to the planner database.

GET /api/issues/KEY/view          issue, planning fields, details, comments, Outlook keywords
GET /api/issues/KEY/dependencies  the issue's dependency graph, as rows the Story View draws
"""
import re
import time
from jira_client import (BASE_URL, PARENT_LINKS, JiraError, display_text, values, is_parent_child, link_relations,
                         dependency_snapshot, fetch_dependencies, issue_detail_snapshot, RefreshClient)
from issue_preview import description_text, session_reply

KEY = re.compile(r'[A-Za-z][A-Za-z0-9_]*-\d+')
# Found by Jira field name, ignoring case and punctuation, like the display columns. Not confirmed on the
# real Jira: a field that is not found leaves its section out.
NAMED_FIELDS = {'Candidate': ['candidate'], 'ProductionGroup': ['productiongroup'],
                'Acceptance Criteria': ['acceptancecriteria', 'acceptancecriterias']}
PLANNING_FIELDS = ['Basket', 'Dev Stage', 'Analysis Stage', 'Test Stage', 'Dev Time', 'Business Service', 'Related Teams']
DEPENDENCY_LIMIT = 150
# The page reads /view, then /dependencies for the same issue. /view also asks for the dependency fields and
# keeps its answer on the session (this person's Jira account) for one use within RECENT_SECONDS, so the
# issue is read from Jira once per page load or Refresh, not twice.
RECENT_SECONDS = 60
RECENT_MAX = 20
YES = {'yes', 'true', 'y', '1', 'بله', 'بلی'}


def plain(name):
    return re.sub(r'[^a-z0-9]+', '', str(name).casefold())


def named_fields(info):
    """{label: field id} for NAMED_FIELDS: the pinned id when Jira has it (jira_catalog), else the field
    whose name matches, if exactly one does."""
    from jira_catalog import resolve
    found = {}
    for label, names in NAMED_FIELDS.items():
        field_id = resolve(info.get('fields', []), label, lambda name, names=names: plain(name) in names)
        if field_id and re.fullmatch(r'[A-Za-z0-9_]+', field_id): found[label] = field_id
    return found


def iso(value):
    """Jira time as ISO 8601 with a colon in the offset (+0330 → +03:30), which every browser parses."""
    return re.sub(r'([+-]\d{2})(\d{2})$', r'\1:\2', value) if isinstance(value, str) else None


def person(value):
    if not isinstance(value, dict): return None
    name = value.get('displayName') or value.get('name') or value.get('accountId')
    if not name: return None
    avatars = value.get('avatarUrls') if isinstance(value.get('avatarUrls'), dict) else {}
    avatar = avatars.get('48x48') or avatars.get('32x32') or ''
    # Only Jira's own images; anything else is dropped rather than loaded by the page.
    return {'name': str(name), 'key': str(value.get('key') or value.get('name') or value.get('accountId') or ''),
            'avatar': avatar if isinstance(avatar, str) and avatar.startswith(BASE_URL + '/') else ''}


def text(value):
    """Wiki markup as stored by Jira Server, or an Atlassian document flattened to text."""
    if value is None: return ''
    return value if isinstance(value, str) else description_text(value).strip()


def brief(issue):
    """{key, summary, status, type} of an issue embedded in a link, subtasks or parent field."""
    if not isinstance(issue, dict) or not KEY.fullmatch(str(issue.get('key', ''))): return None
    f = issue.get('fields') if isinstance(issue.get('fields'), dict) else {}
    return {'key': issue['key'], 'summary': str(f.get('summary') or ''),
            'status': str((f.get('status') or {}).get('name') or ''), 'type': str((f.get('issuetype') or {}).get('name') or '')}


def hierarchy(f, mapping):
    """(parents, children, links) for display. Lenient on purpose: planning import keeps its strict
    parent rules (resolve_parent); here every parent found is shown."""
    parents, children, links = {}, {}, []
    for link in f.get('issuelinks') or []:
        kind = link.get('type') or {}
        direction = 'outward' if link.get('outwardIssue') else 'inward'
        linked = brief(link.get(direction + 'Issue'))
        if not linked: continue
        relation = str(kind.get(direction) or kind.get('name') or 'relates to')
        if is_parent_child(link):
            (parents if relation.strip().casefold() == 'parent' else children).setdefault(linked['key'], linked)
        else:
            links.append({**linked, 'relation': relation})
    for sub in f.get('subtasks') or []:
        found = brief(sub)
        if found: children.setdefault(found['key'], found)
    for field in ['parent', mapping.get('Parent', '')]:
        raw = f.get(field) if field and field != PARENT_LINKS else None
        found = brief(raw) if isinstance(raw, dict) else None
        if not found and isinstance(raw, str) and KEY.fullmatch(raw.strip()):
            found = {'key': raw.strip(), 'summary': '', 'status': '', 'type': ''}
        if found: parents.setdefault(found['key'], found)
    links.sort(key=lambda x: (x['relation'].casefold(), x['key']))
    return list(parents.values()), list(children.values()), links


def candidate(raw, issue_type):
    found = display_text(raw)
    if found: return 'Yes' if found.strip().casefold() in YES else ('No' if found.strip().casefold() in {'no', 'false', 'n', '0', 'خیر'} else found)
    # Empty means No for a Story (as Batch Issue Creator writes it); other issue types don't use it.
    return 'No' if issue_type.casefold() == 'story' else None


def comments(f):
    block = f.get('comment') if isinstance(f.get('comment'), dict) else {}
    items = [c for c in block.get('comments') or [] if isinstance(c, dict)]
    result = [{'id': str(c.get('id') or ''), 'author': person(c.get('author')), 'created': iso(c.get('created')),
               'updated': iso(c.get('updated')), 'body': text(c.get('body'))} for c in items]
    result.sort(key=lambda c: (c['created'] or '', c['id'].zfill(12)))
    total = block.get('total')
    return result, total if type(total) is int and total >= len(result) else len(result)


def view_fields(mapping, named):
    mapped = [mapping.get(label, '') for label in PLANNING_FIELDS + ['Parent']]
    ids = {v for v in mapped + list(named.values()) if v and v != PARENT_LINKS and re.fullmatch(r'[A-Za-z0-9_]+', v)}
    return sorted(ids | {'summary', 'description', 'status', 'assignee', 'reporter', 'priority', 'issuetype', 'labels',
                         'created', 'updated', 'issuelinks', 'subtasks', 'comment', 'parent'})


def dependency_fields(mapping):
    return sorted((set(mapping.values()) - {PARENT_LINKS, '', None}) | {'summary', 'issuetype', 'status', 'priority', 'issuelinks', 'labels', 'assignee'})


def keep_recent(session, key, fields, issue):
    recent = session.setdefault('recentIssues', {})
    recent[key] = (time.monotonic(), set(fields), issue)
    for old in sorted(recent, key=lambda k: recent[k][0])[:-RECENT_MAX]: recent.pop(old, None)


def recent_issue(session, key, fields):
    """The issue /view just read, if it asked for these fields; used once."""
    kept = (session.get('recentIssues') or {}).pop(key, None)
    if kept and time.monotonic() - kept[0] < RECENT_SECONDS and set(fields) <= kept[1]: return kept[2]
    return None


def read_view(session, connection, key):
    from jira_routes import read_config
    from outlook_search import summary_keywords
    mapping, _ = read_config(session, connection)
    named = named_fields(session['info'])
    fields = sorted(set(view_fields(mapping, named)) | set(dependency_fields(mapping)))
    issue = session['client'].request('/issue/' + key + '?fields=' + ','.join(fields))
    if not isinstance(issue, dict) or not isinstance(issue.get('fields'), dict) or not KEY.fullmatch(str(issue.get('key', ''))):
        raise JiraError('Jira returned an invalid issue response.')
    keep_recent(session, key, fields, issue)
    f = issue['fields']; warnings = []
    issue_type = str((f.get('issuetype') or {}).get('name') or '')

    def field(label, source=mapping):
        field_id = source.get(label)
        if not field_id or field_id == PARENT_LINKS: return ''
        try: return display_text(f.get(field_id))
        except Exception:
            warnings.append(f'{label} could not be read.'); return ''

    try: related_teams = [x for x in values(f.get(mapping.get('Related Teams', ''))) if x] if mapping.get('Related Teams') else []
    except JiraError: related_teams = []; warnings.append('Related Teams could not be read.')
    basket = field('Basket')
    parents, children, links = hierarchy(f, mapping)
    comment_list, comment_total = comments(f)
    summary = str(f.get('summary') or '')
    status = f.get('status') or {}
    related = list(dict.fromkeys(x['key'] for x in parents + children + links if x['key'] != issue['key']))
    return {
        'key': issue['key'], 'summary': summary, 'type': issue_type,
        'status': str(status.get('name') or ''), 'statusCategory': str((status.get('statusCategory') or {}).get('key') or ''),
        'priority': str((f.get('priority') or {}).get('name') or ''),
        'created': iso(f.get('created')), 'updated': iso(f.get('updated')),
        'assignee': person(f.get('assignee')), 'reporter': person(f.get('reporter')),
        'me': {'displayName': str(session['info'].get('displayName') or '')},
        'jiraUrl': BASE_URL + '/browse/' + issue['key'],
        'planning': {
            'candidate': candidate(f.get(named['Candidate']), issue_type) if 'Candidate' in named else None,
            'basket': (re.match(r'\d+', basket) or [basket])[0] if basket else '',
            'basketLabel': basket, 'devStage': field('Dev Stage'), 'analysisStage': field('Analysis Stage'),
            'testStage': field('Test Stage'), 'devTime': field('Dev Time'), 'businessService': field('Business Service'),
            'productionGroup': field('ProductionGroup', named), 'relatedTeams': related_teams,
            'labels': [str(x) for x in f.get('labels') or [] if str(x).strip()],
        },
        'description': text(f.get('description')),
        'acceptanceCriteria': text(f.get(named['Acceptance Criteria'])) if 'Acceptance Criteria' in named else '',
        'parents': parents, 'children': children, 'links': links,
        'comments': comment_list, 'commentTotal': comment_total,
        'keywords': summary_keywords(summary), 'relatedKeys': related[:15],
        'fieldsFound': sorted(named), 'warnings': warnings,
    }


def root_row(issue, mapping, rules, validate):
    """The issue as a dependency row. A Story reads like a Refresh Jira dependency; any other type
    (a Change, a Bug) keeps its key, type, status and links, with planning fields read leniently."""
    f = issue.get('fields') or {}
    if str((f.get('issuetype') or {}).get('name') or '').casefold() in ('', 'story'):
        return dependency_snapshot(issue, mapping, rules, validate)
    return {**issue_detail_snapshot(issue, mapping), **link_relations(f, rules)}


def read_dependencies(session, connection, validate, key):
    from jira_routes import read_config
    mapping, rules = read_config(session, connection)
    client = RefreshClient(session['client'])
    fields = dependency_fields(mapping)
    issue = recent_issue(session, key, fields) or session['client'].request('/issue/' + key + '?fields=' + ','.join(fields))
    if not isinstance(issue, dict) or not isinstance(issue.get('fields'), dict) or not KEY.fullmatch(str(issue.get('key', ''))):
        raise JiraError('Jira returned an invalid issue response.')
    root = root_row(issue, mapping, rules, validate)
    records, warnings = fetch_dependencies(client, [root], mapping, rules, validate, limit=DEPENDENCY_LIMIT)
    return {'root': root, 'records': records, 'warnings': warnings,
            'capped': any('limit reached' in w for w in warnings), 'limit': DEPENDENCY_LIMIT}


def get(handler, connection, validate, key, part):
    if part == 'view':
        return session_reply(handler, lambda session: read_view(session, connection, key),
                             'Could not load this Jira issue. Please retry.')
    return session_reply(handler, lambda session: read_dependencies(session, connection, validate, key),
                         'Could not load the dependencies of this Jira issue. Please retry.')
