// PI Planner Desktop (Electron): the window's keyboard shortcuts, read from physical keys (input.code)
// so they work on every keyboard layout, Persian included. Runs desktop/electron/main/shortcuts.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {shortcutFor,globalAccelerator}=require(path.join(__dirname,'../desktop/electron/main/shortcuts.js'));
const key=(code,extra={})=>({type:'keyDown',code,key:'',control:false,shift:false,alt:false,meta:false,...extra});

assert.equal(shortcutFor(key('KeyR',{control:true,key:'r'})),'reload');
assert.equal(shortcutFor(key('KeyR',{control:true,key:'ق'})),'reload','Persian layout: same physical key');
assert.equal(shortcutFor(key('F5',{key:'F5'})),'reload');
assert.equal(shortcutFor(key('Equal',{control:true})),'zoomIn');
assert.equal(shortcutFor(key('Equal',{control:true,shift:true})),'zoomIn','Ctrl and + on the main keyboard');
assert.equal(shortcutFor(key('NumpadAdd',{control:true})),'zoomIn');
assert.equal(shortcutFor(key('Minus',{control:true})),'zoomOut');
assert.equal(shortcutFor(key('NumpadSubtract',{control:true})),'zoomOut');
assert.equal(shortcutFor(key('Digit0',{control:true})),'zoomReset');
assert.equal(shortcutFor(key('Numpad0',{control:true})),'zoomReset');
assert.equal(shortcutFor(key('KeyI',{control:true,shift:true})),'devtools');

// Browser habits kept from the old Edge window (phase 1 review): back, forward, print and find.
assert.equal(shortcutFor(key('ArrowLeft',{alt:true})),'back');
assert.equal(shortcutFor(key('ArrowRight',{alt:true})),'forward');
assert.equal(shortcutFor(key('BrowserBack')),'back','the keyboard Back key');
assert.equal(shortcutFor(key('BrowserForward')),'forward');
assert.equal(shortcutFor(key('KeyP',{control:true})),'print');
assert.equal(shortcutFor(key('KeyF',{control:true})),'find');
assert.equal(shortcutFor(key('KeyF',{control:true,key:'ب'})),'find','Persian layout: same physical key');
assert.equal(shortcutFor(key('ArrowLeft')),null,'plain arrows move the caret');
assert.equal(shortcutFor(key('ArrowLeft',{alt:true,shift:true})),null);
assert.equal(shortcutFor(key('KeyR')),null,'plain R types');
assert.equal(shortcutFor(key('KeyR',{control:true,shift:true})),null,'Ctrl+Shift+R is not taken');
assert.equal(shortcutFor(key('KeyR',{control:true,alt:true})),null,'AltGr (Ctrl+Alt) is left to the keyboard');
assert.equal(shortcutFor(key('KeyI',{control:true})),null,'Ctrl+I is left to the page');
assert.equal(shortcutFor(key('F5',{control:true})),null);
assert.equal(shortcutFor({...key('KeyR',{control:true}),type:'keyUp'}),null,'only key presses');
assert.equal(shortcutFor(null),null);
// The quick find shortcut chosen in Settings, as an Electron global accelerator.
assert.equal(globalAccelerator('Ctrl+Alt+P'),'Ctrl+Alt+P');
assert.equal(globalAccelerator('Ctrl+Shift+Space'),'Ctrl+Shift+Space');
assert.equal(globalAccelerator('Alt+F9'),'Alt+F9');
assert.equal(globalAccelerator('Ctrl+7'),'Ctrl+7');
assert.equal(globalAccelerator('P'),null,'needs Ctrl, Alt or Shift');
assert.equal(globalAccelerator('Shift+P'),null,'Shift alone with a letter would block typing capitals');
assert.equal(globalAccelerator('Ctrl+Alt+Delete'),null);
assert.equal(globalAccelerator('Ctrl+Alt+P; rm'),null);
assert.equal(globalAccelerator(''),null);
console.log('desktop-shortcuts: ok');
