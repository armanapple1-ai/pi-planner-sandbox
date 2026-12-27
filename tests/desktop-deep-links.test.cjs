// PI Planner Desktop pi-planner:// links: untrusted input (any page, mail or chat can start one), so only
// a few navigation actions are understood. Runs desktop/electron/main/deep-links.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {parseDeepLink}=require(path.join(__dirname,'../desktop/electron/main/deep-links.js'));

assert.deepEqual(parseDeepLink('pi-planner://story/DEMO-102'),{action:'story',key:'DEMO-102'});
assert.deepEqual(parseDeepLink('PI-PLANNER://story/ABC2-7'),{action:'story',key:'ABC2-7'});
assert.deepEqual(parseDeepLink('pi-planner://open/sprint'),{action:'open',screen:'sprint'});
assert.deepEqual(parseDeepLink('pi-planner://open/planning/'),{action:'open',screen:'planning'});
assert.deepEqual(parseDeepLink('pi-planner://drafts'),{action:'drafts'});
assert.deepEqual(parseDeepLink('pi-planner://refresh-preview'),{action:'show'});
assert.deepEqual(parseDeepLink('pi-planner://restart-server'),{action:'restart'});
assert.deepEqual(parseDeepLink('pi-planner://jarvis'),{action:'jarvis',route:'dashboard'});
assert.deepEqual(parseDeepLink('pi-planner://jarvis/'),{action:'jarvis',route:'dashboard'});
for(const route of ['dashboard','quick-capture','approvals','conversations','objectives','diagnostics'])
 assert.deepEqual(parseDeepLink(`pi-planner://jarvis/${route}`),{action:'jarvis',route});
assert.deepEqual(parseDeepLink('pi-planner://restart-jarvis'),{action:'restart-jarvis'});
for(const bad of ['pi-planner://story/../x','pi-planner://story/demo-1','pi-planner://story/DEMO-1/extra','pi-planner://story/<script>',
  'pi-planner://story/','pi-planner://open/settings','pi-planner://open/../../x','pi-planner://delete-everything','https://example.com/story/A-1',
  'pi-planner:story/A-1','',null,'pi-planner://story/'+'A'.repeat(400)+'-1',
  'pi-planner://jarvis/../../evil','pi-planner://jarvis/foo/../approvals','pi-planner://jarvis/foo/%2e%2e/approvals','pi-planner://jarvis/unknown','pi-planner://jarvis/approvals/extra','pi-planner://restart-jarvis/extra'])
 assert.equal(parseDeepLink(bad),null,`refused: ${bad}`);
console.log('desktop-deep-links: ok');
