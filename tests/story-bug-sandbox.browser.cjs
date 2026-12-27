const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {launch}=require('./cdp-edge.cjs');
const demo=fs.readFileSync(path.join(__dirname,'../app/web/demo.js'),'utf8');
const server=http.createServer((req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end('<!doctype html><body><script>'+demo+'</script></body>');
});
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const browser=await launch();
  try{
    const page=await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/?sandbox=1`);
    const result=await page.eval(`return fetch('/api/jira/story-bugs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({keys:['DEMO-202','DEMO-203','DEMO-402','PAY-103','PAY-104','PAY-202','PAY-301']})}).then(async r=>({status:r.status,body:await r.json()}))`);
    assert.equal(result.status,200);
    assert.equal(result.body.sandbox,true);
    assert.deepEqual(result.body.stories.map(s=>s.key),['DEMO-202','DEMO-203','DEMO-402','PAY-103','PAY-104','PAY-202','PAY-301']);
    assert.deepEqual(result.body.stories[0].bugs,[{key:'DEMO-902',severity:'Minor',priority:'Urgent',status:'Ready to Test',relations:['relates to']}]);
    assert.equal(result.body.stories[1].bugs[0].priority,null);
    assert.equal(result.body.stories[1].bugs[0].status,'Open');
    assert.deepEqual(result.body.stories[1].bugs[0].relations,['relates to']);
    assert.deepEqual(result.body.stories[1].bugs[1].relations,['is blocked by']);
    assert.equal(result.body.stories[2].bugs.length,3);
    assert.deepEqual(result.body.stories[6].unverifiedLinks,['PAY-999']);
    const unknown=await page.eval(`return fetch('/api/jira/story-bugs-unknown',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)`);
    assert.equal(unknown,404,'unknown sandbox API routes remain denied');
    console.log('story bug sandbox API permission test passed');
  }finally{await browser.close();await new Promise(r=>server.close(r));}
})().catch(error=>{console.error(error);process.exitCode=1;});
