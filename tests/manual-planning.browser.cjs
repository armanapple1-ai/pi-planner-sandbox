const assert=require('node:assert/strict');
const path=require('node:path');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
(async()=>{
 const browser=await launch();
 try{
  const page=await browser.newPage();await page.size(1500,950);
  await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
  await page.waitFor('!document.documentElement.classList.contains("planner-starting")&&document.querySelector(".story-panel tr.story-row")',25000);
  assert.deepEqual(await page.eval('return PIPlannerStoryHierarchy.columns.map(c=>c.id)'),['relationship','issue-key','summary','business-service','dev-time','dev-stage','status','description']);
  assert.equal(await page.eval('return typeof suggestPlan'),'undefined');
  assert.equal(await page.eval('return typeof planSuggestions'),'undefined');
  // The earlier engine's columns and save buttons stay gone; the new suggestions are advice under the stages.
  assert.equal(await page.eval('return document.querySelectorAll("[data-suggestion-key],#accept-suggestions,.planning-lock").length'),0);
  await page.eval("document.querySelector('[data-intro-skip]')?.click();try{localStorage.removeItem('sp-stage-suggestions');}catch{}stagePlanCache=null;render();");
  assert.equal(await page.eval('return stagePlanOn()'),false,'stage suggestions are off by default');
  assert.equal(await page.eval('return document.querySelectorAll(".story-panel :is(.suggested-stage-hint,.stage-plan-flag)").length'),0,'no suggestion chips are shown by default');
  await page.eval("document.querySelector('#stage-plan-toggle').click();");
  // Stages entered in Jira are kept (Rule 3), and every sandbox story here has its Dev Stage in Jira. Treat DEMO-104
  // as empty in Jira (a page-only copy, replaced by the next refresh) so the plan has a Dev Stage to suggest.
  await page.eval("data={...data,stories:data.stories.map(s=>key(s)==='DEMO-104'?{...s,'Dev Stage':''}:s)};render();");
  const hints=await page.eval(`await stagePlanReady();await PIPlannerStagePlanAsync.idle();const plan=stagePlanNow(),rows=[...document.querySelectorAll('.story-panel tr.story-row[data-key]')];
   return rows.map(row=>{const r=plan.byKey.get(row.dataset.key),s=data.stories.find(x=>key(x)===row.dataset.key),h=row.querySelector('td[data-col="dev-stage"] .suggested-stage-hint .stage-code');
    return {key:row.dataset.key,shown:h?.textContent||null,expected:r?.status==='Suggested'&&r.stages['Dev Stage']!==(s['Dev Stage']||'')?r.stages['Dev Stage']:null};});`);
  assert.ok(hints.some(h=>h.shown),'suggested Dev Stages are shown');
  for(const h of hints)assert.equal(h.shown,h.expected,h.key+': the hint is the plan’s Dev Stage, shown only when it differs');
  const untouched=await page.eval("return JSON.stringify(data.stories.map(s=>[key(s),s['Dev Stage'],s['Analysis Stage'],s['Test Stage'],s['Jira Values']||null,s['Local Dev Stage']||null]));");
  const opened=await page.eval(`const before=selected,hint=document.querySelector('.story-panel .suggested-stage-hint');hint.focus();hint.click();await new Promise(r=>setTimeout(r,100));await PIPlannerStagePlanAsync.idle();
   const d=document.querySelector('.stage-plan-dialog');const out={open:d?.open,title:d?.querySelector('h2')?.textContent,rules:/Every planning rule holds/.test(d?.textContent),rows:d?.querySelectorAll('.spf-score.is-chosen').length,selectionKept:selected===before,key:hint.dataset.stagePlanWhy};
   d.close();await new Promise(r=>setTimeout(r,50));out.focusBack=document.activeElement?.dataset?.stagePlanWhy===out.key;return out;`);
  assert.deepEqual([opened.open,opened.rules,opened.rows,opened.selectionKept,opened.focusBack],[true,true,1,true,true]);
  assert.match(opened.title,new RegExp('Suggested stages · '+opened.key));
  assert.equal(await page.eval("return JSON.stringify(data.stories.map(s=>[key(s),s['Dev Stage'],s['Analysis Stage'],s['Test Stage'],s['Jira Values']||null,s['Local Dev Stage']||null]));"),untouched,'showing or opening a suggestion changes no stage and writes no draft');
  await page.eval("document.querySelector('#stage-plan-toggle').click();");
  assert.equal(await page.eval('return document.querySelectorAll(".story-panel :is(.suggested-stage-hint,.stage-plan-flag)").length'),0,'the switch hides them');
  await page.eval("document.querySelector('#stage-plan-toggle').click();");
  assert.ok(await page.eval('return document.querySelectorAll(".story-panel .suggested-stage-hint").length')>0,'and shows them again');
  // The reasons dialog explains only: no control in it saves a draft or changes a stage (Save as draft was removed).
  const dialogControls=await page.eval(`document.querySelector(".story-panel .suggested-stage-hint").click();await new Promise(r=>setTimeout(r,100));await PIPlannerStagePlanAsync.idle();
   const d=document.querySelector(".stage-plan-dialog"),out={open:!!d,take:!!d?.querySelector("[data-stage-plan-take],.stage-plan-take"),text:/Save as draft|Apply your draft/.test(d?.textContent||"")};d?.close();return out;`);
  assert.deepEqual(dialogControls,{open:true,take:false,text:false},"the dialog has no Save as draft");
  assert.deepEqual(await page.eval(`const r=(await stagePlanReady()).byKey.get('DEMO-104');return [r.stages['Dev Stage']!=='',r.kept.includes('Dev Stage'),r.kept.includes('Analysis Stage')];`),[true,false,true],'only the empty Dev Stage is suggested; the entered Analysis Stage is kept');
  // A private draft is not fixed: clearing DEMO-104's Dev Stage as a draft leaves Jira's Dev Stage, which the plan keeps
  // and Planning suggests under the empty draft.
  await page.eval("await refresh();window.__jiraDev=data.stories.find(s=>key(s)==='DEMO-104')['Dev Stage'];await api('/api/stage',{key:'DEMO-104',stage:''});await refresh();");
  const drafted=await page.eval(`const r=(await stagePlanReady()).byKey.get('DEMO-104');await PIPlannerStagePlanAsync.idle();const s=data.stories.find(x=>key(x)==='DEMO-104');
   const hint=document.querySelector('.story-panel tr.story-row[data-key="DEMO-104"] td[data-col="dev-stage"] .suggested-stage-hint .stage-code')?.textContent;
   await stagePlanWhy('DEMO-104');const d=document.querySelector('.stage-plan-dialog'),text=d.textContent;d.close();
   return {draft:s['Dev Stage'],local:!!s['Local Dev Stage'],planned:r.stages['Dev Stage'],kept:r.kept.includes('Dev Stage'),hint,jira:window.__jiraDev,said:/Jira value, your draft is not kept/.test(text)};`);
  assert.deepEqual(drafted,{draft:'',local:true,planned:drafted.jira,kept:true,hint:drafted.jira,jira:drafted.jira,said:true},'the Jira value is fixed, not the draft');
  assert.ok(drafted.jira,'DEMO-104 has a Dev Stage in Jira');
  await page.eval("await api('/api/pending/discard',{keys:['DEMO-104']});await refresh();");
  const before=await page.eval("const s=data.stories.find(s=>s['Issue Key']==='DEMO-102');return {analysis:s['Analysis Stage'],test:s['Test Stage'],ux:s['UX Stage']};");
  await page.eval("await api('/api/stage',{key:'DEMO-102',stage:'2603-05'});await refresh();");
  const after=await page.eval("const s=data.stories.find(s=>s['Issue Key']==='DEMO-102');return {dev:s['Dev Stage'],analysis:s['Analysis Stage'],test:s['Test Stage'],ux:s['UX Stage'],pending:s['Local Dev Stage']};");
  assert.deepEqual(after,{dev:'2603-05',...before,pending:true});
  await page.eval("await api('/api/stage',{key:'DEMO-102',stage:''});await refresh();");
  assert.deepEqual(await page.eval("const s=data.stories.find(s=>s['Issue Key']==='DEMO-102');return {analysis:s['Analysis Stage'],test:s['Test Stage'],ux:s['UX Stage']};"),before);
  await page.eval("await api('/api/pending/discard',{keys:['DEMO-102']});await refresh();await api('/api/field-edit',{key:'DEMO-102',field:'Analysis Stage',value:'2603-04'});await refresh();");
  assert.equal(await page.eval("return data.stories.find(s=>s['Issue Key']==='DEMO-102')['Analysis Stage'];"),'2603-04');
  await page.eval("await api('/api/pending/discard',{keys:['DEMO-102']});await refresh();openSettings('stages');");
  assert.match(await page.eval('return document.querySelector("#settings-pane").textContent'),/Saving or clearing Dev Stage changes only Dev Stage/);
  // Stage suggestions has a Settings section with the default ranges, and can be calculated; Planning itself stays manual.
  assert.match(await page.eval('return [...document.querySelectorAll(".settings-nav button")].find(b=>/Stage suggestions/.test(b.textContent))?.textContent||""'),/CC 01–06 · CF 07/);
  await page.eval("openSettings('suggestions');");
  assert.deepEqual(await page.eval('return [...document.querySelectorAll("[data-stage-plan-stage]")].map(e=>Number(e.value))'),[1,6,2,7]);
  assert.deepEqual(await page.eval('return [...document.querySelectorAll("[data-stage-plan-weight]")].map(e=>Number(e.value))'),[100,100,100,100,100,100,100]);
  assert.deepEqual(await page.eval('return [...document.querySelectorAll("[data-stage-plan-weight]")].map(e=>[e.type,e.min,e.max,e.step,e.parentElement.querySelector("output").textContent])'),Array.from({length:7},()=>['range','0','100','1','100']));
  assert.deepEqual(await page.eval('return [...document.querySelectorAll(".stage-plan-weights thead th")].map(e=>e.textContent)'),['Preference','Importance']);
  assert.equal(await page.eval('return document.querySelector(".stage-plan-weights").closest(".settings-group").querySelectorAll(".settings-group-head p").length'),0);
  assert.equal(await page.eval('return document.querySelectorAll(".stage-plan-weights input[type=checkbox]").length'),0);
  const sampleCounts=await page.eval("return [document.querySelectorAll('.sample-change').length,document.querySelectorAll('.sample-story').length,document.querySelectorAll('#sample-capacity tbody tr').length,document.querySelectorAll('#sample-capacity tbody td').length]");
  assert.deepEqual(sampleCounts,[4,16,5,40]);
  const dependency=await page.eval("return [...document.querySelectorAll('.sample-schedule li')].find(row=>row.querySelector('.sample-story').textContent.includes('Connect mobile search')).querySelector('.sample-links').textContent");
  assert.match(dependency,/SAMPLE-6 · Build search API \(Platform, CHG-102\)/);
  assert.match(dependency,/SAMPLE-12 · Save recent searches/);
  // Sum the scheduled work independently of the engine's capacity buckets for all teams and stages.
  const capacityMatches=await page.eval(`const plan=stagePlanSample(stagePlanShown());
   return Object.entries(stagePlanSampleTeams).every(([team,config],i)=>stagePlanSampleStages.every((stage,j)=>{
    const field={Development:'Dev',Test:'Test',Analysis:'Analysis'}[config.group];
    const hours=stagePlanSampleStories.filter(s=>s.Teams.includes(team)&&plan.stories.find(r=>r.key===s['Issue Key']).stages?.[field+' Stage']===stage).reduce((n,s)=>n+s[field+' Time'],0);
    const cell=document.querySelector('#sample-capacity tbody').rows[i].cells[j+1];
    return cell.textContent===hours+'/'+config.hours[j]&&cell.classList.contains('sample-over')===(hours>config.hours[j]);
   }));`);
  assert.equal(capacityMatches,true,'the displayed hours match the calendars and scheduled stories');
  // Presets and individual sliders update the isolated sample without saving or changing workspace stories.
  const originalSample=await page.eval("return document.querySelector('#stage-plan-sample-results').textContent");
  assert.match(originalSample,/Same stages as the starting plan/);
  await page.eval("window.__sampleBefore=JSON.stringify([data.stories,data.stagePlanSettings]);document.querySelector('[data-sample-mix=capacity]').click();");
  await page.waitFor("document.querySelector('#stage-plan-sample-results .sample-stage-change')");
  const capacityImpact=await page.eval("return document.querySelector('#sample-impact').textContent");
  assert.match(capacityImpact,/8 earlier · 4 later/);
  assert.match(capacityImpact,/11h → 11h above known team capacity/);
  assert.match(capacityImpact,/Add payment retry API.*02 to 06/);
  const capacitySample=await page.eval("return document.querySelector('#stage-plan-sample-results').textContent");
  await page.eval("document.querySelector('[data-sample-mix=ignore]').click();");
  await page.waitFor("document.querySelector('#stage-plan-sample-results').textContent!=="+JSON.stringify(capacitySample));
  assert.equal(await page.eval("return document.querySelector('[data-sample-mix=ignore]').getAttribute('aria-pressed')"),'true');
  await page.eval("const activity=document.querySelector('#sample-activity');activity.value='Test';activity.dispatchEvent(new Event('input',{bubbles:true}));");
  await page.waitFor("document.querySelector('.sample-story span').textContent.includes('6h test') && [...document.querySelectorAll('.sample-stage-change')].some(c=>c.textContent.includes('from '))");
  await page.eval("const activity=document.querySelector('#sample-activity');activity.value='Analysis';activity.dispatchEvent(new Event('input',{bubbles:true}));");
  await page.waitFor("document.querySelector('.sample-schedule li small').textContent==='No analysis needed'");
  await page.eval("const activity=document.querySelector('#sample-activity');activity.value='Dev';activity.dispatchEvent(new Event('input',{bubbles:true}));");
  await page.eval("const slider=document.querySelector('[data-stage-plan-weight=P06]');slider.value=43;slider.dispatchEvent(new Event('input',{bubbles:true}));");
  assert.deepEqual(await page.eval("return [document.querySelector('#sample-custom').hidden,document.querySelectorAll('[data-sample-mix][aria-pressed=true]').length]"),[false,0]);
  await page.eval("const slider=document.querySelector('[data-stage-plan-weight=P06]');slider.value=100;slider.dispatchEvent(new Event('input',{bubbles:true}));");
  await page.waitFor("document.querySelector('#stage-plan-sample-results').textContent==="+JSON.stringify(originalSample));
  assert.equal(await page.eval("return JSON.stringify([data.stories,data.stagePlanSettings])===window.__sampleBefore"),true);
  await page.eval("stagePlanDraft=null;openSettings('suggestions');");
  // Older saved switches stay effective when the sliders replace them, with no shared-setting write.
  await page.eval("window.__beforeImportanceSettings=data.stagePlanSettings;const s=stagePlanSaved();s.criteria.P01={enabled:false,weight:73};data.stagePlanSettings={...data.stagePlanSettings,settings:s};openSettings('suggestions');");
  assert.deepEqual(await page.eval('return {value:document.querySelector("[data-stage-plan-weight=P01]").value,readout:document.querySelector("[data-stage-plan-weight=P01]").parentElement.querySelector("output").textContent,shown:stagePlanForm().criteria.P01,saved:data.stagePlanSettings.settings.criteria.P01}'),{value:'0',readout:'0',shown:{enabled:false,weight:0},saved:{enabled:false,weight:73}});
  await page.eval("const s=document.querySelector('[data-stage-plan-weight=P01]');s.value='25';s.dispatchEvent(new Event('input',{bubbles:true}));");
  assert.deepEqual(await page.eval('return stagePlanDraft.criteria.P01'),{enabled:true,weight:25});
  await page.eval("data.stagePlanSettings=window.__beforeImportanceSettings;stagePlanDraft=null;openSettings('suggestions');");
  const planned=await page.eval("const r=stagePlan();return {stories:r.stories.length,suggested:r.suggested,passed:r.validation.passed,inBasket:data.stories.filter(s=>storyBasket(s)===basket).length};");
  assert.equal(planned.stories,planned.inBasket);assert.ok(planned.suggested>0);assert.equal(planned.passed,true);
  await page.eval("document.querySelector('#stage-plan-run').click();");
  assert.match(await page.eval('await PIPlannerStagePlanAsync.idle();return document.querySelector("#stage-plan-result").textContent'),/Every planning rule holds/);
  await page.eval("window.__importanceSlider=document.querySelector('[data-stage-plan-weight=\"P02\"]');__importanceSlider.value='40';document.querySelector('[data-stage-plan-stage=\"devLastStage\"]').value='5';__importanceSlider.dispatchEvent(new Event('input',{bubbles:true}));");
  assert.deepEqual(await page.eval('return {value:stagePlanDraft.criteria.P02.weight,readout:__importanceSlider.parentElement.querySelector("output").textContent,fill:__importanceSlider.style.getPropertyValue("--stage-plan-weight"),attached:__importanceSlider.isConnected,saved:data.stagePlanSettings?.settings?.criteria?.P02?.weight??100}'),{value:40,readout:'40',fill:'40%',attached:true,saved:100},'dragging updates the draft/readout without replacing the control or saving shared settings');
  await page.eval("document.querySelector('#stage-plan-save').click();");
  await page.waitFor('data.stagePlanSettings?.settings?.criteria?.P02?.weight===40');
  await page.eval("await refresh();");
  assert.deepEqual(await page.eval("const s=data.stagePlanSettings.settings;return [s.criteria.P02.weight,s.devLastStage,s.criteria.P01.weight];"),[40,5,100]);
  await page.eval("openSettings('suggestions');");
  assert.match(await page.eval("return document.querySelector('#sample-impact').textContent"),/Compared with saved settings.*No earlier or later tests/s);
  assert.equal(await page.eval("return stagePlanInput().ranges.dev.last;"),'2603-05');
  await page.eval("openSettings('suggestions');const s=document.querySelector('[data-stage-plan-weight=P02]');s.value='0';s.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#stage-plan-save').click();");
  await page.waitFor('data.stagePlanSettings?.settings?.criteria?.P02?.weight===0&&data.stagePlanSettings.settings.criteria.P02.enabled===false');
  await page.eval("await refresh();openSettings('suggestions');");
  assert.equal(await page.eval('return document.querySelector("[data-stage-plan-weight=P02]").value'),'0','zero remains excluded after saving and reloading');
  assert.ok(await page.eval('return stagePlan().stories.filter(s=>s.score).every(s=>s.score.rows.filter(r=>r.id==="P02").every(r=>r.points===0))'),'zero has no contribution to the plan');
  await page.eval("const s=document.querySelector('[data-stage-plan-weight=P02]');s.value='40';s.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#stage-plan-save').click();");
  await page.waitFor('data.stagePlanSettings?.settings?.criteria?.P02?.weight===40&&data.stagePlanSettings.settings.criteria.P02.enabled===true');
  await page.eval("openSettings('suggestions');document.querySelector('#stage-plan-defaults').click();document.querySelector('#stage-plan-save').click();");
  await page.waitFor('data.stagePlanSettings?.settings?.criteria?.P02?.weight===100&&data.stagePlanSettings.settings.devLastStage===6');
  assert.equal(await page.eval('return document.querySelector("[data-stage-plan-weight=P02]").parentElement.querySelector("output").textContent'),'100','restoring defaults resets the slider readout');
  // Saved settings reach Planning: with CC ending at 03 no Dev hint is later than 03.
  await page.eval("openSettings('suggestions');document.querySelector('[data-stage-plan-stage=\"devLastStage\"]').value='3';document.querySelector('[data-stage-plan-stage=\"devLastStage\"]').dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#stage-plan-save').click();");
  await page.waitFor('data.stagePlanSettings?.settings?.devLastStage===3');
  await page.eval("view='Planning';render();");
  assert.deepEqual(await page.eval('return [...document.querySelectorAll(".story-panel td[data-col=\\"dev-stage\\"] .suggested-stage-hint .stage-code")].map(e=>e.textContent).filter(s=>s>"2603-03")'),[]);
  await page.eval("openSettings('suggestions');document.querySelector('#stage-plan-defaults').click();document.querySelector('#stage-plan-save').click();");
  await page.waitFor('data.stagePlanSettings?.settings?.devLastStage===6');
  await page.eval("view='Planning';render();");
  assert.equal(await page.eval('return document.querySelectorAll("[data-suggestion-key],#accept-suggestions,.planning-lock").length'),0);
  await page.screenshot(path.join(__dirname,'../artifacts/manual-planning.png'));
  assert.deepEqual(page.errors,[]);
  for(const file of ['/suggestion-engine.js','/suggestion-rules.js','/suggestions.js','/suggestion-settings.js','/suggestion-panel.css'])assert.equal((await fetch(base+file)).status,404,file);
  console.log('PASS: shared eight-column view, suggested stages shown as advice with reasons, an on/off switch, a dialog with no Save as draft, manual Dev save/clear, independent Analysis edit, cancellation, settings reaching Planning, absent earlier modules and controls; no browser errors.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
