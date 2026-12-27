/* Sandbox files: the Excel export, the batch issue template and batch file import, answered in this tab the way
   server.py, excel_export.py, batch_create.py and excel_reader.py answer them. Nothing reaches the backend. */
(() => {
  if(!window.PIPlannerDemo)return;
  const D=window.PIPlannerDemo,XLSX='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  // The server answers a ValueError with 400 and its message, and any other failure with its generic 500.
  class UserError extends Error{}
  const user=message=>new UserError(message),invalid=()=>user('Invalid .xlsx workbook. Export or save it again as .xlsx.');
  const failed=()=>D.json({success:false,code:'BACKEND_ERROR',error:'Could not complete the request. Please retry or check the local server.'},500);
  const get=(o,k,d=null)=>o!=null&&Object.prototype.hasOwnProperty.call(o,k)&&o[k]!==undefined?o[k]:d;
  const cmp=(a,b)=>a<b?-1:a>b?1:0,fold=s=>String(s).toLowerCase();  // fold stands in for Python's casefold()
  const WS='\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';  // str.isspace()
  const STRIP=new RegExp(`^[${WS}]+|[${WS}]+$`,'g'),strip=s=>s.replace(STRIP,'');

  // Python's numbers. A plain number is a JSON value, so an int when whole (as json.loads reads it); a Float is a
  // value Python computes as a float (float(), /, sums of floats), which it writes as 24.0 or 1e-05.
  class Float{constructor(v){this.v=v}}
  const floatText=x=>{
    if(Number.isNaN(x))return 'nan';if(!Number.isFinite(x))return x>0?'inf':'-inf';if(x===0)return Object.is(x,-0)?'-0.0':'0.0';
    const [mantissa,exp='0']=String(Math.abs(x)).split('e'),[whole,fraction='']=mantissa.split('.'),all=whole+fraction;
    const lead=all.length-all.replace(/^0+/,'').length,d=all.slice(lead).replace(/0+$/,''),point=whole.length-lead+Number(exp),e=point-1,sign=x<0?'-':'';
    if(point<=-4||point>16)return sign+d[0]+(d.length>1?'.'+d.slice(1):'')+'e'+(e<0?'-':'+')+String(Math.abs(e)).padStart(2,'0');
    if(point<=0)return sign+'0.'+'0'.repeat(-point)+d;
    return sign+(point>=d.length?d+'0'.repeat(point-d.length)+'.0':d.slice(0,point)+'.'+d.slice(point));
  };
  const number=v=>Number.isInteger(v)&&Math.abs(v)<1e21?String(v):floatText(v),value=x=>x instanceof Float?x.v:x;
  const hex=c=>{const n=c.codePointAt(0);return n<0x100?'\\x'+n.toString(16).padStart(2,'0'):n<0x10000?'\\u'+n.toString(16).padStart(4,'0'):'\\U'+n.toString(16).padStart(8,'0');};
  const repr=s=>{const q=s.includes("'")&&!s.includes('"')?'"':"'";
    return q+s.replace(/[\\'"]|[\p{C}\p{Z}]/gu,c=>c==='\\'||c===q?'\\'+c:c==="'"||c==='"'||c===' '?c:{'\n':'\\n','\r':'\\r','\t':'\\t'}[c]||hex(c))+q;};
  const pyStr=v=>typeof v==='string'?v:v==null||typeof v==='number'&&!Number.isFinite(v)?'None':typeof v==='boolean'?(v?'True':'False')
    :v instanceof Float?floatText(v.v):typeof v==='number'?number(v):Array.isArray(v)?'['+v.map(pyRepr).join(', ')+']'
    :'{'+Object.entries(v).map(([k,x])=>repr(k)+': '+pyRepr(x)).join(', ')+'}';
  const pyRepr=v=>typeof v==='string'?repr(v):pyStr(v);
  const FLOAT=new RegExp(`^[${WS}]*([+-]?)(?:((?:\\d(?:_?\\d)*(?:\\.(?:\\d(?:_?\\d)*)?)?|\\.\\d(?:_?\\d)*)(?:e[+-]?\\d(?:_?\\d)*)?)|(inf(?:inity)?)|(nan))[${WS}]*$`,'i');
  const toFloat=v=>{  // float(v)
    if(typeof v==='number'||typeof v==='boolean')return +v;
    const m=typeof v==='string'&&FLOAT.exec(v);if(!m)throw TypeError('float() needs a number');
    return m[3]?(m[1]==='-'?-Infinity:Infinity):m[4]?NaN:Number(m[1]+m[2].replace(/_/g,''));
  };
  // sum(): ints add exactly until the first float, then floats add with Neumaier compensation (Python 3.12+).
  const sum=items=>{
    let i=0,whole=0;for(;i<items.length&&!(items[i] instanceof Float);i++)whole+=items[i];
    if(i===items.length)return whole;
    let total=whole+items[i].v,c=0;
    for(i++;i<items.length;i++){const x=items[i];if(!(x instanceof Float)){total+=x;continue;}
      const t=total+x.v;c+=Math.abs(total)>=Math.abs(x.v)?(total-t)+x.v:(x.v-t)+total;total=t;}
    return new Float(c&&Number.isFinite(c)?total+c:total);
  };

  // Store-only ZIP writer; Excel reads stored parts like the server's deflated ones.
  const CRC=Array.from({length:256},(_,n)=>{for(let k=0;k<8;k++)n=n&1?0xedb88320^n>>>1:n>>>1;return n>>>0;});
  const crc32=b=>{let c=-1;for(let i=0;i<b.length;i++)c=CRC[(c^b[i])&255]^c>>>8;return (c^-1)>>>0;};
  const le=fields=>{const out=new Uint8Array(fields.reduce((n,[,size])=>n+size,0));let i=0;
    for(const [v,size] of fields)for(let k=0;k<size;k++)out[i++]=v/2**(8*k)&255;return out;};
  const concat=parts=>{const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;};
  function zip(files){
    const encoder=new TextEncoder(),now=new Date(),local=[],central=[];let offset=0;
    const time=now.getHours()<<11|now.getMinutes()<<5|now.getSeconds()>>1,date=Math.max(0,now.getFullYear()-1980)<<9|now.getMonth()+1<<5|now.getDate();
    for(const [path,text] of files){
      const name=encoder.encode(path),data=encoder.encode(text),crc=crc32(data);
      const common=[[20,2],[0,2],[0,2],[time,2],[date,2],[crc,4],[data.length,4],[data.length,4],[name.length,2],[0,2]];
      local.push(le([[0x04034b50,4],...common]),name,data);
      central.push(le([[0x02014b50,4],[20,2],...common,[0,2],[0,2],[0,2],[0,4],[offset,4]]),name);
      offset+=30+name.length+data.length;
    }
    const directory=concat(central);
    return concat([...local,directory,le([[0x06054b50,4],[0,2],[0,2],[files.length,2],[files.length,2],[directory.length,4],[offset,4],[0,2]])]);
  }

  // excel_export.workbook(): the same XML parts, byte for byte.
  const column=n=>{let out='';while(n){const r=(n-1)%26;n=(n-1-r)/26;out=String.fromCharCode(65+r)+out;}return out;};
  const text=v=>pyStr(v).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const cell=(ref,style,v)=>{
    if(typeof v==='number'&&!Number.isFinite(v))v=null;  // what JSON makes of NaN
    if(v==null)return `<c r="${ref}" s="${style}"/>`;
    if(v instanceof Float?Number.isFinite(v.v):typeof v==='number')return `<c r="${ref}" s="${style}"><v>${pyStr(v)}</v></c>`;
    return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${text(v)}</t></is></c>`;
  };
  class GroupRow{constructor(text){this.text=text}}  // excel_export.GroupRow: one merged, shaded row
  // excel_export.LevelRow / outline_level: a row inside Excel's outline (dependency level), at most 7 levels deep.
  class LevelRow extends Array{}
  const levelRow=(cells,level)=>{const row=LevelRow.from(cells);row.level=level;return row;};
  const outlineLevel=row=>Math.min(row instanceof LevelRow?row.level||0:0,7);
  function workbook(sheets){
    const files=[];let overrides='';
    sheets.forEach(([,rows],k)=>{const i=k+1;
      overrides+=`<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
      const width=rows[0].length,merges=[];
      const body=rows.map((row,r)=>{const n=r+1;
        if(row instanceof GroupRow){
          if(width>1)merges.push(`<mergeCell ref="A${n}:${column(width)}${n}"/>`);
          return `<row r="${n}"><c r="A${n}" s="2" t="inlineStr"><is><t xml:space="preserve">${text(row.text)}</t></is></c>`+Array.from({length:Math.max(0,width-1)},(_,j)=>`<c r="${column(j+2)}${n}" s="2"/>`).join('')+'</row>';
        }
        const level=outlineLevel(row);
        return `<row r="${n}"${level?` outlineLevel="${level}"`:''}>`+row.map((v,j)=>cell(`${column(j+1)}${n}`,r?'0':'1',v)).join('')+'</row>';}).join('');
      const deepest=Math.max(0,...rows.map(outlineLevel));
      const cols=rows[0].map((label,j)=>`<col min="${j+1}" max="${j+1}" width="${['Summary','Description','Change Summary','Root Cause Description'].includes(label)?45:label==='Assignee'?26:20}" customWidth="1"/>`).join('');
      files.push([`xl/worksheets/sheet${i}.xml`,`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${deepest?'<sheetPr><outlinePr summaryBelow="0"/></sheetPr>':''}<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${deepest?`<sheetFormatPr defaultRowHeight="15" outlineLevelRow="${deepest}"/>`:''}<cols>${cols}</cols><sheetData>${body}</sheetData><autoFilter ref="A1:${column(rows[0].length)}${rows.length}"/>${merges.length?`<mergeCells count="${merges.length}">${merges.join('')}</mergeCells>`:''}</worksheet>`]);
    });
    files.push(['[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'+overrides+'</Types>'],
      ['_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
      ['xl/workbook.xml','<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'+sheets.map(([name],k)=>`<sheet name="${text(name)}" sheetId="${k+1}" r:id="rId${k+1}"/>`).join('')+'</sheets></workbook>'],
      ['xl/_rels/workbook.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+sheets.map((_,k)=>`<Relationship Id="rId${k+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${k+1}.xml"/>`).join('')+'<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
      ['xl/styles.xml','<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FF183B65"/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF183B65"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE4ECF5"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>']);
    return zip(files);
  }
  const download=(content,name)=>new Response(content,{status:200,headers:{'Content-Type':XLSX,
    'Content-Disposition':`attachment; filename="${name}"`,'Content-Length':String(content.length)}});
  const hasQuery=url=>url.href.split('#')[0].includes('?');

  // GET /api/export.xlsx?team=&basket= (server.py and excel_export.export_stories).
  const FIELDS=['Issue Key','Summary','Description','Assignee','Assignee ID','Team','Basket','Change','Change Summary','Labels','Business Service','Dev Time','Dev Stage','Analysis Stage','Test Stage','Status','Predecessor','Successor','Jira URL'];
  const cancelled=s=>['cancelled','canceled'].includes(fold(strip(pyStr(get(s,'Status')||'')))),owner=s=>get(s,'Assignee ID')||get(s,'Assignee')||'';
  const blankTime=s=>{const t=get(s,'Dev Time');return t==null||t==='';};
  // excel_export.clean_view: the table as the page shows it (table-export.js), checked before it reaches a workbook.
  const VIEW_KINDS=['story','context','dependency','row','group'];
  const cut=(v,n)=>{const chars=[...v];return chars.length>n?chars.slice(0,n).join(''):v;};
  const viewCell=v=>typeof v==='number'&&Number.isFinite(v)?v:v==null?'':cut(pyStr(v),32767);
  function cleanView(view){
    const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
    if(!plain(view))throw user('Invalid table view.');
    const columns=get(view,'columns'),rows=get(view,'rows');
    if(!Array.isArray(columns)||!(columns.length>=1&&columns.length<=60))throw user('The table view needs 1 to 60 columns.');
    if(!Array.isArray(rows)||rows.length>20000)throw user('The table view can have at most 20000 rows.');
    const labels=columns.map(c=>{const label=plain(c)?get(c,'label'):c;if(typeof label!=='string')throw user('Invalid table view column.');return cut(label,32767);});
    const clean=rows.map(row=>{
      if(!plain(row)||!Array.isArray(get(row,'cells')))throw user('Invalid table view row.');
      const kind=VIEW_KINDS.includes(get(row,'kind'))?row.kind:'row',key=typeof get(row,'key')==='string'?row.key:'';
      let cells=row.cells.slice(0,labels.length).map(viewCell);
      if(kind==='group')cells=[cells.length?pyStr(cells[0]):''];
      else while(cells.length<labels.length)cells.push('');
      const lv=get(row,'level'),level=Number.isInteger(lv)&&lv>=0&&lv<=20000&&kind!=='group'?lv:0;
      return {kind,key:cut(key,200),cells,level};
    });
    return {columns:labels,rows:clean,bugs:get(view,'bugs')===true};
  }
  const viewRows=view=>[view.columns,...view.rows.map(r=>r.kind==='group'?new GroupRow(r.cells[0]):r.level?levelRow(r.cells,r.level):r.cells)];
  function exportStories(stories,descriptions,basket,state,team,view=null){
    if(view&&view.bugs)return workbook([['Bugs',viewRows(view)]]);
    if(view){const shown=new Set(view.rows.filter(r=>r.kind==='story').map(r=>r.key));stories=stories.filter(s=>shown.has(s['Issue Key']));}
    const rows=[FIELDS],groups=new Map(),stages=basket?[1,2,3,4,5,6,7,8].map(i=>`${basket}-0${i}`):[];
    for(const story of stories){
      const labels=get(story,'Labels');
      // Sample keys are fictional, so the Jira URL column stays blank instead of pointing at a real issue.
      const s={...story,Description:descriptions.get(story['Issue Key'])??'',Labels:Array.isArray(labels)?labels.join(', '):get(story,'Labels',''),'Jira URL':''};
      rows.push(FIELDS.map(f=>get(s,f)));
      if(cancelled(s))continue;
      const ident=owner(s);
      if(!groups.has(ident))groups.set(ident,{name:get(s,'Assignee')||'Unassigned',hours:new Map(),missing:0,count:0});
      const group=groups.get(ident);group.count++;
      let stage=get(s,'Dev Stage')||'Unplanned';
      if(!stages.includes(stage)&&stage!=='Unplanned')stage='Other stage';
      if(blankTime(s))group.missing++;else group.hours.set(stage,(group.hours.get(stage)??0)+toFloat(s['Dev Time']));
    }
    const labels=[...stages,'Unplanned','Other stage'];
    const workload=[['Assignee','Assignee ID',...labels,'Total known hours','Stories','Missing estimates']];
    for(const [ident,g] of [...groups].sort((a,b)=>cmp(fold(a[1].name),fold(b[1].name)))){
      const hours=labels.map(stage=>g.hours.has(stage)?new Float(g.hours.get(stage)):0);
      workload.push([g.name,ident,...hours,sum(hours),g.count,g.missing]);
    }
    const sheets=[['Stories',view?viewRows(view):rows],['Assignee hours',workload]];
    if(state){
      const config=state.config,snap=get(state.teams,team),valid=!!snap&&get(snap,'resourceKey')===get(config.resourceKeys,team);
      const stageDays=typeof resourceStageDays==='function'?resourceStageDays(team,config):config.stageDays;
      const workDays=typeof resourceWorkDays==='function'?resourceWorkDays(team,config):config.devWorkDays;
      // resource_capacity.effective() for this team only: the export keeps no other team's rows.
      const capacity=[['Team','Technology','Stage','Working days','TSR budget (h)','Status','Basket working days']];
      for(const tech of team==='Framework'?['java','dotnet']:['']){
        const budget=valid?snap.tsrCapacity*(team==='Framework'?{java:5/7,dotnet:2/7}[tech]:1):null;
        stageDays.forEach((days,i)=>{
          const hours=budget!=null&&days!=null&&workDays?new Float(budget*days/workDays):null;
          capacity.push([team,tech,`${basket}-${String(i+1).padStart(2,'0')}`,days,hours,hours===null?'unknown':'ready',workDays]);
        });
      }
      sheets.push(['Stage TSR budgets',capacity]);
      const person=[['Assignee','Assignee ID','Skill','Plannable','Basket TSR share (h)','Stage','Working days','TSR budget (h)','Planned hours','Missing estimates','Status']];
      const people=new Map(valid?snap.people.map(p=>[p.id,p]):[]);
      // The server walks set(people)|set(groups), whose order changes with every server start; this keeps
      // the team's people first, then other assignees.
      for(const ident of new Set([...people.keys(),...groups.keys()])){
        const p=people.get(ident),group=groups.get(ident);
        stages.forEach((stage,i)=>{
          const days=stageDays[i],budget=p&&days!=null&&workDays?new Float(p.basketHours*days/workDays):null;
          const assigned=stories.filter(s=>!cancelled(s)&&owner(s)===ident&&get(s,'Dev Stage')===stage);
          const planned=sum(assigned.map(s=>new Float(toFloat(get(s,'Dev Time')||0))));
          person.push([p?p.name:group.name,ident,p?p.skill.join(', '):'',p?p.plannable:null,p?p.basketHours:null,stage,days,budget,planned,
            assigned.filter(blankTime).length,budget===null?'Unknown budget':value(planned)>budget.v?'Over budget':'Within budget']);
        });
      }
      sheets.push(['Person TSR budgets',person]);
    }
    return workbook(sheets);
  }
  const canonical=(team,teams)=>{const t=strip(pyStr(team||'')),f=fold(t),prefix=(typeof window==='object'&&window.PIPlannerConfig?.teamPrefix!=null)?window.PIPlannerConfig.teamPrefix:'team-';return teams.find(x=>f===fold(x)||f===fold(prefix+x))??t;};
  function exportResponse(url){
    if(!hasQuery(url))return D.json({error:'Not found'},404);
    return sendExport(url.searchParams.get('team')??'',url.searchParams.get('basket')??'');
  }
  // POST /api/export.xlsx {team, basket, view} (server.py send_export).
  function exportPostResponse(options){
    if(header(options.headers,'Content-Type').split(';')[0]!=='application/json')return D.json({error:'JSON content type is required.'},415);
    let body;
    try{body=JSON.parse(typeof options.body==='string'&&options.body?options.body:'{}');}catch{return D.json({error:'Invalid export request.'},400);}
    if(body===null||typeof body!=='object'||Array.isArray(body))return D.json({error:'Invalid export request.'},400);
    return sendExport(get(body,'team',''),get(body,'basket',''),get(body,'view'));
  }
  function sendExport(team,basket,view=null){
    const teams=D.sample.teams||[],all=D.sample.stories||[];
    if(typeof team!=='string'||typeof basket!=='string'||!teams.includes(team)||basket&&!/^\p{Nd}+$/u.test(basket))return D.json({error:'Invalid team or basket.'},400);
    if(view!==null){try{view=cleanView(view);}catch(error){if(error instanceof UserError)return D.json({error:error.message},400);throw error;}}
    const stories=all.filter(s=>canonical(get(s,'Team'),teams)===team&&get(s,'Basket','')===basket).sort((a,b)=>cmp(a['Issue Key'],b['Issue Key']));
    const descriptions=new Map(all.map(s=>[s['Issue Key'],get(s,'Description','')]));
    return download(exportStories(stories,descriptions,basket,get(D.sample.resources,basket),team,view),'pi-planner-export.xlsx');
  }

  // GET /api/jira/batch/template.xlsx (batch_create.template).
  const COLUMNS=['Row','Type','Summary','Business Service','Dev Time','Candidate','Reporter','Links','Change Key','Customer','Assignee','Primary Customer','Change Type'];
  const DEFAULTS={Customer:(typeof window==='object'&&window.PIPlannerConfig?.defaultCustomer)||'ACME',Assignee:'APM','Primary Customer':'Primary','Change Type':'Normal'};
  function linkTypes(info){
    let parent=null;const others=[];
    for(const kind of get(info,'linkTypes')||[]){
      const item={id:pyStr(get(kind,'id','')),name:pyStr(get(kind,'name','')),inward:strip(pyStr(get(kind,'inward',''))),outward:strip(pyStr(get(kind,'outward','')))};
      if(item.id==='10600'||fold(item.name)==='parent-child')parent=item;else others.push(item);
    }
    return [parent,others];
  }
  function template(options,info){
    const blank=n=>Array(n).fill(''),[,others]=linkTypes(info||{});
    const wordings=[...new Set(others.flatMap(t=>[t.outward,t.inward]).filter(Boolean))].sort((a,b)=>cmp(fold(a),fold(b))||cmp(a,b));
    const choices=label=>(options?.change?.fields?.[label]?.options||[]).map(o=>o.label).join(', ');
    const batch=[COLUMNS,['','Change',...blank(7),DEFAULTS.Customer,DEFAULTS.Assignee,DEFAULTS['Primary Customer'],DEFAULTS['Change Type']],
      ...[1,2,3].map(n=>[n,'Story','','','','No',...blank(7)])];
    const help=[['Column','How to fill it'],
      ['Row','Story number. Links refer to it as #1, #2 … Leave it empty on the Change row.'],
      ['Type','Change (exactly one row) or Story.'],
      ['Summary','Change row: the new Change summary. Story rows: the Story summary.'],
      ['Business Service','A name used in Jira, e.g. Customer Accounts, or Name (ASSET-1001), or just the asset key.'],
      ['Dev Time','Story rows: development hours, e.g. 24. Optional.'],
      ['Candidate','Story rows: Yes or No (empty means No).'],
      ['Reporter','Story rows: Jira login name. Leave empty to be the reporter yourself.'],
      ['Links','Story rows: wording then target, separated by ; — e.g. is blocked by #1; relates to DEV-1012'],
      ['Change Key','Change row: an existing Change key such as CHG-1001. Leave the other Change columns empty then.'],
      ['Customer','Change row: a name used in Jira (default ACME) or its asset key.'],
      ['Assignee','Change row: Jira login name (default APM).'],
      ['Primary Customer','Change row: '+(choices('Primary Customer')||'Primary or Secondary')+' (default Primary).'],
      ['Change Type','Change row: '+(choices('Change Type')||'Normal, Standard, R&D or V&V')+' (default Normal).'],
      ['Link wordings',wordings.length?wordings.join(', '):'Connect Jira and download the template again to list your Jira’s link wordings.'],
      ['Importing','Import fills the Batch issue creator screen. Nothing is sent to Jira until you review and confirm.']];
    return workbook([['Batch',batch],['Help',help]]);
  }
  async function templateResponse(url){
    if(hasQuery(url))return D.json({error:'Not found'},404);
    // The server reads choices and link wordings from the Jira session; the sandbox has its own batch options.
    let options=null;
    try{const reply=await window.fetch('/api/jira/batch/options',{method:'POST',body:'{}'});if(reply.ok)options=await reply.json();}catch{}
    const info=options&&{linkTypes:[options.parentLink,...(options.linkTypes||[])].filter(Boolean)};
    return download(template(options,info),'batch-issue-template.xlsx');
  }

  // POST /api/issue-batches/parse (batch_create.parse_upload and excel_reader.read_xlsx).
  async function inflate(data,limit){
    let stream;
    try{stream=new DecompressionStream('deflate-raw');}catch{throw user('This browser can’t read compressed .xlsx files. Use a current Chrome, Edge, Firefox or Safari.');}
    const reader=new Blob([data]).stream().pipeThrough(stream).getReader(),parts=[];let size=0;
    try{
      for(let chunk;!(chunk=await reader.read()).done;){
        // Python stops at the entry's size; anything more fails its CRC check.
        size+=chunk.value.length;if(size>limit){reader.cancel().catch(()=>{});throw invalid();}parts.push(chunk.value);
      }
    }catch{throw invalid();}
    return concat(parts);
  }
  function readZip(b){
    const v=new DataView(b.buffer,b.byteOffset,b.byteLength),n=b.length,u16=i=>v.getUint16(i,true),u32=i=>v.getUint32(i,true),u64=i=>u32(i)+u32(i+4)*2**32;
    const name=(raw,flags)=>flags&0x800?new TextDecoder().decode(raw):Array.from(raw,c=>String.fromCharCode(c)).join('');
    const entries=[];
    try{
      // End of central directory: the last 22 bytes, else searched for back through a comment of up to 64 KB.
      let end=-1;
      if(n>=22&&u32(n-22)===0x06054b50&&u16(n-2)===0)end=n-22;
      else for(let i=n-4;i>=Math.max(0,n-65558);i--)if(u32(i)===0x06054b50){if(i+22>n)throw invalid();end=i;break;}
      if(end<0)throw invalid();
      let size=u32(end+12),offset=u32(end+16),shift=end-size-offset;
      if(end>=20&&u32(end-20)===0x07064b50){
        if(u32(end-16)!==0||u32(end-4)>1)throw invalid();
        if(end>=76&&u32(end-76)===0x06064b50){size=u64(end-36);offset=u64(end-28);shift=end-size-offset-76;}
      }
      const start=offset+shift,limit=Math.min(n,start+size);
      if(start<0)throw invalid();
      for(let p=start;p-start<size;){
        if(p+46>limit||u32(p)!==0x02014b50)throw invalid();
        const flags=u16(p+8),nl=u16(p+28),el=u16(p+30),orig=name(b.subarray(p+46,Math.min(p+46+nl,limit)),flags);
        const e={orig,name:orig.split('\0')[0],flags,method:u16(p+10),crc:u32(p+16),csize:u32(p+20),size:u32(p+24),at:u32(p+42)};
        for(let x=p+46+nl,stop=x+el;x+4<=stop;x+=4+u16(x+2)){
          const ln=u16(x+2);if(x+4+ln>stop)throw invalid();
          if(u16(x)!==1)continue;
          let q=x+4;const take=()=>{if(q+8>x+4+ln)throw invalid();q+=8;return u64(q-8);};  // ZIP64 sizes and offset
          if(e.size===0xffffffff)e.size=take();if(e.csize===0xffffffff)e.csize=take();if(e.at===0xffffffff)e.at=take();
        }
        e.at+=shift;entries.push(e);p+=46+nl+el+u16(p+32);
      }
    }catch(error){throw error instanceof UserError?error:invalid();}
    const byName=new Map(entries.map(e=>[e.name,e]));
    return {names:entries.map(e=>e.name),size:entries.reduce((t,e)=>t+e.size,0),async read(path){
      const e=byName.get(path),h=e?.at;
      if(!e||h<0||h+30>n||u32(h)!==0x04034b50)throw invalid();
      if(e.flags&0x60)throw Error('Unsupported zip feature');  // NotImplementedError on the server: its 500
      const nl=u16(h+26),from=h+30+nl+u16(h+28);
      if(name(b.subarray(h+30,h+30+nl),u16(h+6))!==e.orig)throw invalid();
      if(e.flags&1)throw Error('Encrypted zip entry');  // RuntimeError on the server: its 500
      const data=b.subarray(from,from+e.csize),out=e.method===0?data.subarray(0,e.size):e.method===8?await inflate(data,e.size):null;
      if(!out||crc32(out)!==e.crc)throw invalid();
      return out;
    }};
  }
  // Just enough of ElementTree: elements with attributes, children and .text (the text before the first child).
  const XWS='[ \\t\\n\\r]',NAME='[^ \\t\\n\\r/>=<"\'!?]+';
  const TOKEN=new RegExp(`<!--([\\s\\S]*?)-->|<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|<\\?([^ \\t\\n\\r?]+)[\\s\\S]*?\\?>|</(${NAME})${XWS}*>`
    +`|<(${NAME})((?:${XWS}+${NAME}${XWS}*=${XWS}*(?:"[^"<]*"|'[^'<]*'))*)${XWS}*(/?)>|([^<]+)`,'y');
  const ATTR=new RegExp(`(${NAME})${XWS}*=${XWS}*(?:"([^"<]*)"|'([^'<]*)')`,'g');
  const ENTITY={lt:'<',gt:'>',amp:'&',quot:'"',apos:"'"};
  const entities=t=>t.includes('&')?t.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|amp|quot|apos));|&/g,(all,d,h,named)=>{
    if(named)return ENTITY[named];
    const n=d?Number(d):h?parseInt(h,16):-1;
    if(!(n===9||n===10||n===13||n>=0x20&&n<=0xd7ff||n>=0xe000&&n<=0xfffd||n>=0x10000&&n<=0x10ffff))throw invalid();
    return String.fromCodePoint(n);}):t;
  const declares=b=>{  // b'<!DOCTYPE' or b'<!ENTITY' in content.upper()
    const word=(i,w)=>[...w].every((c,k)=>(b[i+k]&~0x20)===c.charCodeAt(0));
    for(let i=b.indexOf(0x21);i>0;i=b.indexOf(0x21,i+1))if(b[i-1]===0x3c&&(word(i+1,'DOCTYPE')||word(i+1,'ENTITY')))return true;
    return false;
  };
  const local=name=>name.slice(name.lastIndexOf(':')+1);
  function parseXml(bytes){
    if(declares(bytes))throw user('Unsupported XML declarations in workbook.');
    let s;try{s=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw invalid();}
    s=s.replace(/\r\n?/g,'\n');
    if(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(s))throw invalid();
    const top={children:[]},stack=[top];
    for(let pos=0,m;pos<s.length;pos=TOKEN.lastIndex){
      TOKEN.lastIndex=pos;m=TOKEN.exec(s);if(!m)throw invalid();
      const current=stack[stack.length-1],[,comment,cdata,target,close,open,attributes,empty,chars]=m;
      if(comment!==undefined){if(/--|-$/.test(comment))throw invalid();}
      else if(target!==undefined){if(target==='xml'&&pos)throw invalid();}
      else if(close!==undefined){if(current===top||current.name!==close)throw invalid();stack.pop();}
      else if(open!==undefined){
        if(current===top&&top.children.length)throw invalid();
        const el={name:open,local:local(open),attrs:new Map(),children:[],text:''};
        for(const [,key,a,b] of attributes.matchAll(ATTR)){
          if(el.attrs.has(key))throw invalid();
          if(key!=='xmlns'&&!key.startsWith('xmlns:'))el.attrs.set(key,entities((a??b).replace(/[\t\n]/g,' ')));
        }
        current.children.push(el);if(!empty)stack.push(el);
      }else{
        const t=cdata??entities(chars);
        if(current===top){if(cdata!==undefined||/[^ \t\n]/.test(t))throw invalid();}
        else if(!current.children.length)current.text+=t;
      }
    }
    if(stack.length>1||!top.children.length)throw invalid();
    return top.children[0];
  }
  function* walk(el){const stack=[el];while(stack.length){const x=stack.pop();yield x;for(let i=x.children.length-1;i>=0;i--)stack.push(x.children[i]);}}
  const texts=el=>[...walk(el)].filter(x=>x.local==='t').map(x=>x.text).join('');
  const normpath=p=>{const out=[];for(const c of p.split('/')){if(c===''||c==='.')continue;if(c!=='..'||!out.length||out[out.length-1]==='..')out.push(c);else out.pop();}return out.join('/')||'.';};
  const INT=new RegExp(`^[${WS}]*([+-]?\\d+(?:_\\d+)*)[${WS}]*$`);
  const toInt=v=>{const m=INT.exec(v);if(!m)throw user(`invalid literal for int() with base 10: ${repr(v)}`);return Number(m[1].replace(/_/g,''));};
  const zipMap=(keys,row)=>{const d=new Map();for(let i=0;i<Math.min(keys.length,row.length);i++)d.set(keys[i],row[i]);return d;};
  async function readXlsx(raw){
    const archive=readZip(raw);
    if(archive.size>80*1024*1024)throw user('Expanded Excel workbook exceeds 80 MB.');
    const xml=async path=>parseXml(await archive.read(path));
    const sheet=[...walk(await xml('xl/workbook.xml'))].find(x=>x.local==='sheet');
    if(!sheet)throw user('Workbook contains no worksheets.');
    const id=[...sheet.attrs].find(([k])=>local(k)==='id')?.[1]??null;
    const relation=(await xml('xl/_rels/workbook.xml.rels')).children.find(x=>(x.attrs.get('Id')??null)===id);
    if(!relation||relation.attrs.get('TargetMode')==='External')throw user('First worksheet could not be found.');
    const target=relation.attrs.get('Target')??'',path=normpath(target.startsWith('/')?target.replace(/^\/+/,''):'xl/'+target);
    if(!path.startsWith('xl/'))throw user('Invalid worksheet path.');
    const strings=archive.names.includes('xl/sharedStrings.xml')?(await xml('xl/sharedStrings.xml')).children.filter(x=>x.local==='si').map(texts):[];
    const rows=[];
    for(const row of walk(await xml(path))){
      if(row.local!=='row')continue;
      const values=[];
      for(const c of row.children){
        if(c.local!=='c')continue;
        const address=c.attrs.get('r')??'',m=/^([A-Z]+)[1-9]\p{Nd}*$/u.exec(address);
        if(!m)throw user('Invalid Excel cell address.');
        let col=0;for(const ch of m[1])col=col*26+ch.charCodeAt(0)-64;
        if(col>16384)throw user('Invalid Excel column.');
        while(values.length<col)values.push('');
        const kind=c.attrs.get('t')??'';let v=c.children.find(x=>x.local==='v')?.text??'';
        if(kind==='s'){const index=toInt(v);if(index<0||index>=strings.length)throw user('Invalid shared string reference.');v=strings[index];}
        else if(kind==='inlineStr')v=texts(c);
        else if(kind==='e')throw user(`Excel contains a cell error at ${address}.`);
        if(c.children.some(x=>x.local==='f')&&v==='')throw user(`Formula at ${address} has no saved result. Save the export as values.`);
        values[col-1]=v;
      }
      rows.push(values);
      if(rows.length>10001)throw user('Import supports up to 10,000 stories.');
    }
    if(!rows.length)throw user('The worksheet is empty.');
    const headers=rows[0].map(x=>strip(x));
    return [headers,rows.slice(1).filter(row=>row.some(x=>strip(x))).map(row=>zipMap(headers,row))];
  }
  // raw.decode('utf-8-sig'), with the message Python's UnicodeDecodeError gives.
  function decodeSig(b){
    if(b[0]===0xef&&b[1]===0xbb&&b[2]===0xbf)b=b.subarray(3);
    try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b);}catch{}
    const fail=(start,end,reason)=>user(`'utf-8' codec can't decode `+(end===start+1?`byte 0x${b[start].toString(16).padStart(2,'0')} in position ${start}`:`bytes in position ${start}-${end-1}`)+': '+reason);
    for(let s=0;s<b.length;){
      const ch=b[s];if(ch<0x80){s++;continue;}
      if(ch<0xc2||ch>=0xf5)throw fail(s,s+1,'invalid start byte');
      const n=ch<0xe0?2:ch<0xf0?3:4,lo=ch===0xe0?0xa0:ch===0xf0?0x90:0x80,hi=ch===0xed?0x9f:ch===0xf4?0x8f:0xbf;
      for(let k=1;k<n;k++){
        if(s+k>=b.length)throw fail(s,b.length,'unexpected end of data');
        if(k===1?b[s+k]<lo||b[s+k]>hi:(b[s+k]&0xc0)!==0x80)throw fail(s,s+k,'invalid continuation byte');
      }
      s+=n;
    }
    throw Error('Text could not be decoded');
  }
  // csv.reader (excel dialect) over io.StringIO, whose lines end at \n only.
  function csvRecords(text){
    const records=[],EOL=null;let fields=[],field='',size=0,state=0;  // 0 record, 1 field, 2 unquoted, 3 quoted, 4 quote in quoted, 5 after \r or \n
    const add=c=>{if(size>=131072)throw Error('field larger than field limit (131072)');field+=c;size++;};
    const save=()=>{fields.push(field);field='';size=0;},stop=c=>{save();state=c===EOL?0:5;},newline=c=>c==='\n'||c==='\r'||c===EOL;
    const step=c=>{
      switch(state){
        case 0:if(c===EOL)return;if(c==='\n'||c==='\r'){state=5;return;}state=1;  // falls through
        case 1:if(newline(c))stop(c);else if(c==='"')state=3;else if(c===',')save();else{add(c);state=2;}return;
        case 2:if(newline(c))stop(c);else if(c===','){save();state=1;}else add(c);return;
        case 3:if(c==='"')state=4;else if(c!==EOL)add(c);return;
        case 4:if(c==='"'){add(c);state=3;}else if(c===','){save();state=1;}else if(newline(c))stop(c);else{add(c);state=2;}return;
        case 5:if(c===EOL)state=0;else if(c!=='\n'&&c!=='\r')throw Error("new-line character seen in unquoted field - do you need to open the file with newline=''?");
      }
    };
    const lines=text.split('\n');
    lines.forEach((line,i)=>{
      if(i<lines.length-1)line+='\n';else if(!line)return;
      for(const c of line)step(c);
      step(EOL);if(state===0){records.push(fields);fields=[];}
    });
    if(state===3){save();records.push(fields);}  // an unclosed quote ends with the input
    return records;
  }
  function dictRows(records){  // csv.DictReader: header row, then dicts with None for missing cells
    const names=records[0]||[],rows=[];
    for(const row of records.slice(1)){
      if(!row.length)continue;
      const d=zipMap(names,row);
      if(names.length<row.length)d.set(null,row.slice(names.length));else for(const k of names.slice(row.length))d.set(k,null);
      rows.push(d);
    }
    return [names,rows];
  }
  async function parseUpload(raw,type){
    let headers,rows;
    if(type==='xlsx')[headers,rows]=await readXlsx(raw);
    else if(type==='csv')[headers,rows]=dictRows(csvRecords(decodeSig(raw)));
    else throw user('Choose the .xlsx template (or a UTF-8 .csv with the same columns).');
    const missing=['Type','Summary'].filter(c=>!headers.includes(c));
    if(missing.length)throw user('This file isn’t the batch template. Missing columns: '+missing.join(', ')+'.');
    if(rows.length>1000)throw user('The template holds one Change and up to 100 Stories.');
    return {rows:rows.map(row=>Object.fromEntries(COLUMNS.map(c=>[c,strip(pyStr(row.get(c)||''))])))};
  }
  const header=(headers,name)=>{
    if(!headers)return '';if(typeof headers.get==='function')return headers.get(name)||'';
    const found=(Array.isArray(headers)?headers:Object.entries(headers)).find(([k])=>String(k).toLowerCase()===name.toLowerCase());
    return found?String(found[1]):'';
  };
  async function bytesOf(body){
    if(body==null)return new Uint8Array(0);
    if(ArrayBuffer.isView(body))return new Uint8Array(body.buffer,body.byteOffset,body.byteLength);
    if(Object.prototype.toString.call(body)==='[object ArrayBuffer]')return new Uint8Array(body);
    if(typeof body.arrayBuffer==='function')return new Uint8Array(await body.arrayBuffer());  // File or Blob
    return new TextEncoder().encode(String(body));
  }
  async function parseResponse(options){
    try{
      const raw=await bytesOf(options.body);
      if(raw.length>15*1024*1024)throw user('File is too large. Maximum 15 MB.');
      return D.json(await parseUpload(raw,header(options.headers,'X-File-Type').toLowerCase()));
    }catch(error){return error instanceof UserError?D.json({error:error.message||'The file is empty or invalid.'},400):failed();}
  }

  D.use(async({method,url,path,options={}})=>{
    if(method==='GET'&&path==='/api/export.xlsx')return exportResponse(url);
    if(method==='POST'&&path==='/api/export.xlsx')return exportPostResponse(options);
    if(method==='GET'&&path==='/api/jira/batch/template.xlsx')return templateResponse(url);
    if(method==='POST'&&path==='/api/issue-batches/parse')return parseResponse(options);
    return null;
  });
})();
