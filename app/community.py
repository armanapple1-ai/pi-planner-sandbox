"""Community HTTP API: every /api/community/ route, behind PI Planner sign-in.

server.py hands requests here before general authorization (like Polls and Suggestions); this module
checks sign-in and the Community screen itself through access_control.community_access.
"""
from collections import OrderedDict, deque
from datetime import datetime, timezone
import json
import re
import threading
import time
from urllib.parse import parse_qs, unquote, urlsplit

import community_files as files
import community_previews as previews
import community_search as search
import community_store as store
from jira_client import JiraError
from team_scope import TEAMS

MAX_JSON = 512 * 1024
MAX_UPLOAD = 10 * 1024 * 1024 + 4096
# Per person: (most actions, within seconds). Protects against accidental floods such as a script in a loop.
LIMITS = {'write': (30, 600), 'upload': (60, 600)}
SLOW_DOWN = "You're posting very quickly. Try again in a few minutes."
_recent = {}
_recent_lock = threading.Lock()


def handler_db():
    """The planner database path (server.DB), read at call time so tests and hosting can move it."""
    import server
    return server.DB


def reset_limits():
    with _recent_lock: _recent.clear()


def check_limit(kind, person_id):
    most, window = LIMITS[kind]
    now = time.monotonic()
    with _recent_lock:
        times = _recent.setdefault((kind, person_id), deque())
        while times and now - times[0] > window: times.popleft()
        if len(times) >= most:
            raise store.CommunityRefused('COMMUNITY_SLOW_DOWN', 429, SLOW_DOWN)
        times.append(now)


def one(query, name, default=''):
    return query.get(name, [default])[0]


def whole(value, label):
    if value in (None, ''): return None
    if not re.fullmatch(r'\d{1,9}', str(value)): raise ValueError(f'{label} must be a number.')
    return int(value)


def post_id(text):
    found = store.parse_number(text)
    if found is None: raise store.CommunityRefused('COMMUNITY_NOT_FOUND', 404, store.NOT_FOUND)
    return found


def require_moderator(moderator):
    if not moderator:
        raise JiraError('Only people with Manage community can do this. Ask an admin.', code='ACCESS_DENIED', status=403)


def comment_post(c, comment_id):
    row = c.execute('SELECT post_id FROM community_comments WHERE id=?', (comment_id,)).fetchone()
    if row is None: raise store.CommunityRefused('COMMUNITY_NOT_FOUND', 404, 'This comment is not available.')
    return row['post_id']


def body_object(body):
    if body is None: return {}
    if not isinstance(body, dict): raise ValueError('Expected a JSON object.')
    return body


def handle(handler, method, connection, body=None, raw=None):
    parsed = urlsplit(handler.path)
    path, query = parsed.path[len('/api/community/'):].strip('/'), parse_qs(parsed.query)
    try:
        from access_control import community_access
        who = community_access(handler, connection)
        person, moderator = who['person'], who['canModerate']
        body = body_object(body)
        # Ask AI waits for the company AI: it reads posts first, then calls the AI with no transaction open.
        if path == 'ask' and method == 'POST': return ask(connection, person, moderator, body)
        with connection() as c:
            if method != 'GET': c.execute('BEGIN IMMEDIATE')
            return route(c, method, path, query, body, raw, person, moderator, handler)
    except JiraError as e: return e.status, e.payload()
    except store.CommunityConflict as e:
        return 409, {'error': str(e), 'code': 'COMMUNITY_CONFLICT', 'current': e.current}
    except store.CommunityRefused as e: return e.status, {'error': e.message, 'code': e.code}
    except (ValueError, TypeError) as e: return 400, {'error': str(e), 'code': 'COMMUNITY_INVALID'}


def route(c, method, path, query, body, raw, person, moderator, handler):
    parts = path.split('/') if path else []
    team = store.get_person(c, person)['team']

    def payload(number_or_id):
        found = number_or_id if isinstance(number_or_id, int) else post_id(number_or_id)
        post = store.post_payload(c, found, person, moderator)
        if post is None: raise store.CommunityRefused('COMMUNITY_NOT_FOUND', 404, store.NOT_FOUND)
        return post

    # ---- reading
    if method == 'GET':
        if parts == ['me']:
            return 200, {**store.get_person(c, person), 'teams': list(TEAMS) + [store.OTHER_TEAM], 'canModerate': moderator}
        if parts == ['areas']: return 200, {'areas': store.list_areas(c, include_archived=moderator)}
        if parts == ['feed']:
            return 200, search.feed(c, viewer_id=person['id'], kind=one(query, 'kind') or None,
                                    area=whole(one(query, 'area'), 'Area'), team=one(query, 'team') or None,
                                    tag=one(query, 'tag') or None, mine=one(query, 'author') == 'me',
                                    unanswered=one(query, 'unanswered') == '1', sort=one(query, 'sort', 'new') or 'new',
                                    after=one(query, 'after') or None)
        if parts == ['search']:
            return 200, search.search(c, one(query, 'q'), kind=one(query, 'kind') or None,
                                      area=whole(one(query, 'area'), 'Area'), after=one(query, 'after') or None)
        if parts == ['trending']: return 200, {'trending': search.trending(c, datetime.now(timezone.utc))}
        if parts == ['tags', 'popular']: return 200, {'tags': search.popular_tags(c)}
        if parts == ['similar']: return 200, {'items': search.similar(c, one(query, 'title'))}
        if parts == ['related']: return 200, {'items': search.for_issue(c, one(query, 'issue'))}
        if parts == ['business-services']: return 200, {'items': business_services(c, one(query, 'q'))}
        if len(parts) == 2 and parts[0] == 'posts': return 200, payload(parts[1])
        if len(parts) == 4 and parts[0] == 'posts' and parts[2] == 'versions':
            post = payload(parts[1])
            version = store.get_version(c, post['id'], whole(parts[3], 'Version') or 0)
            if version is None: raise store.CommunityRefused('COMMUNITY_NOT_FOUND', 404, 'This version is not available.')
            return 200, version
        if len(parts) == 2 and parts[0] == 'files':
            return files.serve(c, handler_db(), parts[1], person, moderator, one(query, 'download') == '1')
        if len(parts) == 3 and parts[0] == 'files' and parts[2] in ('preview', 'entry'):
            row = files.visible_file(c, parts[1], person, moderator)
            raw = files.read_bytes(handler_db(), row)
            if parts[2] == 'entry':
                try: return 200, previews.entry(raw, row['name'], one(query, 'path'))
                except (KeyError, ValueError, OSError, EOFError):
                    raise store.CommunityRefused('COMMUNITY_NOT_FOUND', 404, 'This file inside the archive cannot be shown.') from None
            return 200, cached_preview(row, raw)
        if len(parts) == 3 and parts[0] == 'posts' and parts[2] == 'comments':
            post = payload(parts[1])
            return 200, store.comments_page(c, post['id'], person, moderator, whole(one(query, 'before'), 'Comment'))
        return 404, {'error': 'Community route not found.', 'code': 'COMMUNITY_ROUTE'}

    # ---- writing
    if parts == ['files'] and method == 'POST':
        check_limit('upload', person['id'])
        name = unquote(handler.headers.get('X-File-Name', '') or 'file')
        return 201, files.store_upload(c, handler_db(), person, name, raw or b'')
    if parts == ['me'] and method == 'PUT':
        return 200, store.set_team(c, person, body.get('team'))
    if parts == ['areas'] and method == 'POST':
        require_moderator(moderator)
        return 201, store.save_area(c, person, body)
    if len(parts) == 2 and parts[0] == 'areas' and method == 'PUT':
        require_moderator(moderator)
        return 200, store.save_area(c, person, body, whole(parts[1], 'Area'))
    if parts == ['posts'] and method == 'POST':
        check_limit('write', person['id'])
        created = store.create_post(c, person, team, body)
        return 201, {'id': created, 'number': store.number(created)}
    if len(parts) >= 2 and parts[0] == 'posts':
        number, rest = post_id(parts[1]), parts[2:]
        if not rest and method == 'PUT':
            store.edit_post(c, person, number, body)
            return 200, payload(number)
        if not rest and method == 'DELETE':
            store.delete_post(c, person, number)
            return 200, {'deleted': True}
        if len(rest) == 2 and rest[0] == 'reactions' and method in ('PUT', 'DELETE'):
            store.set_reaction(c, person, team, number, rest[1], method == 'PUT')
            return 200, payload(number)
        if rest == ['comments'] and method == 'POST':
            check_limit('write', person['id'])
            store.add_comment(c, person, team, number, body)
            return 201, payload(number)
        if rest == ['answer'] and method in ('POST', 'DELETE'):
            store.set_answer(c, person, number, body.get('commentId') if method == 'POST' else None)
            return 200, payload(number)
        if rest == ['hidden'] and method in ('POST', 'DELETE'):
            require_moderator(moderator)
            store.set_hidden(c, person, 'post', number, body.get('reason') if method == 'POST' else None)
            return 200, payload(number)
    if len(parts) >= 2 and parts[0] == 'comments':
        comment_id = whole(parts[1], 'Comment')
        rest = parts[2:]
        if comment_id is None: raise store.CommunityRefused('COMMUNITY_NOT_FOUND', 404, 'This comment is not available.')
        owner_post = comment_post(c, comment_id)
        if not rest and method == 'PATCH':
            store.edit_comment(c, person, comment_id, body)
            return 200, payload(owner_post)
        if not rest and method == 'DELETE':
            store.delete_comment(c, person, comment_id)
            return 200, payload(owner_post)
        if rest == ['hidden'] and method in ('POST', 'DELETE'):
            require_moderator(moderator)
            store.set_hidden(c, person, 'comment', comment_id, body.get('reason') if method == 'POST' else None)
            return 200, payload(owner_post)
    return 404, {'error': 'Community route not found.', 'code': 'COMMUNITY_ROUTE'}


AI_TEXT = 2500


def ai_context(post):
    """A post as the AI sees it: title, sections (code included) and accepted answer, trimmed."""
    parts = [f"{s['heading']}:\n{s['body']}" for s in post['sections']]
    answer = next((c for c in post['comments'] if c['id'] == post['answerCommentId']), None)
    if answer: parts.append('Accepted answer:\n' + answer['body'])
    text = '\n\n'.join(parts)
    return {'number': post['number'], 'title': post['title'], 'text': text[:AI_TEXT]}


def ask(connection, person, moderator, body):
    from ai_assistant import AIError, community_chat, load_config
    question = store.clean_text(body.get('question'), 'Question', 1, 2000)
    with connection() as c:
        config = load_config(c, handler_db())
        if body.get('post'):
            post = store.post_payload(c, post_id(body['post']), person, moderator)
            if post is None: raise store.CommunityRefused('COMMUNITY_NOT_FOUND', 404, store.NOT_FOUND)
            found, posts = [], [ai_context(post)]
        else:
            found = search.best_matches(c, question)
            posts = [ai_context(store.post_payload(c, card['id'], person, moderator)) for card in found]
    try:
        return 200, {**community_chat(config, handler_db(), question, posts), 'posts': found}
    except AIError as error:
        return error.status, {**error.payload(), 'fallback': found}


_previews = OrderedDict()
_previews_lock = threading.Lock()


def cached_preview(row, raw):
    """Previews are kept for the 64 most recently opened distinct files (same content, same preview)."""
    key = (row['sha256'], row['viewer'], row['name'].rsplit('.', 1)[-1].lower())
    with _previews_lock:
        if key in _previews:
            _previews.move_to_end(key)
            return _previews[key]
    value = previews.preview(row['viewer'], raw, row['name'])
    with _previews_lock:
        _previews[key] = value
        while len(_previews) > 64: _previews.popitem(last=False)
    return value


def business_services(c, text):
    """Business Service names PI Planner already knows: from saved planner stories and earlier posts."""
    found = {}
    for (data,) in c.execute('SELECT data FROM stories'):
        try: value = json.loads(data).get('Business Service')
        except (ValueError, AttributeError): continue
        if isinstance(value, str) and value.strip(): found.setdefault(value.strip().casefold(), value.strip())
    for (value,) in c.execute("SELECT DISTINCT business_service FROM community_posts WHERE business_service<>''"):
        found.setdefault(value.casefold(), value)
    needle = str(text or '').strip().casefold()
    return sorted((v for k, v in found.items() if needle in k), key=str.casefold)[:20]
