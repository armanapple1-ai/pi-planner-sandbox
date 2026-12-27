// The status message (#notice): a caller that states the tone is not second-guessed from its words, routine
// Planning toasts leave by themselves, and warnings and older calls stay until closed. Runs message() from app.js.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const app=fs.readFileSync(path.join(__dirname,'../app/web/app.js'),'utf8');
const start=app.indexOf('let noticeTimer=0;'),end=app.indexOf('\n// Keyboard focus in the story table',start);
assert(start>0&&end>start,'message() is where this test expects it in app.js');
function page(view='Planning'){
 const timers=[],box={className:'',attributes:{},html:'',hovered:false,
  replaceChildren(){this.html=''},removeAttribute(name){delete this.attributes[name]},setAttribute(name,value){this.attributes[name]=value},
  set innerHTML(value){this.html=value},get innerHTML(){return this.html},
  querySelector(selector){return selector==='.notice-close'||this.html.includes(selector.slice(1))?{addEventListener(){}}:null},
  matches(){return this.hovered}};
 const c=vm.createContext({box,timers,setTimeout:(fn,ms)=>{timers.push({fn,ms,live:true});return timers.length},clearTimeout:id=>{if(timers[id-1])timers[id-1].live=false}});
 vm.runInContext(`let view=${JSON.stringify(view)};const $=()=>box,esc=String,openSettings=()=>{};`+app.slice(start,end),c);
 return {c,box,live:()=>timers.filter(timer=>timer.live)};
}
const show=(p,text,options)=>{p.c.args=[text,options];vm.runInContext('message(...args)',p.c);return p.box;};
const fire=p=>{const timer=p.live()[0];timer.live=false;timer.fn();};   // a timer that has run is no longer pending

// A stated tone wins over the words: a finished batch that mentions "not confirmed" counts is still a success.
let p=page();
assert.equal(show(p,'2 applied, 0 not confirmed, 0 failed.',{tone:'success'}).className,'notice is-success notice-toast');
assert.equal(p.box.attributes.role,'status');
assert.equal(show(p,'Saved and verified.',{tone:'warning'}).className,'notice is-warning');
assert.equal(p.box.attributes.role,'alert');
assert.equal(show(p,'Applying 1 of 2: P-1…',{tone:'info',sticky:true}).className,'notice is-info notice-toast');
// Without a tone the words still decide, as before.
assert.equal(show(p,'Batch finished: 2 applied, 0 not confirmed.').className,'notice is-warning');
assert.equal(show(p,'Description saved for P-1.').className,'notice is-success notice-toast');

// Leaving by itself: only a toast whose caller stated the tone, and never a warning or a progress message.
p=page();show(p,'P-1: local draft saved. Jira has not been changed.',{tone:'success'});
assert.equal(p.live().length,1);assert(p.live()[0].ms>=5000&&p.live()[0].ms<=12000);
p.box.hovered=true;fire(p);                                // pointed at or focused: it waits
assert.equal(p.box.className,'notice is-success notice-toast');assert.equal(p.live().length,1);
p.box.hovered=false;fire(p);                               // then it goes
assert.equal(p.box.className,'');assert.equal(p.box.attributes.role,undefined);assert.equal(p.live().length,0);
for(const [text,options] of [['Stopped at P-2: Conflict, not sent.',{tone:'warning'}],['Applying 1 of 2: P-1…',{tone:'info',sticky:true}],['Description saved for P-1.',undefined]]){
 p=page();show(p,text,options);assert.equal(p.live().length,0,text);
}
p=page('Settings');show(p,'Stage rules saved.',{tone:'success'});   // other screens show an inline banner, which stays
assert.equal(p.box.className,'notice is-success');assert.equal(p.live().length,0);
// A newer message or closing the message cancels the countdown of the one before.
p=page();show(p,'First.',{tone:'info'});show(p,'Second failed.',{tone:'warning'});assert.equal(p.live().length,0);
p=page();show(p,'First.',{tone:'info'});show(p,'');assert.equal(p.live().length,0);assert.equal(p.box.className,'');
// A long message gets more reading time, within limits.
p=page();show(p,'x'.repeat(100),{tone:'info'});assert.equal(p.live()[0].ms,8500);
p=page();show(p,'x'.repeat(400),{tone:'info'});assert.equal(p.live()[0].ms,12000);
console.log('PASS: stated tone beats wording, legacy wording rules kept, toasts leave unless pointed at, warnings and progress stay');
