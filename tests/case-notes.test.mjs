import test from 'node:test';
import assert from 'node:assert/strict';
import {purgeCaseRecord,detectObservedPitch} from '../case-notes.mjs';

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

