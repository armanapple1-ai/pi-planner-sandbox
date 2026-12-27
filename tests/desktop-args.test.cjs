// PI Planner Desktop (Electron): the app's own command-line options, read from process.argv while
// Electron's and Chromium's flags are ignored. Runs desktop/electron/main/args.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {parseArgs}=require(path.join(__dirname,'../desktop/electron/main/args.js'));

assert.deepEqual(
 parseArgs(['electron.exe','.','--check','--port=8123','--python=C:\\py.exe','--parent-pid=42','--inspect=9229','--screenshot=C:\\shots']),
 {check:true,quit:false,parentPid:42,python:'C:\\py.exe',port:8123,screenshot:'C:\\shots',hidden:false,open:'',link:'',checkLink:''});
assert.deepEqual(parseArgs(['electron.exe','.']),{check:false,quit:false,parentPid:0,python:'',port:0,screenshot:'',hidden:false,open:'',link:'',checkLink:''});
assert.equal(parseArgs(['electron.exe','.','--hidden']).hidden,true,'--hidden starts in the tray (start with Windows)');
assert.equal(parseArgs(['electron.exe','.','--open=planning']).open,'planning');
assert.equal(parseArgs(['electron.exe','.','--open=new-window']).open,'new-window');
assert.equal(parseArgs(['electron.exe','.','--open=../x']).open,'','only plain names');
assert.equal(parseArgs(['electron.exe','.','--quit']).quit,true,'--quit asks a running app to quit');
assert.equal(parseArgs(['electron.exe','.','--port=70000']).port,0,'out-of-range port is ignored');
assert.equal(parseArgs(['electron.exe','.','--port=abc']).port,0,'non-numeric port is ignored');
assert.equal(parseArgs(['electron.exe','.','--parent-pid=-3']).parentPid,0,'negative pid is ignored');
assert.equal(parseArgs(['electron.exe','.','--python=C:\\Program Files\\Python\\python.exe']).python,'C:\\Program Files\\Python\\python.exe');
assert.equal(parseArgs(['electron.exe','.','pi-planner://story/DEMO-1']).link,'pi-planner://story/DEMO-1','a link Windows passes on its own');
assert.equal(parseArgs(['electron.exe','.','--check-link=pi-planner://open/sprint']).checkLink,'pi-planner://open/sprint');
console.log('desktop-args: ok');
