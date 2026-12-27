/* Reusable local workbook host. No Combiner routes or field rules live in this component. */
(() => {
  const clone=x=>JSON.parse(JSON.stringify(x));
  function validate(snapshot){
    if(!snapshot||typeof snapshot!=='object'||!Array.isArray(snapshot.sheetOrder)||!snapshot.sheetOrder.length||snapshot.sheetOrder.length>20||!snapshot.sheets)throw Error('Choose a valid workbook with 1–20 worksheets.');
    if(JSON.stringify(snapshot).length>4*1024*1024)throw Error('Workbook exceeds 4 MB.');
    let cells=0;
    function safe(value,depth=0){if(depth>50)throw Error('Workbook is too deeply nested.');if(value&&typeof value==='object')for(const [key,v] of Object.entries(value)){if(['__proto__','constructor','prototype'].includes(key))throw Error('Invalid workbook key.');safe(v,depth+1);}}
    safe(snapshot);
    if(snapshot.plannerCharts && (!Array.isArray(snapshot.plannerCharts)||snapshot.plannerCharts.length>20||snapshot.plannerCharts.some(c=>!c||!['bar','line','pie'].includes(c.type)||typeof c.sheetId!=='string'||typeof c.range!=='string'||c.range.length>30||typeof c.title!=='string'||c.title.length>120)))throw Error('Invalid workbook chart.');
    for(const id of snapshot.sheetOrder){const sheet=snapshot.sheets[id];if(!sheet||sheet.id!==id||sheet.rowCount>5000||sheet.columnCount>256)throw Error('Worksheet limit: 5,000 rows and 256 columns.');for(const row of Object.values(sheet.cellData||{}))cells+=Object.keys(row).length;}
    if(cells>100000)throw Error('Workbook exceeds 100,000 populated cells.');
    return snapshot;
  }
  function fromTable(columns,rows,name='Sheet1') {
    const cellData={0:Object.fromEntries(columns.map((c,n)=>[n,{v:c.name,t:1}]))};
    rows.forEach((row,r)=>{cellData[r+1]=Object.fromEntries(columns.map((c,n)=>{const v=row.cells?.[c.id] ?? row[c.id] ?? '';return [n,c.type==='number'&&v!==''&&Number.isFinite(Number(v))?{v:Number(v),t:2}:{v:String(v),t:1}];}))});
    return {id:'planner-workbook',name,appVersion:'1.0.4',locale:'enUS',styles:{},sheetOrder:['data'],sheets:{data:{id:'data',name,rowCount:Math.max(200,rows.length+25),columnCount:Math.max(26,columns.length),cellData}}};
  }
  function project(snapshot,columns=[]) {
    const sheet=snapshot.sheets[snapshot.sheetOrder[0]],cells=sheet.cellData||{};
    const value=(r,c)=>{const cell=cells[r]?.[c];return cell?.v == null ? '' : String(cell.v);};
    let last=-1;
    for(const [c,cell] of Object.entries(cells[0]||{}))if(String(cell.v??'').trim())last=Math.max(last,Number(c));
    const used=new Set();
    const fields=Array.from({length:last+1},(_,n)=>{const name=value(0,n).trim();const matched=columns.find(c=>c.name===name&&!used.has(c.id));const previous=matched||(!used.has(columns[n]?.id)?columns[n]:null);if(previous)used.add(previous.id);return {...previous||{id:'c'+crypto.randomUUID().replace(/-/g,'').slice(0,12),type:'text',options:[],default:'',required:false,unique:false,min:null,max:null},name};});
    const rows=Object.keys(cells).map(Number).filter(r=>r>0).sort((a,b)=>a-b).map(r=>Object.fromEntries(fields.map((c,n)=>[c.id,value(r,n)]))).filter(r=>Object.values(r).some(v=>v!==''));
    return {columns:fields,rows};
  }
  function mount(host,{snapshot,onChange=()=>{},readOnly=false}={}) {
    validate(snapshot);
    const iframe=document.createElement('iframe');iframe.className='planner-spreadsheet-frame';iframe.title='Spreadsheet editor';iframe.src='/spreadsheet.html';
    host.replaceChildren(iframe);
    let editor,disposed=false,last=JSON.stringify(snapshot),timer;
    const options={readOnly,onChange:()=>{
      clearTimeout(timer);timer=setTimeout(()=>{if(disposed)return;const current=editor.snapshot(),serial=JSON.stringify(current);if(serial!==last){last=serial;onChange(current);}},250);
    }};
    const ready=new Promise((resolve,reject)=>{
      iframe.onload=()=>{try{if(disposed)return;editor=iframe.contentWindow.PlannerWorkbook.start(clone(snapshot),options);resolve(editor);}catch(error){reject(error);}};
      iframe.onerror=()=>reject(Error('Could not load the spreadsheet editor. Reload the page.'));
    });
    return {ready,iframe,editing:()=>!!editor?.workbook.isCellEditing(),snapshot:()=>editor?clone(editor.snapshot()):clone(snapshot),async flush(){await ready;return clone(await editor.flush());},
      async download(format='json',name='Workbook'){await ready;const data=await editor.flush();const bytes=format==='xlsx'?await iframe.contentWindow.PlannerWorkbook.exportExcel(data):JSON.stringify(data,null,2);const url=URL.createObjectURL(new Blob([bytes],{type:format==='xlsx'?'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'application/json'}));const link=Object.assign(document.createElement('a'),{href:url,download:name+'.'+format});link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);},
      async charts(){await ready;iframe.contentWindow.PlannerWorkbook.showCharts();},
      async importFile(file){await ready;if(file.size>10*1024*1024)throw Error('Import files up to 10 MB.');const data=file.name.toLowerCase().endsWith('.json')?JSON.parse(await file.text()):await iframe.contentWindow.PlannerWorkbook.importExcel(await file.arrayBuffer());validate(data);editor=iframe.contentWindow.PlannerWorkbook.start(data,options);onChange(data);},
      dispose(){disposed=true;clearTimeout(timer);editor?.dispose();iframe.remove();}};
  }
  window.PlannerSpreadsheet={mount,fromTable,project,validate};
})();
