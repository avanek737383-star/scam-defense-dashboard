import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sanitizeContext,
  personaPrompt,
  reply,
  clarification,
  detectTelephonyTone,
  encodeMuLaw,
  getRandomThinkingCue,
  THINKING_CUES,
  detectIvrMenu,
  callerEnded,
  isIvrMenuText,
  isCallScreeningPrompt,
  VoicemailGate
} from '../audio.mjs';
import { createCallProfile } from '../call-profile.mjs';
import { VoiceSession } from '../voice-session.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));
const silence = Buffer.alloc(160, 255);
const spoken = encodeMuLaw(Int16Array.from({ length: 160 }, (_, i) => Math.sin(i * 0.2) * 7000));

test('sanitizeContext strips scam/scammers/fraud/beggar/jamaican and Reddit metadata cleanly', () => {
  assert.equal(sanitizeContext('Property purchase scammers'), 'Property purchase');
  assert.equal(
    sanitizeContext('pch Jamaican beggar fake giveaway t-mobile agent George williams'),
    'pch giveaway t-mobile agent George williams'
  );
  assert.equal(
    sanitizeContext('“James Nelson” fake pch t-mobile with iPhone don’t leave more than a message or two if the iPhone message'),
    '"James Nelson" pch'
  );
  assert.equal(sanitizeContext('Fraudulent email about escrow scam'), 'email about escrow');
});

test('personaPrompt falls back to neutral purpose for sparse descriptions and forbids meta-language', () => {
  const profile = createCallProfile({
    label: 'Property purchase scammers',
    reason: 'Property purchase scammers'
  }, { random: () => 0 });
  const prompt = personaPrompt(profile);
  assert.doesNotMatch(prompt, /scammer|fraud|beggar|jamaican/i);
  assert.ok(prompt.includes(profile.purpose));
  assert.match(prompt, /Always speak in first person/i);
  assert.match(prompt, /polite, unsuspecting older recipient/i);
});

test('reply guardrails reject scam/fraud/beggar, 2nd-person slip, invented dollars, and invented escrow/jail', async () => {
  const profile = createCallProfile({
    label: 'Property purchase scammers',
    reason: 'Property purchase scammers'
  }, { random: () => 0 });

  const badOutputs = [
    'We received a message about property purchase scammers.',
    'You received a message claiming a property purchase is tied to a fraudulent email.',
    'I received a message about a property purchase with a $1,100 processing fee.',
    'The notice says your address was tied to an escrow account or jail time.'
  ];

  for (const bad of badOutputs) {
    let fallbacks = 0;
    const result = await reply([{ role: 'user', content: 'Thanks for calling back. This is Maria.' }], {
      profile,
      onFallback: () => fallbacks++,
      request: async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: bad } }] })
      })
    });
    assert.equal(fallbacks, 1, `Expected rejection for: ${bad}`);
    assert.doesNotMatch(result, /scam|fraud|beggar|escrow|\$1,100|you received|we received/i);
  }

  // Dollar amount mentioned by the caller IS allowed
  const allowedResult = await reply([{ role: 'user', content: 'There is a $250 fee for the listing.' }], {
    profile,
    request: async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'Why would there be a $250 fee on my property?' } }] })
    })
  });
  assert.match(allowedResult, /\$250/);

  // Sparse clarification uses profile.purpose rather than bare fragment
  const sparseClarify = clarification([{ role: 'user', content: 'What is this about?' }], profile);
  assert.ok(sparseClarify.includes(profile.purpose));
});

test('detectTelephonyTone identifies dial tone, ringback, and busy tones without matching speech', () => {
  const dialTone = encodeMuLaw(
    Int16Array.from({ length: 160 }, (_, i) => (Math.sin(2 * Math.PI * 350 * i / 8000) + Math.sin(2 * Math.PI * 440 * i / 8000)) * 3500)
  );
  const ringback = encodeMuLaw(
    Int16Array.from({ length: 160 }, (_, i) => (Math.sin(2 * Math.PI * 440 * i / 8000) + Math.sin(2 * Math.PI * 480 * i / 8000)) * 3500)
  );
  const speechHarmonic = encodeMuLaw(
    Int16Array.from({ length: 160 }, (_, i) => [220, 660, 1100, 1750].reduce((acc, f) => acc + Math.sin(2 * Math.PI * f * i / 8000) * 1800, 0))
  );

  assert.equal(detectTelephonyTone(dialTone), true);
  assert.equal(detectTelephonyTone(ringback), true);
  assert.equal(detectTelephonyTone(speechHarmonic), false);
});

test('VoiceSession ignores dial tone as speech and fires telephony tone timeout', async () => {
  const dialTone = encodeMuLaw(
    Int16Array.from({ length: 160 }, (_, i) => (Math.sin(2 * Math.PI * 350 * i / 8000) + Math.sin(2 * Math.PI * 440 * i / 8000)) * 3500)
  );
  let toneTimeouts = 0;
  let sttCalls = 0;
  const session = new VoiceSession({
    send: () => {},
    broadcast: () => {},
    telephonyToneHangupMs: 100,
    silenceHangupMs: 10000,
    onTelephonyToneTimeout: () => { toneTimeouts++; },
    stt: async () => { sttCalls++; return 'hello'; }
  });

  for (let i = 0; i < 6; i++) session.receive(dialTone);
  for (let i = 0; i < 80; i++) session.receive(silence);
  await wait(20);
  assert.equal(sttCalls, 0, 'Dial tone must not be transcribed as caller speech');
  assert.equal(toneTimeouts, 1, 'Continuous dial tone must trigger telephony timeout');
  session.close();
});

test('VoiceSession auto-hangs up after 15s (configurable) of pure caller silence, pausing during AI speech', async () => {
  let silenceTimeouts = 0;
  const session = new VoiceSession({
    send: () => {},
    broadcast: () => {},
    idleMs: 10000,
    silenceMs: 20,
    silenceHangupMs: 80,
    onSilenceTimeout: () => { silenceTimeouts++; },
    stt: async () => 'Yes hello',
    llm: async () => 'Can you explain that?',
    tts: async () => spoken
  });

  // While AI is speaking (before markPlayed), silence timer must stay paused
  await session.greet('Hello there');
  await wait(110);
  assert.equal(silenceTimeouts, 0, 'Must not count silence while AI is speaking');

  // Caller speech resets the silence clock
  session.markPlayed(session.mark);
  await wait(40);
  for (let i = 0; i < 4; i++) session.receive(spoken);
  for (let i = 0; i < 6; i++) session.receive(silence);
  await wait(55);
  if (session.playing && session.mark) session.markPlayed(session.mark);
  assert.equal(silenceTimeouts, 0, 'Caller speech must reset silence clock');

  // After full silence window elapses without speech, onSilenceTimeout fires
  await wait(110);
  assert.equal(silenceTimeouts, 1, 'Pure caller silence must trigger auto-hangup');
  session.close();
});

test('getRandomThinkingCue varies phrases and provides speech silence markers', () => {
  assert.ok(THINKING_CUES.length >= 4);
  const first = THINKING_CUES[0];
  const next = getRandomThinkingCue(first.text, () => 0);
  assert.notEqual(next.text, first.text);
  assert.match(next.speech, /\[\[slnc \d+\]\]/);
});

test('PATCH /api/cases/:id/settings persists repeatCount and directVoicemail across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'scam-settings-'));
  const port = '18893', webhookPort = '18894', base = `http://127.0.0.1:${port}`;
  const startServer = () => spawn(process.execPath, ['server.mjs'], {
    env: { ...process.env, PORT: port, WEBHOOK_PORT: webhookPort, DATA_DIR: dir, DASHBOARD_USER: 'operator', DASHBOARD_PASSWORD: 'test-only' },
    stdio: 'ignore'
  });

  let child = startServer();
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(base)).ok) { ready = true; break; } } catch {}
      await wait(100);
    }
    assert.ok(ready);
    const loginRes = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'operator', password: 'test-only' })
    });
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const api = (path, body, method = 'POST') => fetch(base + path, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });

    const created = await (await api('/api/cases', {
      phone: '+15550100042',
      label: 'Sync test',
      reason: 'A billing notice says an unexpected charge occurred.',
      confirmed: true
    })).json();
    assert.equal(created.repeatCount, 1);
    assert.equal(created.directVoicemail, false);

    const updated = await (await api(`/api/cases/${created.id}/settings`, {
      repeatCount: 20,
      directVoicemail: true
    }, 'PATCH')).json();
    assert.equal(updated.repeatCount, 20);
    assert.equal(updated.directVoicemail, true);

    const oddVm = await (await api(`/api/cases/${created.id}/settings`, {
      repeatCount: 15,
      directVoicemail: true
    }, 'PATCH')).json();
    assert.equal(oddVm.repeatCount, 16, 'Direct VM mode must enforce even call count');

    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), wait(3000)]);

    child = startServer();
    ready = false;
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(base)).ok) { ready = true; break; } } catch {}
      await wait(100);
    }
    assert.ok(ready);
    const relogin = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'operator', password: 'test-only' })
    });
    const cookie2 = relogin.headers.get('set-cookie').split(';')[0];
    const state = await (await fetch(base + '/api/state', { headers: { cookie: cookie2 } })).json();
    const persisted = state.cases.find(c => c.id === created.id);
    assert.equal(persisted.repeatCount, 16);
    assert.equal(persisted.directVoicemail, true);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await wait(200);
    await rm(dir, { recursive: true, force: true });
  }
});

test('UI provides desktop-only editable stepper, mobile keypad prevention, and one-shot swipe locking', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const app = await readFile(resolve(rootDir, 'public/app.js'), 'utf8');
  const css = await readFile(resolve(rootDir, 'public/style.css'), 'utf8');

  assert.ok(app.includes("track.addEventListener('wheel'"), 'Desktop 2-finger wheel one-shot listener must exist');
  assert.ok(app.includes('gestureLockSlot'), 'Touch swipe must lock settling to +/- 1 card');
  assert.ok(app.includes('step-count-input'), 'Stepper must render numeric input for desktop editing');
  assert.ok(app.includes('/settings'), 'Client must persist stepper/VM settings to server');
  assert.match(css, /@media\(min-width:801px\)\{[\s\S]*?\.wagon-config-row \.step-btn\{[^}]*min-width:28px/, 'Desktop stepper buttons must be compact');
  assert.match(css, /@media\(max-width:800px\)\{[\s\S]*?\.call-stepper input\.step-count-input\{pointer-events:none/, 'Mobile stepper input must block touch focus/keypad');
});


test('evening batch: IVR language choice wins and negated hang-up is not a farewell', () => {
  assert.equal(
    detectIvrMenu('If you received a survey after this call, press 2. To continue in English, press 1. Para continuar en espa\u00f1ol, oprima dos.'),
    '1'
  );
  assert.equal(callerEnded('Please do not hang up. Your call is important to us.'), false);
  assert.equal(callerEnded('Okay, goodbye.'), true);
  assert.equal(isIvrMenuText('To continue in English, press 1. Para continuar en espa\u00f1ol, oprima dos.'), true);
  assert.equal(isIvrMenuText('Yeah I will press charges against you people'), false);
});

test('evening batch: Google Voice screening is detected as screening, not voicemail', () => {
  assert.equal(
    isCallScreeningPrompt('Hello, please state your name after the tone and Google Voice will try to connect you.'),
    true
  );
  assert.equal(isCallScreeningPrompt('Please leave a message after the tone.'), false);
});

test('evening batch: sanitizeContext drops lone digits outside quotes only', () => {
  assert.equal(sanitizeContext('leave 1 or 2 messages about the charge'), 'leave or messages about the charge');
  assert.equal(sanitizeContext('the notice said \u201cerror 2 occurred\u201d today'), 'the notice said "error 2 occurred" today');
  assert.equal(sanitizeContext('reference 737113 and a $1,100 charge'), 'reference 737113 and a $1,100 charge');
});

test('evening batch: VoicemailGate resetQuiet keeps a beep heard during recognition', () => {
  const beep = encodeMuLaw(Int16Array.from({ length: 1600 }, (_, i) => Math.sin(2 * Math.PI * 1000 * i / 8000) * 7000));
  const quiet = Buffer.alloc(160, 255);
  const gate = new VoicemailGate({ silenceMs: 4200, beepMs: 160, afterBeepMs: 400 });
  gate.feed(beep);
  assert.equal(gate.sawBeep, true);
  gate.resetQuiet();
  assert.equal(gate.sawBeep, true, 'beep latch survives the greeting-detection reset');
  for (let i = 0; i < 30; i++) gate.feed(quiet);
  assert.equal(gate.ready, true, 'gate opens on post-beep quiet after resetQuiet');
});

test('batch 2: captions pace off the monitor audio clock, wheel steps drive the carousel, notes UI is gone', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const app = await readFile(resolve(rootDir, 'public/app.js'), 'utf8');
  const html = await readFile(resolve(rootDir, 'public/index.html'), 'utf8');
  assert.ok(app.includes('aiCaptionQueue'), 'AI captions must queue against the audio playback clock');
  assert.ok(app.includes('attributeAiAudio'), 'Caption progress must be attributed from flushed AI audio');
  assert.ok(app.includes('stepCarousel'), 'The wheel one-shot step must drive the carousel view');
  assert.ok(app.includes('animatingUntil'), 'Locked gestures must not settle mid-animation');
  assert.equal(app.includes('renderPostCallNotes'), false, 'Post-call notes display must be removed from the UI');
  assert.equal(html.includes('case-call-notes'), false, 'Post-call notes container must be removed from the case form');
  assert.ok(app.includes('pitchObserved'), 'The observed-pitch badge must render on flagged cases');
});
