// PI Planner Desktop main window: title bar and page placement, the Windows title, and the colours the
// title bar may set on the native window buttons. Runs desktop/electron/main/chrome.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {BAR_HEIGHT,PRESENTER_BAR_HEIGHT,layout,windowTitle,overlayColors}=require(path.join(__dirname,'../desktop/electron/main/chrome.js'));

assert.equal(BAR_HEIGHT,40);
assert.deepEqual(layout({width:1440,height:900}),{bar:{x:0,y:0,width:1440,height:40},page:{x:0,y:40,width:1440,height:860}});
assert.deepEqual(layout({width:800,height:30}),{bar:{x:0,y:0,width:800,height:40},page:{x:0,y:40,width:800,height:0}});
assert.deepEqual(layout({width:-5,height:NaN}),{bar:{x:0,y:0,width:0,height:40},page:{x:0,y:40,width:0,height:0}});

// A presenter window's taller title bar (48 px), and its native buttons to match.
assert.deepEqual(layout({width:1440,height:900},48),{bar:{x:0,y:0,width:1440,height:48},page:{x:0,y:48,width:1440,height:852}});
assert.deepEqual(overlayColors({color:'#FFFFFF',symbolColor:'#0A0A0A'},48),{color:'#FFFFFF',symbolColor:'#0A0A0A',height:48});
assert.equal(PRESENTER_BAR_HEIGHT,48);

assert.equal(windowTitle('Planning','Framework'),'PI Planner — Planning · Framework');
assert.equal(windowTitle('Planning',''),'PI Planner — Planning');
assert.equal(windowTitle('',''),'PI Planner');
assert.equal(windowTitle('','Framework'),'PI Planner');

assert.deepEqual(overlayColors({color:'#1C2834',symbolColor:'#E5EDF5'}),{color:'#1C2834',symbolColor:'#E5EDF5',height:40});
assert.equal(overlayColors({color:'red',symbolColor:'#000000'}),null,'only #RRGGBB');
assert.equal(overlayColors({color:'#FFFFFF'}),null);
assert.equal(overlayColors(null),null);
console.log('desktop-chrome: ok');
