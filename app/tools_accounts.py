"""Tools use the existing PI Planner session and a durable account identity."""
import hashlib
from jira_client import JiraError


def user(handler):
    from jira_routes import current_session, revalidate
    session = current_session(handler)
    if session is None:
        raise JiraError('Sign in to PI Planner to use Tools, including shared polls and idea boards.',
                        code='TOOLS_AUTH_REQUIRED', status=401)
    revalidate(session)
    info = session.get('info', {})
    username = str(info.get('username') or '').strip().casefold()
    if not username:
        raise JiraError('Sign in to PI Planner to use Tools.', code='TOOLS_AUTH_REQUIRED', status=401)
    return {'id': 'user:' + hashlib.sha256(username.encode()).hexdigest(),
            'name': str(info.get('displayName') or username).strip()[:100] or username[:100]}
