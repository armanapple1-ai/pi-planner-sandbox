"""Signed-in suggestion boards with account ownership, votes and organizer moderation."""
import hmac
import json
import re
import secrets
from urllib.parse import urlsplit
from polls import digest, identity, legacy_identity, text
from jira_client import JiraError

STATUSES = ('Proposed', 'Under review', 'Planned', 'In progress', 'Done', 'Declined')


def initialize(c):
    c.executescript('''
        CREATE TABLE IF NOT EXISTS suggestion_boards (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, manager TEXT NOT NULL,
            title TEXT NOT NULL, description TEXT NOT NULL, closed INTEGER NOT NULL DEFAULT 0,
            created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS suggestions (
            id TEXT PRIMARY KEY, board TEXT NOT NULL, author TEXT NOT NULL, name TEXT NOT NULL,
            title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'Proposed',
            created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS suggestion_votes (
            idea TEXT NOT NULL, voter TEXT NOT NULL, PRIMARY KEY(idea,voter));
        CREATE TABLE IF NOT EXISTS suggestion_comments (
            id INTEGER PRIMARY KEY, idea TEXT NOT NULL, author TEXT NOT NULL,
            name TEXT NOT NULL, text TEXT NOT NULL, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        CREATE INDEX IF NOT EXISTS suggestions_board ON suggestions(board);
        CREATE INDEX IF NOT EXISTS suggestion_comments_idea ON suggestion_comments(idea,id);
    ''')


def manager(handler, row, owner):
    token = handler.headers.get('X-Suggestion-Manage', '')
    legacy = not row['owner'].startswith('user:') and row['owner'] == legacy_identity(handler)
    return row['owner'] == owner or legacy or bool(token and hmac.compare_digest(row['manager'], digest(token)))


def snapshot(c, board, owner, organizer):
    ideas = []
    for row in c.execute('SELECT * FROM suggestions WHERE board=? ORDER BY created,id', (board['id'],)):
        votes = c.execute('SELECT COUNT(*) FROM suggestion_votes WHERE idea=?', (row['id'],)).fetchone()[0]
        voted = bool(c.execute('SELECT 1 FROM suggestion_votes WHERE idea=? AND voter=?', (row['id'],owner)).fetchone())
        comments = [dict(r) for r in c.execute('SELECT id,name,text,created FROM suggestion_comments WHERE idea=? ORDER BY id DESC LIMIT 50', (row['id'],))]
        comments.reverse()
        ideas.append({k:row[k] for k in ('id','title','description','name','status','created')} |
                     {'votes':votes,'voted':voted,'comments':comments})
    ideas.sort(key=lambda idea: -idea['votes'])
    return {'id':board['id'],'title':board['title'],'description':board['description'],
            'closed':bool(board['closed']),'organizer':organizer,'ideas':ideas,'statuses':list(STATUSES),
            'accountOwned':board['owner'].startswith('user:'),'canClaim':organizer and not board['owner'].startswith('user:')}


def handle(handler, method, connection, body=None):
    path = urlsplit(handler.path).path
    match = re.fullmatch(r'/api/suggestions(?:/([A-Za-z0-9_-]{24})(?:/(settings|ideas|claim)(?:/([A-Za-z0-9_-]{24})/(vote|comments|status))?)?)?', path)
    if not match: return 404, {'error':'Suggestion route not found.'}
    board_id, area, idea_id, action = match.groups()
    try:
        from tools_accounts import user
        person = user(handler)
        owner = person['id']
        if method == 'POST' and not isinstance(body, dict): raise ValueError('Expected a JSON object.')
        with connection() as c:
            if method == 'POST': c.execute('BEGIN IMMEDIATE')
            if not board_id:
                if method == 'GET':
                    return 200, {'boards':[dict(r) for r in c.execute('SELECT id,title,closed,created FROM suggestion_boards WHERE owner IN (?,?) ORDER BY created DESC,id', (owner,legacy_identity(handler)))]}
                board_id, token = secrets.token_urlsafe(18), secrets.token_urlsafe(32)
                c.execute('INSERT INTO suggestion_boards(id,owner,manager,title,description) VALUES(?,?,?,?,?)',
                          (board_id,owner,digest(token),text(body,'title',200,True),text(body,'description',2000)))
                return 201, {'id':board_id,'manageToken':token}
            board = c.execute('SELECT * FROM suggestion_boards WHERE id=?', (board_id,)).fetchone()
            if not board: return 404, {'error':'Suggestion board not found.'}
            organizer = manager(handler,board,owner)
            if method == 'GET' and not area: return 200, snapshot(c,board,owner,organizer)
            if method != 'POST': return 404, {'error':'Suggestion route not found.'}
            if area == 'claim' and not idea_id:
                if not organizer or board['owner'].startswith('user:'):
                    return 403, {'error':'Only an organizer of an older browser-owned board can save it to their account.'}
                c.execute('UPDATE suggestion_boards SET owner=? WHERE id=?', (owner,board_id))
            elif area == 'settings':
                if not organizer: return 403, {'error':'Only the organizer can change board settings.'}
                if type(body.get('closed')) is not bool: raise ValueError('Closed must be true or false.')
                c.execute('UPDATE suggestion_boards SET closed=? WHERE id=?', (int(body['closed']),board_id))
            elif area == 'ideas':
                if board['closed'] and action != 'status': return 409, {'error':'This board is closed for contributions.'}
                if not idea_id:
                    if c.execute('SELECT COUNT(*) FROM suggestions WHERE board=?',(board_id,)).fetchone()[0] >= 200:
                        raise ValueError('A board supports up to 200 ideas. Create another board.')
                    c.execute('INSERT INTO suggestions(id,board,author,name,title,description) VALUES(?,?,?,?,?,?)',
                              (secrets.token_urlsafe(18),board_id,owner,person['name'],text(body,'title',200,True),text(body,'description',5000,True)))
                else:
                    idea = c.execute('SELECT * FROM suggestions WHERE id=? AND board=?', (idea_id,board_id)).fetchone()
                    if not idea: return 404, {'error':'Suggestion not found in this board.'}
                    if action == 'vote':
                        voted = body.get('voted', True)
                        if type(voted) is not bool: raise ValueError('Voted must be true or false.')
                        c.execute('DELETE FROM suggestion_votes WHERE idea=? AND voter=?',(idea_id,legacy_identity(handler)))
                        if voted: c.execute('INSERT OR IGNORE INTO suggestion_votes VALUES(?,?)',(idea_id,owner))
                        else: c.execute('DELETE FROM suggestion_votes WHERE idea=? AND voter=?',(idea_id,owner))
                    elif action == 'comments':
                        if c.execute('SELECT COUNT(*) FROM suggestion_comments WHERE idea=?',(idea_id,)).fetchone()[0] >= 500:
                            raise ValueError('This idea has reached its 500-comment limit.')
                        c.execute('INSERT INTO suggestion_comments(idea,author,name,text) VALUES(?,?,?,?)',
                                  (idea_id,owner,person['name'],text(body,'text',2000,True)))
                    elif action == 'status':
                        if not organizer: return 403, {'error':'Only the organizer can moderate suggestions.'}
                        status = body.get('status')
                        if status not in STATUSES: raise ValueError('Choose a valid suggestion status.')
                        c.execute('UPDATE suggestions SET status=? WHERE id=?',(status,idea_id))
            else: return 404, {'error':'Suggestion route not found.'}
            board = c.execute('SELECT * FROM suggestion_boards WHERE id=?',(board_id,)).fetchone()
            return 200, snapshot(c,board,owner,organizer)
    except JiraError as e: return e.status, e.payload()
    except (ValueError, TypeError) as e: return 400, {'error':str(e)}
