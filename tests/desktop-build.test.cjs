// PI Planner Desktop's standalone build (npm run build): Electron's own runtime folder with the app's
// files inside, no download and no node_modules. Runs desktop/electron/build.cjs on a fake runtime.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {buildPortable,EXE_NAME}=require(path.join(__dirname,'../desktop/electron/build.cjs'));

const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pi-desktop-build-'));
try{
 const dist=path.join(folder,'dist');
 fs.mkdirSync(path.join(dist,'resources'),{recursive:true});
 fs.mkdirSync(path.join(dist,'locales'));
 fs.writeFileSync(path.join(dist,'electron.exe'),'runtime');
 fs.writeFileSync(path.join(dist,'resources','default_app.asar'),'default app');
 fs.writeFileSync(path.join(dist,'locales','en-US.pak'),'locale');
 fs.writeFileSync(path.join(dist,'locales','fa.pak'),'persian');
 fs.writeFileSync(path.join(dist,'locales','de.pak'),'unused');
 const out=path.join(folder,'PI Planner 5 Desktop');
 fs.mkdirSync(out);
 fs.writeFileSync(path.join(out,'stale.txt'),'from an older build');

 buildPortable({electronDist:dist,appSource:path.join(__dirname,'../desktop/electron'),out});

 assert.equal(EXE_NAME,'PI Planner 5 Desktop.exe');
 assert.equal(fs.readFileSync(path.join(out,EXE_NAME),'utf8'),'runtime','Electron renamed to the app');
 assert.equal(fs.existsSync(path.join(out,'electron.exe')),false);
 assert.equal(fs.existsSync(path.join(out,'stale.txt')),false,'an older build is replaced');
 assert.equal(fs.existsSync(path.join(out,'resources','default_app.asar')),false,"Electron's sample app is left out");
 assert.equal(fs.readFileSync(path.join(out,'locales','en-US.pak'),'utf8'),'locale');
 assert.equal(fs.readFileSync(path.join(out,'locales','fa.pak'),'utf8'),'persian');
 assert.equal(fs.existsSync(path.join(out,'locales','de.pak')),false,'only the English and Persian UI locales ship');
 const pkg=JSON.parse(fs.readFileSync(path.join(out,'resources','app','package.json'),'utf8'));
 assert.equal(pkg.main,'main/main.js');
 assert.equal(pkg.name,'pi-planner-desktop');
 assert.equal('devDependencies' in pkg||'scripts' in pkg,false,'only what runs');
 for(const file of ['main/main.js','main/server.js','preload/preload.js'])assert.equal(fs.existsSync(path.join(out,'resources','app',file)),true,file);
 assert.equal(fs.existsSync(path.join(out,'resources','app','node_modules')),false,'no node_modules');
 assert.equal(fs.existsSync(path.join(out,'resources','app','build.cjs')),false,'no build script');
 assert.throws(()=>buildPortable({electronDist:path.join(folder,'missing'),appSource:path.join(__dirname,'../desktop/electron'),out}),/npm install/);
}finally{fs.rmSync(folder,{recursive:true,force:true});}
console.log('desktop-build: ok');
