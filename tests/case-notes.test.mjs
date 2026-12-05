import test from 'node:test';
import assert from 'node:assert/strict';
import {appendPostCallNote,updateCaseMemory,purgeCaseRecord,detectObservedPitch} from '../case-notes.mjs';

const callSummary={
  id:'call-1',
  caseId:'case-1',
  endedAt:'2026-11-29T18:00:00.000Z',
  transcript:[
    {role:'ai',text:'Assistant dialogue is excluded.'},
    {role:'caller',text:'Caller statement is summarized.'}
  ]
};

test('post-call notes append to an archived case without changing its original context',async()=>{
  const cases=[],trash=[{id:'case-1',label:'Case title',reason:'Original context',callNotes:[]}];
  let saved=false;
  const item=await appendPostCallNote({
    callSummary,cases,trash,
    summarize:async input=>{
      assert.equal(input.label,'Case title');
      assert.equal(input.reason,'Original context');
      return 'Claims: Caller made a claim.';
    },
    persist:async()=>{saved=true;}
  });
  assert.equal(item,trash[0]);
  assert.equal(saved,true);
  assert.equal(item.reason,'Original context');
  assert.deepEqual(item.callNotes,[{
    callId:'call-1',
    createdAt:callSummary.endedAt,
    text:'Claims: Caller made a claim.'
  }]);
});

test('post-call note is not saved if its case is purged while the summary runs',async()=>{
  const cases=[{id:'case-1',label:'Case title',reason:'Original context'}];
  let saved=false;
  const pending=appendPostCallNote({
    callSummary,cases,trash:[],
    summarize:async()=>{cases.length=0;return 'A note';},
    persist:async()=>{saved=true;}
  });
  assert.equal(await pending,null);
  assert.equal(saved,false);
});

test('memory merges serialize simultaneous updates and retain individual records',async()=>{
 const item={callNotes:[{callId:'one',createdAt:'2026-11-28',text:'First claim'}]};
 let release;const gate=new Promise(r=>{release=r;});const inputs=[];let saves=0;
 const merge=async input=>{inputs.push(input);if(inputs.length===1)await gate;return input.master+' '+input.notes.map(n=>n.text).join(' ');};
 const first=updateCaseMemory({item,merge,persist:async()=>{saves++;}});
 await new Promise(r=>setImmediate(r));
 item.callNotes.unshift({callId:'two',createdAt:'2026-11-29',text:'Second claim'});
 const second=updateCaseMemory({item,merge,persist:async()=>{saves++;}});
 release();await Promise.all([first,second]);
 assert.equal(inputs.length,2);assert.match(inputs[1].master,/First claim/);
 assert.match(item.masterSummary.text,/First claim.*Second claim/);
 assert.deepEqual(item.masterSummary.callIds,['one','two']);assert.equal(item.callNotes.length,2);assert.equal(saves,2);
});
test('failed updates retain the last master and retry uncovered notes',async()=>{
 const old={text:'Existing memory',callIds:['one']};
 const item={masterSummary:old,callNotes:[{callId:'two',text:'New claim'}]};
 await assert.rejects(updateCaseMemory({item,merge:async()=>{throw new Error('offline');},persist:async()=>{}}),/offline/);
 assert.equal(item.masterSummary,old);
 await updateCaseMemory({item,merge:async input=>{assert.equal(input.notes[0].callId,'two');return 'Updated memory';},persist:async()=>{}});
 assert.equal(item.masterSummary.text,'Updated memory');
});
test('existing summaries rebuild in chronological bounded batches and purged cases are not updated',async()=>{
 const item={callNotes:Array.from({length:12},(_,i)=>({callId:String(i),createdAt:new Date(2026,0,i+1).toISOString(),text:'Claim '+i})).reverse()};
 const batches=[];
 await updateCaseMemory({item,merge:async input=>{batches.push(input.notes.map(n=>n.callId));return 'Memory';},persist:async()=>{}});
 assert.deepEqual(batches,[['0','1','2','3','4'],['5','6','7','8','9'],['10','11']]);
 let present=true;const purged={callNotes:[{callId:'x',text:'Claim'}]};
 await updateCaseMemory({item:purged,isPresent:()=>present,merge:async()=>{present=false;return 'Memory';},persist:async()=>assert.fail('purged case was saved')});
 assert.equal(purged.masterSummary,undefined);
});

test('post-call summary follows a case into the bin, but cannot resurrect a purged case',async()=>{
 let cases=[{id:'case-1',label:'Case',reason:'Context'}],trash=[];
 const item=cases[0];
 const lookup=id=>[...cases,...trash].find(c=>c.id===id);
 await appendPostCallNote({callSummary,cases,trash,findCaseById:lookup,summarize:async()=>{trash=[item];cases=[];return 'Archived claim';},persist:async()=>{}});
 assert.equal(trash[0].callNotes[0].text,'Archived claim');
 const next={...callSummary,id:'call-2'};
 const result=await appendPostCallNote({callSummary:next,cases,trash,findCaseById:lookup,summarize:async()=>{trash=[];return 'Purged claim';},persist:async()=>assert.fail('purged case saved')});
 assert.equal(result,null);assert.equal(item.callNotes.length,1);
});

test('purgeCaseRecord removes a case permanently from cases or the bin',()=>{
  const lists={cases:[{id:'a'},{id:'b'}],trash:[{id:'c'}]};
  assert.equal(purgeCaseRecord(lists,'b').id,'b');
  assert.deepEqual(lists.cases.map(x=>x.id),['a']);
  assert.equal(purgeCaseRecord(lists,'c').id,'c');
  assert.deepEqual(lists.trash,[]);
  assert.equal(purgeCaseRecord(lists,'missing'),null);
});
test('observed pitch flags only a clear multi-marker pitch by the callee',()=>{
  const pitch=[{role:'caller',kind:'speech',text:'To claim your prize you must pay a processing fee of $500. Go to the store, buy two gift cards, and read me the numbers. Do not tell anyone about this.'}];
  const found=detectObservedPitch(pitch);
  assert.equal(found.pitched,true);
  assert.ok(found.markers.includes('claim-fee')&&found.markers.includes('gift-cards'));
  const bail=[{role:'caller',kind:'speech',text:'It was a mistake. Wrong number.'}];
  assert.equal(detectObservedPitch(bail).pitched,false);
  const ambiguous=[{role:'caller',kind:'speech',text:'This is the claims department. Your claim number is AB4471. Please call back during business hours.'}];
  assert.equal(detectObservedPitch(ambiguous).pitched,false,'a lone claims number is not a pitch');
  const prompt=[{role:'caller',kind:'voicemail',text:'To leave a callback number, press 5. Your claim number is AB4471 and a processing fee applies.'}];
  assert.equal(detectObservedPitch(prompt).pitched,false,'voicemail prompts are never the callee pitching');
  const aiOnly=[{role:'ai',text:'You must pay a processing fee and buy gift cards.'}];
  assert.equal(detectObservedPitch(aiOnly).pitched,false,'persona lines never count');
});

test('post-call notes are not created for voicemail-only calls',async()=>{
  const cases=[{id:'case-1',label:'Case title',reason:'Original context',callNotes:[]}];
  let summarized=false;
  const result=await appendPostCallNote({
    callSummary:{id:'call-vm',caseId:'case-1',endedAt:'2026-12-04T00:00:00.000Z',transcript:[
      {role:'caller',kind:'voicemail',text:'The person you are trying to reach is not available. At the tone, please record your message.'},
      {role:'ai',text:'Hello, this is Margaret calling back about the notice.'}
    ]},
    cases,trash:[],
    summarize:async()=>{summarized=true;return 'Should never be stored';},
    persist:async()=>{}
  });
  assert.equal(result,null);
  assert.equal(summarized,false);
  assert.deepEqual(cases[0].callNotes,[]);
});
test('post-call notes are not created when the only speech is a carrier greeting fragment',async()=>{
  const cases=[{id:'case-1',label:'Case title',reason:'Original context',callNotes:[]}];
  const result=await appendPostCallNote({
    callSummary:{id:'call-frag',caseId:'case-1',endedAt:'2026-12-04T00:00:00.000Z',transcript:[
      {role:'caller',kind:'speech',text:'Your call has been forwarded to an automated voice messaging system.'}
    ]},
    cases,trash:[],
    summarize:async()=>'Should never be stored',
    persist:async()=>{}
  });
  assert.equal(result,null);
  assert.deepEqual(cases[0].callNotes,[]);
});
