"""Temporary feature boundary, independent of account roles.

MODE is chosen at startup: 'sandbox' (fail-closed, no live Jira/Confluence), 'full' (no boundary),
'temporary' (boundary for everyone) or 'combined' (boundary for every request except those signed in
as access_control.FULL_ACCESS_USERS)."""
import posixpath
from urllib.parse import unquote, urlsplit

MODE = 'full'
ACTIVE = False  # True only in the server-wide 'temporary' mode
SANDBOX_BLOCKED_PREFIXES = ('/api/jira/', '/api/confluence/')
SANDBOX_ALLOWED_ROUTES = frozenset([
    ('POST', '/api/jira/status'),
    ('POST', '/api/jira/disconnect'),
    ('GET', '/api/confluence/status'),
    ('POST', '/api/confluence/disconnect'),
])
SANDBOX_ONLY_PAYLOAD = {
    'success': False,
    'error': 'This server runs in sandbox mode only. Live Jira and Confluence connections are disabled.',
    'code': 'SANDBOX_ONLY',
}

# The API routes the temporary version may call, as (method, path). Every other /api/ route is refused for it,
# so a new route stays full-only until it is added here. Account permissions (View, Edit, Publish, screens,
# admin) still apply on top. Issue preview (GET /api/issues/<key>/...) is allowed in allowed() below.
TEMPORARY_API = frozenset([
    # Sign-in, server status and the signed-in account
    ('GET', '/api/health'), ('GET', '/api/version'), ('GET', '/api/config'), ('GET', '/api/access'),
    ('POST', '/api/jira/connect'), ('POST', '/api/jira/status'), ('POST', '/api/jira/disconnect'),
    # PI Planning: workspace, edits, private drafts, publishing to Jira, refresh, import and export
    ('GET', '/api/data'), ('GET', '/api/teams'), ('GET', '/api/field-history'),
    # PI Planner Desktop's title bar and tray (desktop_status.py): the account's own counts, no Jira call
    ('GET', '/api/desktop/status'), ('GET', '/api/desktop/search'),
    ('POST', '/api/stage'), ('POST', '/api/field-edit'), ('POST', '/api/description'), ('POST', '/api/story'),
    ('POST', '/api/stages/clear'), ('POST', '/api/pending/discard'),
    ('POST', '/api/jira/apply-stage'), ('POST', '/api/jira/apply-fields'), ('POST', '/api/jira/apply-review'),
    ('POST', '/api/jira/apply-issue'), ('POST', '/api/jira/stage-status'),
    ('POST', '/api/jira/baskets'), ('POST', '/api/jira/users'),
    ('POST', '/api/jira/refresh'), ('POST', '/api/jira/preview'), ('POST', '/api/jira/import'),
    ('POST', '/api/jira/resources'), ('POST', '/api/import'),
    ('GET', '/api/export.xlsx'), ('POST', '/api/export.xlsx'), ('POST', '/api/perf/samples'),
    # Planning's Sprint capacity chart (sprint-bugs.js) and the team's boards and sprints. Sprint view's own
    # routes (/api/jira/sprint-plan, /api/sprint-meetings) are full-only.
    ('POST', '/api/jira/sprint'), ('POST', '/api/jira/sprint-bugs'), ('POST', '/api/jira/team-sprints'),
    ('POST', '/api/jira/story-bugs'),
    # CTO Approval and Excel
    ('POST', '/api/jira/cto-approval/issues'), ('POST', '/api/jira/cto-approval/drafts'),
    ('POST', '/api/jira/cto-approval/fields'), ('POST', '/api/jira/cto-approval/apply'),
    ('GET', '/api/excel/workbook'), ('POST', '/api/excel/workbook'),
    # Settings
    ('POST', '/api/resource-config'), ('POST', '/api/view-settings'), ('POST', '/api/jira/write-config'),
    # Admin-only routes (Manage access): Company AI set-up in Settings, stage suggestion settings and frozen ranges,
    # basket balance and refreshing every team. Asking the AI (/api/ai/status, /api/ai/chat) is full-only.
    ('GET', '/api/ai/config'), ('POST', '/api/ai/config'), ('POST', '/api/ai/test'), ('POST', '/api/ai/models'),
    ('POST', '/api/stage-plan-settings'), ('POST', '/api/stage-plan-ranges'),
    ('GET', '/api/basket-balance'), ('POST', '/api/jira/basket-balance'), ('POST', '/api/jira/refresh-all-teams'),
])


def sandbox_only():
    """Whether this server runs in fail-closed sandbox-only mode (live Jira/Confluence disabled)."""
    return MODE == 'sandbox'


def sandbox_blocked(method, url):
    """Whether this request targets a live Jira/Confluence route blocked in sandbox mode."""
    if not sandbox_only():
        return False
    path = path_of(url).casefold()
    if any(path.startswith(prefix) or path == prefix.rstrip('/') for prefix in SANDBOX_BLOCKED_PREFIXES):
        return (method.upper(), path) not in SANDBOX_ALLOWED_ROUTES
    return False


def roster_applies():
    """Sign-in is limited to access_control.LOGIN_USERS in the temporary and combined editions."""
    return ACTIVE or MODE == 'combined'


def restricted(handler):
    """Whether this request gets the temporary version. Unsigned requests do in the combined edition."""
    if ACTIVE:
        return True
    if MODE != 'combined':
        return False
    import jira_routes
    from access_control import full_access
    session = jira_routes.current_session(handler, background=True)
    return not (session and full_access((session.get('info') or {}).get('username')))


def path_of(url):
    return posixpath.normpath('/' + unquote(urlsplit(url).path).replace('\\', '/').lstrip('/'))


def allowed(method, url, limited=None):
    """Whether the request may proceed; limited is restricted(handler), defaulting to the temporary mode."""
    if not (ACTIVE if limited is None else limited):
        return True
    path = path_of(url)
    if path.startswith('/api/'):
        # Combined mode starts with the limited login page until Jira verifies the user.
        # remembered_login.settings still requires a direct same-origin Windows connection.
        if MODE == 'combined' and method == 'POST' and path == '/api/jira/remembered-login':
            return True
        if (method, path) in TEMPORARY_API:
            return True
        if path.startswith('/api/local-bridge/'):
            import hosting
            return method == 'GET' and not hosting.ACTIVE
        from access_control import ISSUE_ROUTE
        return method == 'GET' and ISSUE_ROUTE.fullmatch(path) is not None
    if method != 'GET':
        return False
    # Windows file lookup ignores case and trailing dots/spaces. Do not let alternate
    # spellings reach a hidden HTML file through SimpleHTTPRequestHandler.
    path = '/'.join(part.rstrip(' .') for part in path.split('/')).casefold()
    if path == '/story' or path.startswith('/story/'):
        return False
    if path in ('/', '/index.html', '/planner.html', '/login.html', '/choose-team.html', '/excel', '/excel.html', '/spreadsheet.html'):
        return True
    # PI Planner Desktop's own pages (title bar, quick find, settings) serve every edition.
    if path.startswith('/desktop/') and path.count('/') == 2 and path.endswith('.html'):
        return True
    if path.endswith('.html') or path.startswith(('/tutorial', '/basket-plan-change')):
        return False
    # Only static assets are served here; unknown extensionless feature links are refused.
    return posixpath.splitext(path)[1] in {'.js', '.css', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.mp4', '.map', '.txt'}
