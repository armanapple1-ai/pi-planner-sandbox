/* One-use entry metadata only. Never cache workspace rows, identity or credentials. */
(() => {
 const key='sp-workspace-entry',lifetime=60000;
 const clean=rows=>(Array.isArray(rows)?rows:[]).filter(row=>/^\d+$/.test(String(row?.basket||''))&&typeof row.label==='string').map(row=>({basket:String(row.basket),label:row.label}));
 window.PIPlannerWorkspaceEntry={
  save(team,basket,baskets){try{sessionStorage.setItem(key,JSON.stringify({team,basket,at:Date.now(),baskets:clean(baskets)}));}catch{}},
  take(team,basket){
   try{
    const raw=sessionStorage.getItem(key);sessionStorage.removeItem(key);
    const entry=JSON.parse(raw||'null'),age=Date.now()-entry?.at;
    return entry&&entry.team===team&&entry.basket===basket&&age>=0&&age<=lifetime?{baskets:clean(entry.baskets)}:null;
   }catch{return null;}
  }
 };
})();
