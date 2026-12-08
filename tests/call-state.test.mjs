import test from 'node:test';
import assert from 'node:assert/strict';
import {applyCarrierStatus} from '../call-state.mjs';
test('late REST or ringing callbacks cannot replace connected stream status',()=>{
  const c={status:'in-progress',streamSid:'MZtest'};
  assert.equal(applyCarrierStatus(c,'queued'),false);
  assert.equal(applyCarrierStatus(c,'ringing','3'),false);
  assert.equal(c.status,'in-progress');
  assert.equal(applyCarrierStatus(c,'completed','4'),true);assert.equal(c.status,'completed');
});
test('out-of-order callback sequences do not regress call status',()=>{
  const c={status:'queued'};
  assert.equal(applyCarrierStatus(c,'in-progress','3'),true);
  assert.equal(applyCarrierStatus(c,'ringing','2'),false);
  assert.equal(c.status,'in-progress');
  assert.equal(applyCarrierStatus(c,'in-progress','3'),false);
  assert.equal(applyCarrierStatus(c,'completed','4'),true);
});
