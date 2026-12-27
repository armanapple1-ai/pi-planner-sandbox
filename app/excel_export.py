"""Offline XLSX export using only the Python standard library."""
import io, math, re
from zipfile import ZipFile, ZIP_DEFLATED
from xml.sax.saxutils import escape

def text(value):
    return escape(re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', str(value)))
def column(n):
    out=''
    while n:
        n,r=divmod(n-1,26);out=chr(65+r)+out
    return out

class GroupRow(str):
    """A table group heading: one merged, shaded row across the sheet."""

class LevelRow(list):
    """A row inside Excel's outline: level 0 is the item itself, 1 its direct dependencies, 2 theirs, and so on."""
    def __init__(self,cells,level=0):
        super().__init__(cells);self.level=level

MAX_OUTLINE=7  # Excel's outline has at most 7 levels; deeper rows stay in level 7's group, their Level cell keeps the real depth.
def outline_level(row):
    return min(getattr(row,'level',0) or 0,MAX_OUTLINE)

def workbook(sheets):
    out=io.BytesIO()
    with ZipFile(out,'w',ZIP_DEFLATED) as z:
        overrides=''
        for i,(name,rows) in enumerate(sheets,1):
            overrides+=f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            body=[];merges=[];width=len(rows[0])
            for n,row in enumerate(rows,1):
                if isinstance(row,GroupRow):
                    body.append(f'<row r="{n}"><c r="A{n}" s="2" t="inlineStr"><is><t xml:space="preserve">{text(row)}</t></is></c>'+''.join(f'<c r="{column(j)}{n}" s="2"/>' for j in range(2,width+1))+'</row>')
                    if width>1: merges.append(f'<mergeCell ref="A{n}:{column(width)}{n}"/>')
                    continue
                cells=[]
                for j,value in enumerate(row,1):
                    ref=f'{column(j)}{n}';style='1' if n==1 else '0'
                    if value is None: cells.append(f'<c r="{ref}" s="{style}"/>')
                    elif isinstance(value,(int,float)) and not isinstance(value,bool) and math.isfinite(value):cells.append(f'<c r="{ref}" s="{style}"><v>{value}</v></c>')
                    else:cells.append(f'<c r="{ref}" s="{style}" t="inlineStr"><is><t xml:space="preserve">{text(value)}</t></is></c>')
                level=outline_level(row)
                body.append(f'<row r="{n}"'+(f' outlineLevel="{level}"' if level else '')+'>'+''.join(cells)+'</row>')
            deepest=max(map(outline_level,rows),default=0)
            # Parent rows sit above their dependencies, so Excel's outline buttons sit on the parent row.
            outline_pr='<sheetPr><outlinePr summaryBelow="0"/></sheetPr>' if deepest else ''
            outline_format=f'<sheetFormatPr defaultRowHeight="15" outlineLevelRow="{deepest}"/>' if deepest else ''
            cols=''.join(f'<col min="{j}" max="{j}" width="{45 if label in ["Summary","Description","Change Summary","Root Cause Description"] else 26 if label=="Assignee" else 20}" customWidth="1"/>' for j,label in enumerate(rows[0],1))
            z.writestr(f'xl/worksheets/sheet{i}.xml',f'<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">{outline_pr}<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>{outline_format}<cols>{cols}</cols><sheetData>{"".join(body)}</sheetData><autoFilter ref="A1:{column(len(rows[0]))}{len(rows)}"/>{f'<mergeCells count="{len(merges)}">'+''.join(merges)+'</mergeCells>' if merges else ''}</worksheet>')
        z.writestr('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'+overrides+'</Types>')
        z.writestr('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        z.writestr('xl/workbook.xml','<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'+''.join(f'<sheet name="{text(name)}" sheetId="{i}" r:id="rId{i}"/>' for i,(name,_) in enumerate(sheets,1))+'</sheets></workbook>')
        z.writestr('xl/_rels/workbook.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+''.join(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in range(1,len(sheets)+1))+'<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
        z.writestr('xl/styles.xml','<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FF183B65"/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF183B65"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE4ECF5"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>')
    return out.getvalue()

def is_cancelled(story):
    return str(story.get('Status') or '').strip().casefold() in ('cancelled', 'canceled')

VIEW_KINDS=('story','context','dependency','row','group')
def view_cell(value):
    if isinstance(value,(int,float)) and not isinstance(value,bool) and math.isfinite(value): return value
    return '' if value is None else str(value)[:32767]

def clean_view(view):
    """The table as the page shows it (table-export.js visibleTableView), checked before it reaches a workbook."""
    if not isinstance(view,dict): raise ValueError('Invalid table view.')
    columns=view.get('columns');rows=view.get('rows')
    if not isinstance(columns,list) or not 1<=len(columns)<=60: raise ValueError('The table view needs 1 to 60 columns.')
    if not isinstance(rows,list) or len(rows)>20000: raise ValueError('The table view can have at most 20000 rows.')
    labels=[]
    for c in columns:
        label=c.get('label') if isinstance(c,dict) else c
        if not isinstance(label,str): raise ValueError('Invalid table view column.')
        labels.append(label[:32767])
    clean=[]
    for row in rows:
        if not isinstance(row,dict) or not isinstance(row.get('cells'),list): raise ValueError('Invalid table view row.')
        kind=row.get('kind') if row.get('kind') in VIEW_KINDS else 'row'
        key=row.get('key') if isinstance(row.get('key'),str) else ''
        cells=[view_cell(v) for v in row['cells'][:len(labels)]]
        if kind=='group': cells=[str(cells[0]) if cells else '']
        else: cells+=['']*(len(labels)-len(cells))
        level=row.get('level')
        level=level if isinstance(level,int) and not isinstance(level,bool) and 0<=level<=20000 and kind!='group' else 0
        clean.append({'kind':kind,'key':key[:200],'cells':cells,'level':level})
    return {'columns':labels,'rows':clean,'bugs':view.get('bugs') is True}

def view_rows(view):
    return [view['columns']]+[GroupRow(r['cells'][0]) if r['kind']=='group' else LevelRow(r['cells'],r['level']) if r['level'] else r['cells'] for r in view['rows']]

def export_stories(stories,descriptions,basket,resource_state=None,team=None,view=None,teams=None):
    if view and view['bugs']: return workbook([('Bugs',view_rows(view))])
    if view:
        shown={r['key'] for r in view['rows'] if r['kind']=='story'}
        stories=[s for s in stories if s['Issue Key'] in shown]
    fields=['Issue Key','Summary','Description','Assignee','Assignee ID','Team','Basket','Change','Change Summary','Labels','Business Service','Dev Time','Dev Stage','Analysis Stage','Test Stage','Status','Predecessor','Successor','Jira URL']
    rows=[fields];groups={}
    stages=[f'{basket}-{i:02}' for i in range(1,9)] if basket else []
    import org_config
    jira_base=org_config.jira_base_url()
    for story in stories:
        s=dict(story);s['Description']=descriptions.get(s['Issue Key'],'');s['Labels']=', '.join(s.get('Labels') or []) if isinstance(s.get('Labels'),list) else s.get('Labels','');s['Jira URL']=f'{jira_base}/browse/'+s['Issue Key']
        rows.append([s.get(f) for f in fields])
        if is_cancelled(s):continue
        ident=s.get('Assignee ID') or s.get('Assignee') or '';group=groups.setdefault(ident,{'name':s.get('Assignee') or 'Unassigned','hours':{},'missing':0,'count':0});group['count']+=1
        stage=s.get('Dev Stage') or 'Unplanned'
        if stage not in stages and stage!='Unplanned':stage='Other stage'
        if s.get('Dev Time') is None or s.get('Dev Time')=='':group['missing']+=1
        else:group['hours'][stage]=group['hours'].get(stage,0)+float(s['Dev Time'])
    labels=stages+['Unplanned','Other stage']
    workload=[['Assignee','Assignee ID']+labels+['Total known hours','Stories','Missing estimates']]
    for ident,g in sorted(groups.items(),key=lambda pair:pair[1]['name'].casefold()):
        hours=[g['hours'].get(stage,0) for stage in labels];workload.append([g['name'],ident]+hours+[sum(hours),g['count'],g['missing']])
    sheets=[('Stories',view_rows(view) if view else rows),('Assignee hours',workload)]
    if resource_state:
        from resource_capacity import effective, basket_work_days, team_stage_days
        from team_scope import canonical_team
        selected=teams or (team,)
        multi=len(selected)>1
        config=resource_state['config']
        caps=effective([],{basket:resource_state})
        capacity_rows=[['Team','Technology','Stage','Working days','TSR budget (h)','Status','Basket working days']]
        person_rows=[(['Team'] if multi else [])+['Assignee','Assignee ID','Skill','Plannable','Basket TSR share (h)','Stage','Working days','TSR budget (h)','Planned hours','Missing estimates','Status']]
        for t in selected:
            work_days=basket_work_days(config,t,basket)
            stage_days=team_stage_days(config,t)
            for c in caps:
                if c['team']==t:
                    capacity_rows.append([t,c['technology'],c['sprint'],stage_days[int(c['sprint'][-2:])-1],c['hours'],c['status'],work_days])
            snap=resource_state['teams'].get(t)
            valid=snap and snap['resourceKey']==config['resourceKeys'].get(t)
            people={p['id']:p for p in snap['people']} if valid else {}
            team_people,assignments={},{}
            for s in stories:
                members=s.get('Teams') if isinstance(s.get('Teams'),list) else []
                if is_cancelled(s) or (multi and t not in map(canonical_team,[s.get('Team'),*members])):
                    continue
                ident=s.get('Assignee ID') or s.get('Assignee') or ''
                team_people.setdefault(ident,s.get('Assignee') or 'Unassigned')
                assignments.setdefault((ident,s.get('Dev Stage')),[]).append(s)
            for ident in sorted(set(people)|set(team_people)):
                p=people.get(ident)
                for i,stage in enumerate(stages):
                    days=stage_days[i];budget=p['basketHours']*days/work_days if p and days is not None and work_days else None
                    assigned=assignments.get((ident,stage),[])
                    planned=sum(float(s.get('Dev Time') or 0) for s in assigned);missing=sum(s.get('Dev Time') is None or s.get('Dev Time')=='' for s in assigned)
                    person_rows.append(([t] if multi else [])+[p['name'] if p else team_people[ident],ident,', '.join(p['skill']) if p else '',p['plannable'] if p else None,p['basketHours'] if p else None,stage,days,budget,planned,missing,'Unknown budget' if budget is None else 'Over budget' if planned>budget else 'Within budget'])
        sheets.extend([('Stage TSR budgets',capacity_rows),('Person TSR budgets',person_rows)])
    return workbook(sheets)
