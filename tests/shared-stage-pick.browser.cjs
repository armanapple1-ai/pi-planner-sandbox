// Shared Dev Stage planning (app/web/shared-stages.js): a team that plans with others picks a Dev Stage for one of
// their stories from the full-view row, and it becomes this account's draft for that story.
// Run against a server: TEMPORARY_TEST_URL=http://127.0.0.1:<port> node tests/shared-stage-pick.browser.cjs
const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1500,950);
  await page.goto(base+'/planner.html?team=BackOffice&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel tr.story-row")',25000);
  // Other teams' stories show under each Change while full view is on (full-view.js).
  await page.eval("document.querySelector('[data-intro-skip]')?.click();group='Change';render();");
  await page.waitFor('document.querySelector(".story-panel [data-shared-stage]")');
  const picked=await page.eval(`const button=document.querySelector('.story-panel [data-shared-stage]'),k=button.dataset.sharedStage;
   const record=planningRecord(k),before=record['Dev Stage']||'';
   button.click();
   const options=[...document.querySelectorAll('.shared-stage-menu [role=option]')].map(o=>o.dataset.value);
   const stage=options.find(v=>v&&v!==before);
   document.querySelector('.shared-stage-menu [data-value="'+stage+'"]').click();
   for(let i=0;i<100;i++){const s=data.stories.find(x=>key(x)===k);if(s?.['Local Dev Stage'])break;await new Promise(r=>setTimeout(r,50));}
   const saved=data.stories.find(x=>key(x)===k);
   return {k,owner:record.Team,stage,before,dev:saved?.['Dev Stage']||null,pending:!!saved?.['Local Dev Stage'],jira:saved?.['Jira Dev Stage']??null,
    notice:[...document.querySelectorAll('[role=status],[role=alert]')].map(e=>e.innerText).join(' | ')};`);
  assert.notEqual(picked.owner,'BackOffice','the picker is on another shared team’s story');
  assert.doesNotMatch(picked.notice,/not defined/,'no script error is shown');
  assert.deepEqual([picked.dev,picked.pending,picked.jira],[picked.stage,true,picked.before],picked.k+': the chosen Dev Stage is a pending draft and Jira’s value is kept');
  assert.match(picked.notice,new RegExp(picked.k+': Dev Stage '+picked.stage+' saved locally for team-'+picked.owner));
  await page.eval(`await api('/api/pending/discard',{keys:[${JSON.stringify(picked.k)}]});await refresh();`);
  assert.equal(await page.eval(`return !!data.stories.find(x=>key(x)===${JSON.stringify(picked.k)})?.['Local Dev Stage'];`),false,'cancel removes the draft');
  assert.deepEqual(page.errors,[]);
  console.log(`PASS: team-BackOffice picked Dev Stage ${picked.stage} for ${picked.k} (team-${picked.owner}) as a draft; cancelled; no browser errors.`);
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
