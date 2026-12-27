"""Finding Community posts: full-text search, the feed, trending problems, duplicate hints and related posts.

Search uses the SQLite FTS5 table kept by community_store.index_post. Anything a person types is turned
into quoted FTS terms first, so search text can never be read as query syntax.
"""
import base64
import binascii
from datetime import timedelta
import math
import re
import sqlite3

from community_store import CARD_SQL, ISSUE_KEY, card, number, parse_number, search_text

PAGE = 20
CANDIDATES = 200
MIN_OVERLAP = 0.5
WEIGHTS = (8, 1, 4, 4, 2)  # title, body, tags, keys, area
STOPWORDS = frozenset('''a an and are as at be by do does for from has have how i in is it its my of on or our so that
    the their there this to was we were what when where which who why with you your after before about into
    و در به از که را با این آن برای یا تا هم می است شد شده'''.split())


def fts_query(text, prefix_last=True, joiner=' ', drop_stopwords=False):
    """Quoted FTS5 terms for what a person typed; None when nothing searchable is left."""
    terms = []
    for raw in re.sub(r'[^\w.-]+', ' ', search_text(text)).split():
        word = raw.strip('.-_').casefold()
        if not word or (drop_stopwords and word in STOPWORDS): continue
        parts = [p for p in re.split(r'[.\-_]+', word) if p]
        if not parts: continue
        terms.append('"' + ' '.join(parts) + '"')
    if not terms: return None
    if prefix_last and ' ' not in terms[-1]: terms[-1] += '*'
    return joiner.join(terms)


def encode(value):
    return base64.urlsafe_b64encode(str(value).encode()).decode().rstrip('=')


def decode(value):
    try:
        return base64.urlsafe_b64decode(value + '=' * (-len(value) % 4)).decode()
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise ValueError('This list has changed. Reload it.') from None


def boost(row):
    return math.log1p(row['helped']) + 0.5 * math.log1p(row['had_too'])


def matches(c, query, limit=CANDIDATES):
    """{post id: text score} for an FTS query; higher is better."""
    if not query: return {}
    try:
        rows = c.execute('SELECT rowid, bm25(community_search, ?, ?, ?, ?, ?) AS rank FROM community_search '
                         'WHERE community_search MATCH ? ORDER BY rank LIMIT ?', (*WEIGHTS, query, limit)).fetchall()
    except sqlite3.OperationalError:
        return {}
    return {row[0]: -row[1] for row in rows}


def visible_cards(c, ids, kind=None, area=None):
    if not ids: return {}
    marks = ','.join('?' * len(ids))
    sql = CARD_SQL + f' WHERE p.hidden=0 AND p.id IN ({marks})'
    params = list(ids)
    if kind: sql, params = sql + ' AND p.kind=?', params + [kind]
    if area: sql, params = sql + ' AND p.area_id=?', params + [area]
    return {row['id']: row for row in c.execute(sql, params)}


def search(c, q, *, kind=None, area=None, after=None):
    text = str(q or '').strip()
    jump = None
    exp = parse_number(text)
    if exp is not None and visible_cards(c, [exp]): jump = number(exp)
    linked = []
    if ISSUE_KEY.fullmatch(text.upper()):
        ids = [r[0] for r in c.execute('SELECT post_id FROM community_jira_links WHERE issue_key=? ORDER BY post_id DESC',
                                       (text.upper(),))]
        rows = visible_cards(c, ids, kind, area)
        linked = [rows[i] for i in ids if i in rows]
    scores = matches(c, fts_query(text))
    rows = visible_cards(c, list(scores), kind, area)
    taken = {row['id'] for row in linked}
    ranked = sorted((row for row in rows.values() if row['id'] not in taken),
                    key=lambda row: (-(scores[row['id']] + boost(row)), -row['id']))
    ordered = linked + ranked
    offset = int(decode(after)) if after else 0
    page = ordered[offset:offset + PAGE]
    more = len(ordered) > offset + PAGE
    return {'items': [card(row) for row in page], 'after': encode(offset + PAGE) if more else None, 'jump': jump}


def feed(c, *, viewer_id, kind=None, area=None, team=None, tag=None, mine=False, unanswered=False, sort='new', after=None):
    where, params = ['(p.hidden=0 OR (? AND p.author_id=?))'], [1 if mine else 0, viewer_id]
    if mine: where.append('p.author_id=?'); params.append(viewer_id)
    if kind: where.append('p.kind=?'); params.append(kind)
    if area: where.append('p.area_id=?'); params.append(area)
    if team: where.append('p.author_team=?'); params.append(team)
    if tag:
        where.append('EXISTS(SELECT 1 FROM community_tags t WHERE t.post_id=p.id AND t.tag=?)')
        params.append(str(tag).strip().lstrip('#').casefold())
    if unanswered: where.append("p.kind='question' AND p.answer_comment_id IS NULL")
    if sort == 'helpful':
        if after:
            try: helped, last = (int(x) for x in decode(after).split(':'))
            except ValueError: raise ValueError('This list has changed. Reload it.') from None
            where.append('(p.helped<? OR (p.helped=? AND p.id<?))'); params += [helped, helped, last]
        order = 'p.helped DESC, p.id DESC'
    elif sort == 'new':
        if after:
            try: last = int(decode(after))
            except ValueError: raise ValueError('This list has changed. Reload it.') from None
            where.append('p.id<?'); params.append(last)
        order = 'p.id DESC'
    else:
        raise ValueError('Sort by newest or most helpful.')
    rows = c.execute(CARD_SQL + ' WHERE ' + ' AND '.join(where) + f' ORDER BY {order} LIMIT ?', params + [PAGE + 1]).fetchall()
    page, more = rows[:PAGE], len(rows) > PAGE
    cursor = None
    if more:
        last_row = page[-1]
        cursor = encode(f"{last_row['helped']}:{last_row['id']}" if sort == 'helpful' else last_row['id'])
    return {'items': [card(row) for row in page], 'after': cursor}


def trending(c, now):
    since = (now - timedelta(days=7)).isoformat().replace('+00:00', 'Z')
    rows = c.execute('''SELECT p.id, p.title, SUM(r.kind='had_too') AS had_too, SUM(r.kind='helped') AS helped
                        FROM community_reactions r JOIN community_posts p ON p.id=r.post_id
                        WHERE r.created>=? AND p.hidden=0 GROUP BY p.id
                        ORDER BY had_too DESC, helped DESC, p.id DESC LIMIT 5''', (since,)).fetchall()
    return [{'id': r['id'], 'number': number(r['id']), 'title': r['title'], 'hadToo': r['had_too'], 'helped': r['helped']}
            for r in rows]


def popular_tags(c, limit=12):
    rows = c.execute('''SELECT t.tag, COUNT(*) AS posts FROM community_tags t JOIN community_posts p ON p.id=t.post_id
                        WHERE p.hidden=0 GROUP BY t.tag ORDER BY posts DESC, t.tag LIMIT ?''', (limit,))
    return [{'tag': r['tag'], 'posts': r['posts']} for r in rows]


def words(text):
    """The distinct meaningful words of a text, as search sees them."""
    found = []
    for word in re.split(r'[^\w]+|_', search_text(text).casefold()):
        if word and word not in STOPWORDS and word not in found: found.append(word)
    return found


def overlap(query_words, text):
    """Share of the query's words that also appear in the text; longer words match by their start."""
    if not query_words: return 0.0
    have = words(text)
    def present(word):
        return any(w == word or (min(len(w), len(word)) >= 5 and (w.startswith(word) or word.startswith(w))) for w in have)
    return sum(1 for word in query_words if present(word)) / len(query_words)


def title_matches(c, title, limit=50):
    """{post id: share of the title's words in that post's title and tags}, for posts sharing at least half."""
    query_words = words(title)
    if not query_words: return {}
    candidates = matches(c, fts_query(title, prefix_last=False, joiner=' OR ', drop_stopwords=True), limit)
    if not candidates: return {}
    marks = ','.join('?' * len(candidates))
    rows = c.execute(f'''SELECT p.id, p.title, (SELECT group_concat(tag, ' ') FROM community_tags t WHERE t.post_id=p.id) AS tags
                         FROM community_posts p WHERE p.id IN ({marks})''', list(candidates)).fetchall()
    scores = {row['id']: overlap(query_words, f"{row['title']} {row['tags'] or ''}") for row in rows}
    return {i: s for i, s in scores.items() if s >= MIN_OVERLAP and s * len(query_words) >= 2}


def similar(c, title):
    """Up to three posts that may already cover what someone is about to share."""
    if len(str(title or '').split()) < 3: return []
    scores = title_matches(c, title, limit=20)
    rows = visible_cards(c, list(scores))
    ranked = sorted(rows.values(), key=lambda row: (-scores[row['id']], -boost(row), -row['id']))
    return [card(row) for row in ranked[:3]]


def related(c, post_id):
    base = c.execute('SELECT title, area_id FROM community_posts WHERE id=?', (post_id,)).fetchone()
    if base is None: return []
    scores = {i: 4 * s for i, s in title_matches(c, base['title']).items()}
    for row in c.execute('''SELECT o.post_id FROM community_tags t JOIN community_tags o ON o.tag=t.tag
                            WHERE t.post_id=? AND o.post_id<>?''', (post_id, post_id)):
        scores[row[0]] = scores.get(row[0], 0) + 2
    for row in c.execute('''SELECT o.post_id FROM community_jira_links k JOIN community_jira_links o ON o.issue_key=k.issue_key
                            WHERE k.post_id=? AND o.post_id<>?''', (post_id, post_id)):
        scores[row[0]] = scores.get(row[0], 0) + 3
    scores.pop(post_id, None)
    rows = visible_cards(c, list(scores))
    for row in rows.values():
        if row['area_id'] == base['area_id']: scores[row['id']] += 1
    ranked = sorted((r for r in rows.values() if scores[r['id']] >= 2), key=lambda r: (-scores[r['id']], -r['id']))
    return [card(row) for row in ranked[:5]]


def best_matches(c, text, limit=5):
    """Visible posts sharing any meaningful word with a question in plain words, best first (for Ask AI)."""
    scores = matches(c, fts_query(text, prefix_last=False, joiner=' OR ', drop_stopwords=True), limit=50)
    rows = visible_cards(c, list(scores))
    ranked = sorted(rows.values(), key=lambda row: (-(scores[row['id']] + boost(row)), -row['id']))
    return [card(row) for row in ranked[:limit]]


def for_issue(c, key):
    rows = c.execute(CARD_SQL + ''' WHERE p.hidden=0 AND p.id IN (SELECT post_id FROM community_jira_links WHERE issue_key=?)
                                   ORDER BY p.helped DESC, p.id DESC LIMIT 5''', (str(key or '').upper(),))
    return [card(row) for row in rows]

