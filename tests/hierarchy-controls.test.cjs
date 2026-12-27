/* Browser regression: npm install --prefix <temporary-directory> playwright
 * PIPLANNER_PLAYWRIGHT_MODULE may point to that installation's playwright module.
 * PIPLANNER_BROWSER may select a Chromium executable. Only fictional sandbox data is used.
 * Run: node tests/hierarchy-controls.test.cjs */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require(process.env.PIPLANNER_PLAYWRIGHT_MODULE || 'playwright');
const web = path.resolve(__dirname, '../app/web');
const mime = {'.js':'text/javascript', '.css':'text/css', '.html':'text/html',
  '.svg':'image/svg+xml', '.png':'image/png', '.woff2':'font/woff2'};
const main = '.planning-main .hierarchy-table';
const table = `${main} .story-hierarchy-surface > table.story-hierarchy-table`;
const rootToggle = `${table} tr.story-row[data-key="DEV-900000"] [data-dependency-toggle]`;

async function settle(page) {
  await page.evaluate(async () => {
    await PIPlannerStoryHierarchy.pendingTransition;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function run() {
  const server = http.createServer(async (req, res) => {
    const file = path.resolve(web, '.' + decodeURIComponent(new URL(req.url, 'http://local').pathname));
    if (!file.startsWith(web + path.sep)) return res.writeHead(403).end();
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, {'Content-Type':mime[path.extname(file)] || 'application/octet-stream'}).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    const localChrome = process.platform === 'win32'
      ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined;
    browser = await chromium.launch({headless:true, executablePath:process.env.PIPLANNER_BROWSER || localChrome});
    const page = await browser.newPage({viewport:{width:1440,height:950}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await page.goto(`${origin}/planner.html?sandbox=1`);
    assert.equal(await page.evaluate(() => window.PIPlannerReady), true);
    await page.evaluate(() => {
      // Exercise all 24 groups together and provide the badge used by the focus check.
      planningPages.size = 0;
      const base = {...data.stories[0], 'Hierarchy Tags': [{kind:'data-tag', icon:'info', tone:'info', label:'Fixture indicator'}]};
      const stories = [], dependencies = [];
      for (let i = 0; i < 120; i++) {
        const id = 'DEV-' + (900000+i), before = 'DEV-' + (910000+i), after = 'DEV-' + (920000+i);
        const ancestor = 'DEV-' + (930000+i);
        stories.push({...base, 'Issue Key':id, Team:team, Teams:[team], Basket:basket,
          Change:'CHG-' + (800000+Math.floor(i/5)), 'Change Summary':'Performance group '+Math.floor(i/5),
          Summary:'Performance story '+i, Predecessor:before, Successor:after,
          'Dev Time':4, 'Dev Stage':'', 'Planning Locked':false});
        dependencies.push(
          {...base, 'Issue Key':before, Summary:'Predecessor '+i, Predecessor:ancestor, Successor:id},
          {...base, 'Issue Key':after, Summary:'Successor '+i, Predecessor:id, Successor:''},
          {...base, 'Issue Key':ancestor, Summary:'Ancestor '+i, Predecessor:'', Successor:before});
      }
      data = {...data, stories, dependencies, fullView:false};
      group = 'Change'; collapsed.clear(); expandedDependencies.clear();
      selected = stories[0]['Issue Key']; render();
      window.__hierarchyFixture = {
        data:JSON.stringify(data), side:document.querySelector('.planning-side'),
        capacity:document.querySelector('.planning-main > .capacity'),
        table:document.querySelector('.planning-main .story-hierarchy-surface > table.story-hierarchy-table'),
        renders:0, rowUpdates:0
      };
      const full = render, rows = renderPlanningHierarchy;
      render = function(...args) { window.__hierarchyFixture.renders++; return full(...args); };
      renderPlanningHierarchy = function(...args) { window.__hierarchyFixture.rowUpdates++; return rows(...args); };
    });
    await settle(page);
    const timings = {};
    for (const action of ['collapse','expand']) {
      const start = Date.now();
      await page.evaluate(({main,action}) => {
        window.__hierarchyFixture.rowUpdates = 0;
        document.querySelector(`${main} [data-hierarchy-groups="${action}"]`).click();
      }, {main,action});
      await settle(page);
      timings[action] = Date.now()-start;
      assert.equal(await page.locator(`${table} > tbody > tr.story-row`).count(), action === 'expand' ? 120 : 0);
      assert.equal(await page.evaluate(() => window.__hierarchyFixture.rowUpdates), 1);
      assert.equal(await page.locator(`${main} .group-collapse[aria-expanded="${action === 'expand'}"]`).count(), 24);
      assert.equal(await page.evaluate(action => document.activeElement ===
        document.querySelector(`[data-dependency-layer="${action}"]`), action), true);
    }
    const start = Date.now();
    await page.locator(rootToggle).evaluate(button => button.click());
    await settle(page);
    timings.individual = Date.now()-start;
    assert.equal(await page.locator(`${table} > tbody > tr.dependency-column-row`).count(), 2);
    assert.equal(await page.locator(rootToggle).getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator(rootToggle).evaluate(button => button === document.activeElement), true);
    await page.locator(rootToggle).press('ArrowLeft');
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.dependency-column-row`).count(), 0);
    await page.locator(rootToggle).press('ArrowRight');
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.dependency-column-row`).count(), 2);

    // Layer actions still open exactly one level, including nested predecessors.
    await page.locator('[data-dependency-layer="expand"]').evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.dependency-column-row`).count(), 240);
    await page.locator('[data-dependency-layer="expand"]').evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.dependency-column-row`).count(), 360);
    // Once the deepest layer is open, neither control redraws the table again.
    const updates = await page.evaluate(() => window.__hierarchyFixture.rowUpdates);
    await page.locator(`${main} [data-hierarchy-groups="expand"]`).evaluate(button => button.click());
    await page.locator('[data-dependency-layer="expand"]').evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.evaluate(() => window.__hierarchyFixture.rowUpdates), updates);
    await page.locator('[data-dependency-layer="collapse"]').evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.dependency-column-row`).count(), 240);
    await page.locator('[data-dependency-layer="collapse"]').evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.dependency-column-row`).count(), 0);

    assert.deepEqual(await page.evaluate(() => {
      const f = window.__hierarchyFixture;
      return {renders:f.renders, data:JSON.stringify(data) === f.data,
        side:document.querySelector('.planning-side') === f.side,
        capacity:document.querySelector('.planning-main > .capacity') === f.capacity,
        table:document.querySelector('.planning-main .story-hierarchy-surface > table.story-hierarchy-table') === f.table};
    }), {renders:0,data:true,side:true,capacity:true,table:true});

    // Newly inserted controls retain their editing and indicator behavior.
    await page.locator(`${main} .group-collapse`).first().evaluate(button => button.click());
    await settle(page);
    await page.locator(`${main} .group-collapse`).first().evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.locator(`${table} tr.story-row[data-key="DEV-900000"] .stage`).evaluate(async control => {
      const save = saveDevelopmentStage;
      let saved;
      saveDevelopmentStage = async (story,value) => { saved = [story['Issue Key'],value]; };
      control.value = control.options[1].value;
      control.dispatchEvent(new Event('change', {bubbles:true}));
      saveDevelopmentStage = save;
      return saved?.[0] === 'DEV-900000';
    }), true);
    const badge = page.locator(`${table} tr.story-row [data-story-indicator-tooltip]`).first();
    await badge.focus();
    assert.equal(await page.locator('#story-indicator-tooltip').count(), 1);

    // A subsequent full redraw still reconciles correctly, with sorting and filters.
    await page.evaluate(() => {
      columnFilters.set('Dev Time',new Set(['4']));
      columnSort = {field:'Issue Key',dir:-1}; render();
    });
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.story-row`).count(), 120);
    await page.locator(`${main} [data-hierarchy-groups="collapse"]`).evaluate(button => button.click());
    await settle(page);
    await page.locator(`${main} [data-hierarchy-groups="expand"]`).evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.story-row`).first().getAttribute('data-key'), 'DEV-900119');
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.locator(rootToggle).evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.locator(rootToggle).getAttribute('aria-expanded'), 'true');
    await page.evaluate(() => {
      columnFilters.set('Issue Key',new Set(['DEV-900005'])); render();
    });
    await settle(page);
    await page.locator(`${main} [data-hierarchy-groups="collapse"]`).evaluate(button => button.click());
    await settle(page);
    await page.locator(`${main} [data-hierarchy-groups="expand"]`).evaluate(button => button.click());
    await settle(page);
    assert.equal(await page.locator(`${table} > tbody > tr.story-row`).count(), 1);
    assert.equal(await page.locator(`${table} > tbody > tr.story-row`).first().getAttribute('data-key'), 'DEV-900005');
    assert.deepEqual(errors, []);
    console.log('Hierarchy controls passed: bulk, individual, layers, keyboard, focus, editing, filters, reduced motion.');
    console.log('120 stories / 24 groups, observed milliseconds:', timings);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
