// PI Planner Desktop: Windows toast XML with buttons that open pi-planner:// links. Text is escaped.
// Runs desktop/electron/main/toast.js.
const assert=require('node:assert/strict'),path=require('node:path');
const {toastXml}=require(path.join(__dirname,'../desktop/electron/main/toast.js'));

assert.equal(toastXml({title:'Refresh ready to review',body:'Framework · 2603 finished refreshing.',launch:'pi-planner://refresh-preview',
 actions:[{label:'Review',link:'pi-planner://refresh-preview'},{label:'Dismiss',link:''}]}),
 '<toast launch="pi-planner://refresh-preview" activationType="protocol"><visual><binding template="ToastGeneric">'+
 '<text>Refresh ready to review</text><text>Framework · 2603 finished refreshing.</text></binding></visual>'+
 '<actions><action content="Review" arguments="pi-planner://refresh-preview" activationType="protocol"/>'+
 '<action content="Dismiss" arguments="dismiss" activationType="system"/></actions><audio silent="true"/></toast>');
assert.equal(toastXml({title:'A & <B>',body:'"quoted" \'too\''}),
 '<toast><visual><binding template="ToastGeneric"><text>A &amp; &lt;B&gt;</text><text>&quot;quoted&quot; &apos;too&apos;</text></binding></visual><audio silent="true"/></toast>');
assert.equal((toastXml({title:'t',body:'b',actions:[1,2,3].map(i=>({label:`L${i}`,link:'pi-planner://drafts'}))}).match(/<action /g)||[]).length,2,'two buttons at most');
console.log('desktop-toast: ok');
