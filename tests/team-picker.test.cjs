const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync('app/web/app.js','utf8');
const helpers=source.slice(source.indexOf('let planningTeams='),source.indexOf('let workspaceEpoch='));
const ctx=vm.createContext({team:'Dev',basket:'2603',query:'',data:{stories:[{Team:'Dev',Teams:['Dev','Test'],Basket:'2603',Summary:'Payment gateway','Issue Key':'DEV-123'},{Team:'Test',Basket:'2603',Summary:'Other payment'},{Team:'Test',Basket:'2602'}]},availableTeams:()=>['Dev','Test'],hasTeam:(s,t)=>s.Team===t||s.Teams?.includes(t),storyBasket:s=>s.Basket});
vm.runInContext(helpers,ctx);
assert.equal(vm.runInContext('planningScopeStories().length',ctx),1);
assert.equal(vm.runInContext("planningTeams=['Test','Test','Unknown'];planningScopeStories().length",ctx),2);
assert.equal(vm.runInContext("query='payment DEV-123';matchesPlanningSearch(data.stories[0])",ctx),true);
assert.equal(vm.runInContext("query='DEV-123 missing';matchesPlanningSearch(data.stories[0])",ctx),false);
assert.equal(vm.runInContext("query='\"payment gateway\"';matchesPlanningSearch(data.stories[0])",ctx),true);
assert.equal(vm.runInContext("query='   ';matchesPlanningSearch(data.stories[0])",ctx),true);
assert.equal(vm.runInContext("query='\"gateway payment\"';matchesPlanningSearch(data.stories[0])",ctx),false);
console.log('Multi-team union, deduplication, basket isolation and search checks passed.');
ctx.document={getElementById:()=>({})};ctx.window={};ctx.collapsed=new Set();ctx.teamStories=()=>[];ctx.render=()=>{};
vm.runInContext(fs.readFileSync('app/web/team-picker.js','utf8'),ctx);
vm.runInContext("team='Dev';planningTeams=[]",ctx);
ctx.window.PIPlannerTeamPicker.choose('Test',true);
assert.equal(vm.runInContext("selectedPlanningTeams().join(',')",ctx),'Dev,Test');
ctx.window.PIPlannerTeamPicker.choose('Dev',true);
assert.equal(vm.runInContext("selectedPlanningTeams().join(',')",ctx),'Test');
ctx.window.PIPlannerTeamPicker.choose('Test',true);
assert.equal(vm.runInContext("selectedPlanningTeams().join(',')",ctx),'Test');
ctx.window.PIPlannerTeamPicker.choose('Dev',false);
assert.equal(vm.runInContext("selectedPlanningTeams().join(',')",ctx),'Dev');
ctx.window.PIPlannerTeamPicker.choose('Unknown',true);
assert.equal(vm.runInContext("selectedPlanningTeams().join(',')",ctx),'Dev');
console.log('Ctrl selection, deselection, last-team retention and single-click reset passed.');

const {test}=require('node:test');
const jiraSource=fs.readFileSync('app/web/jira.js','utf8');
const bugSource=fs.readFileSync('app/web/bug-mode.js','utf8');

function refreshContext(){
    const calls=[],notices=[],progress=[],bugs=[];
    let reloads=0;
    const context=vm.createContext({
        team:'Dev',basket:'2603',workspaceEpoch:0,availableTeams:()=>['Dev','Test','Analysis'],
        render:()=>{},message:text=>notices.push(text),refresh:async()=>{reloads++;},
        loadBugs:(fresh,notice,teams)=>bugs.push([fresh,notice,[...teams]]),
        window:{PIPlannerUI:{startRefresh:()=>{},finishRefresh:success=>progress.push(success)}}
    });
    vm.runInContext(helpers+jiraSource,context);
    vm.runInContext("jiraInfo={};jiraDraft={};jiraBaskets=[{basket:'2603',label:'2603 (CMDB-1)'}]",context);
    return {context,calls,notices,progress,bugs,reloads:()=>reloads};
}

test('Refresh Jira uses the teams and basket selected at click time',async()=>{
    const run=refreshContext();
    vm.runInContext("planningTeams=['Test','Dev','Unknown']",run.context);
    run.context.api=async(path,body)=>{
        assert.equal(path,'/api/jira/refresh');
        run.calls.push([body.team,body.basket,body.basketLabel,body.basketScoped]);
        if(body.team==='Dev'){
            run.context.team='Analysis';
            run.context.basket='2604';
        }
        return {resources:{success:true}};
    };
    await vm.runInContext('refreshJiraPlanning()',run.context);
    assert.deepEqual(run.calls,[['Dev','2603','2603 (CMDB-1)',true],['Test','2603','2603 (CMDB-1)',true]]);
    assert.equal(run.reloads(),1);
    assert.deepEqual(run.progress,[true]);
    assert.deepEqual(run.bugs,[]);
});

test('A team failure does not stop later teams or hide their refreshed data',async()=>{
    const run=refreshContext();
    vm.runInContext("planningTeams=['Test','Analysis']",run.context);
    run.context.api=async(path,body)=>{
        run.calls.push(body.team);
        if(body.team==='Test')throw Error('Preview validation failed.');
        return {resources:{success:true}};
    };
    await vm.runInContext('refreshJiraPlanning()',run.context);
    assert.deepEqual(run.calls,['Dev','Test','Analysis']);
    assert.equal(run.reloads(),1);
    assert.match(run.notices.at(-1),/Test: Jira refresh failed\. Preview validation failed\./);
    assert.deepEqual(run.progress,[false]);
    assert.deepEqual(run.bugs,[[true,false,['Dev','Analysis']]]);
});

test('A workspace account change stops the remaining refreshes',async()=>{
    const run=refreshContext();
    vm.runInContext("planningTeams=['Test']",run.context);
    run.context.api=async(path,body)=>{
        run.calls.push(body.team);
        run.context.workspaceEpoch++;
        throw Object.assign(Error('Workspace account changed.'),{code:'SESSION_CHANGED'});
    };
    await vm.runInContext('refreshJiraPlanning()',run.context);
    assert.deepEqual(run.calls,['Dev']);
    assert.equal(run.reloads(),0);
    assert.deepEqual(run.progress,[false]);
});

test('Bugs read every selected team and count shared issues once',async()=>{
    const calls=[],scope=['Dev','Test'],story=[{'Issue Key':'DEV-1',Team:'Dev'}];
    const ctx=vm.createContext({team:'Dev',basket:'2603',workspaceEpoch:0,view:'Planning',
        selectedPlanningTeams:()=>scope,window:{addEventListener(){}},
        api:async(path,body)=>{
            calls.push([path,body]);
            if(!body)return {};
            const bugs={B1:{key:'B1',statusCategory:'open'},B2:{key:'B2',statusCategory:'open'}};
            return {snapshot:body.team==='Dev'?{bugs,edges:[{from:'DEV-1',to:'B1',relation:'relates to'}]}:
                {bugs,underOthers:[{story:'DEV-1',bug:'B1',relation:'relates to'}],other:['B1','B2']}};
        }
    });
    vm.runInContext(bugSource.slice(0,bugSource.indexOf('// The tile icon of a bug variant:')),ctx);
    await vm.runInContext('loadBugs()',ctx);
    assert.deepEqual(calls.filter(([,body])=>body).map(([,body])=>body.team),['Dev','Test']);
    ctx.stories=story;
    const result=vm.runInContext('const snapshot=selectedBugEntry(stories).snapshot; [snapshot.edges.length,snapshot.underOthers.length,buildBugTree(stories,snapshot).counts.total]',ctx);
    assert.deepEqual([...result],[1,0,2]);
});
