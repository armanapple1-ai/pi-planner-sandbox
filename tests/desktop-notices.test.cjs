// PI Planner Desktop notifications: what each says and when it is due (refresh, sprint calendar,
// unapplied-edits reminder, pausing). Counts and names only. Runs desktop/electron/main/notices.js.
const assert=require('node:assert/strict'),path=require('node:path');
const n=require(path.join(__dirname,'../desktop/electron/main/notices.js'));
const on={refreshReady:true,dependencyWarnings:true,departures:true,sprintCalendar:true,unappliedReminder:true};
const preview={id:'p1',team:'Framework',basket:'2603',label:'Framework · 2603',departures:2,dependencyWarnings:1};

assert.deepEqual(n.refreshNotice(preview,on),{title:'Refresh ready to review',body:'Framework · 2603 finished refreshing: 2 stories left the basket and 1 dependency warning.'});
assert.equal(n.refreshNotice({...preview,departures:1,dependencyWarnings:3},on).body,'Framework · 2603 finished refreshing: 1 story left the basket and 3 dependency warnings.');
assert.equal(n.refreshNotice({...preview,departures:0,dependencyWarnings:0},on).body,'Framework · 2603 finished refreshing.');
assert.equal(n.refreshNotice(preview,{...on,departures:false}).body,'Framework · 2603 finished refreshing: 1 dependency warning.');
assert.equal(n.refreshNotice({...preview,label:''},on).body.startsWith('Framework · 2603 finished'),true,'label from team and basket');
assert.equal(n.refreshNotice({...preview,departures:0,dependencyWarnings:0},{...on,refreshReady:false}),null);
assert.equal(n.refreshNotice(preview,{...on,refreshReady:false,departures:false,dependencyWarnings:false}),null);
assert.equal(n.refreshNotice(null,on),null);

const schedule=[{stage:'2603-02',gregorianStart:'2026-11-12',gregorianEnd:'2026-11-25'},{stage:'2603-03',gregorianStart:'2026-11-26',gregorianEnd:'2026-12-07'}];
assert.deepEqual(n.calendarNotices(schedule,'2026-11-25',on,[]),[
 {key:'end:2603-02',title:'Sprint 2603-02 ends today',body:'Open Sprint view to review the sprint.',open:'sprint'},
 {key:'start:2603-03',title:'Sprint 2603-03 starts tomorrow',body:'Open Sprint view to see the plan.',open:'sprint'}]);
assert.deepEqual(n.calendarNotices(schedule,'2026-11-25',on,['end:2603-02']).map(x=>x.key),['start:2603-03'],'never twice');
assert.deepEqual(n.calendarNotices(schedule,'2026-11-25',{...on,sprintCalendar:false},[]),[]);
assert.deepEqual(n.calendarNotices(schedule,'2026-11-20',on,[]),[]);
assert.deepEqual(n.calendarNotices(null,'2026-11-25',on,[]),[]);
assert.equal(n.calendarNotices(schedule,'2026-11-30',on,[]).length,0);
assert.equal(n.calendarNotices([{stage:'2604-01',gregorianStart:'2027-01-01',gregorianEnd:'2027-01-10'}],'2026-12-31',on,[])[0].key,'start:2604-01','across a year end');

const now=new Date(2026,10,25,10,0).getTime();
const status={connected:true,unapplied:2,unappliedSince:new Date(2026,10,23,9,0).toISOString()};
assert.deepEqual(n.reminderNotice(status,now,on,''),{key:'2026-11-25',title:'Unapplied edits in your drafts',body:'2 edits are not applied to Jira yet. They stay saved in your drafts, and only you can see them.'});
assert.equal(n.reminderNotice({...status,unapplied:1},now,on,'').body.startsWith('1 edit is not applied'),true);
assert.equal(n.reminderNotice(status,now,on,'2026-11-25'),null,'once a day');
assert.equal(n.reminderNotice({...status,unappliedSince:new Date(2026,10,25,8,0).toISOString()},now,on,''),null,'not older than a day');
assert.equal(n.reminderNotice(status,now,{...on,unappliedReminder:false},''),null);
assert.equal(n.reminderNotice({connected:false},now,on,''),null);
assert.equal(n.reminderNotice({...status,unapplied:0},now,on,''),null);

assert.equal(n.localDay(new Date(2026,0,5,23,59)),'2026-01-05');
assert.equal(n.pausedUntil('hour',now),now+3600000);
assert.equal(n.pausedUntil('tomorrow',now),new Date(2026,10,26,8,0).getTime());
assert.equal(n.pausedUntil('nonsense',now),0);
assert.equal(n.isPaused(now+1,now),true);
assert.equal(n.isPaused(now,now),false);
assert.equal(n.isPaused(0,now),false);
console.log('desktop-notices: ok');
