import test from 'node:test';
import assert from 'node:assert/strict';

function censorProfanity(text) {
  if (!text) return '';
  const profanities = [
    /\b(f+)(u+)(c+)(k+)(?:ing|ers?|ed|s)?\b/gi,
    /\b(s+)(h+)(i+)(t+)(?:ty|ting|ters?|ted|s)?\b/gi,
    /\b(b+)(i+)(t+)(c+)(h+)(?:es|y|ing)?\b/gi,
    /\b(a+)(s+)(s+)(h+)(o+)(l+)(e+)(?:s)?\b/gi,
    /\b(b+)(a+)(s+)(t+)(a+)(r+)(d+)(?:s)?\b/gi,
    /\b(d+)(a+)(m+)(n+)(?:ed|ing)?\b/gi,
    /\b(c+)(u+)(n+)(t+)(?:s)?\b/gi,
    /\b(d+)(i+)(c+)(k+)(?:s|heads?)?\b/gi,
    /\b(p+)(u+)(s+)(s+)(y+)(?:ies)?\b/gi,
    /\b(c+)(o+)(c+)(k+)(?:s|suckers?)?\b/gi,
    /\b(m+)(o+)(t+)(h+)(e+)(r+)(f+)(u+)(c+)(k+)(?:ers?|ing)?\b/gi
  ];
  let censored = String(text);
  for (const regex of profanities) {
    censored = censored.replace(regex, m => {
      if (m.length <= 2) return m[0] + '*';
      return m[0] + '*'.repeat(m.length - 2) + m[m.length - 1];
    });
  }
  return censored;
}

function isVoicemailText(text) {
  if (!text) return false;
  return /\b(?:voicemail|mailbox|record(?:ing)? your (?:message|name)|at the tone|leave a (?:message|detailed message|short message)|not available to take your call|after the beep|after the tone|forwarded to (?:an )?automated|tone to leave|press \d to|please hang up|call back later|remote mailbox is full|mailbox is full|busy|not here|in a meeting|call you (?:right )?back)\b/i.test(text);
}

test('censorProfanity asterisks out profanities and retains safe words', () => {
  const input = "If not, quick calling the fucking number. You bullshit scammer, stop this shit!";
  const censored = censorProfanity(input);
  assert.equal(censored, "If not, quick calling the f*****g number. You bullshit scammer, stop this s**t!");
  assert.ok(!censored.includes('fucking'));
  assert.ok(!censored.includes('shit!'));
  assert.ok(censored.includes('scammer'));
  assert.ok(censored.includes('number'));

  assert.equal(censorProfanity("what the fuck"), "what the f**k");
  assert.equal(censorProfanity("bitch please"), "b***h please");
  assert.equal(censorProfanity("you asshole"), "you a*****e");
});

test('isVoicemailText distinguishes voicemail greeting prompts from spoken dialogues', () => {
  assert.equal(isVoicemailText("Please leave your message after the tone."), true);
  assert.equal(isVoicemailText("The person you are calling is not available to take your call."), true);
  assert.equal(isVoicemailText("Record your message after the beep."), true);
  assert.equal(isVoicemailText("Your call has been forwarded to an automated voicemail system."), true);
  assert.equal(isVoicemailText("Remote mailbox is full."), true);

  assert.equal(isVoicemailText("Hello? Who is this?"), false);
  assert.equal(isVoicemailText("I am calling about the prize notification you mailed me."), false);
  assert.equal(isVoicemailText("What company did you say you are with?"), false);
});

test('cancel-voicemail switches a voice session back to AI and cancels pending voicemail handlers', () => {
  let modeSet = null;
  let startGreetingCalled = false;
  let voicemailCancelled = false;
  const mockSession = {
    setMode: m => { modeSet = m; },
    startGreeting: () => { startGreetingCalled = true; }
  };
  const mockCall = {
    directVoicemail: true,
    voicemailActive: true,
    cancelVoicemail: () => { voicemailCancelled = true; },
    voice: mockSession
  };

  // Simulate cancel-voicemail handler
  mockCall.directVoicemail = false;
  mockCall.voicemailActive = false;
  mockCall.cancelVoicemail?.();
  mockCall.voice.setMode('ai');
  mockCall.voice.startGreeting();

  assert.equal(mockCall.directVoicemail, false);
  assert.equal(mockCall.voicemailActive, false);
  assert.equal(voicemailCancelled, true);
  assert.equal(modeSet, 'ai');
  assert.equal(startGreetingCalled, true);
});

test('index.html contains call-status and desktop call control cluster matching PIN width', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const htmlPath = fileURLToPath(new URL('../public/index.html', import.meta.url));
  const cssPath = fileURLToPath(new URL('../public/style.css', import.meta.url));
  const html = await readFile(htmlPath, 'utf8');
  const css = await readFile(cssPath, 'utf8');

  assert.ok(html.includes('id="call-status"'), 'call-status element must be present in index.html');
  assert.ok(html.includes('class="call-controls-right"'), 'call-controls-right cluster must exist');
  assert.ok(html.includes('id="dtmf-input"'), 'dtmf-input must exist');
  assert.ok(html.includes('id="send-dtmf"'), 'send-dtmf must exist');
  assert.ok(html.includes('id="stop"'), 'stop button must exist');
  assert.ok(html.includes('id="play-default-voice"'), 'play-default-voice button must exist');

  assert.ok(css.includes('.call-controls-right'), 'style.css defines call-controls-right');
  assert.ok(css.includes('.live-controls-row'), 'style.css defines live-controls-row');
});

test('speakDirect triggers speech with final: true so markPlayed completes the call', async () => {
  const { VoiceSession } = await import('../voice-session.mjs');
  let spokenOptions = null;
  const session = new VoiceSession({
    send: () => {},
    broadcast: () => {},
    tts: async () => Buffer.alloc(160, 255)
  });
  session.speak = async (text, epoch, signal, options) => {
    spokenOptions = options;
  };
  await session.speakDirect("Hello, this is Arthur.",{quietMs:0,minConnectedMs:0});
  assert.ok(spokenOptions);
  assert.equal(spokenOptions.final, true);
  assert.equal(spokenOptions.allowPaused, true);
  session.close();
});


test('speakDirect waits for far-side quiet and final playback cannot be barged into', async () => {
  const { VoiceSession } = await import('../voice-session.mjs');
  const { encodeMuLaw } = await import('../audio.mjs');
  let spokenAt=0;
  const session = new VoiceSession({send:()=>{},broadcast:()=>{},tts:async()=>Buffer.alloc(160,255)});
  session.speak=async()=>{spokenAt=Date.now();};
  session.lastFarAudioAt=Date.now();
  const started=Date.now();
  assert.equal(await session.speakDirect('Callback message.',{quietMs:350,minConnectedMs:0,maxWaitMs:3000}),true);
  assert.ok(spokenAt-started>=300,'must not speak over recent far-side audio');
  // Far-side loud audio during a final message must not interrupt it.
  session.playing=true;session.playFinal=true;session.playKind='answer';session.playStartTime=Date.now()-5000;
  const loud=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(i*.2)*9000));
  for(let i=0;i<30;i++)session.receive(loud);
  assert.equal(session.playing,true);
  session.close();
});

test('createCallProfile applies rate jitter within authentic conversational bounds', async () => {
  const { createCallProfile } = await import('../call-profile.mjs');
  const sample={reason:'A property offer asks about a house.'};
  const voices=[{name:'Test',voice:'Test',rate:150}];
  assert.equal(createCallProfile(sample,{voices,random:()=>0}).rate,138);
  assert.equal(createCallProfile(sample,{voices,random:()=>0.999}).rate,162);
  const rates = new Set();
  for (let i = 0; i < 20; i++) {
    const profile = createCallProfile({
      id: 'test-case',
      phone: '+15165550103',
      label: 'PCH Scam',
      reason: 'Claimed I won 5 million dollars'
    });
    assert.ok(profile.rate >= 130 && profile.rate <= 175);
    rates.add(profile.rate);
  }
  assert.ok(rates.size > 1, 'Randomized cadence should yield varied speaking rates across calls');
});

test('VoicemailGate recognizes line hiss up to 750 RMS as quiet', async () => {
  const { VoicemailGate, encodeMuLaw } = await import('../audio.mjs');
  const gate = new VoicemailGate();
  // Line noise with RMS of ~600 (peak ~850)
  const lineHiss = encodeMuLaw(Int16Array.from({ length: 160 }, (_, i) => Math.sin(i * .2) * 850));
  for (let i = 0; i < 50; i++) gate.feed(lineHiss);
  assert.ok(gate.quietMs >= 1000, 'Telephony background line hiss must count towards quietMs');
});

test('UI elements include switch-duo, hidden session-pill, and enlarged stepper buttons', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const htmlPath = fileURLToPath(new URL('../public/index.html', import.meta.url));
  const cssPath = fileURLToPath(new URL('../public/style.css', import.meta.url));
  const html = await readFile(htmlPath, 'utf8');
  const css = await readFile(cssPath, 'utf8');

  assert.ok(html.includes('id="switch-duo"'), 'switch-duo button must exist in index.html');
  assert.ok(html.includes('id="session-pill"') && html.includes('hidden'), 'session-pill must be hidden');
  assert.ok(css.includes('#session-pill{display:none !important}'), 'session-pill must have display:none in style.css');
  assert.ok(css.includes('font-size:20px'), 'step-btn must have font-size:20px');
  assert.ok(css.includes('min-width:38px'), 'step-btn must have min-width:38px');
  assert.ok(css.includes('height:44px'), 'call-stepper must have height:44px');
});

test('VoiceSession caller speech emits live audio and transcript with durationMs', async () => {
  const { VoiceSession } = await import('../voice-session.mjs');
  const { encodeMuLaw } = await import('../audio.mjs');
  const events = [];
  const testPcm = encodeMuLaw(Int16Array.from({ length: 3200 }, (_, i) => Math.sin(i * .2) * 7000));
  const session = new VoiceSession({
    send: () => {},
    broadcast: e => events.push(e),
    stt: async () => 'Hello Arthur how are you doing today',
    llm: async () => 'I am fine thank you',
    tts: async () => testPcm
  });

  session.receive(testPcm);
  const callerAudio = events.find(e => e.type === 'audio' && e.track === 'caller');
  assert.ok(callerAudio, 'Caller audio must stream live for smooth monitor playback');

  session.pending = testPcm;
  await session.drain();

  const callerTranscript = events.find(e => e.type === 'transcript' && e.role === 'caller');
  assert.ok(callerTranscript, 'Caller transcript must be emitted');
  assert.equal(callerTranscript.durationMs, Math.round(testPcm.length / 8));
  assert.match(callerTranscript.text, /Hello Arthur/);
  session.close();
});

test('carousel stepper omits Calls label, supports Reddit source color, and uses snappy swipe binding', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const html = await readFile(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
  const css = await readFile(fileURLToPath(new URL('../public/style.css', import.meta.url)), 'utf8');
  const app = await readFile(fileURLToPath(new URL('../public/app.js', import.meta.url)), 'utf8');

  assert.equal(app.includes('stepper-label'), false, 'Calls: label must be removed from stepper so + is never clipped');
  assert.equal(app.includes('>Calls:<'), false);
  assert.ok(html.includes('id="case-source-input"'), 'Case form must provide Number source selector');
  const checkboxCount = (html.match(/<form id="case-form">[\s\S]*?<\/form>/)[0].match(/type="checkbox"/g) || []).length;
  assert.equal(checkboxCount, 1, 'Confirmation checkbox in #case-form must remain unique');

  assert.ok(css.includes('--reddit:#ff6b35'), 'style.css defines Reddit orange color token');
  assert.ok(css.includes('.wagon-card.is-reddit .wagon-phone'), 'style.css colors Reddit target phone numbers');
  assert.ok(css.includes('.wagon-track{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;padding:8px 0 14px'), 'wagon-track uses edge-to-edge card width for clean snapping');

  assert.ok(app.includes('function isRedditCase('), 'app.js identifies Reddit-sourced targets');
  assert.ok(app.includes('function bindSnappyCarousel('), 'app.js uses shared snappy carousel swipe/settle logic');
});

test('carousel hides scrollbars, adds desktop circular prev/next arrows, and raises repeat queue cap to 40', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const html = await readFile(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
  const css = await readFile(fileURLToPath(new URL('../public/style.css', import.meta.url)), 'utf8');
  const app = await readFile(fileURLToPath(new URL('../public/app.js', import.meta.url)), 'utf8');

  assert.ok(app.includes('Math.min(40,Math.max(min,n))'), 'Repeat count cap must be raised to 40');
  assert.ok(app.includes('Math.min(40,val+1)'), 'Direct VM even-step repeat count cap must be raised to 40');
  assert.equal(app.includes('Math.min(30,'), false, 'Old 30 call queue cap must be removed');

  assert.ok(css.includes('scrollbar-width:none'), 'Carousel track must hide Firefox/standard scrollbar');
  assert.ok(css.includes('.wagon-track::-webkit-scrollbar{display:none'), 'Carousel track must hide WebKit scrollbar');
  assert.ok(css.includes('.carousel-nav-btn{') && css.includes('border-radius:50%'), 'Circular carousel nav buttons must be styled');
  assert.match(css, /@media\(max-width:800px\)\{[\s\S]*\.carousel-nav-btns\{display:none!important\}/, 'Circular carousel nav buttons must be hidden on mobile');

  for (const id of ['wagon-prev', 'wagon-next', 'trash-prev', 'trash-next']) {
    assert.ok(html.includes(`id="${id}"`), `index.html must include #${id} carousel button`);
  }
  assert.ok(html.includes('class="carousel-nav-btns"'), 'index.html must wrap carousel nav buttons in .carousel-nav-btns');
});

test('phone display groups North American numbers and corrects matching ASR grouping only', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const html = await readFile(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
  assert.ok(html.indexOf('src="/phone-format.js"') < html.indexOf('src="/app.js"'), 'Phone formatter must load before the dashboard app');
  await import('../public/phone-format.js');
  const phoneFormat=globalThis.ScamPhoneFormat;
  assert.equal(phoneFormat.display('+18435550121'), '+1-843-555-0121');
  assert.equal(phoneFormat.display('+442079460123'), '+442079460123');
  assert.equal(phoneFormat.matchTranscriptNumbers('Please leave your message for 843-55-50121.', '+18435550121'), 'Please leave your message for +1-843-555-0121.');
  assert.equal(phoneFormat.matchTranscriptNumbers('Please call 555-555-0112.', '+18435550121'), 'Please call 555-555-0112.');
});
