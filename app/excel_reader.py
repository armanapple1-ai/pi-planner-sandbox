"""Read the first XLSX worksheet using only Python's standard library."""
import io
import posixpath
import re
import zipfile
import xml.etree.ElementTree as ET

def read_xlsx(raw):
    def local(tag):
        return tag.rsplit('}', 1)[-1]
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if sum(x.file_size for x in archive.infolist()) > 80 * 1024 * 1024:
                raise ValueError('Expanded Excel workbook exceeds 80 MB.')
            def xml(path):
                content = archive.read(path)
                if b'<!DOCTYPE' in content.upper() or b'<!ENTITY' in content.upper():
                    raise ValueError('Unsupported XML declarations in workbook.')
                return ET.fromstring(content)
            workbook = xml('xl/workbook.xml')
            sheet = next((x for x in workbook.iter() if local(x.tag) == 'sheet'), None)
            if sheet is None:
                raise ValueError('Workbook contains no worksheets.')
            relation_id = next((v for k, v in sheet.attrib.items() if local(k) == 'id'), None)
            relationships = xml('xl/_rels/workbook.xml.rels')
            relation = next((x for x in relationships if x.get('Id') == relation_id), None)
            if relation is None or relation.get('TargetMode') == 'External':
                raise ValueError('First worksheet could not be found.')
            target = relation.get('Target', '')
            path = posixpath.normpath(target.lstrip('/') if target.startswith('/') else posixpath.join('xl', target))
            if not path.startswith('xl/'):
                raise ValueError('Invalid worksheet path.')
            strings = []
            if 'xl/sharedStrings.xml' in archive.namelist():
                strings = [''.join(t.text or '' for t in item.iter() if local(t.tag) == 't')
                           for item in xml('xl/sharedStrings.xml') if local(item.tag) == 'si']
            rows = []
            for row in xml(path).iter():
                if local(row.tag) != 'row':
                    continue
                values = []
                for cell in row:
                    if local(cell.tag) != 'c':
                        continue
                    address = cell.get('r', '')
                    match = re.fullmatch(r'([A-Z]+)[1-9]\d*', address)
                    if not match:
                        raise ValueError('Invalid Excel cell address.')
                    column = 0
                    for char in match[1]:
                        column = column * 26 + ord(char) - 64
                    if column > 16384:
                        raise ValueError('Invalid Excel column.')
                    values.extend([''] * max(0, column - len(values)))
                    kind = cell.get('t', '')
                    value = next((x.text or '' for x in cell if local(x.tag) == 'v'), '')
                    if kind == 's':
                        index = int(value)
                        if index < 0 or index >= len(strings):
                            raise ValueError('Invalid shared string reference.')
                        value = strings[index]
                    elif kind == 'inlineStr':
                        value = ''.join(x.text or '' for x in cell.iter() if local(x.tag) == 't')
                    elif kind == 'e':
                        raise ValueError(f'Excel contains a cell error at {address}.')
                    if any(local(x.tag) == 'f' for x in cell) and value == '':
                        raise ValueError(f'Formula at {address} has no saved result. Save the export as values.')
                    values[column - 1] = value
                rows.append(values)
                if len(rows) > 10001:
                    raise ValueError('Import supports up to 10,000 stories.')
            if not rows:
                raise ValueError('The worksheet is empty.')
            headers = [str(value).strip() for value in rows[0]]
            return headers, [dict(zip(headers, row)) for row in rows[1:] if any(str(x).strip() for x in row)]
    except (zipfile.BadZipFile, ET.ParseError, KeyError, IndexError, TypeError) as error:
        raise ValueError('Invalid .xlsx workbook. Export or save it again as .xlsx.') from error


def read_xlsx_sheets(raw, max_rows=200, max_cols=50, max_sheets=20):
    """The first rows of every worksheet as text, for previews. Unlike read_xlsx (imports) it never refuses
    a cell: errors and formulas show their saved text. The same safety checks apply: an 80 MB expansion
    cap, no DOCTYPE or entity declarations, and worksheet paths inside the workbook."""
    def local(tag):
        return tag.rsplit('}', 1)[-1]
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if sum(x.file_size for x in archive.infolist()) > 80 * 1024 * 1024:
                raise ValueError('Expanded Excel workbook exceeds 80 MB.')
            names = set(archive.namelist())
            def xml(path):
                content = archive.read(path)
                if b'<!DOCTYPE' in content.upper() or b'<!ENTITY' in content.upper():
                    raise ValueError('Unsupported XML declarations in workbook.')
                return ET.fromstring(content)
            workbook = xml('xl/workbook.xml')
            relations = {x.get('Id'): x for x in xml('xl/_rels/workbook.xml.rels')}
            strings = []
            if 'xl/sharedStrings.xml' in names:
                strings = [''.join(t.text or '' for t in item.iter() if local(t.tag) == 't')
                           for item in xml('xl/sharedStrings.xml') if local(item.tag) == 'si']
            sheets = []
            for sheet in [x for x in workbook.iter() if local(x.tag) == 'sheet'][:max_sheets]:
                relation = relations.get(next((v for k, v in sheet.attrib.items() if local(k) == 'id'), None))
                if relation is None or relation.get('TargetMode') == 'External':
                    continue
                target = relation.get('Target', '')
                path = posixpath.normpath(target.lstrip('/') if target.startswith('/') else posixpath.join('xl', target))
                if not path.startswith('xl/') or path not in names:
                    continue
                rows, truncated = [], False
                for row in xml(path).iter():
                    if local(row.tag) != 'row':
                        continue
                    if len(rows) >= max_rows:
                        truncated = True
                        break
                    values = []
                    for cell in row:
                        if local(cell.tag) != 'c':
                            continue
                        match = re.fullmatch(r'([A-Z]{1,3})[1-9]\d*', cell.get('r', ''))
                        column = len(values) + 1
                        if match:
                            column = 0
                            for char in match[1]:
                                column = column * 26 + ord(char) - 64
                        if column > max_cols:
                            truncated = True
                            continue
                        values.extend([''] * max(0, column - len(values)))
                        kind = cell.get('t', '')
                        value = next((x.text or '' for x in cell if local(x.tag) == 'v'), '')
                        if kind == 's':
                            value = strings[int(value)] if value.isdigit() and int(value) < len(strings) else ''
                        elif kind == 'inlineStr':
                            value = ''.join(x.text or '' for x in cell.iter() if local(x.tag) == 't')
                        elif kind == 'b':
                            value = 'TRUE' if value == '1' else 'FALSE'
                        values[column - 1] = value
                    rows.append(values)
                sheets.append({'name': sheet.get('name') or f'Sheet {len(sheets) + 1}', 'rows': rows, 'truncated': truncated})
            return sheets
    except (zipfile.BadZipFile, ET.ParseError, KeyError, IndexError, TypeError) as error:
        raise ValueError('Invalid .xlsx workbook.') from error
