/* Shared screen language. IDs are persistent routing/permission keys, not display labels. */
(function(root){
  'use strict';
  const groups=Object.freeze([
    Object.freeze(['Plan',Object.freeze(['Planning','PI Plan','AI Agents','Trending','Sprint','Meeting notes','Basket Planner','History','Report','Performance'])]),
    Object.freeze(['Tools',Object.freeze(['Batch Issue Creator','CTO Approval','Mover','Capacity calculator','Confluence'])]),
    Object.freeze(['Team',Object.freeze(['Polls','Suggestions','Community','Combiner'])]),
    Object.freeze(['Admin',Object.freeze(['Basket Balance','Access','Settings'])])
  ]);
  const labels=Object.freeze({Confluence:'Tools',Report:'Assignee report',Performance:'App performance',
    'Basket Planner':'Basket planner','Basket Balance':'Basket balance','Batch Issue Creator':'Batch issue creator','CTO Approval':'CTO approval'});
  const descriptions=Object.freeze({
    Planning:'Plan stories and follow their dependencies.','PI Plan':'Choose candidate stories for the next PI basket (Beta).','AI Agents':'Watch the AI agents investigate an issue (Beta).',Trending:'Review stories that need attention.',
    Sprint:'Review the sprint with your team.','Meeting notes':'Keep your private meeting notes.',
    'Basket Planner':'Review work from the previous basket.',Report:'Review hours and work by assignee.',
    History:'Review Stories that entered or left the selected basket.',Performance:'Check planner speed, errors and load.','Batch Issue Creator':'Prepare a Change and its child Stories.',
    'CTO Approval':'Prepare basket entry and exit approval emails.',Mover:'Move stories between Jira Changes.',
    'Capacity calculator':'Explore capacity allocations without changing Jira.',Confluence:'Open team tools and Confluence pages.',
    Polls:'Ask a question and review your team’s votes.',Suggestions:'Collect ideas and choose what to improve.',
    Community:'Share questions, fixes and experience.',Combiner:'Bring each team’s input into one table.',
    'Basket Balance':'See every dev team over or under its basket capacity.',Access:'Manage who can use screens and actions.',Settings:'Configure Jira, resources and your workspace.'
  });
  // Persian names for screens that have one (docs/persian-text.md): shown in an RTL block with lang="fa",
  // Latin terms such as PI kept as they are. ZWNJ (U+200C) is part of the words; never strip it.
  const persian=Object.freeze({'PI Plan':Object.freeze({label:'برنامه PI',description:'داستان‌های نامزد را برای سبد PI بعدی انتخاب کنید.'})});
  const paths=Object.freeze({'/planner.html':'Planning','/confluence.html':'Confluence',
    '/capacity-calculator.html':'Capacity calculator','/polls.html':'Polls','/suggestions.html':'Suggestions',
    '/community':'Community','/community.html':'Community','/combiner':'Combiner','/combiner.html':'Combiner'});
  const label=id=>labels[id]||id;
  function groupOf(id){
    for(let g=0;g<groups.length;g++){const i=groups[g][1].indexOf(id);if(i>=0)return [g,i];}
    return [1,50];
  }
  const screenForPath=path=>paths[path]||null;
  const section=id=>groups.find(([,items])=>items.includes(id))?.[0]||'Workspace';
  const breadcrumbSection=id=>section(id)===label(id)?'Workspace':section(id);
  const description=id=>descriptions[id]||'';
  const persianLabel=id=>persian[id]?.label||'';
  const persianDescription=id=>persian[id]?.description||'';
  const brandMark='<svg class="pi-brand-symbol" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false"><path d="m12 3 9 9-9 9-9-9Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="m8.5 12 3.5-3.5 3.5 3.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const api=Object.freeze({groups,label,groupOf,screenForPath,section,breadcrumbSection,description,persianLabel,persianDescription});
  if(typeof module!=='undefined'&&module.exports){module.exports=api;return;}
  root.PIPlannerLanguage=api;
  function connect(){
    // Reuse existing brand slots; keep labels, links and the compact sidebar intact.
    document.querySelectorAll('.rail .brand .logo,.poll-rail .brand .tools-brand-mark,.cm-brand .tools-brand-mark').forEach(mark=>{
      mark.innerHTML=brandMark;mark.setAttribute('aria-hidden','true');
    });
    const current=screenForPath(location.pathname);
    const trail=document.querySelector('.tools-topline>span');
    if(current&&trail){
      const first=[...trail.childNodes].find(node=>node.nodeType===3);
      if(first)first.textContent=breadcrumbSection(current)+' ';
    }
    // Keep each page's permitted links; standardize their labels without adding destinations.
    document.querySelectorAll('.poll-rail nav a').forEach(link=>{
      const url=new URL(link.href,location.href),id=url.origin===location.origin&&screenForPath(url.pathname);
      if(!id)return;
      link.dataset.screen=id;
      const oldLabel=link.querySelector('.rail-label');
      if(oldLabel)oldLabel.textContent=label(id);
      else{
        [...link.childNodes].filter(node=>node.nodeType===3).forEach(node=>node.remove());
        const text=document.createElement('span');text.className='rail-label';text.textContent=label(id);link.insertBefore(text,link.querySelector('.tools-nav-dot'));
      }
      link.setAttribute('aria-label',label(id));
      link.title=description(id);
    });
    // In the Tools frame, use the planner's existing, access-filtered navigation.
    // Direct visits and modified clicks keep their normal URLs and browser behavior.
    document.addEventListener('click',event=>{
      if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
      const link=event.target.closest('a');
      if(!link||link.target||link.hasAttribute('download')||root.self===root.top)return;
      const url=new URL(link.href,location.href);
      if(url.origin!==location.origin||url.hash||[...url.searchParams.keys()].some(key=>!['sandbox','demo'].includes(key)))return;
      const id=screenForPath(url.pathname);if(!id)return;
      try{
        const button=[...root.parent.document.querySelectorAll('#nav button[data-view]')].find(el=>el.dataset.view===id);
        if(button&&!button.disabled){event.preventDefault();button.click();}
      }catch{ /* A separately hosted parent keeps ordinary link navigation. */ }
    });
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',connect,{once:true});else connect();
})(typeof window!=='undefined'?window:globalThis);
