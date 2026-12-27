const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const {launch}=require('./cdp-edge.cjs');
const source=fs.readFileSync(require('node:path').join(__dirname,'../app/web/capacity-calculator.js'),'utf8');
const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><section id="host"></section><script>'+source+'</script>');});
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const browser=await launch();
  try{
    const page=await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.eval(`
      window.calls=[];
      window.fetch=async(url,options)=>{
        calls.push({url,body:JSON.parse(options.body)});
        return {ok:true,json:async()=>url.endsWith('/load')?{key:'TEAM-1',total:1008,coefs:{tsr:.9,basketBug:0,bug:0,buffer:.1},hours:{tsr:907.2,basketBug:0,bug:0,buffer:100.8}}:url.endsWith('/review')?{key:'TEAM-1',token:'review-token',changes:[{field:'BasketTsr',before:.9,after:.9}]}:{success:true,message:'Saved and Recalculation accepted'}};
      };
      PIPlannerCapacityCalculator.mount(document.querySelector('#host'),{team:'Framework',basket:'2603',snapshot:null});
    `);
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    assert.equal(await page.eval('return calls.length'),1,'opening performs only a read');
    await page.eval('document.querySelector("#cc-apply").click()');
    await page.waitFor('document.querySelector("[data-confirm-apply]")');
    assert.equal(await page.eval('return calls.length'),2,'review only reads');
    await page.eval('document.querySelector("[data-cancel-apply]").click()');
    assert.equal(await page.eval('return calls.length'),2,'cancel never applies');
    await page.eval('document.querySelector("#cc-apply").click()');
    await page.waitFor('document.querySelector("[data-confirm-apply]")');
    await page.eval(`const input=document.querySelector('.cc-coef');input.value='.65';input.dispatchEvent(new Event('input'));`);
    assert.equal(await page.eval('return !!document.querySelector("[data-confirm-apply]")'),false,'editing invalidates review');
    await page.eval(`document.querySelector('.cc-coef').value='.9';document.querySelector('.cc-coef').dispatchEvent(new Event('input'));document.querySelector('#cc-apply').click();`);
    await page.waitFor('document.querySelector("[data-confirm-apply]")');
    await page.eval('document.querySelector("[data-confirm-apply]").click()');
    await page.waitFor('document.querySelector("#cc-jira-status").textContent.includes("accepted")');
    assert.deepEqual(await page.eval('return calls.at(-1)'),{url:'/api/jira/calculator/apply',body:{token:'review-token'}});
    assert.equal(await page.eval('return document.querySelector("#cc-apply").disabled'),false);

    // Editing a Resource Plannable value sends `resources` on /review and invalidates review on subsequent Plannable edits.
    await page.eval(`
      window.calls=[];
      window.fetch=async(url,options)=>{
        const b=JSON.parse(options.body); calls.push({url,body:b});
        return {ok:true,json:async()=>url.endsWith('/load')
          ?{key:'TEAM-1',total:1008,coefs:{tsr:.9,basketBug:0,bug:0,buffer:.1},hours:{tsr:907.2,basketBug:0,bug:0,buffer:100.8},people:[{resourceKey:'RES-1',name:'Sara',plannable:0.8}]}
          :url.endsWith('/review')
          ?{key:'TEAM-1',token:'res-token',changes:[{field:'BasketTsr',before:.9,after:.9}],resourceChanges:[{key:'RES-1',name:'Sara',field:'Plannable',before:0.8,after:0.5}]}
          :{success:true,message:'Saved resources and coefficients'}};
      };
      PIPlannerCapacityCalculator.mount(document.querySelector('#host'),{team:'Framework',basket:'2603',snapshot:null});
    `);
    await page.waitFor('!document.querySelector("#cc-inputs").disabled');
    await page.eval(`const i=document.querySelector('.cc-team-plan-input'); i.value='0.5'; i.dispatchEvent(new Event('input',{bubbles:true}));`);
    await page.eval('document.querySelector("#cc-apply").click()');
    await page.waitFor('document.querySelector("[data-confirm-apply]")');
    assert.deepEqual(await page.eval('return calls.at(-1).body.resources'),[{key:'RES-1',plannable:0.5}]);
    assert.match(await page.eval('return document.querySelector("#cc-jira-review").textContent'),/Sara \(RES-1\): 0\.8 → 0\.5/);
    await page.eval(`const i=document.querySelector('.cc-team-plan-input'); i.value='0.6'; i.dispatchEvent(new Event('input',{bubbles:true}));`);
    assert.equal(await page.eval('return !!document.querySelector("[data-confirm-apply]")'),false,'editing Plannable invalidates review');
    console.log('calculator browser publishing passed: review, cancel, edit invalidation, apply, resource Plannable');
  }finally{await browser.close();await new Promise(r=>server.close(r));}
})().catch(error=>{console.error(error);process.exitCode=1;});
