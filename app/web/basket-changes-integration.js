let basketChangesInstance = null;
let basketChangesGeneration = 0;
function disposeBasketChanges() {
  basketChangesGeneration++;
  basketChangesInstance?.destroy();
  basketChangesInstance = null;
}
async function mountBasketChanges() {
  const host = document.querySelector('#basket-change-host');
  if (!host) return;
  if (!basket) {host.textContent='Select a numbered basket to manage plan changes.';return;}
  const generation = basketChangesGeneration;
  const chosenBasket = basket;
  try {
    const { mountBasketPlanChange, parseMsg } = await import('./basket-plan-change/basket-plan-change.js');
    if (generation !== basketChangesGeneration) return;
    const store = {
      async get(recordKey) {
        const [basket, story] = JSON.parse(recordKey);
        return api('/api/basket-plan-change?' + new URLSearchParams({basket,story}));
      },
      async put(recordKey, record) {
        const [basket, story] = JSON.parse(recordKey);
        const attachments = [];
        for (const file of record.attachments) {
          if (file.id) { attachments.push({id:file.id}); continue; }
          const content = await new Promise((resolve,reject) => {
            const reader=new FileReader();reader.onerror=()=>reject(new Error('Could not read email.'));
            reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.readAsDataURL(file);
          });
          attachments.push({name:file.name,content});
        }
        const saved=await api('/api/basket-plan-change',{basket,story,description:record.description,status:record.status,revision:record.revision||0,attachments});
        record.revision=saved.revision;record.attachments=saved.attachments;
        const original=data.stories.find(s=>key(s)===story);
        if(original)original.Description=record.description;
      }
    };
    const instance = await mountBasketPlanChange(host, {
      basketId:chosenBasket, store,
      stories:data.stories.filter(s=>s.Team===team&&storyBasket(s)===chosenBasket).map(s=>({id:key(s),name:s.Summary,description:s.Description})),
      async readEmail(file) {
        if(file.id){
          const response=await fetch('/api/basket-plan-change/email?'+new URLSearchParams({id:file.id}));
          if(!response.ok)throw new Error('Could not load saved email.');
          file=new File([await response.blob()],file.name,{type:'application/vnd.ms-outlook'});
        }
        return parseMsg(file);
      }
    });
    if(generation!==basketChangesGeneration){instance.destroy();return;}
    basketChangesInstance=instance;
  } catch(error) { if(generation===basketChangesGeneration)host.textContent='Basket Plan Change could not load: '+error.message; }
}
