import test from 'node:test';
import assert from 'node:assert/strict';
import { FahGate } from '../fah-gate.mjs';
import { modelChat, ollamaOptions } from '../model.mjs';
import { availableVoiceProfiles, VOICE_PROFILES } from '../call-profile.mjs';

// Dan migration (Dec 22 2026): FAH yield gate, Ollama payload shape, and
// Linux voice profiles. No real FAH, GPU, or network is touched.

function fakeFah(startPaused) {
  const state = { paused: startPaused, calls: [] };
  const fahctl = async (...args) => {
    state.calls.push(args[0]);
    if (args[0] === 'state') return JSON.stringify({ groups: { '': { config: { paused: state.paused } } } });
    if (args[0] === 'pause') state.paused = true;
    if (args[0] === 'fold') state.paused = false;
    return '';
  };
  return { state, fahctl };
}

test('FAH gate pauses folding for activity and resumes after idle unload', async () => {
  const { state, fahctl } = fakeFah(false);
  let unloaded = 0;
  const gate = new FahGate({ enabled: true, idleSeconds: 300, fahctl, onIdleUnload: async () => { unloaded++; }, log: () => {} });
  await gate.activity();
  assert.equal(state.paused, true);
  assert.equal(gate.pausedByUs, true);
  gate.release();
  gate.deadline = Date.now() - 1;
  await gate.idleExpire();
  assert.equal(unloaded, 1);
  assert.equal(state.paused, false);
  assert.equal(gate.pausedByUs, false);
});

test('FAH gate never claims or resumes a manual pause', async () => {
  const { state, fahctl } = fakeFah(true);
  const gate = new FahGate({ enabled: true, idleSeconds: 300, fahctl, onIdleUnload: async () => {}, log: () => {} });
  await gate.activity();
  assert.equal(gate.pausedByUs, false);
  gate.release();
  await gate.idleExpire();
  assert.equal(state.paused, true);
  assert.ok(!state.calls.includes('fold'));
});

test('FAH gate idle expiry waits while a call is active', async () => {
  const { state, fahctl } = fakeFah(false);
  const gate = new FahGate({ enabled: true, idleSeconds: 300, fahctl, onIdleUnload: async () => {}, log: () => {} });
  await gate.activity();
  gate.deadline = Date.now() - 1;
  await gate.idleExpire();
  assert.equal(state.paused, true);
  assert.ok(gate.deadline > Date.now());
  await gate.shutdown();
  assert.equal(state.paused, false);
});

test('disabled FAH gate touches nothing (Mac rollback)', async () => {
  const { state, fahctl } = fakeFah(false);
  const gate = new FahGate({ enabled: false, fahctl, log: () => {} });
  await gate.activity();
  gate.release();
  await gate.shutdown();
  assert.deepEqual(state.calls, []);
});

test('Ollama payload carries the GTX 1050 fit options', async () => {
  const prev = process.env.PERSONA_BACKEND;
  process.env.PERSONA_BACKEND = 'ollama';
  try {
    let sent = null;
    const request = async (url, opts) => {
      sent = { url, body: JSON.parse(opts.body) };
      return { ok: true, json: async () => ({ message: { content: 'Hello?' } }) };
    };
    const out = await modelChat([{ role: 'user', content: 'hi' }], { temperature: 0.65, maxTokens: 100, request });
    assert.equal(out, 'Hello?');
    assert.match(sent.url, /\/api\/chat$/);
    assert.equal(sent.body.model, 'llama3.2:3b-instruct-q3_K_M');
    assert.equal(sent.body.options.num_ctx, 2048);
    assert.equal(sent.body.options.num_gpu, 99);
    assert.equal(sent.body.options.num_batch, 64);
    assert.equal(sent.body.options.num_predict, 100);
    assert.equal(sent.body.keep_alive, '5m');
    assert.deepEqual(ollamaOptions(60).num_batch, 64);
  } finally {
    if (prev === undefined) delete process.env.PERSONA_BACKEND; else process.env.PERSONA_BACKEND = prev;
  }
});

test('voice profiles resolve without macOS say on Linux', async () => {
  if (process.platform === 'darwin') return;
  const profiles = await availableVoiceProfiles();
  assert.equal(profiles.length, VOICE_PROFILES.length);
});
