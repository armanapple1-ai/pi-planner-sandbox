"""Community attachments: upload checks, type detection, storage on disk, serving and cleanup.

Any file type may be attached (10 MB each). The type is decided from the file's content first and its
name second, and stored as the `viewer` the page uses. Only images, SVG, PDF, video and audio are ever
served inline, each with a locked-down content policy; everything else downloads. Bytes live in
`community-files/` next to the database, named by their SHA-256, so identical uploads are stored once.
"""
from collections import namedtuple
from datetime import datetime, timedelta, timezone
import hashlib
import os
from pathlib import Path
import re
import secrets
import threading
import time
from urllib.parse import quote

# A response that is not JSON: status, [(header, value)], body bytes.
Raw = namedtuple('Raw', 'status headers body')

MAX_FILE = 10 * 1024 * 1024
POST_FILES, COMMENT_FILES = 10, 5
ORPHAN_HOURS = 24
INLINE = {'image', 'svg', 'pdf', 'video', 'audio'}
PROGRAM_NAMES = {'.exe', '.msi', '.msp', '.dll', '.scr', '.com', '.cpl', '.sys', '.appx', '.msix', '.apk', '.dmg', '.iso'}
ZIP_VIEWERS = {'.docx': 'document', '.docm': 'document', '.dotx': 'document', '.odt': 'document',
               '.pptx': 'slides', '.pptm': 'slides', '.ppsx': 'slides', '.odp': 'slides',
               '.xlsx': 'table', '.xlsm': 'table', '.xltx': 'table', '.ods': 'table'}
TEXT_VIEWERS = {'.log': 'log', '.out': 'log', '.trace': 'log', '.json': 'json', '.jsonl': 'json', '.har': 'har',
                '.ipynb': 'notebook', '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'yaml', '.diff': 'diff', '.patch': 'diff',
                '.md': 'markdown', '.markdown': 'markdown', '.csv': 'table', '.tsv': 'table', '.eml': 'email', '.svg': 'svg',
                '.rtf': 'document'}
XML_NAMES = {'.xml', '.xsd', '.wsdl', '.bpmn', '.drawio', '.config', '.csproj', '.vbproj', '.props', '.targets', '.pom',
             '.xsl', '.xslt', '.plist', '.resx'}
TIMESTAMP = re.compile(r'^\s*\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}|^\s*\[?\d{2}:\d{2}:\d{2}|^\s*\d{2}/\w{3}/\d{4}')


def files_dir(db):
    return Path(db).parent / 'community-files'


def now_text(moment=None):
    return (moment or datetime.now(timezone.utc)).isoformat(timespec='seconds').replace('+00:00', 'Z')


def extension(name):
    lower = name.lower()
    for double in ('.tar.gz', '.tar.bz2', '.tar.xz'):
        if lower.endswith(double): return double
    return os.path.splitext(lower)[1]


def safe_name(name):
    """The file's own name only: no folders, no control characters, at most 200 characters."""
    base = re.split(r'[\\/]', str(name or ''))[-1]
    base = re.sub(r'[\x00-\x1f\x7f]', '', base).strip().strip('.') or 'file'
    if len(base) > 200:
        stem, ext = os.path.splitext(base)
        ext = ext[:20]
        base = stem[:200 - len(ext)] + ext
    return base


def as_text(raw):
    """Decoded text when the bytes look like text, else None."""
    sample = raw[:65536]
    for bom, codec in ((b'\xef\xbb\xbf', 'utf-8-sig'), (b'\xff\xfe', 'utf-16'), (b'\xfe\xff', 'utf-16')):
        if sample.startswith(bom):
            try: return sample.decode(codec, errors='strict' if codec == 'utf-8-sig' else 'replace')
            except UnicodeDecodeError: return None
    if b'\x00' in sample: return None
    for cut in range(4):
        try:
            text = sample[:len(sample) - cut].decode('utf-8')
            break
        except UnicodeDecodeError:
            if len(sample) < 65536: return None
    else:
        return None
    controls = sum(1 for ch in text if ord(ch) < 32 and ch not in '\t\n\r\f\x1b')
    return text if controls <= len(text) / 100 else None


def detect(raw, name):
    """(media type, viewer) for a file, from its content first and its name second."""
    ext = extension(name)
    head = raw[:64]
    if head.startswith(b'MZ') or ext in PROGRAM_NAMES: return 'application/octet-stream', 'program'
    if head.startswith(b'%PDF-'): return 'application/pdf', 'pdf'
    if head.startswith(b'\x89PNG\r\n\x1a\n'): return 'image/png', 'image'
    if head.startswith(b'\xff\xd8\xff'): return 'image/jpeg', 'image'
    if head.startswith((b'GIF87a', b'GIF89a')): return 'image/gif', 'image'
    if head[:4] == b'RIFF' and head[8:12] == b'WEBP': return 'image/webp', 'image'
    if head[:4] == b'RIFF' and head[8:12] == b'WAVE': return 'audio/wav', 'audio'
    if head.startswith(b'BM') and ext == '.bmp': return 'image/bmp', 'image'
    if head.startswith(b'\x00\x00\x01\x00') and ext == '.ico': return 'image/x-icon', 'image'
    if head[4:8] == b'ftyp':
        brand = head[8:12]
        if brand in (b'avif', b'avis'): return 'image/avif', 'image'
        if brand.startswith(b'M4A') or ext == '.m4a': return 'audio/mp4', 'audio'
        if brand == b'qt  ': return 'video/quicktime', 'video'
        return 'video/mp4', 'video'
    if head.startswith(b'\x1a\x45\xdf\xa3'): return ('audio/webm', 'audio') if ext == '.weba' else ('video/webm', 'video')
    if head.startswith(b'OggS'): return ('video/ogg', 'video') if ext == '.ogv' else ('audio/ogg', 'audio')
    if head.startswith(b'fLaC'): return 'audio/flac', 'audio'
    if head.startswith(b'ID3') or head[:2] in (b'\xff\xfb', b'\xff\xf3', b'\xff\xf2'): return 'audio/mpeg', 'audio'
    if head.startswith((b'PK\x03\x04', b'PK\x05\x06')): return 'application/zip', ZIP_VIEWERS.get(ext, 'archive')
    if head.startswith(b'\x1f\x8b') or (head.startswith(b'BZh') and ext in ('.tar.bz2', '.tbz2', '.bz2')) or raw[257:262] == b'ustar':
        return 'application/octet-stream', 'archive'
    if head.startswith((b'7z\xbc\xaf', b'Rar!', b'\xd0\xcf\x11\xe0')): return 'application/octet-stream', 'download'
    text = as_text(raw)
    if text is None: return 'application/octet-stream', 'download'
    start = text.lstrip()[:400].lower()
    if ext == '.svg' or (start.startswith(('<svg', '<?xml')) and '<svg' in start): return 'image/svg+xml', 'svg'
    if ext in TEXT_VIEWERS: return 'text/plain', TEXT_VIEWERS[ext]
    if ext in XML_NAMES: return 'text/plain', 'xml'
    lines = [line for line in text.splitlines()[:10] if line.strip()]
    if len(lines) >= 3 and sum(1 for line in lines if TIMESTAMP.match(line)) >= 3: return 'text/plain', 'log'
    return 'text/plain', 'code'


def file_payload(row):
    return {'id': row['id'], 'name': row['name'], 'size': row['size'], 'viewer': row['viewer'], 'mediaType': row['media_type']}


def store_upload(c, db, person, name, raw):
    if not raw: raise ValueError('This file is empty.')
    if len(raw) > MAX_FILE: raise ValueError('This file is larger than 10 MB.')
    name = safe_name(name)
    media_type, viewer = detect(raw, name)
    digest = hashlib.sha256(raw).hexdigest()
    folder = files_dir(db)
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / digest
    if not target.exists():
        partial = folder / f'{digest}.partial-{secrets.token_hex(4)}'
        partial.write_bytes(raw)
        os.replace(partial, target)
    file_id = secrets.token_urlsafe(18)
    c.execute('''INSERT INTO community_files(id,sha256,name,size,media_type,viewer,uploader_id,created)
                 VALUES (?,?,?,?,?,?,?,?)''', (file_id, digest, name, len(raw), media_type, viewer, person['id'], now_text()))
    return {'id': file_id, 'name': name, 'size': len(raw), 'viewer': viewer, 'mediaType': media_type}


def check_files(c, person, file_ids, *, for_post, post_id=None):
    """The distinct file ids, once each is this person's upload and free to attach; raises ValueError."""
    limit, what = (POST_FILES, 'A post') if for_post else (COMMENT_FILES, 'A comment')
    if not isinstance(file_ids, list) or not all(isinstance(f, str) for f in file_ids):
        raise ValueError('Attached files must be a list of file ids.')
    ids = list(dict.fromkeys(file_ids))
    if len(ids) > limit: raise ValueError(f'{what} can have up to {limit} files.')
    for file_id in ids:
        row = c.execute('SELECT uploader_id, post_id, comment_id FROM community_files WHERE id=?', (file_id,)).fetchone()
        reusable = row is not None and row['comment_id'] is None and (row['post_id'] is None or (post_id is not None and row['post_id'] == post_id))
        if not reusable or row['uploader_id'] != person['id']:
            raise ValueError('One of the files is not available any more. Upload it again.')
    return ids


def attach(c, person, file_ids, *, post_id=None, comment_id=None):
    """Give uploaded files to a post (replacing its previous files) or to a new comment."""
    ids = check_files(c, person, file_ids, for_post=post_id is not None, post_id=post_id)
    if post_id is not None:
        c.execute('UPDATE community_files SET post_id=NULL WHERE post_id=?', (post_id,))
        c.executemany('UPDATE community_files SET post_id=? WHERE id=?', [(post_id, f) for f in ids])
    else:
        c.executemany('UPDATE community_files SET comment_id=? WHERE id=?', [(comment_id, f) for f in ids])


def files_for(c, *, post_id=None, comment_ids=()):
    if post_id is not None:
        return [file_payload(r) for r in c.execute('SELECT * FROM community_files WHERE post_id=? ORDER BY created, rowid', (post_id,))]
    found = {}
    if comment_ids:
        marks = ','.join('?' * len(comment_ids))
        for row in c.execute(f'SELECT * FROM community_files WHERE comment_id IN ({marks}) ORDER BY created, rowid', list(comment_ids)):
            found.setdefault(row['comment_id'], []).append(file_payload(row))
    return found


def visible_file(c, file_id, person, can_moderate):
    """The file row when this person may open it; refused like a missing post otherwise."""
    from community_store import CommunityRefused
    gone = CommunityRefused('COMMUNITY_NOT_FOUND', 404, 'This file is not available.')
    row = c.execute('SELECT * FROM community_files WHERE id=?', (file_id,)).fetchone()
    if row is None: raise gone
    if row['post_id'] is None and row['comment_id'] is None:
        if row['uploader_id'] != person['id']: raise gone
        return row
    post_id = row['post_id']
    if row['comment_id'] is not None:
        comment = c.execute('SELECT * FROM community_comments WHERE id=?', (row['comment_id'],)).fetchone()
        if comment is None or comment['deleted']: raise gone
        if comment['hidden'] and not (can_moderate or comment['author_id'] == person['id']): raise gone
        post_id = comment['post_id']
    post = c.execute('SELECT author_id, hidden FROM community_posts WHERE id=?', (post_id,)).fetchone()
    if post is None or (post['hidden'] and not (can_moderate or post['author_id'] == person['id'])): raise gone
    return row


def disposition(kind, name):
    ascii_name = re.sub(r'[^\x20-\x7e]|["\\]', '_', name) or 'file'
    return f"{kind}; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name, safe='')}"


def read_bytes(db, row):
    from community_store import CommunityRefused
    path = files_dir(db) / row['sha256']
    try: return path.read_bytes()
    except OSError: raise CommunityRefused('COMMUNITY_NOT_FOUND', 404, 'This file is no longer stored.') from None


def serve(c, db, file_id, person, can_moderate, download):
    row = visible_file(c, file_id, person, can_moderate)
    body = read_bytes(db, row)
    headers = [('X-Content-Type-Options', 'nosniff'), ('Cross-Origin-Resource-Policy', 'same-origin'), ('Cache-Control', 'private, max-age=300')]
    if row['viewer'] in INLINE and not download:
        policy = ("sandbox; default-src 'none'; style-src 'unsafe-inline'" if row['viewer'] == 'svg' else
                  "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'")
        headers += [('Content-Type', row['media_type']), ('Content-Disposition', disposition('inline', row['name'])),
                    ('Content-Security-Policy', policy)]
    else:
        headers += [('Content-Type', 'application/octet-stream'), ('Content-Disposition', disposition('attachment', row['name'])),
                    ('Content-Security-Policy', "default-src 'none'; sandbox")]
    return Raw(200, headers, body)


def cleanup(c, db, moment):
    """Forget uploads never attached within a day, then delete stored bytes nothing refers to any more."""
    cutoff = now_text(moment - timedelta(hours=ORPHAN_HOURS))
    removed = c.execute('DELETE FROM community_files WHERE post_id IS NULL AND comment_id IS NULL AND created<?', (cutoff,)).rowcount
    folder = files_dir(db)
    if folder.is_dir():
        used = {r[0] for r in c.execute('SELECT DISTINCT sha256 FROM community_files')}
        # Bytes of an upload still in progress are written before its row: leave anything recent alone.
        settled = time.time() - 3600
        for path in folder.iterdir():
            try:
                if path.name.split('.')[0] not in used and path.stat().st_mtime < settled: path.unlink()
            except OSError:
                continue
    return removed


def start_cleanup(db, connection, every_minutes=60, log=print):
    def run():
        while True:
            try:
                with connection() as c: cleanup(c, db, datetime.now(timezone.utc))
            except Exception as error:  # a failed cleanup is retried next time
                log(f'Community file cleanup failed: {type(error).__name__}: {error}')
            time.sleep(every_minutes * 60)
    thread = threading.Thread(target=run, name='community-file-cleanup', daemon=True)
    thread.start()
    return thread
