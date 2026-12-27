// PI Planner Desktop tray: its menu, tooltip, badge text and the quit warning for unapplied edits.
// Runs desktop/electron/main/tray-menu.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {trayItems,tooltip,badgeLabel,quitWarning}=require(path.join(__dirname,'../desktop/electron/main/tray-menu.js'));
const ids=items=>items.map(item=>item.type==='separator'?'-':item.id);
const signedIn={connected:true,displayName:'Alex',unapplied:2,refreshedText:'refreshed 12 min ago'};

const owned=trayItems({status:signedIn,server:{owned:true,url:'http://127.0.0.1:5007'},paused:false,shortcut:'Ctrl+Alt+P'});
assert.deepEqual(ids(owned),['server','jira','unapplied','-','open','planning','sprint','quickFind','newWindow','openBrowser','-','pause','settings','restart','-','quit']);
const pause=owned.find(item=>item.id==='pause');
assert.equal(pause.label,'Pause notifications');
assert.deepEqual(pause.submenu.map(item=>[item.id,item.label]),[['pauseHour','For 1 hour'],['pauseTomorrow','Until tomorrow']]);
const paused=trayItems({status:signedIn,server:{owned:true,url:'http://127.0.0.1:5007'},paused:true});
assert.equal(paused.some(item=>item.id==='pause'),false);
assert.equal(paused.find(item=>item.id==='resume').label,'Resume notifications');
const label=id=>owned.find(item=>item.id===id).label;
assert.equal(label('server'),'Server · on this PC');
assert.equal(label('jira'),'Jira · Alex · refreshed 12 min ago');
assert.equal(label('unapplied'),'Unapplied edits · 2 in your drafts');
assert.equal(label('open'),'Open PI Planner');
assert.equal(label('quickFind'),'Quick find (Ctrl+Alt+P)');
assert.equal(label('quit'),'Quit PI Planner');
for(const id of ['server','jira','unapplied'])assert.equal(owned.find(item=>item.id===id).enabled,false,`${id} is a status row`);
assert.equal(owned.find(item=>item.id==='restart').enabled,true);

const shared=trayItems({status:{connected:false},server:{owned:false,url:'http://127.0.0.1:30'},paused:false});
assert.equal(shared.find(item=>item.id==='server').label,'Server · shared on this PC (port 30)');
assert.equal(shared.find(item=>item.id==='jira').label,'Jira · signed out');
assert.equal(shared.some(item=>item.id==='unapplied'),false,'no edits row when signed out');
assert.equal(shared.find(item=>item.id==='restart').enabled,false,'only a server this app started can be restarted');
assert.equal(trayItems({status:{...signedIn,unapplied:0},server:{owned:true,url:'http://127.0.0.1:1'}}).some(item=>item.id==='unapplied'),false);

assert.equal(tooltip(null),'PI Planner');
assert.equal(tooltip({connected:true,unapplied:0}),'PI Planner');
assert.equal(tooltip({connected:true,unapplied:1}),'PI Planner — 1 unapplied edit');
assert.equal(tooltip(signedIn),'PI Planner — 2 unapplied edits');

assert.equal(badgeLabel(0),'');
assert.equal(badgeLabel(-2),'');
assert.equal(badgeLabel(3),'3');
assert.equal(badgeLabel(9),'9');
assert.equal(badgeLabel(10),'9+');

assert.equal(quitWarning(0),null);
assert.deepEqual(quitWarning(2),{message:'2 edits not applied to Jira yet',
 detail:'They stay saved in your drafts after you quit, and only you can see them.',
 buttons:['Quit PI Planner','Open drafts','Cancel'],defaultId:2,cancelId:2});
assert.equal(quitWarning(1).message,'1 edit not applied to Jira yet');
// The temporary edition has no Sprint view: the tray doesn't offer it.
assert.equal(trayItems({status:{...signedIn,temporary:true},server:{owned:true,url:'http://127.0.0.1:5007'},paused:false}).some(item=>item.id==='sprint'),false);

// When jarvis is passed: status rows, actions block, restartJarvis, and combined tooltip breakdown.
const withJarvis=trayItems({
 status:signedIn,
 server:{owned:true,url:'http://127.0.0.1:5007'},
 paused:false,
 shortcut:'Ctrl+Alt+P',
 jarvis:{enabled:true,state:'running',mode:'simulation',pipeOk:true,pendingApprovals:3,unreadInbox:2,automationPaused:false},
});
assert.deepEqual(ids(withJarvis),[
 'server','jira','unapplied','jarvisStatus','jarvisApprovalsStatus','-',
 'open','planning','sprint','quickFind','newWindow','openBrowser','-',
 'openJarvis','jarvisQuickCapture','jarvisApprovals','jarvisNewWindow','jarvisToggleAutomation','jarvisDiagnostics','-',
 'pause','settings','restart','restartJarvis','-','quit',
]);
assert.equal(withJarvis.find(item=>item.id==='jarvisStatus').enabled,false);
assert.match(withJarvis.find(item=>item.id==='jarvisStatus').label,/Jarvis.*simulation/i);
assert.match(withJarvis.find(item=>item.id==='jarvisApprovalsStatus').label,/3/);
assert.equal(withJarvis.find(item=>item.id==='jarvisApprovalsStatus').enabled,false);
assert.equal(withJarvis.find(item=>item.id==='jarvisApprovals').enabled,true);
assert.match(withJarvis.find(item=>item.id==='jarvisToggleAutomation').label,/Pause/i);
assert.equal(withJarvis.find(item=>item.id==='restartJarvis').enabled,true);

const jarvisZero=trayItems({
 status:signedIn,
 server:{owned:true,url:'http://127.0.0.1:5007'},
 paused:false,
 jarvis:{enabled:true,state:'running',mode:'production',pipeOk:true,pendingApprovals:0,unreadInbox:0,automationPaused:true},
});
assert.equal(jarvisZero.some(item=>item.id==='jarvisApprovalsStatus'),false);
assert.equal(jarvisZero.some(item=>item.id==='jarvisApprovals'),false);
assert.match(jarvisZero.find(item=>item.id==='jarvisToggleAutomation').label,/Resume/i);

const jarvisOff=trayItems({
 status:signedIn,
 server:{owned:true,url:'http://127.0.0.1:5007'},
 paused:false,
 jarvis:{enabled:false,state:'stopped',mode:'simulation',pipeOk:false,pendingApprovals:4,unreadInbox:1,automationPaused:false},
});
assert.equal(jarvisOff.find(item=>item.id==='jarvisStatus').enabled,false);
assert.match(jarvisOff.find(item=>item.id==='jarvisStatus').label,/off/i);
assert.equal(jarvisOff.some(item=>item.id==='openJarvis'),false);
assert.equal(jarvisOff.some(item=>item.id==='jarvisQuickCapture'),false);
assert.equal(jarvisOff.some(item=>item.id==='jarvisApprovals'),false);
assert.equal(jarvisOff.some(item=>item.id==='jarvisApprovalsStatus'),false);
assert.equal(jarvisOff.some(item=>item.id==='jarvisNewWindow'),false);
assert.equal(jarvisOff.some(item=>item.id==='jarvisToggleAutomation'),false);
assert.equal(jarvisOff.some(item=>item.id==='jarvisDiagnostics'),false);
assert.equal(jarvisOff.some(item=>item.id==='restartJarvis'),false);

// state='ready' (used by main.js) matches 'running'; non-ready states disable jarvisToggleAutomation.
const jarvisReady=trayItems({
 status:signedIn,
 server:{owned:true,url:'http://127.0.0.1:5007'},
 paused:false,
 jarvis:{enabled:true,state:'ready',mode:'simulation',pipeOk:true,pendingApprovals:1,unreadInbox:2,automationPaused:false},
});
assert.equal(jarvisReady.find(item=>item.id==='jarvisStatus').label,'Jarvis · simulation · 2 unread');
assert.equal(jarvisReady.find(item=>item.id==='jarvisToggleAutomation').label,'Pause Jarvis automation');
assert.equal(jarvisReady.find(item=>item.id==='jarvisToggleAutomation').enabled,true);
assert.equal(jarvisReady.find(item=>item.id==='jarvisApprovals').label,'Approvals (1)');

const jarvisUnavailable=trayItems({
 status:signedIn,
 server:{owned:true,url:'http://127.0.0.1:5007'},
 paused:false,
 jarvis:{enabled:true,state:'unavailable',mode:'',pipeOk:false,pendingApprovals:0,unreadInbox:0,automationPaused:false},
});
assert.equal(jarvisUnavailable.find(item=>item.id==='jarvisStatus').label,'Jarvis · unavailable');
assert.equal(jarvisUnavailable.find(item=>item.id==='jarvisToggleAutomation').enabled,false);
assert.equal(jarvisUnavailable.find(item=>item.id==='restartJarvis').enabled,true);

const jarvisStarting=trayItems({
 status:signedIn,
 server:{owned:true,url:'http://127.0.0.1:5007'},
 paused:false,
 jarvis:{enabled:true,state:'starting',mode:'',pipeOk:false,pendingApprovals:0,unreadInbox:0,automationPaused:false},
});
assert.equal(jarvisStarting.find(item=>item.id==='jarvisToggleAutomation').enabled,false);

const jarvisStopped=trayItems({
 status:signedIn,
 server:{owned:true,url:'http://127.0.0.1:5007'},
 paused:false,
 jarvis:{enabled:true,state:'stopped',mode:'',pipeOk:false,pendingApprovals:0,unreadInbox:0,automationPaused:false},
});
assert.equal(jarvisStopped.find(item=>item.id==='jarvisToggleAutomation').enabled,false);

assert.equal(tooltip(signedIn,{enabled:true,state:'running',pendingApprovals:3,unreadInbox:0}),'PI Planner — 2 unapplied edits · 3 Jarvis approvals');
assert.equal(tooltip({connected:true,unapplied:0},{enabled:true,state:'running',pendingApprovals:1,unreadInbox:0}),'PI Planner — 1 Jarvis approval');
assert.equal(tooltip(signedIn,{enabled:false,pendingApprovals:5}),'PI Planner — 2 unapplied edits');
assert.equal(tooltip({connected:true,unapplied:0},{enabled:true,state:'running',pendingApprovals:0,unreadInbox:0}),'PI Planner');
assert.equal(tooltip({connected:true,unapplied:0},{enabled:true,state:'error',pendingApprovals:0,unreadInbox:0}),'PI Planner — Jarvis error');
assert.equal(tooltip({connected:true,unapplied:0},{enabled:true,state:'unavailable',pendingApprovals:0,unreadInbox:0}),'PI Planner — Jarvis unavailable');
console.log('desktop-tray-menu: ok');
