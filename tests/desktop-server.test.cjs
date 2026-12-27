// PI Planner Desktop (Electron): starting, reusing and stopping the local server. The "server" here is
// tests/fixtures/fake-planner-server.cjs run by this Node, so no Python, database or Jira is involved.
// Runs desktop/electron/main/server.js.
const assert=require('node:assert/strict'),{execFileSync}=require('node:child_process'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const server=require(path.join(__dirname,'../desktop/electron/main/server.js'));
const FAKE=path.join(__dirname,'fixtures','fake-planner-server.cjs');
const fake=(...flags)=>({command:process.execPath,args:[FAKE,...flags],cwd:__dirname,env:{...process.env,FAKE_DATABASE_ID:'abc123'}});

(async()=>{
 const children=[];
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pi-desktop-server-'));
 try{
  assert.equal(server.parseServerUrl('PI Planner: http://127.0.0.1:5001'),'http://127.0.0.1:5001');
  assert.equal(server.parseServerUrl('PI Planner shared server: https://x'),null);
  assert.equal(server.parseServerUrl('Open http://127.0.0.1:5001'),null);
  assert.equal(server.healthOk({ok:true,database:'ok',version:''}),false);
  assert.equal(server.healthOk({ok:true,database:'ok',version:'5.1.0'}),true);
  assert.equal(server.healthOk(null),false);
  assert.deepEqual(server.pythonCommand({python:'',env:{}}),{command:'py',prefix:['-3']});
  assert.deepEqual(server.pythonCommand({python:'',env:{PI_PLANNER_PYTHON:'C:\\q.exe'}}),{command:'C:\\q.exe',prefix:[]});
  assert.equal(server.pythonCommand({python:'C:\\p.exe',env:{PI_PLANNER_PYTHON:'x'}}).command,'C:\\p.exe');
  assert.deepEqual(server.serverArgs({prefix:['-3'],appDir:'C:\\app',port:0}),
   ['-3','-B',path.join('C:\\app','server.py'),'--edition','sandbox','--port','0','--exit-with-parent']);
  assert.equal(server.stateDir({PI_PLANNER_DESKTOP_STATE:'D:\\state'}),'D:\\state');
  assert.equal(server.stateDir({LOCALAPPDATA:'C:\\L'}),path.join('C:\\L','PI Planner 5 Desktop'));

  // Starts, answers, stops cleanly when its input closes.
  const lines=[];
  const started=await server.startServer({...fake(),onLine:line=>lines.push(line)});
  children.push(started.child);
  assert.match(started.url,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await server.checkHealth(started.url),true);
  assert(lines.some(line=>line.startsWith('PI Planner: http://')),'server lines reach onLine');

  // Reused through last-port.txt while it runs; not after it stops.
  server.rememberPort(folder,started.url);
  const same={databaseId:'abc123',ports:[]};
  assert.equal(await server.reuseServer(folder,same),started.url);
  assert.equal(await server.reuseServer(folder,{databaseId:'other',ports:[]}),null,'a server on another database is not reused');
  assert.equal(await server.reuseServer(path.join(folder,'missing'),{databaseId:'abc123',ports:[Number(new URL(started.url).port)]}),started.url,'found on a listed port without a port file');
  assert.equal(server.databaseId('C:\\Data\\Planner.sqlite3'),'9f2eaacdf7e920fc','same value as desktop_state.database_id');
  assert.equal(server.databaseId('C:\\Daten\\Stra\u00dfe\\\u0130.sqlite3'),'d0c3e0a7dd2484ca','non-ASCII folders: the same value too');
  if(process.platform==='win32'){
   // A nonexistent database inside a junction or Windows 8.3 short path must hash identically before
   // and after creation, matching Python Path.resolve() (otherwise the local bridge token check fails).
   const realDir=path.join(folder,'real.long.profile');
   const juncDir=path.join(folder,'junc-profile');
   fs.mkdirSync(realDir,{recursive:true});
   fs.symlinkSync(realDir,juncDir,'junction');
   try{
    const missingViaJunc=path.join(juncDir,'nested','planner.sqlite3');
    const missingViaReal=path.join(realDir,'nested','planner.sqlite3');
    const idBefore=server.databaseId(missingViaJunc);
    assert.equal(idBefore,server.databaseId(missingViaReal),'nonexistent DB through junction resolves existing ancestor');
    let shortDir='';
    try{
     shortDir=execFileSync('cmd.exe',['/d','/c',`for %I in ("${realDir}") do @echo %~sI`],{encoding:'utf8',windowsVerbatimArguments:true}).trim();
    }catch{ /* volume without 8.3 short names */ }
    if(shortDir&&fs.existsSync(shortDir)&&shortDir.toLowerCase()!==realDir.toLowerCase()){
     assert.equal(server.databaseId(path.join(shortDir,'nested','planner.sqlite3')),idBefore,'nonexistent DB through 8.3 short path matches real path');
    }
    fs.mkdirSync(path.join(realDir,'nested'),{recursive:true});
    fs.writeFileSync(missingViaReal,'');
    assert.equal(server.databaseId(missingViaJunc),idBefore,'databaseId stays identical after DB file is created');
   }finally{
    fs.unlinkSync(juncDir);
   }
  }
  assert.equal(await server.stopServer(started.child),'clean');
  assert.equal(started.child.exitCode,0);
  assert.equal(await server.reuseServer(folder,same),null,'stopped server is not reused');
  assert.equal(await server.stopServer(started.child),'gone');
  fs.writeFileSync(path.join(folder,'last-port.txt'),'abc');
  assert.equal(await server.reuseServer(folder,same),null,'garbage port file');
  assert.equal(await server.reuseServer(path.join(folder,'missing'),same),null,'no port file');

  // A server that refuses to start: the caller gets its last lines.
  await assert.rejects(server.startServer({...fake('--fail'),onLine:()=>{}}),
   err=>err.lines.some(line=>line.includes('Another PI Planner process owns this database.')));

  // A server that never becomes ready: given up after the timeout, and not left running.
  let hung;
  await assert.rejects(server.startServer({...fake('--silent'),onLine:()=>{},readyTimeoutMs:1500,onSpawn:child=>{hung=child;children.push(child);}}),
   err=>/did not start/.test(err.message));
  await new Promise(resolve=>setTimeout(resolve,500));
  assert.notEqual(hung.exitCode===null&&hung.signalCode===null,true,'timed-out server was stopped');
  console.log('desktop-server: ok');
 }finally{
  for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill();
  fs.rmSync(folder,{recursive:true,force:true});
 }
})().catch(error=>{console.error(error);process.exit(1);});
