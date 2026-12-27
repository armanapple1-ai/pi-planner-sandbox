const assert=require('node:assert/strict');
const C=require('../app/web/capacity-calculator.js');

assert.deepEqual(C.FIELDS.map(f=>f.coefField),['BasketTsr','BasketBug','BugResource','BufferResource']);
// Alex's example: BasketBug 0.20 = 100 h means Capacity is 500 h.
assert.equal(C.totalFrom(100,0.2),500);
assert.equal(C.hoursFor(500,0.15),75);
assert.equal(C.round(C.hoursFor(500,0.13),6),65);
assert.equal(C.round(C.coefFor(500,20),6),0.04,'20 h of 500 h needs 0.04');
assert.equal(C.coefFor(0,20),0,'no Capacity gives no coefficient instead of Infinity');
assert.equal(C.totalFrom(100,0),0);
const jira={total:1008,coefs:{tsr:.9,basketBug:0,bug:0,buffer:.1},hours:{tsr:907.2,basketBug:0,bug:null,buffer:77.3}};
assert.equal(C.fieldHours(jira,'tsr',jira),907.2);
assert.equal(C.fieldHours(jira,'buffer',jira),77.3,'keep unrecalculated Jira hours');
assert.equal(C.fieldHours(jira,'bug',jira),null,'empty Jira hours are not zero');
assert.equal(C.fieldHours({...jira,total:1200},'buffer',jira),120,'edits calculate estimates');
assert.equal(C.round(C.fieldHours({...jira,coefs:{...jira.coefs,tsr:.8}},'tsr',jira),1),806.4);

assert.deepEqual(C.check({tsr:0.7,basketBug:0.2,bug:0,buffer:0.1}),{sum:1,off:0,ok:true});
const over=C.check({tsr:0.76,basketBug:0.2,bug:0,buffer:0.1});
assert.equal(over.ok,false);assert.equal(over.sum,1.06);assert.equal(over.off,0.06);
assert.equal(C.check({tsr:0.7,basketBug:0.04,bug:0,buffer:0.1}).off,-0.16);

assert.deepEqual(C.balance({tsr:0.7,basketBug:0.04,bug:0,buffer:0.1},'buffer'),{tsr:0.7,basketBug:0.04,bug:0,buffer:0.26});
assert.deepEqual(C.balance({tsr:0.76,basketBug:0.2,bug:0,buffer:0.1},'tsr'),{tsr:0.7,basketBug:0.2,bug:0,buffer:0.1});
assert.equal(C.balance({tsr:0.9,basketBug:0.2,bug:0,buffer:0.05},'buffer'),null,'never makes a coefficient negative');

assert.equal(C.signed(-80,1),'−80');assert.equal(C.signed(12.34,1),'+12.3');assert.equal(C.signed(0,1),'0');

// Team panel: TSR hours split by Plannable; people without a name are left out.
const shares=C.personShares([{name:'A',plannable:1},{name:'B',plannable:0.5},{plannable:1}],300);
assert.equal(shares.total,1.5);
assert.deepEqual(shares.people.map(p=>[p.name,p.hours]),[['A',200],['B',100]]);
assert.equal(C.personShares([{name:'A',resourceKey:'RES-1',plannable:1}],100).people[0].resourceKey,'RES-1');
assert.equal(C.scaledTotal(1000,2.5,2.0),800);
assert.equal(C.scaledTotal(1000,0,0),1000);
assert.deepEqual(C.personShares([{name:'A',plannable:0}],100).people[0].hours,0,'zero Plannable gives 0 h, not NaN');
assert.deepEqual(C.personShares(null,100),{total:0,people:[]});
console.log('capacity-calculator tests passed');
