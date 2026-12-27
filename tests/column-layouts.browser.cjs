// Column layouts (26 November 2026): "Stages and times" and "Default columns" in Planning's Views menu.
// See docs/superpowers/specs/2026-11-26-stages-and-times-layout-design.md.
const assert = require('node:assert/strict');
const { launch } = require('./cdp-edge.cjs');

const STAGES = ['issue-key', 'summary', 'business-service', 'Analysis Stage', 'Analysis Time', 'dev-stage', 'dev-time', 'Test Stage', 'Test Time'];
const UX = ['UI UX Requirement', 'UI UX Time'];
const FULL = [...STAGES, ...UX];

async function run() {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.size(1400, 900);
    const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';
    const url = `${base}/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning`;
    const open = async () => {
      await page.goto(url);
      await page.waitFor('!document.documentElement.classList.contains("planner-starting") && document.querySelector("#content .hierarchy-table[data-hierarchy-editable=\\"true\\"] table")');
      await page.eval(`document.querySelector('[data-intro-skip]')?.click();`);
    };
    await open();
    await page.eval(`localStorage.removeItem('sp-story-columns'); localStorage.removeItem('sp-bug-mode'); localStorage.removeItem('sp-planning-views');`);
    await open();

    const C = 'window.PIPlannerHierarchyColumns';
    const TABLE = `document.querySelector('#content .hierarchy-table[data-hierarchy-editable="true"] table')`;
    const ids = table => page.eval(`
      const table = ${table};
      return [...table.tHead.rows[0].cells].filter(c => !c.classList.contains('col-hidden'))
        .map(c => c.dataset.extraCol || c.dataset.col).filter(id => id && id !== 'relationship');
    `);
    const shown = () => ids(TABLE);

    // A custom choice first, so Undo has something to bring back.
    await page.eval(`${C}.revealField('Assignee');`);
    assert.equal(await page.eval(`return ${C}.layout();`), '', 'Custom columns are no layout');
    const custom = await shown();
    assert(custom.includes('Assignee') && custom.includes('status') && custom.includes('description'));
    assert.deepEqual(await page.eval(`return ${C}.layouts().map(l => [l.id, l.name]);`), [['default', 'Default columns'], ['stages-times', 'Stages and times']]);

    // 1. Stages and times: the listed columns in the listed order; Status and Description hidden.
    await page.eval(`window.__undo = ${C}.setLayout('stages-times');`);
    assert.equal(await page.eval(`return ${C}.layout();`), 'stages-times');
    assert.deepEqual(await shown(), FULL, 'Sandbox .NET stories need UI/UX, so the UI/UX pair shows');

    // 2. Undo brings back the earlier custom columns exactly.
    await page.eval(`window.__undo();`);
    assert.equal(await page.eval(`return ${C}.layout();`), '');
    assert.deepEqual(await shown(), custom, 'Undo restores the custom columns');
    await page.eval(`${C}.setLayout('stages-times');`);

    // 3. A filter that hides every UI/UX story keeps the pair: it follows all of Planning's stories.
    const plain = await page.eval(`return planningScopeStories().find(s => String(s['UI UX Requirement']).toLowerCase() === 'no need')['Issue Key'];`);
    await page.eval(`columnFilters.set('Issue Key', new Set([${JSON.stringify(plain)}])); render();`);
    assert.equal(await page.eval(`return document.querySelectorAll('#content tr.story-row[data-key]').length > 0;`), true);
    assert.deepEqual(await shown(), FULL, 'Column filters do not decide the UI/UX pair');
    await page.eval(`columnFilters.clear(); render();`);

    // 4. No story needing UI/UX (as after switching team or basket): the pair goes on the next render, and comes back.
    await page.eval(`
      window.__ux = planningScopeStories().map(s => [s, s['UI UX Requirement']]);
      window.__ux.forEach(([s]) => { s['UI UX Requirement'] = 'No Need'; });
      render();
    `);
    assert.deepEqual(await shown(), STAGES, 'Without a UI/UX story the pair is left out');
    await page.eval(`window.__ux.forEach(([s, value]) => { s['UI UX Requirement'] = value; }); render();`);
    assert.deepEqual(await shown(), FULL);

    // 5. The pinned header copy shows the same columns.
    await page.waitFor(`(() => {
      const clone = document.querySelector('.story-floating-header table');
      const cols = t => [...t.tHead.rows[0].cells].filter(c => !c.classList.contains('col-hidden')).map(c => c.dataset.extraCol || c.dataset.col).join();
      return clone?.tHead && cols(clone) === cols(${TABLE});
    })()`);

    // 6. The layout lasts across a reload.
    await open();
    assert.equal(await page.eval(`return ${C}.layout();`), 'stages-times');
    assert.deepEqual(await shown(), FULL);

    // 7. Unticking a column in Columns starts from what is on screen and turns the layout off.
    await page.eval(`document.querySelector('#content .column-chooser-btn').click();`);
    await page.waitFor(`document.querySelector('.column-panel input[data-group="extra"][value="Test Time"]')?.checked === true`);
    assert.equal(await page.eval(`return document.querySelector('.column-panel input[data-group="base"][value="status"]').checked;`), false, 'The panel shows the columns of the layout');
    await page.eval(`document.querySelector('.column-panel input[data-group="extra"][value="Test Time"]').click();`);
    assert.equal(await page.eval(`return ${C}.layout();`), '', 'A manual change turns the layout off');
    assert.deepEqual(await shown(), FULL.filter(id => id !== 'Test Time'));
    await page.eval(`document.body.click();`);

    // 8. The Views menu lists both layouts; picking one keeps filters and offers Undo.
    await page.eval(`columnFilters.set('Dev Stage', new Set(['2603-02'])); render();`);
    await page.eval(`document.querySelector('.flow-views-btn').click();`);
    assert.equal(await page.eval(`return [...document.querySelectorAll('.flow-views-menu [data-flow-layout]')].map(b => b.dataset.flowLayout).join();`), 'default,stages-times');
    assert.match(await page.eval(`return document.querySelector('.flow-views-menu').textContent;`), /Column layouts/);
    assert.equal(await page.eval(`return document.querySelector('.flow-views-menu [data-flow-layout="stages-times"]').getAttribute('aria-pressed');`), 'false');
    const before = await shown();
    await page.eval(`document.querySelector('.flow-views-menu [data-flow-layout="stages-times"]').click();`);
    assert.equal(await page.eval(`return ${C}.layout();`), 'stages-times');
    assert.deepEqual(await shown(), FULL);
    assert.deepEqual(await page.eval(`return [...(columnFilters.get('Dev Stage') || [])];`), ['2603-02'], 'Picking a layout keeps the filters');
    assert.equal(await page.eval(`return !!document.querySelector('.ux-toast[data-toast-id="flow-layout"] .ux-toast-action');`), true, 'A toast offers Undo');
    await page.eval(`document.querySelector('.flow-views-btn').click();`);
    assert.equal(await page.eval(`return document.querySelector('.flow-views-menu [data-flow-layout="stages-times"]').getAttribute('aria-pressed');`), 'true', 'The current layout is checked');
    await page.eval(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));`);
    await page.eval(`document.querySelector('.ux-toast[data-toast-id="flow-layout"] .ux-toast-action').click();`);
    assert.equal(await page.eval(`return ${C}.layout();`), '');
    assert.deepEqual(await shown(), before, 'Undo in the toast restores the columns before');

    // 9. Default columns: the eight standard columns; Ctrl+K offers both layouts.
    await page.eval(`document.querySelector('.flow-views-btn').click();`);
    await page.eval(`document.querySelector('.flow-views-menu [data-flow-layout="default"]').click();`);
    assert.equal(await page.eval(`return ${C}.layout();`), 'default');
    assert.deepEqual(await shown(), ['issue-key', 'summary', 'business-service', 'dev-time', 'dev-stage', 'status', 'description']);
    const commands = await page.eval(`return (window.PIPlannerCommandActions || []).map(a => a.name);`);
    assert(commands.includes('Columns: Stages and times') && commands.includes('Columns: Default columns'), 'Ctrl+K lists both layouts');

    await page.eval(`columnFilters.clear(); localStorage.removeItem('sp-story-columns'); localStorage.removeItem('sp-planning-views');`);
    assert.deepEqual(page.errors, []);
    console.log('Column layouts passed: Stages and times order, UI/UX pair from all stories (not filters), undo, pinned header, reload, manual change, Views menu with filters kept, toast Undo, Default columns, Ctrl+K.');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
