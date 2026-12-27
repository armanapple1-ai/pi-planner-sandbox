"""Application authorization using identity verified by Jira, never request roles."""
import json
import os
import re
import sqlite3
from pathlib import Path
from urllib.parse import urlsplit

from jira_client import JiraAuthError, JiraError

from frozen_paths import data_file
import org_config

POLICY_PATH = data_file('access-policy.json')
DEFAULT_OWNERS = org_config.default_owners()
# Temporary and combined editions (server.py --edition temporary|combined): sign-in is limited to these Jira
# usernames, independent of roles, owners and the access-rules switch. Full and sandbox editions do not use this list.
LOGIN_USERS = org_config.sample_users()
LOGIN_ALLOWLIST = frozenset(username.casefold() for username in LOGIN_USERS)
# In the combined edition these accounts get the full version; everyone else on LOGIN_USERS gets the
# temporary version. Roles and owner settings never add to this list.
FULL_ACCESS_USERS = org_config.default_owners()
FULL_ACCESS = frozenset(username.casefold() for username in FULL_ACCESS_USERS)


def full_access(username):
    """Whether this verified Jira username sees the full version in the combined edition."""
    return isinstance(username, str) and username.strip().casefold() in FULL_ACCESS


# Suggestions are for the admin only, in every edition: Planning's stage suggestions (SG hints, their reasons,
# Suggestion mode, Settings › Stage suggestions) and the Suggestions idea boards. Roles, owner settings and
# access rules never add to this list.
SUGGESTION_USERS = org_config.default_owners()
SUGGESTION_ACCESS = frozenset(username.casefold() for username in SUGGESTION_USERS)
SUGGESTION_ROUTES = frozenset([('POST', '/api/stage-plan-settings'), ('POST', '/api/stage-plan-ranges')])
SUGGESTIONS_DENIED = "Suggestions are available to the admin only."


def suggestions_allowed(username):
    """Whether this verified Jira username may use suggestions. Matching ignores case and surrounding spaces."""
    return isinstance(username, str) and username.strip().casefold() in SUGGESTION_ACCESS


def require_suggestions(username):
    if not suggestions_allowed(username):
        raise JiraError(SUGGESTIONS_DENIED, code='ACCESS_DENIED', status=403)


def suggestions_access(handler):
    """Suggestion idea boards (ideas.py, their Confluence snapshots, suggestions.html): a live sign-in as one
    of SUGGESTION_USERS. TOOLS_AUTH_REQUIRED (401) without a session, ACCESS_DENIED (403) for anyone else."""
    from tools_accounts import user
    from jira_routes import current_session
    user(handler)
    session = current_session(handler) or {}
    require_suggestions((session.get('info') or {}).get('username'))


def login_allowed(username):
    """Whether this Jira username may sign in. Every account may in the sandbox and full editions;
    the temporary and combined editions admit LOGIN_USERS only. Matching ignores case and surrounding spaces."""
    if not isinstance(username, str) or not username.strip():
        return False
    import edition
    if edition.sandbox_only():
        return True
    return not edition.roster_applies() or username.strip().casefold() in LOGIN_ALLOWLIST


def require_allowed_login(username):
    if not login_allowed(username):
        raise JiraError('This account is not authorized to sign in to PI Planner.',
                        code='ACCESS_DENIED', status=403)


SCREEN_DESCRIPTIONS = {
    'polls': 'Create and manage polls; organizer results and Confluence snapshots. Shared viewing and voting require sign-in.',
    'community': 'Read and share experiences, comment and react in Community.',
    'combiner': "Open Combiner collections and fill any participating team's part.",
    'trending': 'See daily line priorities, propose attention items, track progress and run read-only Jira queries.'}
# Actions only owners and explicitly granted people get, even while access rules are not applied.
ADMIN_ACTIONS = ('manage_access', 'manage_community', 'approve_stage_plan')
# The one list of what can be granted. The browser receives it from the server; it never keeps its own copy.
CATALOG = [
    {'id': id_, 'label': label, 'group': 'action', 'description': description} for id_, label, description in [
        ('view', 'View', 'Read saved planning data, stories, bugs, story pages, issue previews, field history; Jira lookups'),
        ('edit', 'Edit', 'Change stages, fields, descriptions, planning locks; add stories; discard drafts; parse and close batches; save basket plan changes'),
        ('refresh', 'Refresh', 'Fetch and import Jira snapshots, resources and bugs; Jira preview'),
        ('import', 'Import', 'Import CSV/XLSX story records'),
        ('export', 'Export', 'Download the Excel export'),
        ('publish', 'Publish', 'Write to Jira: apply stages and fields, create and resolve batches, move stories, apply capacity coefficients and Recalculation'),
        ('settings', 'Settings', 'Change capacities, stage rules, full view, resource configuration, Jira field mappings; reset performance data'),
        ('mail', 'Mail', 'Desktop Outlook search, read, open, attachments, related mail, pending import'),
        ('approve_stage_plan', 'Approve stage plans', 'Review and approve the final basket stage snapshot.'),
        ('manage_access', 'Manage access', 'Open the Access screen and use the admin API'),
        ('manage_community', 'Manage community', 'Manage Community areas and hide or unhide posts and comments.'),
        ('manage_combiner', 'Manage combiner', 'Create Combiner collections; change, combine, export, draft emails for and finish your own.')]
] + [
    {'id': 'screen:' + name, 'label': label, 'group': 'screen', 'description': SCREEN_DESCRIPTIONS.get(name, f'The {label} screen')} for name, label in [
        ('settings', 'Settings'), ('basket_plan_change', 'Basket Plan Change'), ('batch_creator', 'Batch Issue Creator'),
        ('cto_approval', 'CTO Approval'), ('mover', 'Mover'), ('performance', 'Performance'), ('polls', 'Polls'),
        ('community', 'Community'), ('combiner', 'Combiner'), ('trending', 'Trending')]
]
ALL_IDS = tuple(entry['id'] for entry in CATALOG)
LABELS = {entry['id']: entry['label'] for entry in CATALOG}


def evaluate(username, state, owners, shared_publish=False):
    """What one person gets now and with rules applied, with the reason for every catalog id.

    Owners get everything. Otherwise the person's roles (or the default role when they have none)
    plus their allows, minus their blocks; a block always wins. Publishing needs a personal
    grant, assigned role or the server's all-colleagues policy. With the switch off,
    Publish and administrative actions still follow the rules.
    """
    key = username.casefold()
    owner = key in {o.casefold() for o in owners}
    person = state['people'].get(key) or {}
    roles = [r for r in person.get('roles', []) if r in state['roles']]
    source = roles or [state['defaultRole']]
    prefix = 'role:' if roles else 'default:'
    granted_by = {}
    for role_id in source:
        role = state['roles'].get(role_id)
        if role is None: continue
        for permission in (ALL_IDS if role.get('locked') else role['permissions']):
            granted_by.setdefault(permission, prefix + role_id)
    allow, block = set(person.get('allow', [])), set(person.get('block', []))
    reasons = {}
    for permission in ALL_IDS:
        reasons[permission] = ('owner' if owner else 'block' if permission in block else
                               granted_by.get(permission) or ('allow' if permission in allow else 'not granted'))
    planned = [p for p in ALL_IDS if reasons[p] not in ('block', 'not granted')]
    # The server owner may authorize publishing for all authenticated colleagues.
    # Explicit personal blocks still win; default roles alone do not authorize writes.
    explicit_publish = owner or ('publish' not in block and
        (shared_publish or 'publish' in allow or any(
            'publish' in state['roles'][r]['permissions'] or state['roles'][r].get('locked') for r in roles)))
    if shared_publish and explicit_publish and not owner:
        reasons['publish'] = 'server policy: all signed-in colleagues'
        planned = [p for p in ALL_IDS if p in planned or p == 'publish']
    if explicit_publish and not shared_publish and not owner and not roles: reasons['publish'] = 'allow'
    if not explicit_publish:
        planned = [p for p in planned if p != 'publish']
        if reasons['publish'].startswith('default:'): reasons['publish'] = 'explicit publisher approval required'
    if owner: permissions = list(ALL_IDS)
    elif not state['applied']:
        permissions = [p for p in ALL_IDS if p not in (*ADMIN_ACTIONS, 'publish') or p in planned]
    else: permissions = planned
    return {'owner': owner, 'roles': roles, 'permissions': permissions, 'planned': planned, 'reasons': reasons}


def evaluate_account(username, state, owners):
    policy = read_policy_file() or {}
    return evaluate(username, state, owners, shared_publish=policy.get('publishForAllSignedIn') is True)


def _routes(method, action, screen, *paths):
    return {(method, path): (action, None if screen is None else 'screen:' + screen) for path in paths}


# (method, path) -> (action, screen) a request needs. (None, None): signed in is enough.
ROUTES = {
    # Trending also checks line supervision and item ownership in trending.py.
    **_routes('GET', 'view', 'trending', '/api/trending', '/api/trending/jql/autocomplete', '/api/trending/jql/suggestions'),
    **_routes('POST', 'view', 'trending', '/api/trending/lines', '/api/trending/items', '/api/trending/posts', '/api/trending/jql'),
    **_routes('GET', 'view', None, '/api/excel/workbook'),
    **_routes('POST', 'edit', None, '/api/excel/workbook'),
    **_routes('GET', None, 'polls', '/api/polls'),
    **_routes('POST', None, 'polls', '/api/polls'),
    # Combiner checks sign-in, its screen and authorship itself (combiner.py, before general authorization).
    **_routes('GET', None, 'combiner', '/api/combiner'),
    **_routes('POST', None, 'combiner', '/api/combiner'),
    # Community checks sign-in and its screen itself (community.py); listed here so every route has a rule.
    **_routes('POST', None, 'community', '/api/community/files'),
    **_routes('GET', 'manage_access', None, '/api/confluence/config'),
    **_routes('POST', 'manage_access', None, '/api/confluence/config'),
    **_routes('GET', 'view', None, '/api/data', '/api/teams', '/api/bugs', '/api/field-history'),
    # AI Agents (Beta): read-only view of the agents' case folders; email content also needs `mail` (ai_agents.py).
    **_routes('GET', 'view', None, '/api/ai-agents/runs', '/api/ai-agents/run', '/api/ai-agents/evidence', '/api/ai-agents/start'),
    # Starting a run asks Hermes on this PC to investigate an issue; it reads only through the case server.
    **_routes('POST', 'view', None, '/api/ai-agents/start'),
    **_routes('GET', 'view', None, '/api/desktop/status', '/api/desktop/search'),
    **_routes('GET', 'export', None, '/api/export.xlsx'),
    **_routes('POST', 'export', None, '/api/export.xlsx'),
    **_routes('GET', 'view', 'basket_plan_change', '/api/basket-plan-change', '/api/basket-plan-change/email'),
    **_routes('GET', 'view', 'batch_creator', '/api/issue-batches', '/api/issue-batches/current',
              '/api/jira/batch/template.xlsx'),
    **_routes('GET', 'view', 'performance', '/api/perf'),
    # The operator's Jira traffic switch and protection status: admins only.
    **_routes('GET', 'manage_access', None, '/api/ops/status'),
    **_routes('POST', 'manage_access', None, '/api/ops/jira-traffic'),
    **_routes('GET', None, None, '/api/access'),
    # Company AI: everyone who can view may ask it; only admins set it up (address, model, API key).
    **_routes('GET', 'view', None, '/api/ai/status'),
    **_routes('POST', 'view', None, '/api/ai/chat', '/api/ai/chat/jobs'),
    **_routes('GET', 'manage_access', None, '/api/ai/config'),
    **_routes('POST', 'manage_access', None, '/api/jira/refresh-all-teams'),
    # Stage suggestion ranges and weights, and the ranges frozen per basket: only SUGGESTION_USERS read them (/api/data)
    # or change them (authorize).
    **_routes('POST', None, None, '/api/stage-plan-review'),
    **_routes('POST', 'manage_access', None, '/api/stage-plan-snapshot'),
    **_routes('POST', 'manage_access', None, '/api/stage-plan-settings', '/api/stage-plan-ranges'),
    # Basket balance treemap: admins only for now, its saved data and its slow Jira refresh.
    **_routes('GET', 'manage_access', None, '/api/basket-balance'),
    **_routes('POST', 'manage_access', None, '/api/jira/basket-balance'),
    **_routes('POST', 'manage_access', None, '/api/ai/config', '/api/ai/test', '/api/ai/models'),
    **_routes('POST', 'edit', None, '/api/stage', '/api/field-edit', '/api/description',
              '/api/story', '/api/stages/clear', '/api/pending/discard'),
    **_routes('POST', 'edit', 'basket_plan_change', '/api/basket-plan-change'),
    **_routes('POST', 'edit', 'batch_creator', '/api/issue-batches/close', '/api/issue-batches/parse'),
    **_routes('POST', 'settings', None, '/api/resource-config', '/api/view-settings',
              '/api/jira/write-config'),
    **_routes('POST', 'settings', 'performance', '/api/perf/reset'),
    **_routes('POST', 'refresh', None, '/api/jira/refresh', '/api/jira/preview', '/api/jira/resources',
              '/api/jira/bugs', '/api/jira/import'),
    **_routes('POST', 'import', None, '/api/import'),
    **_routes('POST', 'publish', None, '/api/jira/apply-stage', '/api/jira/apply-fields', '/api/jira/apply-review', '/api/jira/apply-issue'),
    **_routes('POST', 'publish', 'batch_creator', '/api/jira/batch/run', '/api/jira/batch/resolve'),
    **_routes('POST', 'publish', 'mover', '/api/jira/mover/move', '/api/jira/mover/conflict/apply', '/api/jira/mover/epic-cleanup/run', '/api/jira/mover/epic-cleanup/resolve'),
    **_routes('POST', 'publish', None, '/api/jira/calculator/review', '/api/jira/calculator/apply'),
    **_routes('POST', 'view', None, '/api/jira/calculator/load'),
    **_routes('POST', 'view', None, '/api/jira/baskets', '/api/jira/users', '/api/jira/stage-status',
              '/api/perf/samples'),
    **_routes('POST', 'view', 'batch_creator', '/api/jira/batch/options', '/api/jira/batch/change'),
    **_routes('POST', 'view', 'mover', '/api/jira/mover/children', '/api/jira/mover/dashboard', '/api/jira/mover/conflict/preview', '/api/jira/mover/epic-cleanup/preview'),
    **_routes('POST', 'view', 'cto_approval', '/api/jira/cto-approval/issues'),
    **_routes('POST', 'view', 'cto_approval', '/api/jira/cto-approval/drafts', '/api/jira/cto-approval/fields'),
    **_routes('POST', 'publish', 'cto_approval', '/api/jira/cto-approval/apply'),
    # Assignee Performance Report (Report tab): read-only Jira reads, so View is enough.
    **_routes('POST', 'view', None, '/api/jira/report'),
    # Sprint tab: the team's work logs in one sprint, read-only, so View is enough.
    **_routes('POST', 'view', None, '/api/jira/sprint', '/api/jira/sprint-plan'),
    # PI Plan tab: the team's candidate Stories and the target basket's Stories, read-only, so View is enough.
    **_routes('POST', 'view', None, '/api/jira/pi-plan'),
    # PI Plan manual Change lookup: reads one Change and its unbasketed team Stories (including non-candidates).
    **_routes('POST', 'view', None, '/api/jira/pi-plan/change'),
    # PI Plan Check save status: reads one Story's Basket and Dev Stage for this account's own PI Plan save. View,
    # like /api/jira/stage-status; it isn't a story route, since PI Plan Stories aren't in the stories table.
    **_routes('POST', 'view', None, '/api/jira/pi-plan/status'),
    # PI Plan Apply sets the Basket of the chosen Stories in Jira (and clears an old Dev Stage): Publish.
    **_routes('POST', 'publish', None, '/api/jira/pi-plan/apply'),
    # Team sprints: the team's Jira Software boards and their sprints, read-only, so View is enough.
    **_routes('POST', 'view', None, '/api/jira/team-sprints'),
    # Bugs in each team's active Jira sprint (bottom of Planning): count-only Jira reads, so View is enough.
    **_routes('POST', 'view', None, '/api/jira/sprint-bugs'),
    **_routes('POST', 'view', None, '/api/jira/story-bugs'),
    # Basket Planner tab: the previous basket's work logs, read-only and saved per person, so View is enough.
    **_routes('POST', 'view', None, '/api/jira/basket-planner', '/api/jira/basket-history'),
    # Sprint meetings: the meeting's checklist and notes, kept in the planner only (no Jira), so View is enough.
    **_routes('GET', 'view', None, '/api/sprint-meetings'),
    **_routes('POST', 'view', None, '/api/sprint-meetings'),
    # Meeting notes tab: the team's notes, kept in the planner only (no Jira), so View is enough.
    **_routes('GET', 'view', None, '/api/meeting-notes'),
    **_routes('POST', 'view', None, '/api/meeting-notes'),
    **_routes('POST', 'mail', None, *('/api/outlook/' + name for name in
              ('status', 'search', 'message', 'attachment', 'open', 'pending', 'claim', 'related'))),
    **_routes('GET', 'manage_access', None, '/api/access/admin', '/api/access/admin/export', '/api/access/admin/history'),
    **_routes('POST', 'manage_access', None, *('/api/access/admin/' + name for name in
              ('role', 'role/delete', 'person', 'person/remove', 'settings', 'import/preview', 'import', 'sign-out'))),
}
ISSUE_ROUTE = re.compile(r'/api/issues/[A-Za-z][A-Za-z0-9_]*-\d+/(preview|view|dependencies)')
AI_JOB_GET = re.compile(r'/api/ai/chat/jobs/[0-9a-f]{32}')
AI_JOB_CANCEL = re.compile(r'/api/ai/chat/jobs/[0-9a-f]{32}/cancel')
SANDBOX_AI_JOB_GET = re.compile(r'/api/sandbox/ai/chat/jobs/[0-9a-f]{32}')
SANDBOX_AI_JOB_CANCEL = re.compile(r'/api/sandbox/ai/chat/jobs/[0-9a-f]{32}/cancel')


def route_requirement(method, path):
    """What a request to this route needs, or None for a route the server does not offer."""
    if (method, path) in ROUTES: return ROUTES[(method, path)]
    if method == 'GET' and ISSUE_ROUTE.fullmatch(path): return ('view', None)
    if method == 'GET' and AI_JOB_GET.fullmatch(path): return ('view', None)
    if method == 'POST' and AI_JOB_CANCEL.fullmatch(path): return ('view', None)
    if method == 'POST' and re.fullmatch(r'/api/polls/[A-Za-z0-9_-]{24}/settings', path): return (None, 'screen:polls')
    return None


PUBLIC = frozenset([('GET', '/api/version'), ('GET', '/api/health'), ('GET', '/api/config'), ('POST', '/api/jira/connect'),
                    ('POST', '/api/outlook/import'),
                    ('POST', '/api/jira/status'), ('POST', '/api/jira/disconnect'),
                    # Ask AI from the browser-only sandbox; ai_assistant.handle_sandbox refuses unless allowed.
                    ('GET', '/api/sandbox/ai/status'), ('POST', '/api/sandbox/ai/chat'),
                    ('POST', '/api/sandbox/ai/chat/jobs')])


def is_public_route(method, path):
    import edition
    if (method, path) == ('GET', '/api/teams') and edition.sandbox_only():
        return True
    return ((method, path) in PUBLIC or
            (method == 'GET' and bool(SANDBOX_AI_JOB_GET.fullmatch(path))) or
            (method == 'POST' and bool(SANDBOX_AI_JOB_CANCEL.fullmatch(path))))
from confluence import PUBLIC_PATHS as CONFLUENCE_PATHS
# These services enforce their own browser capabilities / authenticated Confluence sessions.
PUBLIC = PUBLIC | frozenset([('GET','/api/suggestions'),('POST','/api/suggestions')]) | frozenset(
    (method,path) for path in CONFLUENCE_PATHS for method in ('GET','POST'))
POLICY_UNAVAILABLE = 'Application access policy is unavailable. Contact the administrator.'


def poll_organizer_access(handler, connection):
    """Applied ACL controls organizing, including private links; Tools requires sign-in separately."""
    from access_store import load_state
    with connection() as c:
        applied = load_state(c)['applied']
    if not applied: return
    from jira_routes import current_session, revalidate
    session = current_session(handler)
    if session is None:
        raise JiraAuthError('Sign in to PI Planner to create or manage polls. Shared voting links also require sign-in.')
    revalidate(session)
    access = access_for(session, connection)
    if 'screen:polls' not in access['permissions']:
        raise JiraError("Your access doesn't include Polls. Ask an admin.", code='ACCESS_DENIED', status=403)


def community_access(handler, connection):
    """Who is using Community and whether they may moderate it. Sign-in is always required."""
    from tools_accounts import user
    from jira_routes import current_session
    person = user(handler)
    access = access_for(current_session(handler), connection)
    if 'screen:community' not in access['permissions']:
        raise JiraError("Your access doesn't include Community. Ask an admin.", code='ACCESS_DENIED', status=403)
    return {'person': person, 'username': access['username'], 'canModerate': 'manage_community' in access['permissions']}


def combiner_access(handler, connection):
    """Who is using Combiner, whether they may author collections, and whether they manage everyone's (admins)."""
    from tools_accounts import user
    from jira_routes import current_session
    person = user(handler)
    access = access_for(current_session(handler), connection)
    if 'screen:combiner' not in access['permissions']:
        raise JiraError("Your access doesn't include Combiner. Ask an admin.", code='ACCESS_DENIED', status=403)
    return {'person': person, 'username': access['username'].casefold(),
            'canManage': 'manage_combiner' in access['permissions'],
            'isAdmin': access['owner'] or 'manage_access' in access['permissions']}


def policy_path():
    return Path(os.environ.get('PI_PLANNER_ACCESS_POLICY') or os.environ.get('STORY_PLANNER_ACCESS_POLICY') or str(POLICY_PATH))


def read_policy_file():
    """The owner file as stored, for first-start seeding; None when it is missing or unreadable."""
    try: return json.loads(policy_path().read_text(encoding='utf-8-sig'))
    except (OSError, ValueError): return None


def load_owners():
    """Read on every request, so an operator's change to the owner file applies at once.

    Hand-edited files are forgiven a byte-order mark and spaces around names, so a Notepad save
    can't lock the owner out; anything else wrong fails closed.
    """
    try:
        policy = json.loads(policy_path().read_text(encoding='utf-8-sig'))
        if not isinstance(policy, dict): raise ValueError('Not an object')
        owners = policy.get('owners', list(DEFAULT_OWNERS))
        if not isinstance(owners, list) or not all(isinstance(o, str) and o.strip() for o in owners):
            raise ValueError('Invalid owners')
        return [o.strip() for o in owners]
    except (OSError, ValueError):
        raise JiraError(POLICY_UNAVAILABLE, code='ACCESS_POLICY_UNAVAILABLE', status=503) from None


def access_for(session, connection):
    username = session['info'].get('username')
    if not isinstance(username, str) or not username:
        raise JiraAuthError('Sign in with your Jira account to use PI Planner.')
    require_allowed_login(username)
    owners = load_owners()
    from access_store import ensure, grant_new_screens, load_state
    with connection() as c:
        try: state = load_state(c)
        except sqlite3.OperationalError as error:
            # A database that never ran server.initialize() (some tests): the same rules a new database gets
            # from its baseline and migration 8.
            if 'no such table' not in str(error): raise
            ensure(c, read_policy_file())
            grant_new_screens(c)
            state = load_state(c)
    result = evaluate_account(username, state, owners)
    return {'username': username, 'displayName': session['info'].get('displayName', username),
            'owner': result['owner'], 'suggestions': suggestions_allowed(username),
            'applied': state['applied'], 'roles': result['roles'],
            'permissions': hosted(result['permissions']), 'planned': hosted(result['planned']), 'labels': dict(LABELS)}


def hosted(permissions):
    """On a shared server, desktop Outlook would be the server's mailbox: nobody gets Mail there."""
    import hosting
    return [p for p in permissions if p != 'mail'] if hosting.ACTIVE else permissions


def authorize(handler, method, connection):
    path = urlsplit(handler.path).path
    if not path.startswith('/api/') or is_public_route(method, path):
        return None
    from jira_routes import BACKGROUND_PATHS, current_session, revalidate
    session = current_session(handler, background=path in BACKGROUND_PATHS)
    if session is None:
        raise JiraAuthError('Sign in with your Jira account to use PI Planner.')
    revalidate(session)
    # Handlers that show saved stories filter them by what this person's Jira account can see.
    handler.jira_session = session
    requirement = route_requirement(method, path)
    if requirement is None:
        raise JiraError('Unknown or unsupported API operation.', code='API_NOT_FOUND', status=404)
    access = access_for(session, connection)
    action, screen = requirement
    if action and action not in access['permissions']:
        raise JiraError(f"Your access doesn't include {LABELS[action]}.", code='ACCESS_DENIED', status=403)
    if screen and screen not in access['permissions']:
        raise JiraError(f"Your access doesn't include the {LABELS[screen]} screen.", code='ACCESS_DENIED', status=403)
    if (method, path) in SUGGESTION_ROUTES and not access['suggestions']:
        raise JiraError(SUGGESTIONS_DENIED, code='ACCESS_DENIED', status=403)
    return access
