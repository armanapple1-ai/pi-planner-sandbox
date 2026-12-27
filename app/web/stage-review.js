const form=document.querySelector('form'),approve=document.querySelector('#approve');
let loaded='';
async function show(basket,confirm){
 const status=document.querySelector('#status'),rows=document.querySelector('tbody');
 approve.hidden=true;rows.replaceChildren();loaded='';
 try{
  const response=await fetch('/api/stage-plan-review',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({basket,approve:confirm})});
  const data=await response.json();if(!response.ok)throw new Error(data.error||'Review failed.');
  const s=data.snapshot;if(!s){status.textContent='No snapshot for this basket.';return;}
  loaded=basket;
  status.textContent='Basket '+basket+' · Snapshot '+s.number+' · '+s.created+(s.number===2?(s.approved?' · Approved':' · Awaiting '+s.pending.join(', ')):' · Review open');
  for(const [key,values] of Object.entries(s.stages)){
   const row=rows.insertRow();
   for(const v of [key,...['Analysis Stage','UX Stage','Dev Stage','Test Stage'].map(f=>values[f])])row.insertCell().textContent=v||'—';
  }
  if(s.canEdit){
   for(const row of rows.rows){
    const key=row.cells[0].textContent;
    for(const [i,field] of ['Analysis Stage','UX Stage','Dev Stage','Test Stage'].entries()){
     const cell=row.cells[i+1],edit=document.createElement('button');
     edit.textContent=s.edits[key]?.[field]||cell.textContent;
     edit.title='Edit '+field;cell.replaceChildren(edit);
     edit.onclick=async()=>{
      const stage=window.prompt(field+' for '+key,edit.textContent);
      if(!stage)return;
      try{
       const r=await fetch('/api/stage-plan-review',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({basket,edit:{key,field,stage}})});
       if(!r.ok)throw new Error((await r.json()).error||'Edit failed.');
       await show(basket,false);
      }catch(error){status.textContent=error.message;}
     };
    }
   }
  }
  if(s.canPublish){
   for(const row of rows.rows){
    const key=row.cells[0].textContent, button=document.createElement('button');
    button.textContent='Publish stages';row.insertCell().append(button);
    button.onclick=async()=>{
     button.disabled=true;
     try{
      const post=async(path,body)=>{
       const res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
       const result=await res.json();if(!res.ok)throw new Error(result.error||'Publication failed.');return result;
      };
      const review=await post('/api/jira/apply-review',{keys:[key],stageSnapshot:basket});
      if(!review.items.length)return;
      const changes=review.items[0].changes.map(c=>c.field+' '+(c.before||'empty')+' → '+c.after);
      if(!window.confirm('Publish '+key+'?\n'+changes.join('\n')))return;
      const result=await post('/api/jira/apply-issue',{key,token:review.token,apply:true});
      status.textContent=result.message;
     }catch(error){status.textContent=error.message;}finally{button.disabled=false;}
    };
   }
  }
  approve.hidden=!s.canApprove;
 }catch(error){status.textContent=error.message;}
}
form.onsubmit=e=>{e.preventDefault();show(form.elements.basket.value,false);};
approve.onclick=()=>{if(loaded)show(loaded,true);};
