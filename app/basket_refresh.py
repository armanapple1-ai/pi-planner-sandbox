"""Refresh all teams (admin only, manual): every configured team's Stories in one basket, from one Jira search.

The basket's Stories are fetched once without a team filter and split by Related Teams here. Dependencies,
Change ranks and basket reconciliation then run once over all of them, so the whole basket
costs about as many Jira calls as one team's refresh. Each story is stored once (the stories table is keyed
by issue key): a story with several teams stays with the team it is already saved under, else goes to the
first of its Development teams in catalog order (its analysis and test teams only when it has none), because the
stage plan weighs a story's Dev Time against the capacity of the team it is saved under. Nothing is written unless
every step succeeds.
"""
import json

from jira_client import (JiraError, MULTIPLE_PARENTS, TEAM_MAP, fetch_change_fields, fetch_dependencies,
                         normalize, values)
from refresh_scopes import TEAM_WIDE
from team_scope import TEAMS, TEAM_GROUPS

PAGE_SIZE = 1000


def assign_team(issue_teams, existing_row):
    """The one team a story is stored under: the saved one, else its first Development team in catalog order.
    The catalog lists the analysis teams (A-...) first, so catalog order alone would pick one of them."""
    current = (existing_row or {}).get('Team')
    if current in issue_teams: return current
    ordered = [team for team in TEAMS if team in issue_teams]
    return next((team for team in ordered if TEAM_GROUPS.get(team) == 'Development'), ordered[0])


def refresh_all(client, connection, session, body, validate):
    import jira_routes as routes
    from jira_reconcile import find_departures
    basket = str(body.get('basket', ''))
    label = routes.basket_value(client, connection, session, basket, str(body.get('basketLabel') or ''))
    mapping, rules = routes.read_config(session, connection)
    if not mapping.get('Related Teams'): raise JiraError('Map Related Teams before refreshing all teams.')
    fields = list((set(mapping.values()) - {routes.PARENT_LINKS, '', None}) |
                  {'summary', 'issuetype', 'status', 'priority', 'issuelinks', 'labels', 'assignee'})
    jql = 'Basket = ' + json.dumps(label, ensure_ascii=False)
    issues = client.search_all('(' + jql + ') AND issuetype = Story', fields, page_size=PAGE_SIZE)
    with connection() as c:
        existing = {r['key']: json.loads(r['data']) for r in c.execute('SELECT key,data FROM stories')}
    rows, errors, skipped = [], [], 0
    ambiguous = {}  # issue key -> error: linked under several parents in Jira; skipped, the rest refreshes
    for item in issues:
        teams = {TEAM_MAP[x.casefold()] for x in values((item.get('fields') or {}).get(mapping['Related Teams'])) if x.casefold() in TEAM_MAP}
        teams &= set(TEAMS)
        if not teams: skipped += 1; continue
        try: rows.append(normalize(item, mapping, rules, validate, selected_team=assign_team(teams, existing.get(item['key']))))
        except ValueError as error:
            key = item.get('key', 'Unknown')
            if getattr(error, 'code', None) == MULTIPLE_PARENTS: ambiguous[key] = str(error)
            else: errors.append({'key': key, 'error': str(error)})
    if errors:
        raise JiraError('Refresh all teams stopped; nothing was changed. ' + ' '.join(e['key'] + ': ' + e['error'] for e in errors[:20]))
    dependencies, warnings = fetch_dependencies(client, rows, mapping, rules, validate)
    warnings += fetch_change_fields(client, rows, session['info']['fields'])
    # Only this basket's stored stories can have left it; other baskets are not looked up. A skipped story was
    # returned by this basket's search, so it has not left: its saved row is kept as it was.
    other_baskets = {k for k, row in existing.items() if row.get('Basket', '') != basket}
    departures, reconcile_warnings = find_departures(client, connection, {r['Issue Key'] for r in rows} | other_baskets | set(ambiguous), mapping, None)
    warnings += reconcile_warnings
    for key, error in sorted(ambiguous.items()):
        kept = 'its saved copy was kept' if key in existing else 'it was not added'
        warnings.append(f'{key}: not refreshed; {kept}. {error}')
    with connection() as c:
        c.execute('BEGIN IMMEDIATE')
        removed, preserved = routes.store_refreshed(c, rows, departures, dependencies)
    from jira_visibility import remember_visible
    remember_visible(session, [r['Issue Key'] for r in rows] + [d['Issue Key'] for d in dependencies if not d.get('Dependency Unavailable')])
    by_team = {}
    for row in rows: by_team[row['Team']] = by_team.get(row['Team'], 0) + 1
    for team in by_team:
        routes.remember_refresh(connection, team, basket)
        # Previews of these teams started before this refresh are now out of date.
        routes.SCOPES.bump(team, basket); routes.SCOPES.bump(team, TEAM_WIDE)
    return {'success': True, 'count': len(rows), 'teams': by_team, 'skipped': skipped, 'hierarchySkipped': sorted(ambiguous),
            'removed': removed, 'preserved': preserved,
            'dependencyCount': len(dependencies), 'warnings': warnings,
            'message': f'Refreshed {len(rows)} Stories for {len(by_team)} teams in basket {basket}. Preserved {preserved} local sprint edits. '
                       f'Removed {removed} stories that left the basket.' + (f' {len(warnings)} warnings.' if warnings else '')}
