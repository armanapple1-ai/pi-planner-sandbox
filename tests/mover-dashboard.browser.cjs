const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');

(async () => {
  const browser = await chromium.launch({channel:'msedge',headless:true});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    page.on('pageerror', console.error);
    await page.setContent('<div id="host"></div>');
    const asset = file => path.join(__dirname,'../app/web',file);
    await page.addStyleTag({path:asset('mover.css')});
    await page.evaluate(() => {
      window.team = 'Framework';
      window.basket = '2602';
      window.basketLabelOf = number => number === '2604' ? '2604 (CMDB-1002)' : '';
      window.jiraInfo = {};
      window.statusTag = value => value;
      window.calls = [];
      window.api = async (url, body) => {
        calls.push({url,body});
        if (url.endsWith('/children')) return {change:{key:body.key,type:'Change'},children:
          ['team-MobileApp; team-Framework','team-Framework2'].map((team,i)=>({key:'DEV-'+i,type:'Story',team,basket:''}))};
        return {rows:body.team==='Framework'?[{key:'CHG-8',summary:'DEV-23 نمایش اطلاعات مشتری 12',type:'Change',status:'Open',epic:'CHG-9',basket:'2602 (CMDB-1001)'}]:[]};
      };
    });
    await page.addScriptTag({path:asset('mover.js')});
    for (const text of ['<img src=x>', 'این یک پیام خطای فارسی است <img src=x>']) {
      assert.equal(await page.evaluate(text => {
        const el = document.createElement('div');
        el.innerHTML = PIPlannerMover.dashboardText(text);
        return !el.querySelector('img') && el.textContent === text;
      },text),true);
    }
    const mount = () => page.evaluate(() => PIPlannerMover.mount(document.querySelector('#host')));
    await mount();
    await page.click('[data-act=dashboard]');
    const fa = page.locator('.mv-dashboard [lang=fa]');
    assert.equal(await fa.evaluate(el=>getComputedStyle(el).direction),'rtl');
    assert.equal(await fa.locator('bdi').innerText(),'DEV-23');
    assert.match(await fa.innerText(),/۱۲/);
    for (const [name,value] of Object.entries({basket:'2602',epic:'has',storyBasket:'2601'}))
      await page.selectOption('#mv-'+name,value);
    await page.evaluate(()=>window.basket='2604');
    await mount();
    assert.match(await page.locator('.mv-dashboard h2').innerText(),/Basket 2604/);
    assert.deepEqual(await page.evaluate(()=>calls.at(-1).body),{team:'Framework',plannerBasket:'2604',basketLabel:'2604 (CMDB-1002)',basket:'2602',epic:'has',storyBasket:'2601'});
    await page.evaluate(()=>window.team='MobileApp');
    await mount();
    await page.getByText(/No matching parents/).waitFor();
    assert.equal(await page.locator('.mv-dashboard tbody tr').count(),0);
    await page.evaluate(()=>window.team='Framework');
    await mount();
    await page.click('[data-act=dashboard-reset]');
    await page.click('[data-act=dashboard-source]');
    await page.locator('[data-row=DEV-0]').waitFor();
    assert.equal(await page.locator('.mv-row').count(),2);
    assert.equal(await page.locator('input:checked').count(),0);
    await page.click('[data-act=load]');
    assert.equal(await page.locator('.mv-row').count(),2);
    const all = page.locator('[data-act=select-all-cancelled]');
    const picked = page.locator('[data-select]:checked');
    await all.click();
    assert.equal(await picked.count(),2);
    assert.equal(await all.getAttribute('aria-pressed'),'true');
    await all.click();
    assert.equal(await picked.count(),0);
    await page.click('[data-select=DEV-0]');
    await all.click();
    await all.click();
    assert.equal(await picked.count(),1);
    assert.equal(await picked.getAttribute('data-select'),'DEV-0');
    assert.equal(await page.evaluate(()=>calls.some(c=>c.url.endsWith('/move'))),false);
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
