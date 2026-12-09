import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
// Deletion audit trail (Dec 9, 2026): a case vanished from the dashboard and
// the mechanism could only be proved circumstantially, because moving a case
// to trash was not event-logged at all and TRASH_EMPTIED named none of the
// cases it destroyed. The destructive lifecycle actions now log events that
// snapshot the case's identity (id, phone, label, trashed-at) into the event
// itself, so the record survives the case. This test drives the real API
// against synthetic cases and proves each event carries its snapshot.
test('trashing, restoring, deleting and emptying trash all log self-sufficient identity snapshots',async()=>{const dir=await mkdtemp(join(tmpdir(),'scam-delaudit-')),base='http://127.0.0.1:18903';
 await writeFile(join(dir,'state.json'),JSON.stringify({cases:[],trash:[],events:[],stats:{totalCalls:0,totalDurationSeconds:0,totalVoicemails:0},stopped:false}));
 const child=spawn(process.execPath,['--import',resolve('tests/mock-fetch.mjs'),'server.mjs'],{env:{...process.env,PORT:'18903',WEBHOOK_PORT:'18904',DASHBOARD_USER:'operator',DASHBOARD_PASSWORD:'test-only',DATA_DIR:dir},stdio:['ignore','pipe','pipe']});let logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
 try{let ready=false;for(let i=0;i<50;i++){try{if((await fetch(base)).ok){ready=true;break;}}catch{}await wait(100);}assert.ok(ready,logs);
  let r=await fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'operator',password:'test-only'})});assert.equal(r.status,200);const cookie=((r.headers.get('set-cookie'))||'').split(';')[0];
  const api=async(path,data,method='POST')=>fetch(base+path,{method,headers:{cookie,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
  const state=async()=>(await api('/api/state',undefined,'GET')).json();
  const makeCase=async(phone,label)=>{const res=await api('/api/cases',{phone,label,reason:'A synthetic case created by the deletion-audit regression test.',confirmed:true});assert.equal(res.status,201);return res.json();};
  const a=await makeCase('+15555550113','Deletion audit case A');
  const b=await makeCase('+15555550114','Deletion audit case B');

  // Trash case A: CASE_TRASHED must carry A's identity and its trashed-at time.
  assert.equal((await api('/api/cases/'+a.id,undefined,'DELETE')).status,200);
  let s=await state();
  const trashedA=s.trash.find(c=>c.id===a.id);assert.ok(trashedA,'case A must be in trash');
  const evTrashed=s.events.find(e=>e.action==='CASE_TRASHED'&&e.case&&e.case.id===a.id);
  assert.ok(evTrashed,'a CASE_TRASHED event with a case snapshot must exist');
  assert.equal(evTrashed.case.phone,a.phone);assert.equal(evTrashed.case.label,a.label);
  assert.equal(evTrashed.case.trashedAt,trashedA.archivedAt,'the snapshot must record when the case was trashed');
  assert.ok(!s.events.some(e=>e.action==='CASE_ARCHIVED'),'the old CASE_ARCHIVED name must no longer be emitted');

  // Restore case A: CASE_RESTORED keeps the snapshot, including when it was trashed.
  assert.equal((await api('/api/cases/'+a.id+'/restore')).status,200);
  s=await state();
  const evRestored=s.events.find(e=>e.action==='CASE_RESTORED'&&e.case&&e.case.id===a.id);
  assert.ok(evRestored,'a CASE_RESTORED event with a case snapshot must exist');
  assert.equal(evRestored.case.phone,a.phone);assert.equal(evRestored.case.trashedAt,trashedA.archivedAt);

  // Trash both, then permanently delete B from trash: CASE_DELETED names B.
  assert.equal((await api('/api/cases/'+a.id,undefined,'DELETE')).status,200);
  assert.equal((await api('/api/cases/'+b.id,undefined,'DELETE')).status,200);
  assert.equal((await api('/api/trash/'+b.id,undefined,'DELETE')).status,200);
  s=await state();
  const evDeleted=s.events.find(e=>e.action==='CASE_DELETED'&&e.case&&e.case.id===b.id);
  assert.ok(evDeleted,'a CASE_DELETED event with a case snapshot must exist');
  assert.equal(evDeleted.case.phone,b.phone);assert.equal(evDeleted.case.label,b.label);
  assert.ok(evDeleted.case.trashedAt,'the deleted snapshot must record when the case was trashed');
  assert.ok(!s.events.some(e=>e.action==='CASE_PURGED'),'the old CASE_PURGED name must no longer be emitted');
  assert.ok(!s.trash.some(c=>c.id===b.id)&&!s.cases.some(c=>c.id===b.id),'case B must be gone entirely');

  // Empty the trash (only A remains): TRASH_EMPTIED must list A's identity.
  assert.equal((await api('/api/trash',undefined,'DELETE')).status,200);
  s=await state();
  const evEmptied=s.events.find(e=>e.action==='TRASH_EMPTIED');
  assert.ok(evEmptied,'a TRASH_EMPTIED event must exist');
  assert.ok(Array.isArray(evEmptied.cases),'TRASH_EMPTIED must carry the destroyed cases list');
  assert.equal(evEmptied.cases.length,1);
  assert.equal(evEmptied.cases[0].id,a.id);assert.equal(evEmptied.cases[0].phone,a.phone);assert.equal(evEmptied.cases[0].label,a.label);
  assert.ok(evEmptied.cases[0].trashedAt,'the emptied snapshot must record when the case was trashed');
  assert.match(evEmptied.detail,/Deletion audit case A/,'the human-readable detail must name the destroyed case');
  assert.equal(s.cases.length,0);assert.equal(s.trash.length,0);

  // The persisted file is the durable record: the snapshot must be in it too.
  let saved=null;for(let i=0;i<50;i++){try{const t=JSON.parse(await readFile(join(dir,'state.json'),'utf8'));if(t.events.some(e=>e.action==='TRASH_EMPTIED'&&Array.isArray(e.cases)&&e.cases.length===1)){saved=t;break;}}catch{}await wait(100);}
  assert.ok(saved,'the TRASH_EMPTIED snapshot must be persisted to state.json');
 }finally{child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('exit',r)),wait(3000)]);if(child.exitCode===null)child.kill('SIGKILL');await rm(dir,{recursive:true,force:true});}
});
