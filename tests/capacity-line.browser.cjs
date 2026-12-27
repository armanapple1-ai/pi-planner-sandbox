const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('node:path');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1703,height:1000}}),errors=[];
  page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
   window.capLineReleased=0;const unobserve=ResizeObserver.prototype.unobserve;
   ResizeObserver.prototype.unobserve=function(target){if(target?.classList?.contains('cap-line-plot'))capLineReleased++;return unobserve.call(this,target)};
  });
  const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30',url=base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning';
  const ready=()=>page.waitForFunction(()=>!document.documentElement.classList.contains('planner-starting')&&document.querySelector('.cap-line-svg'));
  const chart=page.locator('.cap-line'),plot=chart.locator('.cap-line-plot');
  const mode=async name=>{await chart.evaluate(e=>e.scrollIntoView({block:'end'}));await chart.locator(`[data-cap-line-mode="${name}"]`).click()};
  const raw=()=>chart.evaluate(e=>JSON.parse(e.dataset.capLine));
  async function hoverLast(){
   await chart.evaluate(e=>e.scrollIntoView({block:'end'}));
   const at=await plot.evaluate(p=>{p.scrollLeft=p.scrollWidth-p.clientWidth;const svg=p.querySelector('svg'),r=svg.getBoundingClientRect(),w=svg.width.baseVal.value,n=JSON.parse(p.closest('.cap-line').dataset.capLine).stages.length;return{x:r.left+52+(w-68)/n*(n-.5),y:r.top+60}});
   await page.mouse.move(at.x,at.y);await chart.locator('.cap-line-tip').waitFor();
  }
  await page.goto(url);await ready();
  assert.equal(await page.getByText('Sprint capacity',{exact:true}).count(),1);assert.equal(await page.getByText('Basket capacity',{exact:true}).count(),1);
  assert.equal(await page.locator('.cap-line-mode-note').count(),0);assert.equal(await page.getByText('Each sprint on its own',{exact:true}).count(),0);
  assert.deepEqual((await raw()).stages,['2603-01','2603-02','2603-03','2603-04','2603-05','2603-06','2603-07','2603-08']);
  assert.equal(await chart.locator('.cap-line-xsub').count(),8);assert.equal(await page.locator('.capacity-table thead th').count(),9);
  const before=await raw(),originalTotal=before.series[0].planned.reduce((a,b)=>a+b,0);
  await page.evaluate(async()=>{await saveDevelopmentStage(data.stories.find(s=>s['Issue Key']==='DEMO-101'),'2603-08')});await ready();
  const late=await raw();assert.equal(late.series[0].planned[7],24);assert.equal(late.series[0].planned.reduce((a,b)=>a+b,0),originalTotal);
  assert.equal((await page.locator('.capacity-table tbody tr').nth(1).locator('td').last().innerText()).trim(),'24');
  await mode('sprint');await hoverLast();assert.match(await chart.locator('.cap-line-tip').innerText(),/Sprint 8.*2603-08/);assert.match(await chart.locator('.cap-line-tip').innerText(),/24 \/ 0 h/);
  await mode('basket');await hoverLast();assert.match(await chart.locator('.cap-line-tip').innerText(),/running total/);assert.match(await chart.locator('.cap-line-tip').innerText(),new RegExp(`${originalTotal} /`));
  assert.match(await plot.getAttribute('aria-label'),/Basket capacity, running totals/);
  let cases=0;
  for(const width of [1703,987,700])for(const theme of ['modern','standard','dark'])for(const scale of [1,1.3]){
   await page.setViewportSize({width,height:1000});await page.evaluate(({theme,scale})=>{document.documentElement.dataset.theme=theme;document.documentElement.style.setProperty('--site-font-scale',scale);window.dispatchEvent(new Event('resize'))},{theme,scale});
   await page.waitForFunction(()=>{const p=document.querySelector('.cap-line-plot'),h=p.closest('.cap-line');return Number(h.dataset.drawnWidth)===Math.round(p.clientWidth)});
   await hoverLast();const bounds=await plot.boundingBox(),tip=await chart.locator('.cap-line-tip').boundingBox();assert(tip.x>=bounds.x-1&&tip.x+tip.width<=bounds.x+bounds.width+1);assert.equal(await chart.locator('.cap-line-xsub').count(),8);cases++;
  }
  await mode('sprint');await page.evaluate(()=>{const entry=capacityEntry('2603-07','Framework','java');entry.status='unknown';entry.hours=null;render()});await ready();assert.equal((await raw()).series[0].capacity[6],null);
  await mode('basket');await hoverLast();assert.match(await chart.locator('.cap-line-tip-row').first().innerText(),/unknown/);assert.equal(await chart.locator('.cap-line-tip-row').first().locator('.cap-line-tip-over,.cap-line-tip-spare').count(),0);
  await page.reload();await ready();assert.equal(await chart.locator('[data-cap-line-mode="basket"]').getAttribute('aria-pressed'),'true');
  await page.evaluate(()=>localStorage.setItem('pi-planner-capacity-line-mode','cumulative'));await page.reload();await ready();assert.equal(await chart.locator('[data-cap-line-mode="basket"]').getAttribute('aria-pressed'),'true','Legacy cumulative preference maps to Basket capacity');
  await page.evaluate(()=>{
   data.teamGroups={...data.teamGroups,Payments:'Test'};
   data.stories.push({'Issue Key':'TEST-800','Team':'Payments','Basket':'2603','Summary':'Test workload','Test Stage':'2603-08','Test Time':12,'Dev Time':999,'Status':'Open','Source':'Jira'});
   team='Payments';render();
  });await ready();assert.equal((await raw()).stages.length,8);assert.equal((await raw()).series.length,1);assert.equal((await raw()).series[0].planned[7],12,'Test team uses Test Time, not Dev Time');
  const strip=()=>page.evaluate(()=>[...document.querySelectorAll('.capacity-sidebar [data-capacity-key]')].map(e=>[e.dataset.capacityKey,e.querySelector('.capacity-mini-hours')?.textContent.trim()]));
  const testStrip=await strip();assert.deepEqual(testStrip.map(r=>r[0]),['2603-01','2603-02','2603-03','2603-04','2603-05','2603-06','2603-07','2603-08'],'Test team strip shows 01–08');
  assert.match(testStrip[7][1],/^12 \//,'Test team stage 08 bar counts Test Time');assert.equal(await page.locator('.capacity-sidebar .basket-total').count(),1,'All box stays after the eight stages');
  await page.waitForFunction(()=>/Total Test Time/.test(document.querySelector('[data-hierarchy-total]')?.textContent||''));
  await page.evaluate(()=>{data.teamGroups={...data.teamGroups,Payments:'Development'};render()});await ready();assert.deepEqual((await strip()).map(r=>r[0]).slice(-1),['2603-06'],'Development team strip still stops at 06 in basket 2603');
  await page.waitForFunction(()=>/Total Dev Time/.test(document.querySelector('[data-hierarchy-total]')?.textContent||''));
  await page.evaluate(()=>{data.teamGroups={...data.teamGroups,Payments:'Test'};render()});await ready();
  assert(await page.evaluate(()=>capLineReleased>0),'Removed charts release their resize observers');
  await page.evaluate(()=>{team='Framework';render()});await ready();await mode('sprint');await page.setViewportSize({width:1703,height:1000});await page.evaluate(()=>{document.documentElement.dataset.theme='modern';document.documentElement.style.setProperty('--site-font-scale',1)});await chart.evaluate(e=>e.scrollIntoView({block:'end'}));await page.screenshot({path:path.resolve(__dirname,'../artifacts/capacity-all-eight-stages.png')});
  assert.deepEqual(errors,[]);
  console.log(`PASS: eight chart/table stages; stage-8 save appears and preserves basket sum; sprint/basket math and labels; ${cases} theme/viewport/font tooltip cases; unknown capacity, saved/legacy mode, test-team workload, resize cleanup; no browser errors or Jira publication.`);
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
