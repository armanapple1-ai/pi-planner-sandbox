"""Mover: move child Stories from one parent to another. A parent is a Change or an Epic.

The parent's children are found from its Parent-Child links and listed with their Basket. Each selected
Story gets a new link to the target parent of the same link type as the old one, made the same way round
(the Story shows "parent" towards its parent), and only then is the old link deleted. A Story is never
left without a parent: when the new link fails, the old one stays. Every move is read back from Jira.
"""
import json
import re
from team_scope import canonical_team, TEAM_NAMES, team_filter
from bug_mode import find_field
from batch_create import Linker, PARENT_WORD, Stop, read_links, shows
from cto_approval import clean_keys, story_mapping
from jira_client import ISSUE_KEY_RE, PARENT_LINKS, PARENT_TYPES, JiraError, bulk_issues, display_text, is_parent_child, values

KEY = re.compile(ISSUE_KEY_RE)
CMDB_SUFFIX = re.compile(r'\s*\(' + ISSUE_KEY_RE + r'\)\s*$')

DASHBOARD_BASKETS = {
    '2601': '100001',
    '2602': '100002',
    '2603': '1001',
    '2604': '1002',
}


def production_group_field(info):
    """Jira field id for ProductionGroup (Business Service's production group), or None if missing/ambiguous."""
    return (find_field((info or {}).get('fields') or [], 'ProductionGroup') or {}).get('id')


def production_group_teams(raw):
    """Canonical team names extracted from Jira's ProductionGroup field (Insight/CMDB or plain text)."""
    try:
        items = values(raw)
    except JiraError:
        return set()
    found = set()
    for item in items:
        for part in item.split(';'):
            name = CMDB_SUFFIX.sub('', part).strip()
            if name:
                found.add(canonical_team(name))
    return found


def eligible_stories(team=None):
    base = ('Basket is EMPTY AND issuetype = Story AND status != Canceled'
            ' AND ("Related Teams" is EMPTY OR "Related Teams" NOT IN ("team-PerformanceTest",'
            ' "team-SecurityTest", "team-AutomationTest"))')
    return f'{base} AND {team_filter(team)}' if team else base


def dashboard_jql(body, resolve_basket):
    team = canonical_team(body.get('team'))
    if team not in TEAM_NAMES:
        raise JiraError('Select a planner team to load the dashboard.')
    # Quote each ScriptRunner argument once at its own nesting level.
    def linked(query, direction):
        return f'issueFunction in linkedIssuesOf({json.dumps(query, ensure_ascii=False)}, "{direction}")'

    planner_basket = str(body.get('plannerBasket', ''))
    if not re.fullmatch(r'[0-9]{1,8}', planner_basket):
        raise JiraError('Select a planner basket to load the dashboard.')
    label = resolve_basket(planner_basket, str(body.get('basketLabel') or ''))
    changes = f'Basket = {json.dumps(label, ensure_ascii=False)} AND issuetype = Change'
    stories = linked(changes, 'child') + ' AND ' + eligible_stories()
    clauses = [linked(stories, 'parent'), 'project = Service', 'statusCategory != Done',
               'status != "Environment Confirm"']
    epic, basket, story = (str(body.get(k, '')) for k in ('epic', 'basket', 'storyBasket'))
    if epic not in ('', 'empty', 'has') or basket not in ('', 'empty', *DASHBOARD_BASKETS) or story not in ('', '2602'):
        raise JiraError('Unknown Mover dashboard filter.')
    if epic:
        clauses.append('"Epic Link" is EMPTY' if epic == 'empty' else '"Epic Link" is not EMPTY')
    if basket:
        clauses.append('Basket is EMPTY' if basket == 'empty' else f'Basket = "{basket} (ASSET-{DASHBOARD_BASKETS[basket]})"')
    if story:
        # A second child can have 2602. The qualifying child above must be unbasketed.
        other = ('issueFunction in linkedIssuesOfAll("filter = \'Change To Epic\'")'
                 ' AND type = Story AND Basket = "2602 (ASSET-100002)"')
        clauses.append(linked(other, 'parent'))
    return ' AND '.join(clauses)


def dashboard(session, connection, body):
    from jira_routes import basket_value
    team = canonical_team(body.get('team'))
    query = dashboard_jql(body, lambda number, label: basket_value(session['client'], connection, session, number, label))
    pg_field = production_group_field(session.get('info'))
    if not pg_field:
        raise JiraError('ProductionGroup field was not found in Jira. Reconnect to refresh Jira fields.')
    mapping, _ = story_mapping(session, connection)
    basket = mapping.get('Basket')
    epic = (find_field(session['info'].get('fields') or [], 'Epic Link') or {}).get('id')
    fields = ['summary', 'issuetype', 'status', *[f for f in (basket, epic, pg_field) if f and f != PARENT_LINKS]]
    rows = []
    for issue in session['client'].search_all(query, fields):
        f = issue.get('fields') or {}
        if team not in production_group_teams(f.get(pg_field)):
            continue
        rows.append({'key': issue['key'], 'summary': str(f.get('summary') or ''),
                     'type': display_text(f.get('issuetype')), 'status': display_text(f.get('status')),
                     'basket': display_text(f[basket]) if basket in f else None,
                     'epic': epic_key(f[epic]) if epic in f else None,
                     'productionGroup': display_text(f[pg_field]) if pg_field in f else ''})
    return {'rows': rows}


def epic_key(value):
    if isinstance(value, dict):
        value = value.get('key')
        if not value:
            return None
    if value is None or value == '':
        return ''
    return value.upper() if isinstance(value, str) and KEY.fullmatch(value) else None


def clean_key(raw, label):
    key = str(raw or '').strip().upper()
    if not KEY.fullmatch(key):
        raise JiraError(f'Enter the {label} Change or Epic key, for example CHG-1001.', code='MOVER_BAD_KEY')
    return key


def parent_links(links, parent=None):
    """[(link, parent key)] for the Parent-Child links where this issue shows "parent" towards another issue."""
    found = []
    for link in links:
        if not is_parent_child(link):
            continue
        kind = link.get('type') or {}
        for direction in ('outward', 'inward'):
            issue = link.get(direction + 'Issue')
            if (isinstance(issue, dict) and str(kind.get(direction, '')).strip().casefold() == PARENT_WORD
                    and (parent is None or issue.get('key') == parent)):
                found.append((link, issue.get('key')))
    return found


def child_keys(links):
    """Issues a Change or Epic is the parent of, in link order: the other end of a Parent-Child link shows "parent" towards it."""
    found = []
    for link in links:
        if not is_parent_child(link):
            continue
        kind = link.get('type') or {}
        words = {str(kind.get(d, '')).strip().casefold() for d in ('inward', 'outward')}
        for direction in ('outward', 'inward'):
            issue = link.get(direction + 'Issue')
            if (isinstance(issue, dict) and PARENT_WORD in words and len(words) == 2
                    and str(kind.get(direction, '')).strip().casefold() != PARENT_WORD and issue.get('key') not in found):
                found.append(issue.get('key'))
    return [k for k in found if isinstance(k, str) and KEY.fullmatch(k)]


def read_change(client, key):
    """{key, summary, status, type, links} for a Change or Epic; raises a readable JiraError otherwise."""
    try:
        issue = client.request(f'/issue/{key}?fields=summary,issuetype,status,issuelinks')
    except JiraError as error:
        if error.code == 'JIRA_NOT_FOUND':
            raise JiraError(f'{key} doesn’t exist in Jira, or you can’t see it.', code='MOVER_NOT_FOUND') from None
        raise
    fields = (issue or {}).get('fields') or {}
    kind = str((fields.get('issuetype') or {}).get('name', ''))
    if kind.casefold() not in PARENT_TYPES:
        raise JiraError(f'{key} is a {kind or "issue"}, not a Change or Epic.', code='MOVER_NOT_A_PARENT')
    return {'key': key, 'summary': str(fields.get('summary') or ''), 'status': str((fields.get('status') or {}).get('name', '')),
            'type': kind, 'links': list(fields.get('issuelinks') or [])}


def children(session, connection, body):
    """POST /api/jira/mover/children {key}: the Change or Epic and its child issues with Basket, Dev Stage and team.
    {key, parentOnly: true}: the Change or Epic alone (the To box's check), without reading its children."""
    client = session['client']
    change = read_change(client, clean_key(body.get('key'), 'source'))
    keys = child_keys(change.pop('links'))
    if body.get('parentOnly') is True:
        return {'change': change, 'children': [], 'warnings': []}
    mapping, _ = story_mapping(session, connection)
    named = {name: mapping.get(name) for name in ('Basket', 'Dev Stage', 'Related Teams', 'Dev Time')
             if mapping.get(name) and mapping.get(name) != PARENT_LINKS}
    warnings = [] if named.get('Basket') else ['The Basket field isn’t mapped, so the Basket column is empty. Choose it in Settings → Jira field mapping.']
    fetched = bulk_issues(client, keys, ['summary', 'issuetype', 'status', 'assignee', *named.values()]) if keys else {}
    rows = []
    for key in keys:
        issue = fetched.get(key)
        if not issue:
            rows.append({'key': key, 'error': 'Not returned by Jira: you may not have permission to see it.'})
            continue
        f = issue.get('fields') or {}
        rows.append({'key': key, 'summary': str(f.get('summary') or ''), 'type': str((f.get('issuetype') or {}).get('name', '')),
                     'status': str((f.get('status') or {}).get('name', '')), 'assignee': str((f.get('assignee') or {}).get('displayName', '')),
                     **{label: display_text(f.get(field)) for label, field in
                        (('basket', named.get('Basket')), ('devStage', named.get('Dev Stage')),
                         ('team', named.get('Related Teams')), ('devTime', named.get('Dev Time')))}})
    for row in rows:
        # Baskets read as people know them: "2603", not "2603 (ASSET-1001)". The full value stays for the tooltip.
        if 'error' not in row:
            match = re.fullmatch(r'(\d+)\s*\([^)]*\)', row['basket'])
            row.update(basket=match[1] if match else row['basket'], basketLabel=row['basket'])
    if change['type'].casefold() == 'epic':
        warnings += epic_link_warning(session, change['key'], keys)
    return {'change': change, 'children': rows, 'warnings': warnings, 'basketMapped': bool(named.get('Basket'))}


def epic_link_warning(session, epic, keys):
    """Stories joined to an Epic by Jira's Epic Link field, not a Parent-Child link, aren't listed or moved: say so."""
    if not any(str(f.get('name', '')).casefold() == 'epic link' for f in session['info'].get('fields') or []):
        return []
    try:
        linked = [i['key'] for i in session['client'].search_all(f'"Epic Link" = {epic}', ['summary'])]
    except JiraError as error:
        if error.code == 'JIRA_AUTH_REQUIRED':
            raise
        return []
    other = [k for k in linked if k not in keys]
    if not other:
        return []
    shown = ', '.join(other[:10]) + (f' and {len(other) - 10} more' if len(other) > 10 else '')
    return [f'{len(other)} issue{"s are" if len(other) > 1 else " is"} in this Epic through the Epic Link field, not a Parent-Child link, '
            f'so the Mover doesn’t list or move {"them" if len(other) > 1 else "it"}: {shown}.']


def move_one(client, linker, links, key, source, target):
    """Link `key` under `target` with the old link's type, then delete its link to `source`. Returns a result row."""
    old = parent_links(links, source)
    already = bool(parent_links(links, target))
    if not old:
        if already:
            return {'key': key, 'state': 'moved', 'message': f'Already under {target}.'}
        return {'key': key, 'state': 'failed', 'message': f'Not a child of {source} in Jira any more. Reload the list.'}
    kind = old[0][0].get('type') or {}
    kind = {'name': str(kind.get('name', '')), 'inward': str(kind.get('inward', '')).strip(), 'outward': str(kind.get('outward', '')).strip()}
    if not already:
        item = {}
        linker.ensure(item, kind, key, PARENT_WORD, target)
        if item.get('state') != 'created':
            return {'key': key, 'state': 'failed', 'message': f'Not moved; it stays under {source}. ' + (item.get('error') or '')}
    for link, _ in old:
        link_id = str(link.get('id') or '')
        problem = ''
        if not link_id.isdigit():
            problem = 'Jira didn’t give the old link’s id.'
        else:
            try:
                client.request(f'/issueLink/{link_id}', method='DELETE')
            except JiraError as error:
                if error.code == 'JIRA_AUTH_REQUIRED':
                    raise
                problem = str(error)
        if problem:
            return {'key': key, 'state': 'partial',
                    'message': f'Linked under {target}, but its old link to {source} couldn’t be removed ({problem}) Remove it in Jira.'}
    return {'key': key, 'state': 'moved', 'message': ''}


def update_local(connection, keys, target):
    """Point the moved Stories saved here at their new parent, so Planning shows the move before the next refresh."""
    with connection() as c:
        for table in ('stories', 'dependency_stories'):
            for key in keys:
                row = c.execute(f'SELECT data FROM {table} WHERE key=?', (key,)).fetchone()
                if not row:
                    continue
                data = json.loads(row[0])
                data.update({'Change': target['key'], 'Change Summary': target['summary'], 'Parent Source': 'Parent-Child issue link'})
                c.execute(f'UPDATE {table} SET data=? WHERE key=?', (json.dumps(data), key))


def move(session, connection, body):
    """POST /api/jira/mover/move {from, to, keys}: move these children of `from` under `to`, then read them back."""
    client = session['client']
    source, target = clean_key(body.get('from'), 'current'), clean_key(body.get('to'), 'target')
    if source == target:
        raise JiraError('Choose a different target; the Stories are already under it.', code='MOVER_SAME_CHANGE')
    keys = clean_keys(body.get('keys'))
    read_change(client, source)
    target_change = read_change(client, target)
    snapshot = read_links(client, keys)
    linker = Linker(client, connection, snapshot)
    results, stopped = [], ''
    for key in keys:
        if stopped:
            results.append({'key': key, 'state': 'skipped', 'message': f'Not moved; it stays under {source}. {stopped}'})
        elif key not in snapshot:
            results.append({'key': key, 'state': 'failed', 'message': 'Not found in Jira, or you can’t see it.'})
        else:
            try:
                results.append(move_one(client, linker, snapshot[key], key, source, target))
            except Stop as stop:
                stopped = str(stop)
                results.append({'key': key, 'state': 'failed', 'message': stopped})
    done = [r['key'] for r in results if r['state'] in ('moved', 'partial')]
    fresh = read_links(client, done) if done else {}
    for result in results:
        if result['state'] not in ('moved', 'partial'):
            continue
        links = fresh.get(result['key'], [])
        if not shows(links, PARENT_WORD, target):
            result.update(state='failed', message=f'Jira doesn’t show {target} as its parent. Check it in Jira.')
        elif parent_links(links, source):
            result.update(state='partial', message=result['message'] or f'Linked under {target}, but Jira still shows {source} as a parent too. Remove that link in Jira.')
    moved = [r['key'] for r in results if r['state'] in ('moved', 'partial')]
    if moved:
        update_local(connection, moved, target_change)
    count = sum(r['state'] == 'moved' for r in results)
    return {'results': results, 'target': {k: target_change[k] for k in ('key', 'summary', 'status', 'type')},
            'message': f'Moved {count} of {len(keys)} stor{"y" if len(keys) == 1 else "ies"} from {source} to {target}.'}


def handle(path, session, body, connection):
    """POST /api/jira/mover/*; runs under the Jira session lock."""
    if path.startswith('/api/jira/mover/epic-cleanup/'):
        from epic_cleanup import handle as cleanup
        return cleanup(path, session, body, connection)
    if path == '/api/jira/mover/dashboard':
        return dashboard(session, connection, body)
    if path in ('/api/jira/mover/conflict/preview', '/api/jira/mover/conflict/apply'):
        from change_conflicts import preview, apply
        return (preview if path.endswith('/preview') else apply)(session, connection, body)
    if path == '/api/jira/mover/children':
        return children(session, connection, body)
    if path == '/api/jira/mover/move':
        return move(session, connection, body)
    raise JiraError('Unknown mover operation.')
