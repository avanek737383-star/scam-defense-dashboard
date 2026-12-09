import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
// Regression (Dec 9, 2026): the server rewrites state.json from its in-memory
// store on every save, and used to silently destroy edits made directly to
// the file while it ran — a logging script's appended event vanished that
// way on Dec 8. persist() now re-reads the file and reconciles before
// writing. This test makes the outside edit exactly like those scripts do,
// forces a server save through the API, and proves the edit survives both
// in the file and in the server's own memory.
test('a direct state.json edit made while the server runs survives the next server save',async()=>{const dir=await mkdtemp(join(tmpdir(),'scam-merge-')),base='http://127.0.0.1:18895';
 await writeFile(join(dir,'state.json'),JSON.stringify({cases:[{id:'seed-case',phone:'+15555550112',label:'Seed case',reason:'A synthetic seed case for the merge regression test.',notes:'Original operator note.',confirmedAt:'2026-01-01T00:00:00.000Z'}],trash:[],events:[],stats:{totalCalls:0,totalDurationSeconds:0,totalVoicemails:0},stopped:false}));
 const child=spawn(process.execPath,['--import',resolve('tests/mock-fetch.mjs'),'server.mjs'],{env:{...process.env,PORT:'18895',WEBHOOK_PORT:'18896',DASHBOARD_USER:'operator',DASHBOARD_PASSWORD:'test-only',DATA_DIR:dir},stdio:['ignore','pipe','pipe']});let logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
 try{let ready=false;for(let i=0;i<50;i++){try{if((await fetch(base)).ok){ready=true;break;}}catch{}await wait(100);}assert.ok(ready,logs);
  let r=await fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'operator',password:'test-only'})});assert.equal(r.status,200);const cookie=r.headers.getSetCookie()[0].split(";")[0];
  const api=async(path,data,method='POST')=>fetch(base+path,{method,headers:{cookie,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
  // The outside edit, written straight to the file behind the server's back:
  const disk=JSON.parse(await readFile(join(dir,'state.json'),'utf8'));
  disk.events.unshift({id:'external-event-1',at:'2026-12-09T19:00:00.000Z',action:'EXTERNAL_LOG',detail:'Appended by an outside script'});
  disk.cases.push({id:'external-case',phone:'+15555550111',label:'Outside-added case',reason:'A synthetic outside addition.',notes:'',confirmedAt:'2026-12-09T19:00:00.000Z'});
  disk.cases.find(c=>c.id==='seed-case').notes='Original operator note.\nDec 9: outside note appended file-side.';
  await writeFile(join(dir,'state.json'),JSON.stringify(disk,null,2));
  // Force a server save through the API (creating a case audits + persists):
  r=await api('/api/cases',{phone:'+15555550110',label:'Trigger case',reason:'A synthetic case whose creation forces a save.',confirmed:true});assert.equal(r.status,201);
  let saved=null;for(let i=0;i<50;i++){try{const t=JSON.parse(await readFile(join(dir,'state.json'),'utf8'));if(t.cases.some(c=>c.label==='Trigger case')&&t.cases.some(c=>c.id==='external-case')&&t.events.some(e=>e.id==='external-event-1')){saved=t;break;}}catch{}await wait(100);}
  assert.ok(saved,'the outside event and case must survive the server save');
  assert.ok(saved.cases.some(c=>c.label==='Trigger case'),'the server save itself must still land');
  const seed=saved.cases.find(c=>c.id==='seed-case');
  assert.match(seed.notes,/Original operator note\./);assert.match(seed.notes,/outside note appended file-side/,'the file-side note append must survive');
  const state=await (await api('/api/state',undefined,'GET')).json();
  assert.ok(state.events.some(e=>e.id==='external-event-1'),'the outside event must be reconciled into server memory');
  assert.ok(state.cases.some(c=>c.id==='external-case'),'the outside case must be reconciled into server memory');
  // And the other direction: a case the server itself archives must stay
  // archived even though the on-disk baseline still lists it as active.
  const trigger=saved.cases.find(c=>c.label==='Trigger case');
  assert.equal((await api('/api/cases/'+trigger.id,undefined,'DELETE')).status,200);
  let after=null;for(let i=0;i<50;i++){try{const t=JSON.parse(await readFile(join(dir,'state.json'),'utf8'));if(t.trash.some(c=>c.id===trigger.id)&&!t.cases.some(c=>c.id===trigger.id)){after=t;break;}}catch{}await wait(100);}
  assert.ok(after,'a server-side archive must not be undone by the reconcile');
 }finally{child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('exit',r)),wait(3000)]);if(child.exitCode===null)child.kill('SIGKILL');await rm(dir,{recursive:true,force:true});}
});
