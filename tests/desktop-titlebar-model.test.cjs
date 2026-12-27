// PI Planner Desktop title bar: the words and colours it shows, from the page title, the refresh times
// and the planner's theme. Runs app/web/desktop/titlebar-model.js.
const assert=require('node:assert/strict'),path=require('node:path');
const m=require(path.join(__dirname,'../app/web/desktop/titlebar-model.js'));

assert.equal(m.screenName('PI Planner'),'Planning');
assert.equal(m.screenName('PI Planner','/'),'Welcome');
assert.equal(m.screenName('PI Planner','/index.html'),'Welcome');
assert.equal(m.screenName('PI Planner','/planner.html'),'Planning');
assert.equal(m.screenName('(1) PI Planner · Sandbox mode'),'Planning');
assert.equal(m.screenName('Choose your team · PI Planner'),'Choose your team');
assert.equal(m.screenName('(3) Story · PI Planner · Sandbox mode'),'Story');
assert.equal(m.screenName('Polls · PI Planner'),'Polls');
assert.equal(m.screenName(''),'');

const now=Date.parse('2026-11-25T10:00:00Z');
assert.equal(m.refreshedText(null,now),'not refreshed yet');
assert.equal(m.refreshedText('nonsense',now),'not refreshed yet');
assert.equal(m.refreshedText('2026-11-25T09:59:30Z',now),'refreshed just now');
assert.equal(m.refreshedText('2026-11-25T09:48:00Z',now),'refreshed 12 min ago');
assert.equal(m.refreshedText('2026-11-25T07:00:00Z',now),'refreshed 3 h ago');
assert.equal(m.refreshedText('2026-11-24T10:00:00Z',now),'refreshed 1 day ago');
assert.equal(m.refreshedText('2026-11-23T09:00:00Z',now),'refreshed 2 days ago');
assert.equal(m.refreshedText('2026-11-25T10:05:00Z',now),'refreshed just now','a clock a little ahead is not "in the future"');

const times={'Framework|2603':'2026-11-25T08:00:00+00:00','Framework|2604':'2026-11-25T09:00:00+00:00','Payments|2603':'2026-11-25T09:30:00+00:00'};
assert.equal(m.latestRefresh(times,'Framework'),'2026-11-25T09:00:00+00:00');
assert.equal(m.latestRefresh(times,''),'2026-11-25T09:30:00+00:00');
assert.equal(m.latestRefresh(times,'Unknown'),'2026-11-25T09:30:00+00:00');
assert.equal(m.latestRefresh({},'Framework'),null);
assert.equal(m.latestRefresh(null,'Framework'),null);

assert.deepEqual(m.themeChrome('modern'),{background:'#FFFFFF',text:'#0A0A0A',muted:'#737373',border:'#E5E5E5',symbol:'#0A0A0A',accent:'#0A66E0'});
assert.deepEqual(m.themeChrome('jira'),m.themeChrome('modern'));
assert.deepEqual(m.themeChrome('unknown'),m.themeChrome('modern'));
assert.deepEqual(m.themeChrome(null),m.themeChrome('modern'));
assert.deepEqual(m.themeChrome('dark'),{background:'#1C2834',text:'#E5EDF5',muted:'#B0C0D0',border:'#425467',symbol:'#E5EDF5',accent:'#91C1FF'});
assert.equal(m.themeChrome('sunset').background,'#FFFCF8');

assert.equal(m.unappliedText(0),'');
assert.equal(m.unappliedText(1),'1 unapplied edit');
assert.equal(m.unappliedText(2),'2 unapplied edits');
assert.equal(m.unappliedText(undefined),'');
assert.equal(m.badgeLabel(0),'');
assert.equal(m.badgeLabel(4),'4');
assert.equal(m.badgeLabel(12),'9+');
// A presenter window that follows live edits: when it last reloaded (the same rule as presenter.updatedText).
assert.equal(m.updatedText(0,now),'not updated yet');
assert.equal(m.updatedText(now-8000,now),'updated 8 s ago');
assert.equal(m.updatedText(now-180000,now),'updated 3 min ago');

// Jarvis workspace badge counts and status summary.
assert.equal(m.jarvisBadgeCount({ pendingApprovals: 2, unreadInbox: 3 }), 5);
assert.equal(m.jarvisBadgeCount({ pendingApprovals: null, unreadInbox: -4 }), 0);
assert.equal(m.jarvisBadgeCount({ pendingApprovals: -2, unreadInbox: 3 }), 3);
assert.equal(m.jarvisBadgeCount({ enabled: false, pendingApprovals: 2, unreadInbox: 3 }), 0);
assert.equal(m.jarvisBadgeCount(null), 0);

assert.equal(m.combinedBadgeCount(2, 3), 5);
assert.equal(m.combinedBadgeCount(-1, null), 0);
assert.equal(m.combinedBadgeCount(undefined, 4), 4);
assert.equal(m.badgeLabel(10), '9+');

assert.equal(m.jarvisStatusSummary({ state: 'ready', mode: 'production', pipeOk: true }), 'Production · Pipe OK');
assert.equal(m.jarvisStatusSummary({ state: 'ready', mode: 'simulation', automationPaused: true }), 'Simulation · Paused');
assert.equal(m.jarvisStatusSummary({ state: 'ready', mode: 'production', pipeOk: false }), 'Production · Pipe unavailable');
assert.equal(m.jarvisStatusSummary({ state: 'unavailable', code: 'PIPE_IN_USE' }), 'Unavailable');
assert.equal(m.jarvisStatusSummary({ state: 'starting' }), 'Starting');
assert.equal(m.jarvisStatusSummary({ enabled: false, state: 'stopped' }), 'Off');
assert.equal(m.jarvisStatusSummary({ state: 'stopped' }), 'Stopped');
console.log('desktop-titlebar-model: ok');
