// PI Planner Desktop settings (per Windows user, <state>\electron\settings.json): defaults, cleaning of
// a missing, broken or out-of-range file, and saving. Runs desktop/electron/main/settings.js.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {DEFAULTS,normalize,loadSettings,saveSettings}=require(path.join(__dirname,'../desktop/electron/main/settings.js'));

assert.deepEqual(DEFAULTS,{closeToTray:true,startWithWindows:false,protocolLinks:true,quickFindShortcut:'Ctrl+Alt+P',
 notifications:{refreshReady:true,dependencyWarnings:true,departures:true,sprintCalendar:true,unappliedReminder:false},
 presenter:{display:'',zoom:150},trayNoticeShown:false,notices:{notified:[],reminderDay:'',pausedUntil:0},
 jarvis:{enabled:true,notifications:true}});
assert.deepEqual(normalize(null),DEFAULTS);
assert.deepEqual(normalize('nonsense'),DEFAULTS);
const cleaned=normalize({closeToTray:false,startWithWindows:'yes',extra:1,notifications:{refreshReady:false,departures:'no',other:true},presenter:{display:'2',zoom:900}});
assert.equal(cleaned.closeToTray,false);
assert.equal(cleaned.startWithWindows,false,'a wrong type falls back to the default');
assert.equal('extra' in cleaned,false,'unknown keys are dropped');
assert.deepEqual(cleaned.notifications,{refreshReady:false,dependencyWarnings:true,departures:true,sprintCalendar:true,unappliedReminder:false});
assert.deepEqual(cleaned.presenter,{display:'2',zoom:250},'zoom is kept between 100 and 250');
assert.equal(normalize({presenter:{zoom:40}}).presenter.zoom,100);
assert.equal(normalize({quickFindShortcut:''}).quickFindShortcut,'Ctrl+Alt+P');
assert.notEqual(normalize(null).notifications,DEFAULTS.notifications,'a fresh copy, not the shared default');

const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pi-desktop-settings-'));
try{
 const file=path.join(folder,'deeper','settings.json');
 assert.deepEqual(loadSettings(file),DEFAULTS,'missing file');
 saveSettings(file,{...DEFAULTS,closeToTray:false});
 assert.equal(loadSettings(file).closeToTray,false);
 fs.writeFileSync(file,'{broken');
 assert.deepEqual(loadSettings(file),DEFAULTS,'broken file');
 assert.doesNotThrow(()=>saveSettings(path.join(file,'x.json'),DEFAULTS));
}finally{fs.rmSync(folder,{recursive:true,force:true});}
assert.deepEqual(normalize({notices:{notified:'x',reminderDay:5,pausedUntil:'soon'}}).notices,{notified:[],reminderDay:'',pausedUntil:0});
const many=Array.from({length:60},(_,i)=>`start:${i}`);
assert.deepEqual(normalize({notices:{notified:[...many,7,null]}}).notices.notified,many.slice(-50),'the last 50 notice keys, strings only');
assert.deepEqual(normalize({jarvis:{enabled:false,notifications:'nope',extra:1}}).jarvis,{enabled:false,notifications:true});
assert.notEqual(normalize(null).jarvis,DEFAULTS.jarvis,'jarvis settings are copied');
console.log('desktop-settings: ok');
