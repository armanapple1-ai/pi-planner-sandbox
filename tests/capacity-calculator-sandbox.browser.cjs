const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {launch}=require('./cdp-edge.cjs');
const read=name=>fs.readFileSync(path.join(__dirname,'../app/web',name),'utf8');
const server=http.createServer((req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end(req.url.startsWith('/planner.html')?'<h1>Live Jira calculator</h1>':
    '<!doctype html><section id="host"></section><a id="ordinary" href="/planner.html">Planning</a><script>'+read('demo.js')+'</script><script>'+read('capacity-calculator.js')+'</script>');
});
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const browser=await launch();
  try{
    const page=await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/?sandbox=1`);
    await page.eval(`PIPlannerCapacityCalculator.mount(document.querySelector('#host'),{team:'Framework',basket:'2603',snapshot:null})`);
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    assert.equal(await page.eval('return document.querySelector("#cc-total").value'),'800');
    assert.ok(await page.eval('return document.querySelectorAll(".cc-team-plan-input").length>0'),'sandbox shows editable Plannable inputs');
    await page.eval('const i=document.querySelectorAll(".cc-team-plan-input")[0]; const prev=Number(i.value); i.value="0.5"; i.dispatchEvent(new Event("input",{bubbles:true})); window.__prevPlan=prev;');
    assert.notEqual(await page.eval('return document.querySelector("#cc-total").value'),'800','editing Plannable scales sandbox Capacity');
    await page.eval('document.querySelector("#cc-apply").click()');
    await page.waitFor('!!document.querySelector("[data-confirm-apply]")');
    assert.match(await page.eval('return document.querySelector("#cc-jira-review").textContent'),/Resource Plannable/);
    await page.eval('document.querySelector("[data-confirm-apply]").click()');
    await page.waitFor('/sandbox coefficients and Plannable/.test(document.querySelector("#cc-jira-status").textContent)');
    assert.match(await page.eval('return document.querySelector("#cc-source").textContent'),/Fictional capacity, not your Jira data/);
    assert.equal(await page.eval('return new URL(document.querySelector("#ordinary").href).searchParams.get("sandbox")'),'1','ordinary links preserve sandbox');
    assert.equal(await page.eval('return new URL(document.querySelector("#cc-live").href).searchParams.has("sandbox")'),false,'explicit live link is not rewritten');
    await page.eval('document.querySelector("#cc-live").click()');
    await page.waitFor('location.pathname==="/planner.html"');
    assert.equal(await page.eval('return new URL(location.href).searchParams.has("sandbox")'),false,'click leaves sandbox');
    assert.equal(await page.eval('return new URL(location.href).searchParams.get("view")'),'Capacity calculator');
    assert.deepEqual(page.errors,[]);
    console.log('calculator sandbox passed: sample read, clear source, ordinary link isolation, explicit live exit');
  }finally{await browser.close();await new Promise(r=>server.close(r));}
})().catch(error=>{console.error(error);process.exitCode=1;});
