"""Community storage: areas, people, posts with versions, comments, reactions and moderation.

Nothing here reads HTTP requests or decides who is signed in (community.py does); functions take the
signed-in person as {'id', 'name'} and raise ValueError with a plain message for invalid input.
"""
from datetime import datetime, timezone
import json
import re

from community_files import files_for
from team_scope import TEAMS

KINDS = ('problem', 'lesson', 'howto', 'question')
TEMPLATES = {'problem': ['Symptom', 'Cause', 'Solution', 'Other terms'],
             'lesson': ['Context', 'What happened', "What we'd do again or differently"],
             'howto': ['Goal', 'Steps', 'Notes'],
             'question': ['Question', 'What I tried']}
SEED_AREAS = ('Core Banking', 'Payments', 'Channels', 'Infrastructure', 'Testing practice', 'Process & ways of working')
OTHER_TEAM = 'Other'

SCHEMA = '''
CREATE TABLE IF NOT EXISTS community_areas (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    sort INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS community_areas_name ON community_areas(name COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS community_people (user_id TEXT PRIMARY KEY, name TEXT NOT NULL, team TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS community_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, area_id INTEGER NOT NULL,
    business_service TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, sections TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, author_id TEXT NOT NULL, author_name TEXT NOT NULL,
    author_team TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0, hidden_reason TEXT NOT NULL DEFAULT '', hidden_by TEXT NOT NULL DEFAULT '',
    answer_comment_id INTEGER, helped INTEGER NOT NULL DEFAULT 0, had_too INTEGER NOT NULL DEFAULT 0,
    comments INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS community_posts_author ON community_posts(author_id, id);
CREATE INDEX IF NOT EXISTS community_posts_area ON community_posts(area_id, id);
CREATE INDEX IF NOT EXISTS community_posts_helped ON community_posts(helped, id);
CREATE TABLE IF NOT EXISTS community_post_versions (
    post_id INTEGER NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, sections TEXT NOT NULL,
    kind TEXT NOT NULL, area_id INTEGER NOT NULL, business_service TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]', jira_keys TEXT NOT NULL DEFAULT '[]', files TEXT NOT NULL DEFAULT '[]',
    editor_id TEXT NOT NULL, editor_name TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY(post_id, version));
CREATE TABLE IF NOT EXISTS community_tags (post_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY(post_id, tag));
CREATE INDEX IF NOT EXISTS community_tags_tag ON community_tags(tag);
CREATE TABLE IF NOT EXISTS community_jira_links (post_id INTEGER NOT NULL, issue_key TEXT NOT NULL, PRIMARY KEY(post_id, issue_key));
CREATE INDEX IF NOT EXISTS community_jira_links_key ON community_jira_links(issue_key);
CREATE TABLE IF NOT EXISTS community_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, parent_id INTEGER,
    author_id TEXT NOT NULL, author_name TEXT NOT NULL, author_team TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL, created TEXT NOT NULL, edited INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0, hidden_reason TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS community_comments_post ON community_comments(post_id, id);
CREATE TABLE IF NOT EXISTS community_reactions (
    post_id INTEGER NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, user_team TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL, PRIMARY KEY(post_id, user_id, kind));
CREATE INDEX IF NOT EXISTS community_reactions_created ON community_reactions(created);
CREATE TABLE IF NOT EXISTS community_files (
    id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
    media_type TEXT NOT NULL, viewer TEXT NOT NULL, uploader_id TEXT NOT NULL,
    post_id INTEGER, comment_id INTEGER, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS community_files_sha ON community_files(sha256);
CREATE INDEX IF NOT EXISTS community_files_post ON community_files(post_id);
CREATE INDEX IF NOT EXISTS community_files_comment ON community_files(comment_id);
CREATE TABLE IF NOT EXISTS community_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL, actor_name TEXT NOT NULL, action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS community_search USING fts5(
    title, body, tags, keys, area, tokenize='unicode61 remove_diacritics 2');
'''


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def initialize(c):
    c.executescript(SCHEMA)
    if not c.execute('SELECT 1 FROM community_areas LIMIT 1').fetchone():
        for index, name in enumerate(SEED_AREAS, 1):
            c.execute('INSERT INTO community_areas(name,sort) VALUES (?,?)', (name, index * 10))


def number(post_id):
    return f'EXP-{int(post_id):04d}'


def parse_number(text):
    match = re.fullmatch(r'\s*EXP-(\d{1,9})\s*', str(text or ''), re.IGNORECASE)
    return int(match.group(1)) if match else None


def event(c, actor, action, target, reason=''):
    c.execute('INSERT INTO community_events(actor_id,actor_name,action,target,reason,created) VALUES (?,?,?,?,?,?)',
              (actor['id'], actor['name'], action, target, reason, now()))


def clean_text(value, label, low, high):
    if value is None: value = ''
    if not isinstance(value, str): raise ValueError(f'{label} must be text.')
    text = value.strip()
    if not low <= len(text) <= high:
        raise ValueError(f'{label} must be {low}–{high:,} characters.' if low else f'{label} can be up to {high:,} characters.')
    return text


# ------------------------------------------------------------------ areas
def list_areas(c, include_archived=False):
    rows = c.execute('''SELECT a.id, a.name, a.description, a.sort, a.archived,
                               (SELECT COUNT(*) FROM community_posts p WHERE p.area_id=a.id AND p.hidden=0) AS posts
                        FROM community_areas a WHERE ? OR a.archived=0 ORDER BY a.sort, a.name COLLATE NOCASE''',
                     (1 if include_archived else 0,))
    return [{**dict(row), 'archived': bool(row['archived'])} for row in rows]


def save_area(c, actor, body, area_id=None):
    if not isinstance(body, dict): raise ValueError('Send the area as an object.')
    current = None
    if area_id is not None:
        current = c.execute('SELECT * FROM community_areas WHERE id=?', (area_id,)).fetchone()
        if current is None: raise ValueError('This area no longer exists. Reload the list.')
    name = clean_text(body['name'], 'Area name', 1, 60) if 'name' in body or current is None else current['name']
    description = (clean_text(body['description'], 'Area description', 0, 300) if 'description' in body
                   else (current['description'] if current else ''))
    archived = current['archived'] if current else 0
    if 'archived' in body:
        if not isinstance(body['archived'], bool): raise ValueError('Archived must be true or false.')
        archived = int(body['archived'])
    sort = current['sort'] if current else (c.execute('SELECT COALESCE(MAX(sort),0)+10 FROM community_areas').fetchone()[0])
    if 'sort' in body:
        if isinstance(body['sort'], bool) or not isinstance(body['sort'], int) or not 0 <= body['sort'] <= 100000:
            raise ValueError('Order must be a whole number from 0 to 100,000.')
        sort = body['sort']
    clash = c.execute('SELECT id FROM community_areas WHERE name=? COLLATE NOCASE AND id IS NOT ?', (name, area_id)).fetchone()
    if clash: raise ValueError(f'An area named "{name}" already exists.')
    if current is None:
        area_id = c.execute('INSERT INTO community_areas(name,description,sort,archived) VALUES (?,?,?,?)',
                            (name, description, sort, archived)).lastrowid
        event(c, actor, 'area.create', name)
    else:
        c.execute('UPDATE community_areas SET name=?,description=?,sort=?,archived=? WHERE id=?',
                  (name, description, sort, archived, area_id))
        event(c, actor, 'area.update', name)
        # The search index keeps area names; renaming an area updates its posts.
        if name != current['name']:
            for row in c.execute('SELECT id FROM community_posts WHERE area_id=?', (area_id,)).fetchall():
                index_post(c, row['id'])
    return next(a for a in list_areas(c, include_archived=True) if a['id'] == area_id)


# ------------------------------------------------------------------ people
def get_person(c, person):
    row = c.execute('SELECT team FROM community_people WHERE user_id=?', (person['id'],)).fetchone()
    return {'id': person['id'], 'name': person['name'], 'team': row['team'] if row else ''}


def set_team(c, person, team):
    if not isinstance(team, str) or (team not in TEAMS and team != OTHER_TEAM):
        raise ValueError('Choose your team from the list, or Other.')
    c.execute('INSERT INTO community_people(user_id,name,team) VALUES (?,?,?) '
              'ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, team=excluded.team', (person['id'], person['name'], team))
    return get_person(c, person)


# ------------------------------------------------------------------ posts
class CommunityRefused(Exception):
    """A request that is understood but not allowed; carries the HTTP status and code to answer with."""
    def __init__(self, code, status, message):
        super().__init__(message)
        self.code, self.status, self.message = code, status, message


class CommunityConflict(Exception):
    """The post changed since the version the edit started from."""
    def __init__(self, current):
        super().__init__('This post was updated elsewhere. Reload to see it.')
        self.current = current


NOT_FOUND = 'This post is not available.'
MAX_SECTIONS, MAX_SECTION, MAX_TOTAL = 12, 20000, 60000
MAX_TAGS, MAX_KEYS = 10, 20
ISSUE_KEY = re.compile(r'[A-Z][A-Z0-9]+-\d+')
FENCE = re.compile(r'^(`{3,}|~{3,})[ \t]*([\w+#.-]*)[^\n]*\n.*?^\1[ \t]*$', re.MULTILINE | re.DOTALL)
CARD_SQL = '''SELECT p.*, a.name AS area_name,
                     (SELECT COUNT(*) FROM community_files f WHERE f.post_id=p.id) AS file_count
              FROM community_posts p JOIN community_areas a ON a.id=p.area_id'''


def body_text(value):
    """Section text keeps its indentation (code); only line endings and outer blank lines are tidied."""
    if value is None: value = ''
    if not isinstance(value, str): raise ValueError('Section text must be text.')
    return value.replace('\r\n', '\n').replace('\r', '\n').strip('\n').rstrip()


def clean_tags(value):
    if value is None: return []
    if not isinstance(value, list): raise ValueError('Tags must be a list.')
    tags = []
    for item in value:
        if not isinstance(item, str): raise ValueError('Tags must be text.')
        tag = re.sub(r'\s+', '-', item.strip().lstrip('#').strip()).casefold()
        if not 1 <= len(tag) <= 40: raise ValueError('Tags must be 1–40 characters.')
        if tag not in tags: tags.append(tag)
    if len(tags) > MAX_TAGS: raise ValueError(f'A post can have up to {MAX_TAGS} tags.')
    return tags


def clean_keys(value):
    if value is None: return []
    if not isinstance(value, list): raise ValueError('Jira issues must be a list.')
    keys = []
    for item in value:
        key = item.strip().upper() if isinstance(item, str) else ''
        if not ISSUE_KEY.fullmatch(key): raise ValueError(f'"{item}" is not a Jira issue key like DEV-101.')
        if key not in keys: keys.append(key)
    if len(keys) > MAX_KEYS: raise ValueError(f'A post can link up to {MAX_KEYS} Jira issues.')
    return keys


def validate_post(c, body, *, editing=False, current_area=None, current_person=None, current_post=None):
    if not isinstance(body, dict): raise ValueError('Send the post as an object.')
    kind = body.get('kind')
    if kind not in KINDS: raise ValueError('Choose what kind of post this is.')
    title = clean_text(body.get('title'), 'Title', 5, 200)
    sections = body.get('sections')
    if not isinstance(sections, list) or not sections: raise ValueError('Write something in the first section.')
    if len(sections) > MAX_SECTIONS: raise ValueError(f'A post can have up to {MAX_SECTIONS} sections.')
    cleaned = []
    for index, section in enumerate(sections):
        if not isinstance(section, dict): raise ValueError('Each section needs a heading and text.')
        heading = clean_text(section.get('heading'), 'Section heading', 1, 80)
        text = body_text(section.get('body'))
        if len(text) > MAX_SECTION: raise ValueError(f'Section text can be up to {MAX_SECTION:,} characters.')
        if index == 0 and not text.strip(): raise ValueError('Write something in the first section.')
        # Template sections left empty are not saved, so readers only see what was written.
        if index == 0 or text.strip(): cleaned.append({'heading': heading, 'body': text})
    if len(title) + sum(len(s['heading']) + len(s['body']) for s in cleaned) > MAX_TOTAL:
        raise ValueError(f'This post is too long ({MAX_TOTAL:,} characters at most).')
    area_id = body.get('areaId')
    area = (c.execute('SELECT id, archived FROM community_areas WHERE id=?', (area_id,)).fetchone()
            if isinstance(area_id, int) and not isinstance(area_id, bool) else None)
    if area is None or (area['archived'] and not (editing and area_id == current_area)):
        raise ValueError('Choose an area for this post.')
    from community_files import check_files
    files = check_files(c, current_person, body.get('files') or [], for_post=True, post_id=current_post) if current_person else []
    return {'kind': kind, 'title': title, 'sections': cleaned, 'area_id': area_id,
            'business_service': clean_text(body.get('businessService'), 'Business Service', 0, 200),
            'tags': clean_tags(body.get('tags')), 'jira_keys': clean_keys(body.get('jiraKeys')), 'files': files}


def save_links(c, post_id, post):
    c.execute('DELETE FROM community_tags WHERE post_id=?', (post_id,))
    c.execute('DELETE FROM community_jira_links WHERE post_id=?', (post_id,))
    c.executemany('INSERT INTO community_tags VALUES (?,?)', [(post_id, t) for t in post['tags']])
    c.executemany('INSERT INTO community_jira_links VALUES (?,?)', [(post_id, k) for k in post['jira_keys']])


def save_version(c, person, post_id, version, post, stamp):
    c.execute('''INSERT INTO community_post_versions(post_id,version,title,sections,kind,area_id,business_service,
                 tags,jira_keys,files,editor_id,editor_name,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)''',
              (post_id, version, post['title'], json.dumps(post['sections'], ensure_ascii=False), post['kind'],
               post['area_id'], post['business_service'], json.dumps(post['tags'], ensure_ascii=False),
               json.dumps(post['jira_keys']), json.dumps(post['files']), person['id'], person['name'], stamp))


def create_post(c, person, team, body):
    post = validate_post(c, body, current_person=person)
    stamp = now()
    post_id = c.execute('''INSERT INTO community_posts(kind,area_id,business_service,title,sections,author_id,
                           author_name,author_team,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?)''',
                        (post['kind'], post['area_id'], post['business_service'], post['title'],
                         json.dumps(post['sections'], ensure_ascii=False), person['id'], person['name'],
                         team or '', stamp, stamp)).lastrowid
    save_version(c, person, post_id, 1, post, stamp)
    save_links(c, post_id, post)
    from community_files import attach
    attach(c, person, post['files'], post_id=post_id)
    index_post(c, post_id)
    return post_id


def own_post(c, person, post_id):
    row = c.execute('SELECT * FROM community_posts WHERE id=?', (post_id,)).fetchone()
    if row is None: raise CommunityRefused('COMMUNITY_NOT_FOUND', 404, NOT_FOUND)
    if row['author_id'] != person['id']:
        raise CommunityRefused('COMMUNITY_NOT_AUTHOR', 403, 'Only the author can change this post.')
    return row


def edit_post(c, person, post_id, body):
    row = own_post(c, person, post_id)
    base = body.get('baseVersion') if isinstance(body, dict) else None
    if isinstance(base, bool) or not isinstance(base, int): raise ValueError('Reload the post before editing it.')
    if base != row['version']: raise CommunityConflict(row['version'])
    post = validate_post(c, body, editing=True, current_area=row['area_id'], current_person=person, current_post=post_id)
    version, stamp = row['version'] + 1, now()
    c.execute('''UPDATE community_posts SET kind=?,area_id=?,business_service=?,title=?,sections=?,version=?,updated=?
                 WHERE id=?''', (post['kind'], post['area_id'], post['business_service'], post['title'],
                                 json.dumps(post['sections'], ensure_ascii=False), version, stamp, post_id))
    if post['kind'] != 'question': c.execute('UPDATE community_posts SET answer_comment_id=NULL WHERE id=?', (post_id,))
    save_version(c, person, post_id, version, post, stamp)
    save_links(c, post_id, post)
    from community_files import attach
    attach(c, person, post['files'], post_id=post_id)
    index_post(c, post_id)
    return version


def delete_post(c, person, post_id):
    own_post(c, person, post_id)
    active = c.execute('''SELECT EXISTS(SELECT 1 FROM community_comments WHERE post_id=:p)
                          OR EXISTS(SELECT 1 FROM community_reactions WHERE post_id=:p)''', {'p': post_id}).fetchone()[0]
    if active:
        raise CommunityRefused('COMMUNITY_HAS_ACTIVITY', 409, 'People have already responded. You can edit it instead.')
    for table in ('community_post_versions', 'community_tags', 'community_jira_links'):
        c.execute(f'DELETE FROM {table} WHERE post_id=?', (post_id,))
    c.execute('UPDATE community_files SET post_id=NULL WHERE post_id=?', (post_id,))
    c.execute('DELETE FROM community_posts WHERE id=?', (post_id,))
    c.execute('DELETE FROM community_search WHERE rowid=?', (post_id,))


def get_version(c, post_id, version):
    row = c.execute('''SELECT v.*, a.name AS area_name FROM community_post_versions v
                       JOIN community_areas a ON a.id=v.area_id WHERE v.post_id=? AND v.version=?''',
                    (post_id, version)).fetchone()
    if row is None: return None
    return {'version': row['version'], 'title': row['title'], 'sections': json.loads(row['sections']),
            'kind': row['kind'], 'area': {'id': row['area_id'], 'name': row['area_name']},
            'businessService': row['business_service'], 'tags': json.loads(row['tags']),
            'jiraKeys': json.loads(row['jira_keys']), 'editor': row['editor_name'], 'created': row['created']}


SEARCH_FOLD = str.maketrans({'‌': ' ', 'ي': 'ی', 'ى': 'ی', 'ك': 'ک'})


def search_text(text):
    """Text as search sees it: a zero-width non-joiner (common inside Persian words) is a space, and the
    Arabic forms of yeh and kaf match the Persian ones, so people find words however they typed them."""
    return str(text or '').translate(SEARCH_FOLD)


def index_post(c, post_id):
    c.execute('DELETE FROM community_search WHERE rowid=?', (post_id,))
    row = c.execute(CARD_SQL + ' WHERE p.id=?', (post_id,)).fetchone()
    if row is None or row['hidden']: return
    parts = [f"{s['heading']}\n{s['body']}" for s in json.loads(row['sections'])]
    if row['answer_comment_id']:
        answer = c.execute('SELECT body FROM community_comments WHERE id=? AND deleted=0 AND hidden=0',
                           (row['answer_comment_id'],)).fetchone()
        if answer: parts.append(answer['body'])
    tags = [r[0] for r in c.execute('SELECT tag FROM community_tags WHERE post_id=?', (post_id,))]
    keys = [r[0] for r in c.execute('SELECT issue_key FROM community_jira_links WHERE post_id=?', (post_id,))]
    c.execute('INSERT INTO community_search(rowid,title,body,tags,keys,area) VALUES (?,?,?,?,?,?)',
              (post_id, search_text(row['title']), search_text('\n'.join(parts)), search_text(' '.join(tags)),
               ' '.join(keys), search_text(row['area_name'])))


def plain(text):
    """Markdown reduced to readable plain text, for excerpts."""
    text = FENCE.sub(' ', text)
    text = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', r'\1', text)
    text = re.sub(r'^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)', '', text, flags=re.MULTILINE)
    text = re.sub(r'(\*\*|__|`+|~~)', '', text)
    text = re.sub(r'(?<!\w)[*_](?=\S)(.+?)(?<=\S)[*_](?!\w)', r'\1', text)
    return re.sub(r'\s+', ' ', text).strip()


def code_languages(sections):
    found = []
    for section in sections:
        for match in FENCE.finditer(section['body']):
            language = (match.group(2) or 'code').casefold()
            if language not in found: found.append(language)
    return found


def card(row):
    sections = json.loads(row['sections'])
    excerpt = plain(sections[0]['body']) if sections else ''
    if len(excerpt) > 200: excerpt = excerpt[:199].rstrip() + '…'
    return {'id': row['id'], 'number': number(row['id']), 'kind': row['kind'], 'title': row['title'], 'excerpt': excerpt,
            'author': {'name': row['author_name'], 'team': row['author_team']}, 'created': row['created'],
            'updated': row['updated'], 'area': {'id': row['area_id'], 'name': row['area_name']},
            'counts': {'helped': row['helped'], 'hadToo': row['had_too'], 'comments': row['comments']},
            'codeLanguages': code_languages(sections), 'files': row['file_count'],
            'answered': row['answer_comment_id'] is not None, 'hidden': bool(row['hidden'])}


def post_payload(c, post_id, viewer, can_moderate):
    row = c.execute(CARD_SQL + ' WHERE p.id=?', (post_id,)).fetchone()
    if row is None: return None
    is_author = row['author_id'] == viewer['id']
    if row['hidden'] and not (is_author or can_moderate): return None
    post = card(row)
    reactions = {r[0] for r in c.execute('SELECT kind FROM community_reactions WHERE post_id=? AND user_id=?',
                                         (post_id, viewer['id']))}
    post.update({
        'version': row['version'], 'sections': json.loads(row['sections']), 'businessService': row['business_service'],
        'tags': [r[0] for r in c.execute('SELECT tag FROM community_tags WHERE post_id=? ORDER BY rowid', (post_id,))],
        'jiraKeys': [r[0] for r in c.execute('SELECT issue_key FROM community_jira_links WHERE post_id=? ORDER BY rowid', (post_id,))],
        'files': files_for(c, post_id=post_id), 'mine': {'helped': 'helped' in reactions, 'hadToo': 'had_too' in reactions},
        'isAuthor': is_author, 'canModerate': bool(can_moderate),
        'answerCommentId': row['answer_comment_id'],
        'hadTooTeams': [r[0] for r in c.execute('''SELECT DISTINCT user_team FROM community_reactions
                                                   WHERE post_id=? AND kind='had_too' AND user_team<>''
                                                   ORDER BY user_team COLLATE NOCASE''', (post_id,))],
        'versions': [{'version': v['version'], 'editor': v['editor_name'], 'created': v['created']} for v in c.execute(
            'SELECT version, editor_name, created FROM community_post_versions WHERE post_id=? ORDER BY version DESC', (post_id,))],
        'hidden': {'reason': row['hidden_reason']} if row['hidden'] else None})
    from community_search import related
    post['related'] = related(c, post_id)
    post.update(comments_page(c, post_id, viewer, can_moderate))
    return post


# ------------------------------------------------------------------ comments, answers, reactions, hiding
MAX_COMMENT = 10000
MAX_COMMENTS = 1000
COMMENT_PAGE = 50
REACTIONS = ('helped', 'had_too')


def visible_post(c, post_id, person):
    """The post a person may respond to: it exists and, when hidden, only its author still sees it."""
    row = c.execute('SELECT * FROM community_posts WHERE id=?', (post_id,)).fetchone()
    if row is None or (row['hidden'] and row['author_id'] != person['id']):
        raise CommunityRefused('COMMUNITY_NOT_FOUND', 404, NOT_FOUND)
    return row


def recount(c, post_id):
    c.execute('''UPDATE community_posts SET
                   helped=(SELECT COUNT(*) FROM community_reactions WHERE post_id=:p AND kind='helped'),
                   had_too=(SELECT COUNT(*) FROM community_reactions WHERE post_id=:p AND kind='had_too'),
                   comments=(SELECT COUNT(*) FROM community_comments WHERE post_id=:p AND deleted=0 AND hidden=0)
                 WHERE id=:p''', {'p': post_id})


def comment_text(body):
    if not isinstance(body, dict): raise ValueError('Send the comment as an object.')
    text = body_text(body.get('text'))
    if not text.strip(): raise ValueError('Write a comment first.')
    if len(text) > MAX_COMMENT: raise ValueError(f'A comment can be up to {MAX_COMMENT:,} characters.')
    return text


def add_comment(c, person, team, post_id, body):
    visible_post(c, post_id, person)
    text = comment_text(body)
    parent = body.get('parentId')
    if parent is not None:
        row = (c.execute('SELECT post_id, parent_id FROM community_comments WHERE id=?', (parent,)).fetchone()
               if isinstance(parent, int) and not isinstance(parent, bool) else None)
        if row is None or row['post_id'] != post_id or row['parent_id'] is not None:
            raise ValueError('You can reply to a comment on this post, but not to a reply.')
    from community_files import attach, check_files
    check_files(c, person, body.get('files') or [], for_post=False)
    if c.execute('SELECT COUNT(*) FROM community_comments WHERE post_id=?', (post_id,)).fetchone()[0] >= MAX_COMMENTS:
        raise ValueError(f'This post has reached its limit of {MAX_COMMENTS:,} comments.')
    comment_id = c.execute('''INSERT INTO community_comments(post_id,parent_id,author_id,author_name,author_team,body,created)
                              VALUES (?,?,?,?,?,?,?)''', (post_id, parent, person['id'], person['name'], team or '',
                                                          text, now())).lastrowid
    attach(c, person, body.get('files') or [], comment_id=comment_id)
    recount(c, post_id)
    return comment_id


def own_comment(c, person, comment_id):
    row = c.execute('SELECT * FROM community_comments WHERE id=?', (comment_id,)).fetchone()
    if row is None or row['deleted']: raise CommunityRefused('COMMUNITY_NOT_FOUND', 404, 'This comment is not available.')
    if row['author_id'] != person['id']:
        raise CommunityRefused('COMMUNITY_NOT_AUTHOR', 403, 'Only the person who wrote this comment can change it.')
    return row


def edit_comment(c, person, comment_id, body):
    row = own_comment(c, person, comment_id)
    c.execute('UPDATE community_comments SET body=?, edited=1 WHERE id=?', (comment_text(body), comment_id))
    index_post(c, row['post_id'])


def delete_comment(c, person, comment_id):
    row = own_comment(c, person, comment_id)
    c.execute("UPDATE community_comments SET body='', deleted=1 WHERE id=?", (comment_id,))
    c.execute('UPDATE community_posts SET answer_comment_id=NULL WHERE id=? AND answer_comment_id=?', (row['post_id'], comment_id))
    c.execute('UPDATE community_files SET comment_id=NULL WHERE comment_id=?', (comment_id,))
    recount(c, row['post_id'])
    index_post(c, row['post_id'])


def set_answer(c, person, post_id, comment_id):
    row = c.execute('SELECT * FROM community_posts WHERE id=?', (post_id,)).fetchone()
    if row is None: raise CommunityRefused('COMMUNITY_NOT_FOUND', 404, NOT_FOUND)
    if row['author_id'] != person['id']:
        raise CommunityRefused('COMMUNITY_NOT_AUTHOR', 403, 'Only the person who asked can choose the answer.')
    if row['kind'] != 'question': raise ValueError('Only a question has an accepted answer.')
    if comment_id is not None:
        answer = (c.execute('SELECT post_id, deleted, hidden FROM community_comments WHERE id=?', (comment_id,)).fetchone()
                  if isinstance(comment_id, int) and not isinstance(comment_id, bool) else None)
        if answer is None or answer['post_id'] != post_id or answer['deleted'] or answer['hidden']:
            raise ValueError('Choose a comment on this question as the answer.')
    c.execute('UPDATE community_posts SET answer_comment_id=? WHERE id=?', (comment_id, post_id))
    index_post(c, post_id)


def set_reaction(c, person, team, post_id, kind, on):
    if kind not in REACTIONS: raise ValueError('Choose Helped me or I had this too.')
    if not isinstance(on, bool): raise ValueError('Choose whether to add or remove your reaction.')
    row = visible_post(c, post_id, person)
    if row['author_id'] == person['id']:
        raise CommunityRefused('COMMUNITY_OWN_POST', 403, "You can't react to your own post.")
    if on:
        c.execute('INSERT OR IGNORE INTO community_reactions VALUES (?,?,?,?,?)', (post_id, person['id'], kind, team or '', now()))
    else:
        c.execute('DELETE FROM community_reactions WHERE post_id=? AND user_id=? AND kind=?', (post_id, person['id'], kind))
    recount(c, post_id)
    counts = c.execute('SELECT helped, had_too FROM community_posts WHERE id=?', (post_id,)).fetchone()
    return {'helped': counts['helped'], 'hadToo': counts['had_too']}


def set_hidden(c, actor, target, target_id, reason):
    if reason is not None: reason = clean_text(reason, 'Reason', 1, 500)
    hidden = 0 if reason is None else 1
    if target == 'post':
        if not c.execute('SELECT 1 FROM community_posts WHERE id=?', (target_id,)).fetchone():
            raise CommunityRefused('COMMUNITY_NOT_FOUND', 404, NOT_FOUND)
        c.execute('UPDATE community_posts SET hidden=?, hidden_reason=?, hidden_by=? WHERE id=?',
                  (hidden, reason or '', actor['name'] if hidden else '', target_id))
        post_id, label = target_id, number(target_id)
    elif target == 'comment':
        row = c.execute('SELECT post_id FROM community_comments WHERE id=?', (target_id,)).fetchone()
        if row is None: raise CommunityRefused('COMMUNITY_NOT_FOUND', 404, 'This comment is not available.')
        c.execute('UPDATE community_comments SET hidden=?, hidden_reason=? WHERE id=?', (hidden, reason or '', target_id))
        post_id, label = row['post_id'], f'comment {target_id} on {number(row["post_id"])}'
        recount(c, post_id)
    else:
        raise ValueError('Choose a post or a comment.')
    event(c, actor, f"{target}.{'hide' if hidden else 'unhide'}", label, reason or '')
    index_post(c, post_id)


def comment_payload(row, viewer, show_hidden, files=()):
    return {'id': row['id'], 'parentId': row['parent_id'], 'author': {'name': row['author_name'], 'team': row['author_team']},
            'body': '' if row['deleted'] else row['body'], 'created': row['created'], 'edited': bool(row['edited']),
            'deleted': bool(row['deleted']), 'hidden': {'reason': row['hidden_reason']} if row['hidden'] and show_hidden else None,
            'mine': row['author_id'] == viewer['id'], 'files': [] if row['deleted'] else list(files)}


def comments_page(c, post_id, viewer, can_moderate, before_id=None):
    """Newest threads first in pages, shown oldest first; a hidden comment's thread is left out for others."""
    tops = c.execute('''SELECT * FROM community_comments WHERE post_id=? AND parent_id IS NULL AND id<?
                        ORDER BY id DESC LIMIT ?''', (post_id, before_id or 2 ** 62, COMMENT_PAGE + 1)).fetchall()
    more, tops = len(tops) > COMMENT_PAGE, list(reversed(tops[:COMMENT_PAGE]))
    replies = {}
    if tops:
        marks = ','.join('?' * len(tops))
        for row in c.execute(f'SELECT * FROM community_comments WHERE parent_id IN ({marks}) ORDER BY id',
                             [t['id'] for t in tops]):
            replies.setdefault(row['parent_id'], []).append(row)
    def shown(row):
        return not row['hidden'] or can_moderate or row['author_id'] == viewer['id']
    rows = [row for top in tops if shown(top) for row in [top] + replies.get(top['id'], []) if shown(row)]
    attached = files_for(c, comment_ids=[row['id'] for row in rows])
    return {'comments': [comment_payload(row, viewer, True, attached.get(row['id'], ())) for row in rows], 'moreComments': more}
