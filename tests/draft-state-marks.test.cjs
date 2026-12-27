// A row with the signed-in account's own unapplied edits says so in words: a Draft or Conflict tag under the
// issue key (story-indicators.js) and Jira's value on the Dev Stage cell (story-hierarchy.js). Both read only the
// account-projected row (private_drafts.py), so a row without those fields, which is how every other account sees
// the same story, shows nothing.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'../app/web'),web=file=>fs.readFileSync(path.join(root,file),'utf8');
const c=vm.createContext({window:{addEventListener(){}}});   // story-indicators.js registers its tooltip scroll listener on load
vm.runInContext(`const esc=value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');`+web('icons.js')+web('story-indicators.js'),c);
const call=(name,record)=>{c.input=record;return vm.runInContext(`${name}(input)`,c);};
const label=html=>/aria-label="([^"]*)"/.exec(html)[1];

// No draft fields, no mark.
const published={'Issue Key':'P-1','Dev Stage':'2603-02',Priority:'Low',Summary:'Published'};
assert.equal(call('storyDraftTag',published),'');assert.equal(call('storyStageDraftText',published),'');
assert.equal(call('storyDraftTag',{...published,'Jira Values':{}}),'');assert.equal(call('storyDraftTag',undefined),'');

// A stage draft: the tag is a word plus an icon, and its label lists what changes.
const staged={...published,'Dev Stage':'2603-04','Local Dev Stage':true,'Jira Dev Stage':'2603-02'};
let tag=call('storyDraftTag',staged);
assert.match(tag,/^<span class="story-indicator sp-badge tone-waiting draft-state" tabindex="0" role="img" /);
assert.match(tag,/<\/svg>Draft<\/span>$/);
assert.equal(label(tag),'Your draft, not yet in Jira: Dev Stage 2603-02 → 2603-04');
assert.equal(call('storyStageDraftText',staged),'Edited, not yet in Jira. Jira has: 2603-02');
assert.equal(call('storyStageDraftText',{...staged,'Jira Dev Stage':''}),'Edited, not yet in Jira. Jira has: (blank)');
const unknown={...staged};delete unknown['Jira Dev Stage'];
assert.equal(call('storyStageDraftText',unknown),'Edited, not yet in Jira. Jira has: unknown');
assert.equal(label(call('storyDraftTag',{...staged,'Dev Stage':''})),'Your draft, not yet in Jira: Dev Stage 2603-02 → (blank)');

// Field drafts: each field's Jira value and draft value, by the same rules as the Pending list.
const edited={...published,Priority:'High',Assignee:'Omid R','Assignee ID':'omid',Labels:[],Summary:'x'.repeat(70),
 'Jira Values':{Priority:'Low',Assignee:{name:'sara',displayName:'Sara A'},Labels:['api','ui'],Summary:'Published'}};
tag=call('storyDraftTag',edited);
assert.equal(label(tag),`Your draft, not yet in Jira: Priority Low → High; Assignee Sara A → Omid R; Labels api, ui → (blank); Summary Published → ${'x'.repeat(60)}…`);
assert.equal(label(call('storyDraftTag',{...staged,Priority:'High','Jira Values':{Priority:'Low'}})),'Your draft, not yet in Jira: Dev Stage 2603-02 → 2603-04; Priority Low → High');

// A draft the server will not apply as it stands is named Conflict, with the reason first.
tag=call('storyDraftTag',{...staged,'Draft Conflict':'The issue moved to another basket. Cancel your old draft before editing or applying.'});
assert.match(tag,/class="story-indicator sp-badge tone-danger draft-state is-conflict"/);assert.match(tag,/<\/svg>Conflict<\/span>$/);
assert.equal(label(tag),'Draft conflict: The issue moved to another basket. Cancel your old draft before editing or applying. Your draft: Dev Stage 2603-02 → 2603-04');
// Values are text, never markup.
tag=call('storyDraftTag',{...published,Summary:'<img src=x onerror=alert(1)>','Jira Values':{Summary:'"quoted"'}});
assert(!tag.includes('<img')&&tag.includes('&lt;img src=x')&&tag.includes('&quot;quoted&quot;'));

// The shared hierarchy puts the same words on the Dev Stage cell and makes another story's stage a keyboard stop.
const H=require(path.join(root,'story-hierarchy.js'));
const cell=html=>/<td[^>]*data-col="dev-stage"[^>]*>.*?<\/td>/s.exec(html)[0];
const table=record=>H.create({records:[record],renderers:{stageDraft:r=>call('storyStageDraftText',r),stageOptions:()=>'<option>2603-04</option>'}});
const draftRow={'Issue Key':'P-1','Dev Stage':'2603-04','Local Dev Stage':true,'Jira Dev Stage':'2603-02'};
let html=cell(table(draftRow).row(draftRow,{planning:{selected:false}}));
assert.match(html,/^<td data-col="dev-stage" class="is-edited" title="Edited, not yet in Jira\. Jira has: 2603-02">/);
assert.match(html,/<span class="stage-readonly" tabindex="0" role="button" aria-haspopup="menu" aria-label="Dev Stage for P-1: 2603-04\. Edited, not yet in Jira\. Jira has: 2603-02"/);
html=cell(table(draftRow).row(draftRow,{planning:{selected:true}}));
assert.match(html,/class="is-edited"/);
assert.match(html,/<select class="stage" aria-label="Dev Stage for P-1\. Edited, not yet in Jira\. Jira has: 2603-02">/);
assert.match(cell(table(draftRow).row(draftRow,{})),/class="is-edited" title="Edited, not yet in Jira\. Jira has: 2603-02"><span class="stage-readonly">2603-04<\/span>/);
const plainRow={'Issue Key':'P-2','Dev Stage':'2603-02'},unset={'Issue Key':'P-3','Dev Stage':''};
html=cell(table(plainRow).row(plainRow,{planning:{selected:false}}));
assert(!html.includes('is-edited')&&!html.includes('Edited'));
assert.match(html,/<span class="stage-readonly" tabindex="0" role="button" aria-haspopup="menu" aria-label="Dev Stage for P-2: 2603-02" title="Select this story to plan its development">2603-02<\/span>/);
assert.match(cell(table(unset).row(unset,{planning:{selected:false}})),/aria-label="Dev Stage for P-3: not set"/);
assert(!cell(table(plainRow).row(plainRow,{})).includes('tabindex'),'outside Planning the stage is plain text');
// Without the renderer (a view that does not use the planner profile) nothing changes.
assert(!cell(H.create({records:[draftRow]}).row(draftRow,{planning:{selected:false}})).includes('is-edited'));
console.log('PASS: Draft and Conflict tags from the account-projected row only, change wording, escaping, Dev Stage cell mark and keyboard stop');
