const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
// Each card's own toggle is hidden in the Planning strip, where one control opens every card; measure the visible ones.
async function assertAlignedAllocationButtons(page) {
 const tops = await page.eval(`return [...document.querySelectorAll('[data-allocation-toggle]')].filter(button => button.getClientRects().length).map(button => button.getBoundingClientRect().top);`);
 if (!tops.length) return;
 assert(Math.max(...tops) - Math.min(...tops) < 1, `Allocation buttons should share a row. Top positions: ${tops.join(', ')}`);
}
(async()=>{const browser=await launch();try{
 const page=await browser.newPage();await page.size(1703,764);
 const url=(process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:8030')+'/planner.html?team=Framework&basket=2603&sandbox=1';
 await page.goto(url);await page.waitFor('document.querySelectorAll("[data-sprint-allocation]").length===6');
 await page.eval(`document.querySelector('[data-intro-skip]')?.click();`);
 assert.equal(await page.eval(`return document.querySelectorAll('[data-sprint-bugs]').length;`),0);
 assert(await page.eval(`return [...document.querySelectorAll('[data-sprint-allocation]')].every(el=>el.closest('.framework-sprint')?.dataset.capacityKey===el.dataset.allocationStage && el.querySelector('.sprint-allocation-details').hidden);`));
 await assertAlignedAllocationButtons(page);
 await page.eval(`window.boxApiCalls=[];window.capacityGroups=[];const original=api;window.originalBoxApi=original;api=async function(url,body,...args){if(body?.allocationStage){boxApiCalls.push(body.allocationStage);capacityGroups.push(body.capacityGroup||null);}return original(url,body,...args);};document.querySelector('[data-allocation-stage="2603-01"] [data-allocation-toggle]').click();`);
 await page.waitFor(`document.querySelector('[data-allocation-stage="2603-01"] .sprint-allocation-legend')`);
 assert(await page.eval(`return document.querySelector('[data-allocation-stage="2603-01"]').innerText.includes('Story 64h') && document.querySelector('[data-allocation-stage="2603-02"] .sprint-allocation-details').hidden;`));
 await page.eval(`document.querySelector('[data-allocation-stage="2603-02"] [data-allocation-toggle]').click();`);
 await page.waitFor(`document.querySelector('[data-allocation-stage="2603-02"] .sprint-allocation-legend')`);
 assert(await page.eval(`return document.querySelector('[data-allocation-stage="2603-02"]').innerText.includes('Story 176h') && !document.querySelector('[data-allocation-stage="2603-01"] .sprint-allocation-details').hidden;`));
 assert(await page.eval(`const box=document.querySelector('[data-allocation-stage="2603-02"]');return box.innerText.includes('Buffer 20h') && !box.innerText.includes('Task') && !box.innerText.includes('Incomplete') && !box.querySelector('.sprint-allocation-foot') && !box.innerText.includes('Sample data');`));
 await page.eval(`document.querySelector('[data-allocation-stage="2603-01"] [data-allocation-toggle]').click();document.querySelector('[data-allocation-stage="2603-01"] [data-allocation-toggle]').click();`);
 assert.deepEqual(await page.eval(`return boxApiCalls;`),['2603-01','2603-02']);
 await page.eval(`document.querySelector('[data-allocation-stage="2603-01"] [data-allocation-toggle]').click();`);
 assert.equal(await page.eval(`return document.querySelector('[data-allocation-stage="2603-01"] [data-allocation-toggle][aria-expanded="false"]').innerText.trim();`),'Allocation');
 assert(await page.eval(`return document.querySelector('[data-allocation-stage="2603-01"] .sprint-allocation-details').hidden && !document.querySelector('[data-allocation-stage="2603-02"] .sprint-allocation-details').hidden;`));
 // One control opens every sprint's allocation, reading each sprint not read yet once, and closes them all again.
 assert.equal(await page.eval(`return document.querySelectorAll('[data-allocation-toggle-all]').length;`),1);
 await page.eval(`document.querySelector('[data-allocation-toggle-all]').click();`);
 await page.waitFor(`[...document.querySelectorAll('[data-sprint-allocation]')].every(el=>el.querySelector('.sprint-allocation-legend'))`);
 assert.deepEqual(await page.eval(`return [...boxApiCalls].sort();`),['2603-01','2603-02','2603-03','2603-04','2603-05','2603-06']);
 const groups=await page.eval('return capacityGroups;');
 assert.deepEqual(groups.slice(0,2),[null,null]);
 assert.match(groups[2],/^[0-9a-f]{32}$/);
 assert.equal(new Set(groups.slice(2)).size,1);
 assert.equal(await page.eval(`return document.querySelector('[data-allocation-toggle-all]').getAttribute('aria-pressed');`),'true');
 await page.eval(`document.querySelector('[data-allocation-toggle-all]').click();`);
 assert(await page.eval(`return [...document.querySelectorAll('[data-sprint-allocation]')].every(el=>el.querySelector('.sprint-allocation-details').hidden);`));
 await assertAlignedAllocationButtons(page);
 for(const width of [987,600]){await page.size(width,764);await assertAlignedAllocationButtons(page);assert(await page.eval(`return [...document.querySelectorAll('[data-sprint-allocation]')].every(el=>el.scrollWidth<=el.clientWidth+1);`));}
 await page.size(1703,764);await page.screenshot('C:/Users/donya/AppData/Local/Temp/pi-planner-per-box-capacity.png');
 await page.goto(url.replace('Framework','Payments'));await page.waitFor('document.querySelectorAll("[data-sprint-allocation]").length===6');
 assert(await page.eval(`return [...document.querySelectorAll('[data-sprint-allocation]')].every(el=>el.parentElement.dataset.capacityKey===el.dataset.allocationStage);`));
 await page.eval(`document.querySelector('[data-allocation-toggle]').click();`);await page.waitFor('document.querySelector(".sprint-allocation-legend")');
 await assertAlignedAllocationButtons(page);
 await page.eval(`localStorage.setItem('sandbox:pi-planner-planning-layout', 'sidebar');`);
 await page.goto(url);await page.waitFor('document.querySelectorAll("[data-sprint-allocation]").length===6');
 const sidebarCardTops = await page.eval(`return [...document.querySelectorAll('.capacity-mini-bars > [data-capacity-key]')].map(card => card.getBoundingClientRect().top);`);
 assert(sidebarCardTops.length > 1 && sidebarCardTops.every((top, index) => !index || top > sidebarCardTops[index - 1]), 'Desktop sidebar cards should stack vertically');
 await page.size(600,764);
 await assertAlignedAllocationButtons(page);
 assert.deepEqual(page.errors,[]);console.log('Per-box allocations: correct parent/stage, independent disclosures and values, lazy cached reads, responsive layout, Framework/Payments passed.');
}finally{await browser.close();}})().catch(e=>{console.error(e);process.exitCode=1});
