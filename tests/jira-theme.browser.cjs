// Settings → Appearance → Jira: Modern's interface with compact rows and a Jira-style story tree.
// Modern (and every other theme) keeps the original rows: the dependency toggle in the Relationship
// column, wrapping rows and text type tags. Switching theme in Settings applies when Planning redraws.
const assert=require('node:assert/strict');
const {launch}=require('./cdp-edge.cjs');
const base=process.env.TEMPORARY_TEST_URL||'http://127.0.0.1:30';
const state=`
 const t=[...document.querySelectorAll('.story-panel table.story-hierarchy-table:not(.story-floating-clone)')].find(t=>!t.closest('.dependency-ghosts'));
 const plain=[...t.tBodies[0].rows].find(r=>r.matches('tr.story-row:not(.current)')&&!r.querySelector('.selected-tag,.draft-state,.stage-plan-hint,.suggested-stage'));
 const icon=t.querySelector('td.story-summary > .issue-type-tag.type-story');
 return {theme:document.documentElement.dataset.theme,appearance:document.documentElement.dataset.appearance||'',
  relToggles:t.querySelectorAll('td[data-col="relationship"] [data-dependency-toggle]').length,
  treeToggles:t.querySelectorAll('td.summary > .hierarchy-tree-toggle [data-dependency-toggle]').length,
  compact:t.classList.contains('density-compact'),rowHeight:Math.round(plain.getBoundingClientRect().height),
  iconWidth:icon?Math.round(icon.getBoundingClientRect().width):0,rails:t.querySelectorAll('.dependency-key-rails').length};`;
const ready='document.querySelector(".story-panel tr.story-row[data-key]")&&typeof render==="function"';
async function pickTheme(page,value){
  // Settings → Appearance → Theme, as a person would, then back to Planning through the rail.
  await page.eval(`document.querySelector('.rail [data-view="Settings"]').click();`);
  await page.waitFor(`[...document.querySelectorAll('button,a,[data-settings-section]')].some(b=>b.textContent.trim().startsWith('Appearance'))`,15000);
  await page.eval(`[...document.querySelectorAll('button,a,[data-settings-section]')].find(b=>b.textContent.trim().startsWith('Appearance'))?.click();`);
  await page.waitFor('document.querySelector("[data-theme-select]")',15000);
  await page.eval(`const s=document.querySelector('[data-theme-select]');s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('change',{bubbles:true}));`);
  await page.eval(`document.querySelector('.rail [data-view="Planning"]').click();`);
  await page.waitFor(ready,20000);
  await page.eval('await new Promise(r=>setTimeout(r,1200))');
}
(async()=>{
  const browser=await launch();
  try{
    const page=await browser.newPage();await page.size(1420,900);
    await page.goto(base+'/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning',25000);
    await page.waitFor(ready,25000);
    await page.eval('await new Promise(r=>setTimeout(r,1500))');
    // 1. Modern (the default) uses compact rows by default while keeping the Relationship toggle and text tags.
    const modern=await page.eval(state);
    assert.equal(modern.theme,'modern');assert.equal(modern.appearance,'');
    assert.ok(modern.relToggles>0,'Modern keeps the toggle in the Relationship column: '+JSON.stringify(modern));
    assert.equal(modern.treeToggles,0,'Modern has no tree toggle in Summary');
    assert.equal(modern.compact,true,'Modern rows are compact by default');
    assert.equal(modern.iconWidth,0,'Modern shows no Story tag on a plain Story: '+modern.iconWidth);
    assert.equal(await page.eval(`document.querySelector('.column-chooser-btn')?.click();await new Promise(r=>setTimeout(r,300));const box=document.querySelector('input[data-group="density"]');const checked=!!box?.checked;document.querySelector('.column-panel')?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return checked;`),true,'Modern defaults Compact rows to checked');
    // 2. Jira: compact rows and the tree in Summary, on the same Modern interface.
    await pickTheme(page,'jira');
    const jira=await page.eval(state);
    assert.equal(jira.theme,'modern','Jira keeps the Modern interface layer');assert.equal(jira.appearance,'jira');
    assert.equal(jira.relToggles,0,'Jira moves the toggle out of the Relationship column');
    assert.equal(jira.treeToggles,modern.relToggles,'every toggle moves into Summary: '+JSON.stringify(jira));
    assert.equal(jira.compact,true,'Jira rows are compact');
    assert.equal(jira.rowHeight,32,'a plain Jira row is one 32px line');
    assert.equal(jira.iconWidth,16,'Jira shows a 16px issue type icon');
    assert.equal(await page.eval('return window.PIPlannerThemes.statusLabel().startsWith("Jira")'),true);
    // 3. Back to Modern: Relationship toggle returns and compact rows remain the default.
    await pickTheme(page,'modern');
    const back=await page.eval(state);
    assert.deepEqual({rel:back.relToggles,tree:back.treeToggles,compact:back.compact,appearance:back.appearance},{rel:modern.relToggles,tree:0,compact:true,appearance:''});
    console.log('jira theme: ok',JSON.stringify({modern,jira}));
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exit(1);});
