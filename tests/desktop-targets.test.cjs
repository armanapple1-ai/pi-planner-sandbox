// PI Planner Desktop: where --open=<name> (jump list, tray) goes, and the taskbar jump list's tasks.
// Runs desktop/electron/main/targets.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {openUrl,jumpTasks}=require(path.join(__dirname,'../desktop/electron/main/targets.js'));
const origin='http://127.0.0.1:4321';

assert.equal(openUrl('planning',origin),'http://127.0.0.1:4321/planner.html?view=Planning');
assert.equal(openUrl('sprint',origin),'http://127.0.0.1:4321/planner.html?view=Sprint');
assert.equal(openUrl('home',origin),'http://127.0.0.1:4321/');
assert.equal(openUrl('../../etc',origin),null);
assert.equal(openUrl('',origin),null);

const tasks=jumpTasks({exe:'C:\\e\\electron.exe',appPath:'C:\\pi\\desktop\\electron',icon:'C:\\pi\\desktop\\pi-planner.ico'});
assert.deepEqual(tasks.map(task=>task.title),['New window','Quick find','Planning','Sprint view','Jarvis']);
assert.equal(tasks[1].arguments,'"C:\\pi\\desktop\\electron" --open=quick-find');
assert.deepEqual(tasks[2],{program:'C:\\e\\electron.exe',arguments:'"C:\\pi\\desktop\\electron" --open=planning',
 iconPath:'C:\\pi\\desktop\\pi-planner.ico',iconIndex:0,title:'Planning',description:'Open Planning in PI Planner'});
assert.equal(tasks[0].arguments,'"C:\\pi\\desktop\\electron" --open=new-window');
assert.equal(tasks[4].arguments,'"C:\\pi\\desktop\\electron" --open=jarvis');
assert.equal(jumpTasks({exe:'C:\\PI Planner.exe',appPath:'',icon:''})[3].arguments,'--open=sprint','a packaged app needs no app path');
assert.equal(jumpTasks({exe:'C:\\PI Planner.exe',appPath:'',icon:''})[4].arguments,'--open=jarvis');
assert.deepEqual(jumpTasks({exe:'C:\e.exe',appPath:'',icon:'',temporary:true}).map(task=>task.title),['New window','Quick find','Planning','Jarvis'],'no Sprint view for the temporary edition');
console.log('desktop-targets: ok');
