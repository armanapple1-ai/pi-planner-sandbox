/* Shared helpers for standalone collaboration services. */
(() => {
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const notice = (message, error=false) => {
    const box=document.querySelector('#status'); box.textContent=message; box.className=error?'error':'';
  };
  async function api(path, body, extra={}) {
    const response=await fetch(path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...extra},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    const result=await response.json();
    if(!response.ok){const error=Object.assign(Error(result.error||'Could not complete the request.'),{status:response.status,code:result.code});window.ToolsSession?.handle(error);throw error;}
    return result;
  }
  function form(id, work) {
    document.querySelector(id)?.addEventListener('submit',async event=>{
      event.preventDefault(); notice(''); const element=event.currentTarget;
      const button=element.querySelector('button[type=submit]'); if(button)button.disabled=true;
      try{await work(element);}catch(error){notice(error.message,true);}finally{if(button)button.disabled=false;}
    });
  }
  function action(id, work) {
    document.querySelector(id)?.addEventListener('click',async event=>{
      const button=event.currentTarget; button.disabled=true;
      try{await work();}catch(error){notice(error.message,true);}finally{button.disabled=false;}
    });
  }
  window.PIPlannerCollaboration={esc,notice,api,form,action};
})();
