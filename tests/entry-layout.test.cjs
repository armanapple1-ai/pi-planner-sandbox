/* Run with node tests/entry-layout.test.cjs. Use the same Playwright/browser
   environment overrides as hierarchy-controls.test.cjs; all API data is fictional. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require(process.env.PIPLANNER_PLAYWRIGHT_MODULE || 'playwright');
const web = path.resolve(__dirname, '../app/web');
const mime = {'.js':'text/javascript', '.css':'text/css', '.html':'text/html',
  '.svg':'image/svg+xml', '.png':'image/png', '.woff2':'font/woff2'};
const viewports = [[1920,1080],[1440,900],[1366,768],[1280,600],[1024,600],
  [900,600],[800,480],[768,1024],[600,320],[568,320],[480,320],
  [320,320],[320,480],[320,568],[375,667],[390,844],[844,390],[280,653],[2560,1440]];

async function measure(page, controls) {
  return page.evaluate(selectors => {
    const root = document.documentElement;
    const outside = selectors.filter(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return rect.width <= 0 || rect.height <= 0 || rect.top < -1 || rect.left < -1 ||
        rect.bottom > innerHeight + 1 || rect.right > innerWidth + 1;
    });
    return {overflow:root.scrollHeight > innerHeight + 1 || root.scrollWidth > innerWidth + 1,
      outside, scrollY, size:[root.scrollWidth,root.scrollHeight]};
  }, controls);
}

async function run() {
  const server = http.createServer(async (req, res) => {
    const file = path.resolve(web, '.' + decodeURIComponent(new URL(req.url, 'http://local').pathname));
    if (!file.startsWith(web + path.sep)) return res.writeHead(403).end();
    try { res.writeHead(200, {'Content-Type':mime[path.extname(file)] || 'application/octet-stream'}).end(await fs.readFile(file)); }
    catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({headless:true, executablePath:process.env.PIPLANNER_BROWSER ||
      (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined)});
    const origin = `http://127.0.0.1:${server.address().port}`;
    const failures = [];
    for (const screen of ['login','choose-team']) {
      const page = await browser.newPage({reducedMotion:'reduce'});
      const errors = [];
      let releasePreview;
      const previewReady = new Promise(resolve => {releasePreview = resolve;});
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        if (url.pathname === '/api/jira/preview') {
          await previewReady;
          return route.fulfill({json:{errorCount:1,errors:[{key:'EXAMPLE-1',error:'Dev Time is not a number'}]}});
        }
        const data = url.pathname === '/api/jira/status' ? {connected:screen !== 'login',config:{},linkTypes:[],mapping:{}} :
          url.pathname === '/api/teams' ? {teams:Array.from({length:30}, (_,i) => `Example ${i+1}`)} :
          url.pathname === '/api/jira/baskets' ? {baskets:[{basket:'2603',label:'2603 (EXAMPLE-1)'}]} :
          url.pathname === '/api/jira/connect' ? {error:'The example account could not sign in. Please check your username and password and try again.'} :
          {permissions:['refresh']};
        return route.fulfill({status:url.pathname === '/api/jira/connect' ? 401 : 200, json:data});
      });
      await page.goto(`${origin}/${screen}.html`);
      await page.locator(screen === 'login' ? '#jira-username' : '#team-combo:enabled').waitFor();
      if (screen === 'choose-team') {
        assert.equal(await page.getByText('Choose a team and planning basket to bring your next plan into focus.').count(), 0);
        assert.equal(await page.getByText('A shared workspace for the work ahead.').count(), 0);
      }
      await page.evaluate(() => document.fonts.ready);
      const controls = screen === 'login' ? ['#jira-username','#jira-password','.entry-primary','.entry-secondary'] :
        ['#team-combo','#planning-basket','#start-planning'];
      for (const scale of [1,1.3]) {
        await page.evaluate(value => document.documentElement.style.setProperty('--site-font-scale', value), scale);
        for (const [width,height] of viewports) {
          await page.setViewportSize({width,height});
          if (process.env.PIPLANNER_ENTRY_SCREENSHOTS && scale === 1 &&
              ((width === 1440 && height === 900) || (width === 320 && height === 480) || (width === 568 && height === 320))) {
            await fs.mkdir(process.env.PIPLANNER_ENTRY_SCREENSHOTS,{recursive:true});
            await page.screenshot({path:path.join(process.env.PIPLANNER_ENTRY_SCREENSHOTS,`${screen}-${width}x${height}.png`)});
          }
          const result = await measure(page, controls);
          if (result.overflow || result.outside.length || result.scrollY) failures.push({screen,scale,width,height,...result});
          if (screen === 'choose-team') {
            await page.locator('#team-combo').click();
            await page.locator('#team-combo').press('End');
            // Navigate to the last option: the list scrolls, the document must not.
            for (let i=0;i<30;i++) await page.locator('#team-combo').press('ArrowDown');
            const menu = await measure(page, [...controls,'#team-options']);
            if (menu.overflow || menu.outside.length || menu.scrollY) failures.push({screen, state:'menu',scale,width,height,...menu});
            await page.locator('#team-combo').press('Escape');
          }
        }
      }
      // Exercise the real sign-in error so feedback cannot push buttons off-screen.
      if (screen === 'login') {
        await page.locator('#jira-username').fill('example');
        await page.locator('#jira-password').fill('fictional-password');
        await page.locator('.entry-primary').click();
        await page.locator('.entry-error:not([hidden])').waitFor();
        for (const [width,height] of viewports) {
          await page.setViewportSize({width,height});
          if (process.env.PIPLANNER_ENTRY_SCREENSHOTS && width === 568) {
            await page.screenshot({path:path.join(process.env.PIPLANNER_ENTRY_SCREENSHOTS,'login-error-landscape.png'),fullPage:true});
          }
          const result = await measure(page, [...controls,'.entry-error']);
          if (result.overflow || result.outside.length || result.scrollY) failures.push({screen,state:'error',width,height,...result});
        }
      } else {
        await page.setViewportSize({width:1440,height:900});
        await page.locator('#team-combo').click();
        await page.locator('#team-combo').press('Enter');
        await page.locator('#start-planning').click();
        await page.locator('#load-steps:not([hidden])').waitFor();
        for (const state of ['loading','error']) {
          if (state === 'error') {
            releasePreview();
            await page.locator('#team-alert:not([hidden])').waitFor();
          }
          for (const [width,height] of viewports) {
            await page.setViewportSize({width,height});
            const result = await measure(page, [...controls,state === 'error' ? '#team-alert' : '#load-steps']);
            if (result.overflow || result.outside.length || result.scrollY) failures.push({screen,state,width,height,...result});
            if (state === 'error') {
              await page.locator('#retry-load').scrollIntoViewIfNeeded();
              if (await page.evaluate(() => scrollY !== 0)) failures.push({screen,state:'retry-scroll',width,height});
            }
          }
        }
      }
      assert.deepEqual(errors, [], `${screen}: browser errors`);
      await page.close();
    }
    assert.deepEqual(failures, [], 'Entry controls must fit without page scrolling');
    console.log(`Entry layouts passed at ${viewports.length} viewport sizes and both normal/130% font sizes, including dropdown keyboard navigation, loading, and sign-in/team errors.`);
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
}
run().catch(error => {console.error(error); process.exitCode = 1;});
