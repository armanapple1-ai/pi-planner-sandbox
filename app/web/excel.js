(() => {
  'use strict';
  let editor, revision=0, dirty=false, saving=false, blocked=false, timer;
  const status=message=>{document.querySelector('#status').textContent=message;};
  async function request(body) {
    const response=await fetch('/api/excel/workbook',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
    const result=await response.json();
    if(!response.ok)throw Object.assign(Error(result.error||'Workbook request failed.'),{code:result.code,status:response.status});
    return result;
  }
  function changed(){dirty=true;status('Unsaved changes…');clearTimeout(timer);if(!blocked)timer=setTimeout(save,1000);}
  async function save(){
    if(saving||blocked||!editor)return;
    saving=true;clearTimeout(timer);let saved=false;
    try{
      const snapshot=await editor.flush();snapshot.name=document.querySelector('#workbook-name').value.trim()||'My workbook';
      dirty=false;status('Saving…');
      const result=await request({workbook:snapshot,revision});revision=result.revision;saved=true;
      status(dirty?'Unsaved changes…':window.PIPlannerDemo?'Saved in this browser’s sandbox.':'Saved to your account.');
    }catch(error){dirty=true;if(error.status===409)blocked=true;status(error.message);}
    finally{saving=false;if(dirty&&!blocked){if(saved)timer=setTimeout(save,1000);else status(document.querySelector('#status').textContent+' Use Save workbook to retry.');}}
  }
  async function action(fn){try{await fn();}catch(error){status(error.message);}}
  (async()=>{
    try{
      if(window.PIPlannerDemo)document.querySelector('main > p.muted').textContent='Sandbox workbook: try formulas, formatting, worksheets and charts. Changes stay in this browser’s sandbox and never reach your real account.';
      const account=await window.ToolsSession.ready;
      const result=await request();revision=result.revision;
      document.querySelector('#workbook-name').value=result.workbook.name||'My workbook';
      const writable=account.permissions.includes('edit');
      editor=PlannerSpreadsheet.mount(document.querySelector('#workbook'),{snapshot:result.workbook,readOnly:!writable,onChange:changed});
      await editor.ready;
      document.querySelector('#workbook-name').disabled=!writable;
      document.querySelector('#save-workbook').disabled=!writable;
      document.querySelector('#import-workbook').disabled=!writable;
      document.querySelector('#workbook-name').oninput=changed;
      document.querySelector('#save-workbook').onclick=save;
      document.querySelector('#import-workbook').onclick=()=>document.querySelector('#import-file').click();
      document.querySelector('#import-file').onchange=event=>action(async()=>{const file=event.target.files[0];if(!file)return;await editor.importFile(file);await save();event.target.value='';});
      const name=()=>document.querySelector('#workbook-name').value.trim()||'My workbook';
      document.querySelector('#download-excel').onclick=()=>action(()=>editor.download('xlsx',name()));
      document.querySelector('#download-backup').onclick=()=>action(()=>editor.download('json',name()));
      document.querySelector('#workbook-charts').onclick=()=>action(()=>editor.charts());
      status(writable?'Ready. Changes save automatically.':'Read-only: your account does not have Edit permission.');
    }catch(error){if(!window.ToolsSession.handle(error))status(error.message);}
  })();
  window.addEventListener('beforeunload',event=>{if(dirty||saving||editor?.editing()){event.preventDefault();event.returnValue='';}});
})();
