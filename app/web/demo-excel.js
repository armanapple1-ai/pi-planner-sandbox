/* Private fictional workbooks, kept in the browser's shared sandbox state only. */
(() => {
  const D=window.PIPlannerDemo;
  if(!D)return;
  const copy=value=>JSON.parse(JSON.stringify(value));
  let workbooks={};
  function starter(){
    const workbook=PlannerSpreadsheet.fromTable([
      {id:'task',name:'Task',type:'text'}, {id:'hours',name:'Hours',type:'number'}
    ],[{task:'Analysis',hours:8},{task:'Development',hours:24},{task:'Testing',hours:12}],'Planning sample');
    workbook.name='Sandbox workbook';
    const sheet=workbook.sheets[workbook.sheetOrder[0]];
    sheet.cellData[4]={0:{v:'Total',t:1},1:{f:'=SUM(B2:B4)'}};
    return {workbook,revision:0};
  }
  D.keep('excel',{save:()=>workbooks,load:value=>{workbooks=value||{};}});
  D.use(({method,path,body})=>{
    if(path!=='/api/excel/workbook')return null;
    const account=D.currentAccess();
    const needed=method==='GET'?'view':'edit';
    if(!account.permissions.includes(needed))return D.json({error:'Your sandbox access does not include '+needed+'.',code:'ACCESS_DENIED'},403);
    const key=D.identity.username.toLowerCase();
    const current=workbooks[key]||starter();
    if(method==='GET')return D.json(copy(current));
    if(method!=='POST')return D.json({error:'Method not allowed.'},405);
    if(!Number.isInteger(body.revision)||body.revision<0)return D.json({error:'A valid workbook revision is required.'},400);
    if(body.revision!==current.revision)return D.json({error:'This workbook changed in another sandbox tab. Download a backup of your edits, then reload.',code:'WORKBOOK_CHANGED'},409);
    try{PlannerSpreadsheet.validate(body.workbook);}catch(error){return D.json({error:error.message},400);}
    workbooks[key]={workbook:copy(body.workbook),revision:current.revision+1};
    return D.json({revision:current.revision+1,message:'Workbook saved in this browser sandbox.'});
  });
  window.ToolsSession={ready:Promise.resolve(D.currentAccess()),handle:()=>false,get account(){return D.currentAccess();}};
})();
