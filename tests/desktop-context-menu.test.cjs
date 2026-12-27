// PI Planner Desktop: the right-click menu that the old Edge window had (phase 1 review): editing, copy,
// spelling, links and navigation. Runs desktop/electron/main/context-menu.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {menuItems}=require(path.join(__dirname,'../desktop/electron/main/context-menu.js'));
const origin='http://127.0.0.1:4321';
const flags=(on={})=>({canUndo:false,canRedo:false,canCut:false,canCopy:false,canPaste:false,canSelectAll:false,...on});
const params=(extra={})=>({isEditable:false,selectionText:'',linkURL:'',misspelledWord:'',dictionarySuggestions:[],editFlags:flags(),...extra});
const ids=items=>items.map(item=>item.type==='separator'?'-':item.id);
const nav={canGoBack:true,canGoForward:false};

const editing=menuItems(params({isEditable:true,editFlags:flags({canUndo:true,canCut:true,canCopy:true,canPaste:true,canSelectAll:true})}),origin,nav);
assert.deepEqual(ids(editing),['undo','redo','-','cut','copy','paste','-','selectAll']);
assert.equal(editing.find(item=>item.id==='redo').enabled,false);
assert.equal(editing.find(item=>item.id==='paste').enabled,true);

const spelling=menuItems(params({isEditable:true,misspelledWord:'planed',dictionarySuggestions:['planned','planted']}),origin,nav);
assert.deepEqual(ids(spelling).slice(0,3),['replace:planned','replace:planted','-']);
assert.equal(spelling[0].label,'planned');

assert.deepEqual(ids(menuItems(params({selectionText:'DEMO-102'}),origin,nav)),['copy']);

const external=menuItems(params({linkURL:'https://jira.example/browse/A-1'}),origin,nav);
assert.deepEqual(ids(external),['openLink','copyLink']);
assert.equal(external[0].label,'Open link in browser');
assert.equal(menuItems(params({linkURL:`${origin}/story.html?key=A-1`}),origin,nav)[0].label,'Open link in new window');
assert.equal(menuItems(params({linkURL:'mailto:team@example.com'}),origin,nav)[0].label,'Send email');
assert.deepEqual(ids(menuItems(params({linkURL:'javascript:void(0)'}),origin,nav)),['back','forward','-','reload'],'script links get the page menu');
assert.deepEqual(ids(menuItems(params({linkURL:'https://jira.example/x',selectionText:'A-1'}),origin,nav)),['openLink','copyLink','-','copy']);

const blank=menuItems(params(),origin,nav);
assert.deepEqual(ids(blank),['back','forward','-','reload']);
assert.equal(blank[0].enabled,true);
assert.equal(blank[1].enabled,false);
console.log('desktop-context-menu: ok');
