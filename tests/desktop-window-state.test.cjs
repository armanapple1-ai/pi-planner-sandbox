// PI Planner Desktop (Electron): the main window reopens where it was, unless that place is no longer
// on any connected display. Runs desktop/electron/main/window-state.js.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {DEFAULT,MIN,loadState,saveState,restoreBounds}=require(path.join(__dirname,'../desktop/electron/main/window-state.js'));

assert.deepEqual(DEFAULT,{width:1440,height:900});
assert.deepEqual(MIN,{width:1024,height:640});
const laptop={workArea:{x:0,y:0,width:1920,height:1040}},tv={workArea:{x:1920,y:0,width:3840,height:2120}};

const onTv={bounds:{x:2100,y:100,width:1600,height:1000},maximized:true};
assert.deepEqual(restoreBounds(onTv,[laptop,tv]),{bounds:{x:2100,y:100,width:1600,height:1000},maximized:true},'kept on a connected display');
assert.deepEqual(restoreBounds(onTv,[laptop]),{bounds:{width:1440,height:900},maximized:false},'display gone: default size, centred');
const corner={bounds:{x:1870,y:990,width:1200,height:800},maximized:false};
assert.deepEqual(restoreBounds(corner,[laptop]).bounds,{width:1440,height:900},'under 100x100 px visible counts as gone');
assert.deepEqual(restoreBounds({bounds:{x:10,y:10,width:500,height:300},maximized:false},[laptop]).bounds,{x:10,y:10,width:1024,height:640},'clamped to the minimum size');
assert.deepEqual(restoreBounds(null,[laptop]),{bounds:{width:1440,height:900},maximized:false},'nothing saved');
assert.deepEqual(restoreBounds({bounds:{x:'a'}},[laptop]),{bounds:{width:1440,height:900},maximized:false},'nonsense saved');

// Pop-out windows are remembered per display layout (the laptop alone, or the laptop and the room TV).
const {layoutKey}=require(path.join(__dirname,'../desktop/electron/main/window-state.js'));
const withIds=[{id:1,bounds:{x:0,y:0,width:1920,height:1080}},{id:2,bounds:{x:1920,y:0,width:3840,height:2160}}];
assert.equal(layoutKey(withIds),'1:0,0,1920x1080|2:1920,0,3840x2160');
assert.equal(layoutKey([...withIds].reverse()),layoutKey(withIds),'the order displays are listed in does not matter');
assert.notEqual(layoutKey([withIds[0]]),layoutKey(withIds),'a display added or removed is another layout');
assert.equal(layoutKey([]),'');

const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pi-desktop-state-'));
try{
 const file=path.join(folder,'deeper','window-state.json');
 assert.equal(loadState(file),null,'missing file');
 saveState(file,onTv);
 assert.deepEqual(loadState(file),onTv,'saved into a folder that did not exist');
 fs.writeFileSync(file,'{broken');
 assert.equal(loadState(file),null,'broken file');
 assert.doesNotThrow(()=>saveState(path.join(folder,'deeper','window-state.json','x.json'),onTv),'saving never throws');
}finally{fs.rmSync(folder,{recursive:true,force:true});}
console.log('desktop-window-state: ok');
