"""Combiner downloads: the formatted RTL Excel file of one part, and Outlook drafts (.eml in a ZIP).

Drafts carry X-Unsent: 1 and no From, so Outlook opens each as an editable message from the author's own
mailbox. Nothing is sent by the server.
"""
from email.message import EmailMessage
from email import policy
from html import escape
import io
import re
from zipfile import ZipFile, ZIP_DEFLATED

from excel_export import column as letter, text as xml_text
from combiner_store import EMAIL, fold, visible_columns

XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
HEADER, BORDER = 'FF2F5496', '<border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/></border>'
UNSAFE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def safe_name(value, limit=120):
    return ' '.join(UNSAFE.sub('', str(value or '')).split())[:limit].strip(' .') or 'file'


def file_name(collection, part, round_, extension):
    return safe_name(' '.join(x for x in (collection['title'], part, round_) if x)) + extension


def table(collection, part):
    """Header and rows of one part as written to Excel: Team first, then the visible columns."""
    columns = visible_columns(collection['settings'])
    header = ['Team'] + [c['name'] for c in columns]
    rows = []
    for row in part['rows']:
        values = [row['team']]
        for column in columns:
            value = row['cells'].get(column['id'], '')
            if column['type'] == 'number' and value:
                try: value = float(value) if '.' in value or 'e' in value.lower() else int(value)
                except ValueError: pass
            values.append(value)
        rows.append(values)
    return header, rows, columns


def xlsx(collection, part):
    header, rows, columns = table(collection, part)
    settings = collection['settings']
    status = settings['statusColumn']
    status_index = next((i for i, c in enumerate(columns, 2) if c['id'] == status), None)
    colors = list(settings['colors'].items())
    fills = ''.join(f'<fill><patternFill patternType="solid"><fgColor rgb="FF{color[1:]}"/><bgColor indexed="64"/></patternFill></fill>' for _, color in colors)
    align = '<alignment horizontal="right" vertical="center" readingOrder="2" wrapText="1"/>'
    xfs = (f'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
           f'<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" readingOrder="2"/></xf>'
           f'<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1">{align}</xf>'
           + ''.join(f'<xf numFmtId="0" fontId="0" fillId="{3 + n}" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1">{align}</xf>' for n in range(len(colors))))
    style_of = {fold(value): str(3 + n) for n, (value, _) in enumerate(colors)}

    def cell(ref, value, style):
        if value in (None, ''): return f'<c r="{ref}" s="{style}"/>'
        if isinstance(value, (int, float)) and not isinstance(value, bool): return f'<c r="{ref}" s="{style}"><v>{value}</v></c>'
        return f'<c r="{ref}" s="{style}" t="inlineStr"><is><t xml:space="preserve">{xml_text(value)}</t></is></c>'

    body = ['<row r="1">' + ''.join(cell(f'{letter(j)}1', v, '1') for j, v in enumerate(header, 1)) + '</row>']
    for n, values in enumerate(rows, 2):
        cells = []
        for j, value in enumerate(values, 1):
            style = style_of.get(fold(value), '2') if j == status_index else '2'
            cells.append(cell(f'{letter(j)}{n}', value, style))
        body.append(f'<row r="{n}">' + ''.join(cells) + '</row>')
    widths = [min(max([len(str(header[j]))] + [len(str(r[j])) for r in rows]) + 2, 50) for j in range(len(header))]
    cols = ''.join(f'<col min="{j}" max="{j}" width="{w}" customWidth="1"/>' for j, w in enumerate(widths, 1))
    last = f'{letter(len(header))}{len(rows) + 1}'
    sheet = ('<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
             '<sheetViews><sheetView rightToLeft="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
             f'<cols>{cols}</cols><sheetData>{"".join(body)}</sheetData><autoFilter ref="A1:{last}"/></worksheet>')
    styles = ('<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
              '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts>'
              f'<fills count="{3 + len(colors)}"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
              f'<fill><patternFill patternType="solid"><fgColor rgb="{HEADER}"/><bgColor indexed="64"/></patternFill></fill>{fills}</fills>'
              f'<borders count="2"><border/>{BORDER}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
              f'<cellXfs count="{3 + len(colors)}">{xfs}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>')
    out = io.BytesIO()
    with ZipFile(out, 'w', ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
        z.writestr('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        z.writestr('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Combined_Data" sheetId="1" r:id="rId1"/></sheets></workbook>')
        z.writestr('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
        z.writestr('xl/styles.xml', styles)
        z.writestr('xl/worksheets/sheet1.xml', sheet)
    return out.getvalue()


# ---------------------------------------------------------------- emails

def clean_name(name):
    """The old script's rule: drop a trailing ABC code and any (XYZ) code."""
    name = re.sub(r'\s+[A-Z]{2,}$', '', str(name).strip())
    name = re.sub(r'\s*\([A-Z]+\)\s*', '', name)
    return name.strip()


PLACEHOLDER = re.compile(r'\{([^{}\n]{1,80})\}')


def render(template, values, counts, columns_by_name, cells, html):
    def one(match):
        key = match.group(1).strip()
        if key.casefold().startswith('count:'):
            wanted = fold(key[6:])
            value = str(sum(n for k, n in counts.items() if fold(k) == wanted))
        elif key in values: value = str(values[key])
        elif fold(key) in columns_by_name and cells is not None: value = cells.get(columns_by_name[fold(key)], '')
        else: return match.group(0)
        return escape(value) if html else value
    return PLACEHOLDER.sub(one, template)


def html_body(text):
    paragraphs = ''.join(f'<p>{line}</p>' for line in text.split('\n'))
    return ('<html dir="rtl"><head><meta charset="UTF-8"><style>'
            "body { font-family: 'B Nazanin', 'Tahoma', sans-serif; font-size: 14pt; direction: rtl; }"
            "p, div, span, li { font-family: 'B Nazanin', 'Tahoma', sans-serif; font-weight: normal; line-height: 2.0; margin: 0; }"
            f'</style></head><body>{paragraphs}</body></html>')


def draft(to, subject, html, attachment=None):
    message = EmailMessage(policy=policy.SMTP)
    message['To'] = to
    message['Subject'] = ' '.join(subject.split()) or '(no subject)'
    message['X-Unsent'] = '1'
    message.set_content(html, subtype='html', charset='utf-8')
    if attachment:
        name, data = attachment
        message.add_attachment(data, maintype='application', subtype='vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename=name)
    return message.as_bytes()


def person_name(settings, cells):
    names = [cells.get(c, '') for c in settings['nameColumns']]
    return clean_name(' '.join(n for n in names if n))


def drafts(collection, part, round_):
    """(zip bytes, report dict): the manager draft with the part's Excel attached, then one draft per person."""
    settings = collection['settings']
    templates = settings['templates']
    columns_by_name = {fold(c['name']): c['id'] for c in visible_columns(settings)}
    values = {'part': part['name'], 'round': round_, 'title': collection['title'], 'total': part['total']}
    report = {'manager': 0, 'people': 0, 'skipped': [], 'noTemplate': 0}
    workbook_name = file_name(collection, part['name'], round_, '.xlsx')
    out = io.BytesIO()
    with ZipFile(out, 'w', ZIP_DEFLATED) as z:
        if settings['managerTo'] and templates['managerBody']:
            subject = render(templates['managerSubject'] or '{title} - {part}', values, part['counts'], columns_by_name, None, False)
            body = html_body(render(escape(templates['managerBody']), values, part['counts'], columns_by_name, None, True))
            z.writestr(safe_name(f'00 Manager - {part["name"]}') + '.eml', draft(settings['managerTo'], subject, body, (workbook_name, xlsx(collection, part))))
            report['manager'] = 1
        status, email = settings['statusColumn'], settings['emailColumn']
        used = set()
        for row in part['rows']:
            cells = row['cells']
            template = templates['person'].get(next((k for k in templates['person'] if fold(k) == fold(cells.get(status))), None)) if status else None
            if not template:
                report['noTemplate'] += 1
                continue
            name = person_name(settings, cells)
            address = cells.get(email, '').strip() if email else ''
            if not EMAIL.fullmatch(address):
                report['skipped'].append({'team': row['team'], 'name': name, 'reason': 'missing or invalid email'})
                continue
            row_values = {**values, 'name': name, 'team': row['team']}
            subject = render(templates['personSubject'] or '{round}', row_values, part['counts'], columns_by_name, cells, False)
            body = html_body(render(escape(template), row_values, part['counts'], columns_by_name, cells, True))
            base = safe_name(f'{cells.get(status, "")} - {name or address}', 80)
            label, n = base, 1
            while label.casefold() in used: n += 1; label = f'{base} ({n})'
            used.add(label.casefold())
            z.writestr(label + '.eml', draft(address, subject, body))
            report['people'] += 1
        lines = [f'{collection["title"]} — {part["name"]} — {round_}'.strip(' —'),
                 f'Manager drafts: {report["manager"]}', f'Person drafts: {report["people"]}',
                 f'Rows without an email template (for example none): {report["noTemplate"]}',
                 f'Skipped (no valid email): {len(report["skipped"])}']
        lines += [f'  - {s["team"]}: {s["name"] or "(no name)"} — {s["reason"]}' for s in report['skipped']]
        z.writestr('report.txt', '\r\n'.join(lines) + '\r\n')
    return out.getvalue(), report
