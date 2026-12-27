"""Server-built previews of Community attachments that a browser cannot show by itself.

Tables (CSV, TSV, Excel, OpenDocument), documents (Word, OpenDocument, RTF), slides (PowerPoint,
OpenDocument), Jupyter notebooks, emails, archives and HAR network captures become small JSON shapes
the page renders as escaped text. Every file is untrusted: XML with DOCTYPE or entities is refused,
archives and expanded sizes are capped, nothing is extracted to disk, macros are never read, and each
preview gets a few seconds. Anything that fails or hits a cap becomes "Preview not available".
"""
import base64
import bz2
import csv
from email import policy
from email.parser import BytesParser
import gzip
from html.parser import HTMLParser
import io
import json
import lzma
import posixpath
import re
import tarfile
import threading
import time
import xml.etree.ElementTree as ET
import zipfile

from excel_reader import read_xlsx_sheets

UNAVAILABLE = {'viewer': 'download', 'notice': 'Preview not available'}
TIME_LIMIT = 5
MAX_ROWS, MAX_COLS, MAX_SHEETS = 200, 50, 20
MAX_BLOCKS, MAX_IMAGES, MAX_IMAGE = 2000, 20, 2 * 1024 * 1024
MAX_SLIDES, MAX_CELLS, MAX_ENTRIES, MAX_HAR, MAX_BODY = 200, 500, 2000, 1000, 64 * 1024
MAX_XML, MAX_DEPTH, MAX_EXPANDED, MAX_MEMBERS = 20 * 1024 * 1024, 200, 80 * 1024 * 1024, 5000
MAX_ENTRY_TEXT = 1024 * 1024
SECRET_HEADERS = {'cookie', 'set-cookie', 'authorization', 'proxy-authorization', 'x-api-key'}
IMAGE_TYPES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg'}


# ------------------------------------------------------------------ safety helpers
def safe_xml(data):
    """Parse XML that came from a file: no DOCTYPE or entities, at most 20 MB and 200 levels deep."""
    if len(data) > MAX_XML: raise ValueError('XML part too large.')
    upper = (data if isinstance(data, bytes) else data.encode()).upper()
    # Refusing any DTD stops entity expansion ("billion laughs") and external entities; the standard
    # library is used because PI Planner has no third-party dependencies.
    if b'<!DOCTYPE' in upper or b'<!ENTITY' in upper: raise ValueError('XML declarations are not allowed.')
    root = ET.fromstring(data)
    stack = [(root, 1)]
    while stack:
        element, depth = stack.pop()
        if depth > MAX_DEPTH: raise ValueError('XML is nested too deeply.')
        stack.extend((child, depth + 1) for child in element)
    return root


def open_zip(raw):
    archive = zipfile.ZipFile(io.BytesIO(raw))
    members = archive.infolist()
    if len(members) > MAX_MEMBERS or sum(m.file_size for m in members) > MAX_EXPANDED:
        archive.close()
        raise ValueError('Archive expands too much.')
    return archive


def member(archive, name, limit=MAX_XML):
    info = archive.getinfo(name)
    if info.file_size > limit: raise ValueError('Part too large.')
    return archive.read(name)


def local(tag):
    return tag.rsplit('}', 1)[-1]


def attr(element, name):
    return next((v for k, v in element.attrib.items() if local(k) == name), None)


def image_src(archive, path, budget):
    """A data: address for an embedded PNG/JPEG picture, within the size and count limits."""
    kind = IMAGE_TYPES.get(posixpath.splitext(path.lower())[1])
    if not kind or budget[0] >= MAX_IMAGES or path not in archive.namelist(): return None
    data = member(archive, path, MAX_IMAGE)
    budget[0] += 1
    return f'data:{kind};base64,' + base64.b64encode(data).decode()


def decode_text(raw):
    for codec in ('utf-8-sig', 'cp1256', 'latin-1'):
        try: return raw.decode(codec)
        except UnicodeDecodeError: continue
    return raw.decode('latin-1')


# ------------------------------------------------------------------ tables
def table(raw, name):
    if raw[:4] == b'PK\x03\x04':
        with open_zip(raw) as archive:
            names = set(archive.namelist())
        if 'xl/workbook.xml' in names:
            return {'viewer': 'table', 'sheets': read_xlsx_sheets(raw, MAX_ROWS, MAX_COLS, MAX_SHEETS)}
        if 'content.xml' in names: return {'viewer': 'table', 'sheets': ods_sheets(raw)}
        raise ValueError('Unknown workbook.')
    text = decode_text(raw[:4 * 1024 * 1024])
    if name.lower().endswith('.tsv'): delimiter = '\t'
    else:
        try: delimiter = csv.Sniffer().sniff(text[:8192], delimiters=',;\t|').delimiter
        except csv.Error: delimiter = ','
    rows, truncated = [], False
    for row in csv.reader(io.StringIO(text), delimiter=delimiter):
        if len(rows) >= MAX_ROWS: truncated = True; break
        if len(row) > MAX_COLS: truncated, row = True, row[:MAX_COLS]
        rows.append(row)
    return {'viewer': 'table', 'sheets': [{'name': name, 'rows': rows, 'truncated': truncated}]}


def ods_sheets(raw):
    with open_zip(raw) as archive:
        root = safe_xml(member(archive, 'content.xml'))
    sheets = []
    for sheet in [e for e in root.iter() if local(e.tag) == 'table'][:MAX_SHEETS]:
        rows, truncated = [], False
        for row in (e for e in sheet.iter() if local(e.tag) == 'table-row'):
            values = []
            for cell in row:
                if local(cell.tag) not in ('table-cell', 'covered-table-cell'): continue
                text = '\n'.join(''.join(p.itertext()) for p in cell if local(p.tag) == 'p')
                repeat = min(int(attr(cell, 'number-columns-repeated') or 1), MAX_COLS)
                values.extend([text] * repeat)
            while values and values[-1] == '': values.pop()
            if len(values) > MAX_COLS: truncated, values = True, values[:MAX_COLS]
            for _ in range(min(int(attr(row, 'number-rows-repeated') or 1), MAX_ROWS)):
                if len(rows) >= MAX_ROWS: truncated = True; break
                if values: rows.append(list(values))
        sheets.append({'name': attr(sheet, 'name') or f'Sheet {len(sheets) + 1}', 'rows': rows, 'truncated': truncated})
    return sheets


# ------------------------------------------------------------------ documents
def runs_of(paragraph, word=True):
    runs = []
    for run in paragraph.iter():
        if local(run.tag) != 'r': continue
        props = next((c for c in run if local(c.tag) == 'rPr'), None)
        def on(name):
            if props is None: return False
            flag = next((c for c in props if local(c.tag) == name), None)
            return flag is not None and attr(flag, 'val') not in ('0', 'false')
        text = ''.join(t.text or '' if local(t.tag) == 't' else '\t' if local(t.tag) == 'tab' else '\n' if local(t.tag) == 'br' else ''
                       for t in run.iter())
        if text: runs.append({'text': text, 'bold': on('b'), 'italic': on('i')})
    return runs


def docx(raw):
    with open_zip(raw) as archive:
        root = safe_xml(member(archive, 'word/document.xml'))
        rels = {}
        if 'word/_rels/document.xml.rels' in archive.namelist():
            rels = {r.get('Id'): posixpath.normpath(posixpath.join('word', r.get('Target', '')))
                    for r in safe_xml(member(archive, 'word/_rels/document.xml.rels'))}
        body = next(e for e in root.iter() if local(e.tag) == 'body')
        blocks, budget = [], [0]
        for element in body:
            if len(blocks) >= MAX_BLOCKS: break
            kind = local(element.tag)
            if kind == 'tbl':
                rows = [['\n'.join(''.join(t.text or '' for t in p.iter() if local(t.tag) == 't') for p in cell.iter() if local(p.tag) == 'p')
                         for cell in tr if local(cell.tag) == 'tc'] for tr in element if local(tr.tag) == 'tr']
                blocks.append({'type': 'table', 'rows': rows[:MAX_ROWS]})
                continue
            if kind != 'p': continue
            for blip in (e for e in element.iter() if local(e.tag) == 'blip'):
                src = image_src(archive, rels.get(attr(blip, 'embed'), ''), budget)
                if src: blocks.append({'type': 'image', 'src': src})
            runs = runs_of(element)
            if not runs: continue
            props = next((c for c in element if local(c.tag) == 'pPr'), None)
            style = next((attr(c, 'val') or '' for c in props if local(c.tag) == 'pStyle'), '') if props is not None else ''
            heading = re.fullmatch(r'(?i)heading\s?([1-6])', style)
            if heading or style.lower() == 'title':
                blocks.append({'type': 'heading', 'level': int(heading.group(1)) if heading else 1, 'text': ''.join(r['text'] for r in runs)})
            elif props is not None and any(local(c.tag) == 'numPr' for c in props):
                text = ''.join(r['text'] for r in runs)
                if blocks and blocks[-1]['type'] == 'list': blocks[-1]['items'].append(text)
                else: blocks.append({'type': 'list', 'ordered': False, 'items': [text]})
            else:
                blocks.append({'type': 'paragraph', 'runs': runs})
    return {'viewer': 'document', 'blocks': blocks, 'simplified': True}


def odt(raw):
    with open_zip(raw) as archive:
        root = safe_xml(member(archive, 'content.xml'))
        body = next(e for e in root.iter() if local(e.tag) == 'text' and e is not root)
        blocks, budget = [], [0]

        def walk(element):
            for child in element:
                if len(blocks) >= MAX_BLOCKS: return
                kind = local(child.tag)
                for image in (e for e in child.iter() if local(e.tag) == 'image'):
                    src = image_src(archive, attr(image, 'href') or '', budget)
                    if src: blocks.append({'type': 'image', 'src': src})
                text = ''.join(child.itertext()).strip()
                if kind == 'h' and text:
                    blocks.append({'type': 'heading', 'level': min(6, int(attr(child, 'outline-level') or 1)), 'text': text})
                elif kind == 'p' and text:
                    blocks.append({'type': 'paragraph', 'runs': [{'text': text, 'bold': False, 'italic': False}]})
                elif kind == 'list':
                    items = [''.join(i.itertext()).strip() for i in child if local(i.tag) == 'list-item']
                    blocks.append({'type': 'list', 'ordered': False, 'items': [i for i in items if i]})
                elif kind == 'table':
                    rows = [[''.join(c.itertext()) for c in r if local(c.tag) == 'table-cell'] for r in child.iter() if local(r.tag) == 'table-row']
                    blocks.append({'type': 'table', 'rows': rows[:MAX_ROWS]})
                elif kind in ('section', 'span'):
                    walk(child)
        walk(body)
    return {'viewer': 'document', 'blocks': blocks, 'simplified': True}


def rtf(raw):
    text = raw.decode('latin-1')
    text = re.sub(r'\{\\\*[^{}]*\}|\{\\fonttbl[^{}]*(\{[^{}]*\})*[^{}]*\}|\{\\colortbl[^{}]*\}', '', text)
    text = re.sub(r"\\'([0-9a-fA-F]{2})", lambda m: bytes([int(m.group(1), 16)]).decode('cp1252', 'replace'), text)
    text = re.sub(r'\\(par|line)\b ?', '\n', text)
    text = re.sub(r'\\[a-zA-Z]+-?\d* ?|[{}]', '', text)
    lines = [line.strip() for line in text.split('\n') if line.strip()]
    return {'viewer': 'document', 'blocks': [{'type': 'paragraph', 'runs': [{'text': line, 'bold': False, 'italic': False}]}
                                             for line in lines[:MAX_BLOCKS]], 'simplified': True}


def document(raw, name):
    if raw[:4] == b'PK\x03\x04':
        with open_zip(raw) as archive:
            names = set(archive.namelist())
        if 'word/document.xml' in names: return docx(raw)
        if 'content.xml' in names: return odt(raw)
        raise ValueError('Unknown document.')
    if raw.lstrip()[:5] == b'{\\rtf': return rtf(raw)
    raise ValueError('Unknown document.')


# ------------------------------------------------------------------ slides
def paragraphs(element):
    return [''.join(t.text or '' for t in p.iter() if local(t.tag) == 't').strip()
            for p in element.iter() if local(p.tag) == 'p' and p is not element]


def pptx(raw):
    with open_zip(raw) as archive:
        names = archive.namelist()
        found = sorted((int(m.group(1)), n) for n in names if (m := re.fullmatch(r'ppt/slides/slide(\d+)\.xml', n)))
        slides, budget = [], [0]
        for number, path in found[:MAX_SLIDES]:
            root = safe_xml(member(archive, path))
            title, text = '', []
            for shape in (e for e in root.iter() if local(e.tag) == 'sp'):
                lines = [line for line in paragraphs(shape) if line]
                placeholder = next((e for e in shape.iter() if local(e.tag) == 'ph'), None)
                if placeholder is not None and attr(placeholder, 'type') in ('title', 'ctrTitle') and not title:
                    title = ' '.join(lines)
                else:
                    text.extend(lines)
            rels_path = f'ppt/slides/_rels/slide{number}.xml.rels'
            notes, images = [], []
            if rels_path in names:
                for rel in safe_xml(member(archive, rels_path)):
                    target = posixpath.normpath(posixpath.join('ppt/slides', rel.get('Target', '')))
                    if 'notesSlide' in (rel.get('Type') or '') and target in names:
                        notes = [line for line in paragraphs(safe_xml(member(archive, target))) if line and not line.isdigit()]
                    elif (src := image_src(archive, target, budget)):
                        images.append(src)
            slides.append({'number': number, 'title': title or (text.pop(0) if text else ''), 'text': text, 'notes': notes, 'images': images})
    return {'viewer': 'slides', 'slides': slides}


def odp(raw):
    with open_zip(raw) as archive:
        root = safe_xml(member(archive, 'content.xml'))
        slides, budget = [], [0]
        for number, page in enumerate((e for e in root.iter() if local(e.tag) == 'page'), 1):
            if number > MAX_SLIDES: break
            notes_el = next((e for e in page if local(e.tag) == 'notes'), None)
            text = [''.join(p.itertext()).strip() for frame in page if local(frame.tag) != 'notes'
                    for p in frame.iter() if local(p.tag) == 'p']
            notes = [''.join(p.itertext()).strip() for p in notes_el.iter() if local(p.tag) == 'p'] if notes_el is not None else []
            images = [src for image in page.iter() if local(image.tag) == 'image' and (src := image_src(archive, attr(image, 'href') or '', budget))]
            slides.append({'number': number, 'title': attr(page, 'name') or '', 'text': [t for t in text if t],
                           'notes': [n for n in notes if n], 'images': images})
    return {'viewer': 'slides', 'slides': slides}


def slides(raw, name):
    with open_zip(raw) as archive:
        names = set(archive.namelist())
    if any(n.startswith('ppt/slides/') for n in names): return pptx(raw)
    if 'content.xml' in names: return odp(raw)
    raise ValueError('Unknown presentation.')


# ------------------------------------------------------------------ notebooks, email, archives, HAR
ANSI = re.compile(r'\x1b\[[0-9;]*[A-Za-z]')


def joined(value):
    return ''.join(value) if isinstance(value, list) else str(value or '')


def notebook(raw, name):
    data = json.loads(raw.decode('utf-8-sig'))
    cells = []
    for cell in data.get('cells', [])[:MAX_CELLS]:
        kind = cell.get('cell_type')
        kind = kind if kind in ('markdown', 'code') else 'raw'
        outputs = []
        for output in cell.get('outputs', []) if kind == 'code' else []:
            kind_out = output.get('output_type')
            if kind_out == 'stream': outputs.append({'type': 'text', 'text': joined(output.get('text'))})
            elif kind_out == 'error':
                outputs.append({'type': 'text', 'text': ANSI.sub('', '\n'.join(output.get('traceback') or [f"{output.get('ename')}: {output.get('evalue')}"]))})
            elif kind_out in ('display_data', 'execute_result'):
                bundle = output.get('data') or {}
                picture = next((m for m in ('image/png', 'image/jpeg') if m in bundle), None)
                if picture and len(joined(bundle[picture])) <= MAX_IMAGE * 4 // 3 + 4:
                    outputs.append({'type': 'image', 'src': f'data:{picture};base64,' + re.sub(r'\s', '', joined(bundle[picture]))})
                elif 'text/html' in bundle or 'application/javascript' in bundle:
                    mime = 'text/html' if 'text/html' in bundle else 'application/javascript'
                    outputs.append({'type': 'source', 'mime': mime, 'text': joined(bundle[mime])[:MAX_BODY]})
                elif 'text/plain' in bundle:
                    outputs.append({'type': 'text', 'text': joined(bundle['text/plain'])})
        cells.append({'type': kind, 'source': joined(cell.get('source')), 'outputs': outputs})
    return {'viewer': 'notebook', 'cells': cells}


class TextOnly(HTMLParser):
    BLOCKS = {'p', 'div', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'ul', 'ol'}

    def __init__(self):
        super().__init__()
        self.parts, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'): self.skip += 1
        elif tag in self.BLOCKS: self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in ('script', 'style') and self.skip: self.skip -= 1
        elif tag in self.BLOCKS: self.parts.append('\n')

    def handle_data(self, data):
        if not self.skip: self.parts.append(data)

    def text(self):
        return re.sub(r'\n\s*\n+', '\n', ''.join(self.parts)).strip()


def email_preview(raw, name):
    message = BytesParser(policy=policy.default).parsebytes(raw)
    body_part = message.get_body(preferencelist=('plain', 'html'))
    body = ''
    if body_part is not None:
        content = body_part.get_content()
        if body_part.get_content_subtype() == 'html':
            parser = TextOnly(); parser.feed(content); body = parser.text()
        else:
            body = content
    attachments = [{'name': part.get_filename() or 'attachment', 'size': len(part.get_payload(decode=True) or b'')}
                   for part in message.iter_attachments()]
    return {'viewer': 'email', 'from': str(message['From'] or ''), 'to': str(message['To'] or ''), 'cc': str(message['Cc'] or ''),
            'date': str(message['Date'] or ''), 'subject': str(message['Subject'] or ''), 'body': body[:MAX_BODY * 4],
            'attachments': attachments[:100]}


class Capped:
    """A read-only stream that refuses to give more than `limit` bytes (archives that expand too much)."""
    def __init__(self, stream, limit):
        self.stream, self.left = stream, limit

    def read(self, size=-1):
        data = self.stream.read(self.left + 1 if size is None or size < 0 else min(size, self.left + 1))
        self.left -= len(data)
        if self.left < 0: raise ValueError('Archive expands too much.')
        return data


def open_tar(raw):
    """A tar archive read as a stream, decompressing at most MAX_EXPANDED bytes."""
    source = io.BytesIO(raw)
    if raw[:2] == b'\x1f\x8b': source = gzip.GzipFile(fileobj=source)
    elif raw[:3] == b'BZh': source = bz2.BZ2File(source)
    elif raw[:6] == b'\xfd7zXZ\x00': source = lzma.LZMAFile(source)
    return tarfile.open(fileobj=Capped(source, MAX_EXPANDED), mode='r|')


def is_tar(raw, name):
    lower = name.lower()
    return raw[257:262] == b'ustar' or lower.endswith(('.tar', '.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tar.xz'))


def archive(raw, name):
    entries, truncated = [], False
    if raw[:4] == b'PK\x03\x04' or raw[:4] == b'PK\x05\x06':
        with zipfile.ZipFile(io.BytesIO(raw)) as found:
            members = found.infolist()
            truncated = len(members) > MAX_ENTRIES
            for info in members[:MAX_ENTRIES]:
                entries.append({'path': info.filename, 'size': info.file_size, 'dir': info.is_dir(),
                                'modified': '%04d-%02d-%02d %02d:%02d' % info.date_time[:5]})
    elif is_tar(raw, name):
        with open_tar(raw) as tar:
            for info in tar:
                if len(entries) >= MAX_ENTRIES: truncated = True; break
                entries.append({'path': info.name, 'size': info.size, 'dir': info.isdir(),
                                'modified': time.strftime('%Y-%m-%d %H:%M', time.gmtime(info.mtime)) if info.mtime else ''})
    elif raw[:2] == b'\x1f\x8b':
        inner = re.sub(r'\.gz$', '', name.rsplit('/', 1)[-1], flags=re.IGNORECASE)
        entries.append({'path': inner, 'size': int.from_bytes(raw[-4:], 'little'), 'modified': '', 'dir': False})
    else:
        raise ValueError('Unknown archive.')
    return {'viewer': 'archive', 'entries': entries, 'truncated': truncated}


def entry(raw, name, path):
    """One small text file inside a zip or tar archive, read in memory. KeyError when not found or too big."""
    if raw[:4] == b'PK\x03\x04':
        with zipfile.ZipFile(io.BytesIO(raw)) as found:
            info = found.getinfo(path)
            if info.is_dir() or info.file_size > MAX_ENTRY_TEXT: raise KeyError(path)
            data = found.read(info)
    elif is_tar(raw, name):
        with open_tar(raw) as tar:
            for info in tar:
                if info.name != path: continue
                if not info.isfile() or info.size > MAX_ENTRY_TEXT: raise KeyError(path)
                data = tar.extractfile(info).read(MAX_ENTRY_TEXT)
                break
            else:
                raise KeyError(path)
    else:
        raise KeyError(path)
    return {'name': posixpath.basename(path), 'text': decode_text(data)}


def headers_of(items):
    pairs = []
    for header in items or []:
        name = str(header.get('name', ''))
        pairs.append([name, '••••' if name.lower() in SECRET_HEADERS else str(header.get('value', ''))])
    return pairs


def har(raw, name):
    data = json.loads(raw.decode('utf-8-sig'))
    entries = []
    for item in data['log']['entries'][:MAX_HAR]:
        request, response = item.get('request') or {}, item.get('response') or {}
        content = response.get('content') or {}
        body = content.get('text') or ''
        if content.get('encoding') == 'base64': body = '[binary content]'
        entries.append({'method': str(request.get('method', '')), 'url': str(request.get('url', '')),
                        'status': response.get('status'), 'timeMs': round(item.get('time') or 0),
                        'size': content.get('size') if isinstance(content.get('size'), int) else response.get('bodySize'),
                        'request': {'headers': headers_of(request.get('headers')), 'body': str((request.get('postData') or {}).get('text') or '')[:MAX_BODY]},
                        'response': {'headers': headers_of(response.get('headers')), 'body': str(body)[:MAX_BODY]}})
    return {'viewer': 'har', 'entries': entries}


BUILDERS = {'table': table, 'document': document, 'slides': slides, 'notebook': notebook, 'email': email_preview,
            'archive': archive, 'har': har}


def preview(viewer, raw, name):
    """The preview shape for one file, built in a worker with a time limit; never raises."""
    builder = BUILDERS.get(viewer)
    if builder is None: return dict(UNAVAILABLE)
    result = {}

    def work():
        try: result['value'] = builder(raw, name)
        except Exception:  # every failure, including malformed files, becomes "not available"
            result['value'] = None
    worker = threading.Thread(target=work, daemon=True, name='community-preview')
    worker.start()
    worker.join(TIME_LIMIT)
    return result.get('value') or dict(UNAVAILABLE)
