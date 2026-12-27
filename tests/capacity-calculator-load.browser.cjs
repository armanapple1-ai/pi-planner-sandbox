const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {launch}=require('./cdp-edge.cjs');
const source=fs.readFileSync(path.join(__dirname,'../app/web/capacity-calculator.js'),'utf8');
const css=fs.readFileSync(path.join(__dirname,'../app/web/capacity-calculator.css'),'utf8');
const server=http.createServer((req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end('<!doctype html><style>body{font:14px Arial;padding:24px;color:#172b4d}button{border:1px solid #ddd;border-radius:6px;background:white}'+css+'</style><h1>Capacity calculator</h1><section id="host" class="cc-embedded"></section><script>'+source+'</script>');
});
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const browser=await launch();
  try{
    const page=await browser.newPage();
    await page.size(1120,900);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.eval(`
      window.recorded={key:'TEAM-1',total:1008,coefs:{tsr:.9,basketBug:0,bug:0,buffer:.1},hours:{tsr:907.2,basketBug:0,bug:0,buffer:100.8}};
      window.calls=[];window.pending=[];window.defer=false;window.fail=false;
      localStorage.setItem('sp-capacity-calc',JSON.stringify({total:1296,coefs:{tsr:.7,basketBug:.2,bug:0,buffer:.1},start:{total:1296,coefs:{tsr:.7,basketBug:.2,bug:0,buffer:.1}}}));
      window.fetch=async(url,options)=>{
        calls.push({url,body:JSON.parse(options.body)});
        if(defer)return new Promise(resolve=>pending.push(resolve));
        return {ok:!fail,json:async()=>fail?{error:'Jira unavailable'}:structuredClone(recorded)};
      };
      window.mount=(team='Framework',basket='2603')=>PIPlannerCapacityCalculator.mount(document.querySelector('#host'),{team,basket,snapshot:{resourceKey:'TEAM-1',tsrCapacity:120,people:[{name:'Sara',plannable:1},{name:'Ali',plannable:.5}]}});
      window.values=()=>({total:document.querySelector('#cc-total').value,coefs:[...document.querySelectorAll('.cc-coef')].map(e=>e.value),hours:[...document.querySelectorAll('.cc-hours')].map(e=>e.value)});
      window.edit=(selector,value)=>{const input=document.querySelector(selector);input.value=value;input.dispatchEvent(new Event('input'));};
      mount();
    `);
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    assert.deepEqual(await page.eval('return values()'),{total:'1008',coefs:['0.9','0','0','0.1'],hours:['907.2','0','0','100.8']},'reported Jira values replace browser draft');
    assert.deepEqual(await page.eval('return calls'),[{url:'/api/jira/calculator/load',body:{team:'Framework',basket:'2603'}}]);
    assert.equal(await page.eval('return document.querySelector("#cc-sum-hours").textContent'),'1008 h');
    assert.equal(await page.eval('return !!document.querySelector("[data-use-tsr]")'),false,'never infer total from saved TSR and a draft coefficient');
    assert.equal(await page.eval('return document.querySelector(".cc-team-foot").lastElementChild.textContent'),'907.2 h');
    await page.eval('edit("#cc-total",1200)');
    assert.equal(await page.eval('return values().hours[0]'),'1080');
    assert.match(await page.eval('return document.querySelector("#cc-source").textContent'),/estimates/);
    await page.eval('document.querySelector("#cc-reset").click()');
    assert.equal(await page.eval('return values().total'),'1008');
    // Editable Plannable: editing Ali (0.5 -> 1.0) scales Capacity from 1008 to 1344 and keeps focus.
    assert.deepEqual(await page.eval('return [...document.querySelectorAll(".cc-team-plan-input")].map(e=>e.value)'),['1','0.5']);
    await page.eval('const i=document.querySelectorAll(".cc-team-plan-input")[1]; i.focus(); i.value="1"; i.dispatchEvent(new Event("input",{bubbles:true}));');
    assert.equal(await page.eval('return document.activeElement===document.querySelectorAll(".cc-team-plan-input")[1]'),true,'input keeps focus while editing');
    assert.equal(await page.eval('return document.querySelector("#cc-total").value'),'1344');
    assert.equal(await page.eval('return document.querySelector("#cc-team-total-plan").textContent'),'2');
    // Out-of-range Plannable (>1) flags invalid and disables Apply.
    await page.eval('const i=document.querySelectorAll(".cc-team-plan-input")[1]; i.value="1.5"; i.dispatchEvent(new Event("input",{bubbles:true}));');
    assert.equal(await page.eval('return document.querySelector("#cc-apply").matches(":disabled")'),true);
    assert.match(await page.eval('return document.querySelector("#cc-team-error").textContent'),/between 0 and 1/);
    await page.eval('document.querySelector("#cc-reset").click()');
    assert.equal(await page.eval('return values().total'),'1008');
    assert.deepEqual(await page.eval('return [...document.querySelectorAll(".cc-team-plan-input")].map(e=>e.value)'),['1','0.5']);
    await page.eval('edit(".cc-coef",.8);document.querySelector("#cc-reload").click()');
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    assert.equal(await page.eval('return values().coefs[0]'),'0.9','reload replaces estimates');
    assert.equal(await page.eval('return JSON.parse(localStorage.getItem("sp-capacity-calc")).total'),1296,'team values never overwrite standalone draft');

    await page.eval('recorded.hours.buffer=77.3;recorded.hours.bug=null;mount()');
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    assert.deepEqual(await page.eval('return values().hours'),['907.2','0','','77.3'],'recorded inconsistent and empty fields are preserved');
    assert.match(await page.eval('return document.querySelector("#cc-check").textContent'),/check Jira hours/);
    await page.eval('edit("tr[data-id=bug] .cc-hours",0);edit("tr[data-id=buffer] .cc-coef",.1)');
    assert.deepEqual(await page.eval('return values().hours'),['907.2','0','0','100.8'],'explicit edits project hours even when the coefficient stays the same');
    await page.eval('edit("#cc-total",1100);document.querySelector("#cc-reset").click()');
    assert.deepEqual(await page.eval('return values().hours'),['907.2','0','','77.3'],'reset restores recorded values');

    await page.eval('fail=true;mount()');
    await page.waitFor('document.querySelector("#cc-source").textContent.includes("unavailable")');
    assert.equal(await page.eval('return values().total'),'','failed reads never show default values');
    assert.equal(await page.eval('return document.querySelector("#cc-apply").matches(":disabled")'),true);
    await page.eval('fail=false;document.querySelector("#cc-reload").click()');
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    assert.equal(await page.eval('return values().total'),'1008','retry recovers');

    await page.eval('defer=true;mount("Framework","2603");mount("Payments","2604")');
    await page.eval(`pending[1]({ok:true,json:async()=>({...recorded,key:'TEAM-2',total:2000})})`);
    await page.waitFor('document.querySelector("#cc-total").value==="2000"');
    await page.eval('pending[0]({ok:true,json:async()=>recorded})');
    await page.eval('return new Promise(resolve=>setTimeout(resolve,40))');
    assert.equal(await page.eval('return values().total'),'2000','late response from another team/basket is ignored');
    assert.match(await page.eval('return document.querySelector("#cc-source").textContent'),/Payments · Basket 2604 · TEAM-2/);

    await page.eval('defer=false;recorded.hours={tsr:907.2,basketBug:0,bug:0,buffer:100.8};mount()');
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    await page.screenshot(path.join(__dirname,'../artifacts/capacity-calculator-jira-values.png'));
    assert.deepEqual(page.errors,[]);
    assert.equal(await page.eval('return calls.every(c=>c.url.endsWith("/load"))'),true,'all load/edit/reset/retry actions are read-only');
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.eval('PIPlannerCapacityCalculator.mount(document.querySelector("#host"))');
    assert.equal(await page.eval('return document.querySelector("#cc-total").value'),'1296','standalone retains its own saved draft');
    assert.equal(await page.eval('return document.querySelector("#cc-inputs").disabled'),false);
    await page.goto(`http://127.0.0.1:${server.address().port}/?sandbox=1`);
    await page.eval(`
      window.fetch=async()=>({ok:true,json:async()=>({key:'SAMPLE-1',total:800,coefs:{tsr:.7,basketBug:.2,bug:0,buffer:.1},hours:{tsr:560,basketBug:160,bug:0,buffer:80}})});
      PIPlannerCapacityCalculator.mount(document.querySelector('#host'),{team:'Framework',basket:'2603',snapshot:null});
    `);
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    assert.match(await page.eval('return document.querySelector("#cc-source").textContent'),/Sandbox sample.*Fictional capacity, not your Jira data/);
    assert.equal(await page.eval('return document.querySelector("#cc-reload").textContent'),'Reload sample');
    assert.equal(await page.eval('return new URL(document.querySelector("#cc-live").href).searchParams.has("sandbox")'),false);
    assert.equal(await page.eval('return document.querySelector("#cc-live").textContent'),'Open live Jira calculator');
    console.log('calculator Jira loading passed: screenshot values, saved draft isolation, actual/empty hours, edits/reset/reload, failure/retry, stale scope responses');
  }finally{await browser.close();await new Promise(r=>server.close(r));}
})().catch(error=>{console.error(error);process.exitCode=1;});
