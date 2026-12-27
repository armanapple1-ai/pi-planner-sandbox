const assert = require('node:assert/strict');
const { launch } = require('./cdp-edge.cjs');

async function run() {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    const base = process.env.TEMPORARY_TEST_URL || 'http://127.0.0.1:30';
    await page.size(1365, 763);
    await page.goto(`${base}/planner.html?team=Framework&basket=2603&sandbox=1&view=Planning`);
    await page.waitFor('document.querySelector(".story-panel table.content-fit-columns")');
    await page.eval(`document.querySelector('[data-intro-skip]')?.click();`);
    await page.waitFor(`!document.querySelector('[data-intro-skip]')`);

    const key = 'DEMO-101';
    const field = 'Root Cause Description';
    const selector = `tr.story-row[data-key="${key}"] td[data-extra-col="${field}"]`;
    const cell = `document.querySelector(${JSON.stringify(selector)})`;
    const editor = `${cell}.querySelector('.cell-editor')`;
    const input = `${editor}.querySelector('textarea')`;
    const click = action => page.eval(`${editor}.querySelector('[data-act="${action}"]').click();`);
    const exported = () => page.eval(`
      const view = visibleTableView();
      const column = view.columns.findIndex(col => col.id === ${JSON.stringify(field)});
      return view.rows.find(row => row.key === ${JSON.stringify(key)} && row.level === 0).cells[column];
    `);
    await page.eval(`PIPlannerHierarchyColumns.revealField(${JSON.stringify(field)});`);
    await page.waitFor(`${cell}?.classList.contains('editable-cell')`);
    await page.eval(`
      ${cell}.focus();
      ${cell}.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    `);
    assert.equal(await page.eval(`return ${input} === document.activeElement && !document.querySelector('dialog[open]');`), true);
    assert.equal(await page.eval(`return getComputedStyle(${cell}.querySelector(':scope > .muted')).display;`), 'none');
    assert.ok(await page.eval(`return ${input}.getBoundingClientRect().width >= 160;`), 'The editor should have room for a line of text');

    const cause = 'DEMO-101: درخواست تکراری ثبت شد.\n\nخطای ۴۰۹ در API';
    assert.equal(await page.eval(`return ${input}.lang === 'fa' && getComputedStyle(${input}).direction === 'rtl' && getComputedStyle(${input}).textAlign === 'right';`), true);
    await page.eval(`${input}.value = ${JSON.stringify(cause)};`);
    assert.equal(await exported(), '', 'Text typed before Save draft must stay out of Excel');
    await page.size(420, 640);
    await page.waitFor('innerWidth === 420');
    assert.equal(await page.eval(`return ${input}.value;`), cause);
    assert.equal(await page.eval(`const box = ${input}.getBoundingClientRect(), cellBox = ${cell}.getBoundingClientRect(); return box.width <= cellBox.width;`), true);
    await page.eval(`${input}.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));`);
    await page.waitFor(`${cell}?.classList.contains('is-edited') && !document.querySelector('.cell-editor')`);
    assert.equal(await exported(), cause);
    assert.equal(await page.eval(`const v = ${cell}.querySelector('.root-cause-value'); return getComputedStyle(v).direction === 'rtl' && v.textContent === ${JSON.stringify(cause)};`), true);
    assert.equal(await page.eval(`return document.querySelector('[data-pending-key="${key}"][data-pending-field="${field}"]')?.dataset.pendingField;`), field);

    await page.eval(`${cell}.click(); ${input}.value = 'Unsubmitted replacement';`);
    assert.equal(await exported(), cause);
    await page.eval(`${input}.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));`);
    assert.equal(await page.eval(`return document.activeElement === ${cell} && !document.querySelector('.cell-editor');`), true);
    assert.equal(await exported(), cause);
    await page.eval(`${cell}.click();`);
    await click('revert');
    await page.waitFor(`${cell}?.textContent.includes('افزودن علت ریشه‌ای') && !document.querySelector('.cell-editor')`);
    assert.equal(await exported(), '');
    assert.deepEqual(page.errors, []);
    console.log('Inline Root Cause editor passed: keyboard, narrow layout, Pending, undo, and Excel draft isolation.');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
