// Apply to Jira, as the browser words it: the review a person confirms, each issue's outcome and the batch summary.
// Runs the real stage-sync.js functions without a page. Nothing here talks to Jira.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const c=vm.createContext({});
vm.runInContext(`let data={stories:[]},team='Framework',basket='2603',jiraInfo={};
const key=s=>s['Issue Key'],hasTeam=(s,t)=>s.Team===t,storyBasket=s=>s.Basket;
const esc=value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const jiraLink=key=>key;`,c);
const web=file=>fs.readFileSync(path.join(__dirname,'../app/web',file),'utf8');
vm.runInContext(web('icons.js')+web('stage-sync.js'),c);
const run=(code,value)=>{c.input=value;return JSON.parse(JSON.stringify(vm.runInContext(code,c)));};
const failure=(code,message='Server words.')=>run('applyOutcome(null,Object.assign(Error(input.message),{code:input.code}))',{code,message});

// One issue's outcome. A success is never worded as a problem.
assert.deepEqual(run('applyOutcome(input)',{message:'Saved and verified in Jira.'}),{state:'applied',ok:true,newerDraft:false,status:'Applied',message:'Saved and verified in Jira.'});
assert.equal(run('applyOutcome(input)',{noOp:true,message:'Already matches Jira; no write sent.'}).status,'Already in Jira');
assert.equal(run('applyOutcome(input)',{newerDraft:true,message:'Saved and verified in Jira. A newer local draft remains pending.'}).status,'Applied; newer draft pending');
// jira_apply.py raises these before anything is sent, so the browser says "not sent".
assert.equal(failure('JIRA_CONFLICT').status,'Conflict, not sent');
for(const code of ['JIRA_QUEUE_FULL','JIRA_BUSY','JIRA_RATE_LIMITED','JIRA_CIRCUIT_OPEN','JIRA_AUTH_REQUIRED','APPLY_REVIEW_REQUIRED','APPLY_LIMIT','ACCESS_DENIED','NOT_VISIBLE'])
 assert.deepEqual([failure(code).state,failure(code).status],['not-sent','Not sent'],code);
// After a write was attempted, or when no usable answer came back, the result is unknown: never "not sent".
for(const code of ['JIRA_UNCONFIRMED','BACKEND_UNAVAILABLE','BACKEND_ERROR','SESSION_CHANGED',undefined,'SOMETHING_NEW'])
 assert.deepEqual([failure(code).state,failure(code).ok],['unconfirmed',false],String(code));
assert.equal(failure('JIRA_CONFLICT','Jira changed since this draft: Dev Stage.').message,'Jira changed since this draft: Dev Stage.');

// The batch summary: tone and words for the message banner.
const applied=key=>({key,state:'applied',ok:true,newerDraft:false,status:'Applied',message:'Saved and verified in Jira.'});
const summary=(results,total,options)=>run('applyBatchSummary(input.results,input.total,input.options)',{results,total,options:options||{}});
assert.deepEqual(summary([applied('P-1'),applied('P-2')],2),{tone:'success',text:'2 stories applied to Jira.'});
assert.deepEqual(summary([applied('P-1')],1),{tone:'success',text:'1 story applied to Jira.'});
assert.match(summary([applied('P-1'),{...applied('P-2'),state:'unchanged',status:'Already in Jira'}],2).text,/^1 story applied to Jira; 1 story already matched Jira, nothing sent\.$/);
assert.match(summary([applied('P-1')],1,{remaining:3}).text,/3 stories more still pending: use Apply again to review them\.$/);
assert.match(summary([{...applied('P-1'),newerDraft:true}],1).text,/1 story edited meanwhile keeps a newer draft pending\./);
let stopped=summary([applied('P-1'),{key:'P-2',state:'conflict',ok:false,status:'Conflict, not sent',message:'Jira changed since this draft: Dev Stage'}],4);
assert.equal(stopped.tone,'warning');
assert.equal(stopped.text,'Stopped at P-2: Conflict, not sent. Jira changed since this draft: Dev Stage. Before it, 1 story applied to Jira. 2 stories not attempted. Unapplied drafts are kept.');
stopped=summary([{key:'P-1',state:'unconfirmed',ok:false,status:'Unconfirmed',message:'Jira has not yet confirmed the requested values.'}],1);
assert.equal(stopped.tone,'warning');assert.match(stopped.text,/^Stopped at P-1: Unconfirmed\. .*Use Check Jira save status under Last apply results before applying it again\.$/);
assert.doesNotMatch(stopped.text,/Unapplied drafts are kept/);
stopped=summary([{key:'P-1',state:'unconfirmed',ok:false,status:'Unconfirmed',message:'Save is unconfirmed. Check Jira save status before retrying. Timed out'}],2);
assert.equal(stopped.text,'Stopped at P-1: Unconfirmed. Save is unconfirmed. Check Jira save status before retrying. Timed out. 1 story not attempted. The button is beside it under Last apply results.');
assert.deepEqual(summary([applied('P-1')],3,{stopped:true}),{tone:'info',text:'Stopped as you asked. 1 story applied to Jira. 2 stories not attempted. Unapplied drafts are kept.'});
assert.deepEqual(summary([],0),{tone:'info',text:'Nothing was sent to Jira.'});

// The review a person confirms: plain values under each story's key and title, then Jira's request estimate.
vm.runInContext(`data={stories:[{'Issue Key':'P-1',Summary:'Title <b>one</b>'},{'Issue Key':'P-2',Summary:''}]}`,c);
const review={items:[
 {key:'P-1',changes:[{field:'Dev Stage',before:'2603-01',after:'2603-03'},{field:'Assignee',before:{name:'u1',displayName:'Sara A'},after:{name:'u2',displayName:'<i>Omid</i>'}},{field:'Labels',before:['a','b'],after:[]}]},
 {key:'P-2',changes:[{field:'Dev Time',before:8,after:13},{field:'Summary',before:'',after:'New words'}]}],
 uniqueIssues:2,writeOperations:2,estimatedCalls:6,maxCallsWithReadRetries:20,remaining:0};
let html=run('applyReviewHtml(input)',review);
assert.match(html,/<strong>2 stories · 5 changes<\/strong> will be sent to Jira from your private drafts\./);
assert.match(html,/<th scope="rowgroup" colspan="3"><span class="apply-review-key">P-1<\/span><span class="apply-review-summary" dir="auto">Title &lt;b&gt;one&lt;\/b&gt;<\/span><\/th>/);
assert.match(html,/<td>Dev Stage<\/td><td class="apply-review-from">2603-01<\/td><td class="apply-review-to"><strong>2603-03<\/strong><\/td>/);
assert.match(html,/<td>Assignee<\/td><td class="apply-review-from">Sara A<\/td><td class="apply-review-to"><strong>&lt;i&gt;Omid&lt;\/i&gt;<\/strong><\/td>/);
assert.match(html,/<td>Labels<\/td><td class="apply-review-from">a, b<\/td><td class="apply-review-to"><strong>\(blank\)<\/strong><\/td>/);
assert.match(html,/<td>Dev Time<\/td><td class="apply-review-from">8<\/td><td class="apply-review-to"><strong>13<\/strong><\/td>/);
assert.match(html,/<td>Summary<\/td><td class="apply-review-from">\(blank\)<\/td>/);
assert(!html.includes('<b>one</b>')&&!html.includes('<i>Omid</i>'),'values and titles are escaped');
assert(!html.includes('&quot;2603')&&!html.includes('{&quot;'),'values are words, not JSON');
assert(!html.includes('apply-review-summary" dir="auto"></span>'),'a story without a title shows its key alone');
assert.match(html,/the batch stops there: stories already applied stay saved and the rest stay pending/);
assert.match(html,/Jira load: up to 2 writes, about 6 requests \(at most 20 with read retries\)\./);
assert(!html.includes('apply-review-more'));
assert.match(run('applyReviewHtml(input)',{...review,remaining:7}),/<p class="apply-review-more">7 more stories wait for a separate review \(50 at a time\)\.<\/p>/);
assert.match(run('applyReviewHtml(input)',{...review,items:[]}),/<strong>Nothing to send\.<\/strong>/);

// Last apply results: every outcome has a word; only an unconfirmed save offers the read-only Jira check.
vm.runInContext(`batchResults=[{key:'P-1',state:'applied',ok:true,status:'Applied',message:'Saved and verified in Jira.'},
 {key:'P-2',state:'unconfirmed',ok:false,status:'Unconfirmed',message:'Jira said <no>.'},{key:'P-3',state:'conflict',ok:false,status:'Conflict, not sent',message:'Changed.'}]`,c);
html=run('applyResultsPanel()');
assert.match(html,/<li class="apply-result is-applied">P-1 <strong class="apply-status">Applied<\/strong> — Saved and verified in Jira\.<\/li>/);
assert.match(html,/<li class="apply-result is-unconfirmed">P-2 <strong class="apply-status">Unconfirmed<\/strong> — Jira said &lt;no&gt;\. <button type="button" class="apply-check" data-check-save="P-2" >Check Jira save status<\/button><\/li>/);
assert.equal(html.match(/data-check-save=/g).length,1);
assert.match(html,/<li class="apply-result is-conflict">P-3 <strong class="apply-status">Conflict, not sent<\/strong> — Changed\.<\/li>/);
assert(run('jiraSyncControl()').includes('Last apply results'));
vm.runInContext('batchResults=[]',c);
assert.equal(run('applyResultsPanel()'),'');

// A conflicting draft says why in the Pending list, for a field edit as well as a stage.
const story={'Issue Key':'P-9',Team:'Framework',Basket:'2603',Source:'Jira','Dev Stage':'2603-01',Priority:'High','Jira Values':{Priority:'Low'},'Draft Conflict':'The issue moved to <another> basket.'};
c.input=[story];html=vm.runInContext('data={stories:input};jiraSyncControl()',c);
assert.match(html,/<small class="pending-conflict"><strong>Conflict:<\/strong> The issue moved to &lt;another&gt; basket\.<\/small>/);
c.input=[{...story,'Draft Conflict':undefined}];
assert(!vm.runInContext('data={stories:input};jiraSyncControl()',c).includes('pending-conflict'));
// A conflicting stage draft: the reason is a row of its own, and the row above keeps its action words and its Cancel.
c.input=[{...story,Priority:'Low','Dev Stage':'2603-03','Local Dev Stage':true,'Jira Dev Stage':'2603-01'}];html=vm.runInContext('data={stories:input};jiraSyncControl()',c);
assert.match(html,/data-discard-stage="P-9"[^>]*>.*?<\/button><\/td><\/tr><tr class="pending-conflict-row"><td colspan="8"><small class="pending-conflict"><strong>Conflict:<\/strong> The issue moved to &lt;another&gt; basket\.<\/small><\/td><\/tr>/s);
assert.equal(html.split('pending-stage-table')[1].split('</thead>')[0].match(/<th[ >]/g).length,8,'the reason spans the eight columns of the stages table');
assert.equal(html.match(/pending-conflict-row/g).length,1);
console.log('PASS: apply outcomes by server code, batch summary tone and words, plain-value review, results with the save-status check, conflict note');
