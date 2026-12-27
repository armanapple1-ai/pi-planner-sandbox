// PI Planner Desktop (Electron): which addresses stay in the app, which open in the default browser,
// which are refused, and which page permissions the local planner gets. Runs desktop/electron/main/urls.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {classify,allowPermission,externalLaunch,PAGE_PERMISSIONS,JARVIS_PERMISSIONS}=require(path.join(__dirname,'../desktop/electron/main/urls.js'));
const origin='http://127.0.0.1:4321';
const jarvisOrigin='http://127.0.0.1:8765';

assert.equal(classify('http://127.0.0.1:4321/planner.html?x=1#a',origin),'local');
assert.equal(classify('http://127.0.0.1:4321',origin),'local');
assert.equal(classify('https://jira.example/browse/A-1',origin),'external');
assert.equal(classify('http://127.0.0.1:9999/',origin),'external','another local port is not this planner');
assert.equal(classify('http://localhost:4321/',origin),'external','only the exact origin counts as local');
// The planner's own in-memory files (Outlook attachments viewed in a new window) and the blank page
// that window starts as stay in the app; another site's in-memory files do not.
assert.equal(classify('blob:http://127.0.0.1:4321/4f1c2a3b-0000-4000-8000-000000000000',origin),'local');
assert.equal(classify('about:blank',origin),'local');
assert.equal(classify('blob:https://evil.example/4f1c2a3b-0000-4000-8000-000000000000',origin),'blocked');
assert.equal(classify('about:srcdoc',origin),'blocked');
// Mail links go to the mail app, as they did from the Edge window (phase 1 review).
assert.equal(classify('mailto:team@example.com?subject=PI',origin),'external');
// Outside addresses are handed to Windows Explorer, so the browser it starts is not part of PI Planner's
// process group and is not closed with it. Explorer splits its command line at commas: encode them.
assert.deepEqual(externalLaunch('https://jira.example/issues/?jql=key%20in%20(A-1,A-2)'),
 {command:'explorer.exe',args:['https://jira.example/issues/?jql=key%20in%20(A-1%2CA-2)']});
assert.deepEqual(externalLaunch('mailto:team@example.com'),{command:'explorer.exe',args:['mailto:team@example.com']});
for(const blocked of ['file:///C:/x','javascript:alert(1)','pi-planner://x','data:text/html,hi','','not a url',undefined])
 assert.equal(classify(blocked,origin),'blocked',`blocked: ${blocked}`);

assert.equal(allowPermission('clipboard-sanitized-write','http://127.0.0.1:4321/',origin),true);
assert.equal(allowPermission('fullscreen','http://127.0.0.1:4321/planner.html',origin),true);
assert.equal(allowPermission('media','http://127.0.0.1:4321/',origin),false);
assert.equal(allowPermission('notifications','http://127.0.0.1:4321/',origin),false);
assert.equal(allowPermission('clipboard-sanitized-write','https://evil.example/',origin),false);
assert.equal(allowPermission('clipboard-sanitized-write','',origin),false);
assert.equal(classify(jarvisOrigin,origin),'external','PI Planner origin treats Jarvis origin as external');
assert.equal(classify(origin,jarvisOrigin),'external','Jarvis origin treats PI Planner origin as external');
assert.equal(allowPermission('clipboard-sanitized-write',`${jarvisOrigin}/`,jarvisOrigin,JARVIS_PERMISSIONS),true);
assert.equal(allowPermission('fullscreen',`${jarvisOrigin}/`,jarvisOrigin,JARVIS_PERMISSIONS),false);
assert.equal(allowPermission('media',`${jarvisOrigin}/`,jarvisOrigin,JARVIS_PERMISSIONS),false);
assert.equal(allowPermission('notifications',`${jarvisOrigin}/`,jarvisOrigin,JARVIS_PERMISSIONS),false);
assert.equal(allowPermission('clipboard-sanitized-write',`${origin}/`,jarvisOrigin,JARVIS_PERMISSIONS),false);
assert.equal(allowPermission('fullscreen',`${origin}/`,origin,PAGE_PERMISSIONS),true);
console.log('desktop-urls: ok');
