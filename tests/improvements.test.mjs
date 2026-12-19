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
  dtmfTone,
  decodeMuLaw,
  DTMF_TONE_MS,
  callerEnded,
  isIvrMenuText,
  isCallScreeningPrompt,
  VoicemailGate,
  isDisconnectedNumberText,
  isFullMailboxText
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
    'pch giveaway agent George williams'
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
      phone: '+15555550108',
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


test('disconnected announcement detection for auto-bin (Dec 14, 2026)',()=>{
  assert.equal(isDisconnectedNumberText("We're sorry, the number you have dialed is no longer in service."),true);
  assert.equal(isDisconnectedNumberText('This number has been disconnected or is no longer in service. Goodbye.'),true);
  assert.equal(isDisconnectedNumberText('Your call cannot be completed as dialed. Please check the number and dial again.'),true);
  assert.equal(isDisconnectedNumberText('The subscriber you have dialed is not in service.'),true);
  assert.equal(isDisconnectedNumberText('This is not a working number.'),true);
  // Temporary / live-person phrasing must not auto-bin.
  assert.equal(isDisconnectedNumberText('The person you are trying to reach is not available. Please leave a message.'),false);
  assert.equal(isDisconnectedNumberText('Hello, this is the claims department. How can I help you?'),false);
  assert.equal(isDisconnectedNumberText(''),false);
});

test('full-mailbox variants and named purge banner (Dec 15, 2026)', async () => {
  // Andrew heard "voicemail box is full" and the case was purged, but
  // the carousel advanced to a near-identically labeled neighbor and
  // the generic banner left him unsure which case had been deleted.
  assert.equal(isFullMailboxText('Sorry, the voicemail box is full.'), true);
  assert.equal(isFullMailboxText('The voicemail is full.'), true);
  assert.equal(isFullMailboxText('Voice mailbox is full and cannot accept messages.'), true);
  assert.equal(isFullMailboxText('Please leave a message after the tone.'), false);
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const app = await readFile(resolve(rootDir, 'public/app.js'), 'utf8');
  assert.ok(app.includes('purgedLabel'), 'Ended banner must name the purged case');
  assert.ok(app.includes('carousel now shows the next case'), 'Banner must say the carousel advanced');
  assert.equal(app.includes('TARGET MAILBOX FILLED'), false, 'Generic banner must be gone');
});

test('desktop carousel momentum debounce and +50% test/call volume (Dec 14, 2026)', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const app = await readFile(resolve(rootDir, 'public/app.js'), 'utf8');
  const css = await readFile(resolve(rootDir, 'public/style.css'), 'utf8');
  // Sparse momentum events must not re-arm and step again: 450ms quiet
  // gap after a step plus a 500ms minimum between steps, consumed if the
  // threshold crosses during lockout.
  assert.ok(app.includes('wheelLockUntil=performance.now()+500'), 'Wheel steps need a momentum lockout');
  assert.ok(app.includes('now-wheelLastAt>(wheelStepped?450:220)'), 'Re-arm after a step needs a long quiet gap');
  assert.ok(app.includes('newImpulse'), 'A fresh impulse must re-arm so the next swipe is not eaten by momentum');
  assert.ok(app.includes('e.deltaMode===1?16'), 'Line-mode wheel deltas must be normalized');
  assert.match(css, /@media\(min-width:801px\)\{\.wagon-track\{overflow-x:hidden/, 'Desktop track must not native-scroll on momentum');
  // Call monitor was 3.375 after Dec 14 +50%; Dec 19 live test found it
  // very crackly (hard clipping), so it is 1.75 behind a limiter now --
  // see the DTMF/monitor test below. Test sound stays 1.35.
  assert.ok(app.includes('MONITOR_GAIN=1.75'), 'Call monitor gain must be the de-clipped 1.75');
  assert.ok(app.includes('TEST_SOUND_GAIN=1.35'), 'Test sound gain must be +50%');
  assert.equal(app.includes('monitorGain.gain.value=2.25'), false, 'Old monitor gain must be gone');
  // Smooth motion: eased rAF animation, clone-aware wrap (one stride,
  // never fly backwards through every case), cancellable on touch grab.
  assert.ok(app.includes('function animateTrackScroll('), 'Carousel must animate with eased rAF, not native smooth scroll');
  assert.ok(app.includes('1-Math.pow(1-t,3)'), 'Carousel animation must ease out');
  assert.ok(app.includes('function animateToCard('), 'Wrap must slide onto the nearest clone and recenter');
  assert.ok(app.includes('cancelTrackAnimation(track)'), 'Touch grab / instant scroll must cancel a running animation');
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
  for (let i = 0; i < 40; i++) gate.feed(quiet);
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

test('voicemail transcript is labeled system/persona, not a live conversation', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const [app, voice, server] = await Promise.all([
    readFile(resolve(rootDir, 'public/app.js'), 'utf8'),
    readFile(resolve(rootDir, 'voice-session.mjs'), 'utf8'),
    readFile(resolve(rootDir, 'server.mjs'), 'utf8'),
  ]);
  assert.ok(voice.includes("role:'system',kind:'voicemail-system'"), 'beep line is a system event, not caller speech');
  assert.ok(server.includes("kind:'voicemail-message'"), 'left message is tagged voicemail-message');
  assert.ok(app.includes('⚙️ System') && app.includes('voicemail message') && app.includes('Over greeting'), 'UI labels system, message, and overlapped greeting rows');
});

test('answer wait: persona listens first, greeting only into silence', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const voice = await readFile(resolve(rootDir, 'voice-session.mjs'), 'utf8');
  assert.ok(voice.includes('ANSWER_WAIT_MS=6000'), 'six-second listen-first window');
  assert.ok(voice.includes('listening first'), 'status shows listening-first state');
  assert.ok(voice.includes('this.beepLatched||this.beepVoicemailFired'), 'beep during wait suppresses greeting');
});

test('call target unlocks immediately when a call ends', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const app = await readFile(resolve(rootDir, 'public/app.js'), 'utf8');
  assert.ok(app.includes('if(!d.queue?.active){callInMotion=false;renderWagon();}'), 'ended unlocks wagon unless queue active');
  assert.ok(app.includes('[600,1800,3500]'), 'refresh retries after ended');
});

test('voicemail prompt loop arms message; empty bin is nonblocking (Dec 14)', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const [app, voice, server] = await Promise.all([
    readFile(resolve(rootDir, 'public/app.js'), 'utf8'),
    readFile(resolve(rootDir, 'voice-session.mjs'), 'utf8'),
    readFile(resolve(rootDir, 'server.mjs'), 'utf8'),
  ]);
  assert.ok(server.includes('VOICEMAIL_PROMPT_REPEAT'), 'repeat prompt is audited');
  assert.ok(server.includes('voicemailRepeatReady&&c.voicemailGate.quietMs>=900'), 'message goes in quiet gap after repeat');
  assert.ok(!voice.includes('await this.onVoicemail'), 'caption drain never awaits the beep wait');
  assert.ok(app.includes('Confirm empty?'), 'empty bin uses two-click arm, not modal confirm');
  assert.ok(!app.includes("confirm('Empty entire recycle bin?')"), 'modal confirm froze live status');
  assert.ok(server.includes('persistScheduled'), 'state writes coalesce during live calls');
  assert.ok(server.includes('i+=32'), 'record deletion runs in parallel batches');
});


test('transcript colors + scroll lock + no tap-to-collapse (Dec 14)', async () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const [app, css, html] = await Promise.all([
    readFile(resolve(rootDir, 'public/app.js'), 'utf8'),
    readFile(resolve(rootDir, 'public/style.css'), 'utf8'),
    readFile(resolve(rootDir, 'public/index.html'), 'utf8'),
  ]);
  // SYSTEM is slate-blue, distinct from voicemail amber; the persona's
  // left voicemail message is green-tinted.
  assert.match(css, /\.transcript p\.kind-system\{border-left-color:#7aa2f7/, 'system stripe is blue, not amber');
  assert.match(css, /\.transcript p\.kind-voicemail-message\{border-left:3px dashed var\(--lime\);background:rgba\(201,242,109/, 'voicemail message is green-tinted');
  assert.ok(css.includes('.system-tag{'), 'system tag has its own colors');
  // Scroll lock: wheel-up unlocks instantly, scroll position re-locks at
  // the bottom, caption ticks respect the lock instead of a captured
  // nearBottom flag.
  assert.ok(app.includes('transcriptScrollLocked'), 'auto-scroll is an operator-controlled lock');
  assert.ok(app.includes("if(e.deltaY<0)transcriptScrollLocked=false"), 'wheel-up unlocks before the next caption tick');
  assert.ok(app.includes('transcriptDistanceFromBottom(t)<=32'), 'scrolling back to the bottom re-locks');
  assert.ok(!app.includes('cap.nearBottom'), 'caption tick no longer yanks on a stale nearBottom capture');
  assert.ok(!app.includes('nearBottom'), 'nearBottom capture is gone entirely');
  // Header keeps its label, loses tap-to-collapse.
  assert.ok(html.includes('>Live transcript</span>'), 'Live transcript label stays');
  assert.ok(!html.includes('tap to collapse'), 'tap-to-collapse hint removed');
  assert.ok(app.includes("closest?.('#transcript-panel > summary')"), 'summary click no longer toggles the panel');
});

test('DTMF instant feedback, short clean tone, de-clipped monitor (Dec 19, 2026)', async () => {
  // Tone: 140ms, peak ~0.60 full scale (was 250ms / 0.90), faded ends.
  assert.equal(DTMF_TONE_MS, 140);
  const tone = dtmfTone('#');
  assert.equal(tone.length, 140 * 8, 'DTMF tone must be 140ms at 8kHz');
  const pcm = decodeMuLaw(tone);
  const peak = Math.max(...pcm.map(v => Math.abs(v))) / 32767;
  assert.ok(peak > 0.45 && peak <= 0.65, `DTMF peak must be strong but not hot, got ${peak}`);
  assert.ok(Math.abs(pcm[0]) < 200 && Math.abs(pcm[pcm.length - 1]) < 200, 'DTMF ends must fade, not click');
  assert.equal(dtmfTone('x'), null);

  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const [app, html, server] = await Promise.all([
    readFile(resolve(rootDir, 'public/app.js'), 'utf8'),
    readFile(resolve(rootDir, 'public/index.html'), 'utf8'),
    readFile(resolve(rootDir, 'server.mjs'), 'utf8'),
  ]);
  // Optimistic transcript + feedback on the press, deduped vs saved line;
  // tone rows bypass the AI caption queue that hid [Tone: #] live.
  assert.ok(app.includes('function sendDtmfDigits('), 'one optimistic DTMF sender for keypad/keyboard/PIN');
  assert.ok(app.includes("kind:'dtmf-optimistic'"), 'optimistic tone line is marked');
  assert.ok(app.includes('data-optimistic-tone'), 'saved tone line dedupes the optimistic one');
  assert.ok(app.includes('Sending tone'), 'press gives immediate status feedback');
  assert.equal(app.includes("action:'dtmf',digit:key"), false, 'no non-optimistic DTMF path remains');
  // #message must exist or message() feedback is invisible.
  assert.ok(html.includes('id="message"'), 'message element exists for tone feedback');
  // Server broadcasts the press before sending, validates digits.
  assert.ok(server.includes('sending tone'), 'server broadcasts tone press before sending');
  assert.ok(server.includes("error:'No valid tone digits'"), 'server rejects empty DTMF');
  // Monitor: lower gain + limiter, no 3.375 hard clipping.
  assert.ok(app.includes('MONITOR_GAIN=1.75'));
  assert.equal(app.includes('MONITOR_GAIN=3.375'), false, 'clipping monitor gain is gone');
  assert.ok(app.includes('createDynamicsCompressor'), 'monitor has a limiter');
  assert.ok(app.includes('monitorGain.connect(monitorCompressor)'), 'limiter sits after monitor gain');
  // Caller jitter/resampling: 160ms buffers, 90ms underrun headroom+fade.
  assert.ok(app.includes("track==='caller'?1280:640"), 'caller audio accumulates 160ms buffers');
  assert.ok(app.includes('t=now+0.09'), 'underrun restart keeps jitter headroom');
});
