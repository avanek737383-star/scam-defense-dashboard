import test from 'node:test';import assert from 'node:assert/strict';
import {encodeMuLaw,decodeMuLaw,EndpointDetector,wav,reply,detectIvrMenu,GREETINGS,normalizePhoneNumber,VoicemailGate,voicemailGateReady,breathAudio,breathPcm,isVoicemailGreeting,isVoicemailRetryPrompt,isRecordedOfficeGreeting,isRecordedMenuPrompt,isBarePressPrompt,formatSpokenDigits,detectBeep,isHoldPrompt,practicalReply,clarification} from '../audio.mjs';import {VoiceSession} from '../voice-session.mjs';
const tick=()=>new Promise(r=>setImmediate(r));const spoken=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(i*.2)*7000));const silence=Buffer.alloc(160,255);
test('mu-law conversion retains speech amplitude and signed polarity',()=>{const p=Int16Array.from([-30000,-8000,-1000,0,1000,8000,30000]);const decoded=decodeMuLaw(encodeMuLaw(p));for(let i=0;i<p.length;i++)assert.ok(Math.abs(decoded[i]-p[i])<Math.max(15,Math.abs(p[i])*.06));assert.equal(wav(p).readUInt32LE(40),14);});
test('endpointing requires real speech followed by silence',()=>{const d=new EndpointDetector();for(let i=0;i<80;i++)assert.ok(!d.feed(silence).utterance);for(let i=0;i<20;i++)assert.ok(!d.feed(spoken).utterance);let result;for(let i=0;i<35;i++)result=d.feed(silence);assert.ok(result.utterance.length>3000);});
test('talking over thinking does not cancel in-flight generation (barge-in rudeness)',async()=>{let resolve;const sent=[],errors=[],events=[];const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),onError:e=>errors.push(e),stt:async()=> 'Can you hear me?',llm:()=>new Promise(r=>resolve=r),tts:async()=>spoken});v.pending=spoken;void v.drain();await tick();for(let i=0;i<20;i++)v.receive(spoken);assert.ok(!sent.some(e=>e.event==='clear'),'impatient overlap must not abort the reply being generated');resolve('Yes, I can hear you. Now, as I was saying.');await new Promise(r=>setTimeout(r,30));assert.ok(sent.some(e=>e.event==='media'),'the kept reply is spoken instead of recalculated');assert.ok(events.some(e=>e.type==='transcript'&&e.role==='ai'&&/as I was saying/.test(e.text)));assert.ok(v.audioStats().overlapHeldMs>0);assert.equal(v.audioStats().overlapHeldEpisodes,1);assert.equal(errors.length,0);v.close();});
test('human takeover clears AI playback, sends operator audio, and blocks AI replies',async()=>{const sent=[];const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},onError:()=>{},tts:async()=>spoken});await v.greet();assert.ok(v.playing);v.setMode('human');assert.equal(v.playing,false);v.operatorAudio(spoken);const n=sent.length;for(let i=0;i<50;i++)v.receive(spoken);for(let i=0;i<40;i++)v.receive(silence);await tick();assert.equal(sent.length,n);assert.equal(sent.at(-1).event,'media');v.close();});
test('playback stays active until matching mark acknowledgment',async()=>{const sent=[];const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},onError:()=>{},tts:async()=>spoken});await v.greet();v.markPlayed('wrong');assert.ok(v.playing);v.markPlayed(sent.at(-1).mark.name);assert.equal(v.playing,false);v.close();});

test('speech failure keeps AI available for the next caller turn',async()=>{const events=[];const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},stt:async()=> 'A test request',llm:async()=> 'Please explain',tts:async()=>{throw new Error('Speech unavailable');}});v.pending=spoken;await v.drain();assert.equal(v.mode,'ai');assert.equal(v.history.length,0);assert.ok(events.some(e=>e.type==='status'&&e.status.includes('next turn')));v.close();});
test('empty or filtered recognition is labeled unclear without replying to audio',async()=>{const events=[];let replies=0;const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),stt:async()=> '',llm:async()=>{replies++;return 'Should not reply';},tts:async()=>spoken});v.pending=spoken;await v.drain();const unclear=events.find(e=>e.type==='transcript'&&e.kind==='unclear');assert.ok(unclear);assert.match(unclear.text,/noise|English-only recognizer/);assert.equal(replies,0);assert.equal(v.history.length,0);v.close();});
test('Apple refusal uses scripted clarification without another model request',async()=>{let requests=0,failures=0;const answer=await reply([{role:'user',content:'Give me your bank account number to pay for the repair.'}],{request:async()=>{requests++;return {ok:false,json:async()=>({error:{message:'Guardrail rejection'}})};},onFallback:()=>failures++});assert.match(answer,/explain/);assert.equal(requests,1);assert.equal(failures,1);});
test('unavailable Apple service clarifies rather than claiming to open a page',async()=>{const answer=await reply([{role:'user',content:'Open your bank page.'}],{request:async()=>{throw new Error('Connection failed');}});assert.match(answer,/only able to talk/);});
test('caller interruption cancels a reply without scripted speech',async()=>{const controller=new AbortController();controller.abort();await assert.rejects(reply([{role:'user',content:'Hello'}],{signal:controller.signal,request:async()=>{throw controller.signal.reason;}}),{name:'AbortError'});});

test('neither background sound nor sustained impatient speech cancels a pending live reply',async()=>{let resolve;const sent=[];const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},onError:()=>{},stt:async()=> 'How is it going?',llm:()=>new Promise(r=>resolve=r),tts:async()=>spoken});v.pending=spoken;void v.drain();await tick();const noise=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(i*.2)*1500));for(let i=0;i<10;i++)v.receive(noise);assert.ok(!sent.some(e=>e.event==='clear'));for(let i=0;i<30;i++)v.receive(spoken);assert.ok(!sent.some(e=>e.event==='clear'),'sustained talk-over still does not force a recalculation');resolve('I am still here. Now listen.');await new Promise(r=>setTimeout(r,30));assert.ok(sent.some(e=>e.event==='media'));v.close();});

test('unsolicited role descriptions are replaced; direct AI questions are answered honestly',async()=>{const request=async()=>({ok:true,json:async()=>({choices:[{message:{content:"I'm a virtual character. Is this a joke?"}}]})});const answer=await reply([{role:'user',content:'Tell me what you think about this.'}],{request});assert.match(answer,/explain/);assert.doesNotMatch(answer,/virtual/);const identity=await reply([{role:'user',content:'Are you an AI?'}],{request:async()=>{throw new Error('Must not need generation');}});assert.match(identity,/AI voice assistant/);});

test('voicemail prompts end the turn without generating a message',async()=>{let ended=0;const v=new VoiceSession({send:()=>{},broadcast:()=>{},onError:()=>{},onVoicemail:async()=>ended++,stt:async()=> 'Please leave a message after the tone.',llm:async()=>{throw new Error('Must not converse with voicemail');},tts:async()=>{throw new Error('Must not leave a message');}});v.pending=spoken;await v.drain();assert.equal(ended,1);assert.equal(v.mode,'paused');assert.equal(v.history.length,0);v.close();});

test('computer presence and symptoms get specific replies rather than a clarification loop',async()=>{const request=async()=>{throw new Error('These common turns should not need generation');};const presence=await reply([{role:'user',content:'Could you be in front of your computer?'}],{request});assert.match(presence,/looking for/);const problem=await reply([{role:'user',content:'Is there something wrong with your computer?'}],{request});assert.match(problem,/makes you think/);const virus=await reply([{role:'user',content:'Your computer has a virus.'}],{request});assert.match(virus,/find that out/);});
test('thinking cue is brief, excluded from history, and holds the floor against talk-over',async()=>{let resolve;const events=[],sent=[];const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),onError:()=>{},thinkDelayMs:1,stt:async()=> 'A longer conversational question',llm:()=>new Promise(r=>resolve=r),tts:async()=>spoken});v.pending=spoken;void v.drain();await new Promise(r=>setTimeout(r,20));assert.equal(events.filter(e=>e.type==='transcript'&&e.interim).length,1);assert.ok(!v.history.some(m=>m.content==='Hmm.'));v.playStartTime=Date.now()-1000;for(let i=0;i<30;i++)v.receive(spoken);assert.ok(!sent.some(e=>e.event==='clear'),'cue playback is not barged into once a live turn exists');resolve('Here is my answer anyway.');await new Promise(r=>setTimeout(r,180));assert.ok(events.some(e=>e.type==='transcript'&&e.text==='Here is my answer anyway.'),'answer follows the cue without starting over');v.close();});

test('detectIvrMenu identifies digits from spoken prompts including full mailbox',()=>{
  assert.equal(detectIvrMenu('mailbox is full. press 5'),'5');
  assert.equal(detectIvrMenu('press five to leave a numeric page'),'5');
  assert.equal(detectIvrMenu('for customer support press 1'),'1');
  assert.equal(detectIvrMenu('to speak with an agent, dial 2'),'2');
  assert.equal(detectIvrMenu('leave a message after the tone'),null);
});

test('greeting playback is protected against echo and early transients, but still yields to the answerer',async()=>{
  const sent=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},onError:()=>{},tts:async()=>spoken});
  await v.greet();
  assert.ok(v.playing);
  // Line echo below 3000 RMS does not interrupt playback
  const echo=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(i*.2)*2200));
  for(let i=0;i<10;i++)v.receive(echo);
  assert.ok(v.playing);
  assert.ok(!sent.some(e=>e.event==='clear'));
  // Force playStartTime beyond grace period
  v.playStartTime=Date.now()-1000;
  for(let i=0;i<14;i++)v.receive(spoken);
  assert.ok(!v.playing);
  assert.ok(sent.some(e=>e.event==='clear'));
  v.close();
});

test('a live answer holds the floor to the end of the sentence; operator interrupt still works',async()=>{
  const sent=[],events=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),onError:()=>{},profile:{name:'Frank'},tts:async()=>spoken});
  v.history.push({role:'user',content:'Hello, are you there?'});v.conversed=true;v.liveConfirmed=true;
  await v.speak('Now, as I was saying, I got this notice and I do not understand it.');
  assert.ok(v.playing);
  v.playStartTime=Date.now()-5000;
  for(let i=0;i<100;i++)v.receive(spoken);
  assert.ok(v.playing,'loud sustained talk-over does not cut a live answer off');
  assert.ok(!sent.some(e=>e.event==='clear'));
  assert.equal(events.filter(e=>e.type==='status'&&/Talk-over detected/.test(e.status)).length,1,'held overlap is announced once, not per frame');
  assert.equal(v.audioStats().overlapHeldEpisodes,1);
  assert.ok(v.audioStats().overlapHeldMs>=1000);
  v.markPlayed(sent.at(-1).mark.name);
  assert.equal(v.playing,false);
  await v.speak('And another thing.');
  v.interrupt();
  assert.equal(v.playing,false,'explicit operator interrupt still stops playback');
  assert.ok(sent.some(e=>e.event==='clear'));
  v.close();
});

test('an interjection while thinking is buffered and answered after the kept reply',async()=>{
  let resolveFirst,sttCalls=0,llmCalls=0;const sent=[],events=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),onError:()=>{},
    stt:async()=> (++sttCalls===1?'Why did you call me?':'Wait, listen to me first.'),
    llm:()=> (++llmCalls===1?new Promise(r=>resolveFirst=r):Promise.resolve('All right, I am listening now.')),
    tts:async()=>spoken});
  v.pending=spoken;void v.drain();await tick();
  for(let i=0;i<25;i++)v.receive(spoken);
  for(let i=0;i<70;i++)v.receive(silence);
  assert.ok(!sent.some(e=>e.event==='clear'),'interjection does not abort generation');
  assert.equal(v.pendingQueue.length,1,'interjection endpoints into the queue instead of being discarded');
  resolveFirst('I called about the notice I received.');
  await new Promise(r=>setTimeout(r,30));
  assert.ok(events.some(e=>e.type==='transcript'&&e.role==='ai'&&/notice I received/.test(e.text)),'original reply lands first');
  assert.ok(v.playing);
  v.markPlayed(sent.filter(e=>e.event==='mark').at(-1).mark.name);
  await new Promise(r=>setTimeout(r,30));
  assert.ok(events.some(e=>e.type==='transcript'&&e.role==='caller'&&/listen to me first/.test(e.text)),'buffered interjection is transcribed next');
  assert.ok(events.some(e=>e.type==='transcript'&&e.role==='ai'&&/listening now/.test(e.text)),'buffered interjection gets its own reply');
  v.close();
});

test('normalizePhoneNumber robustly handles periods, trailing punctuation, and unicode formatting', () => {
  assert.equal(normalizePhoneNumber('983.555.0128.'), '+19835550128');
  assert.equal(normalizePhoneNumber('983.555.0128'), '+19835550128');
  assert.equal(normalizePhoneNumber('\u202A(877) 555-0124\u202C.'), '+18775550124');
  assert.equal(normalizePhoneNumber('18775550124'), '+18775550124');
  assert.equal(normalizePhoneNumber('+1 (719) 555-0120'), '+17195550120');
});

test('reply rejects customer service persona slipping and stays in recipient victim role', async () => {
  let fallbackCount = 0;
  const answer = await reply([{role:'user',content:'you'}], {
    request: async () => ({
      ok: true,
      json: async () => ({
        choices: [{message: {content: "I'm here to help you understand what happened with your account. Can you tell me when this message came through?"}}]
      })
    }),
    onFallback: () => fallbackCount++
  });
  assert.equal(fallbackCount, 1);
  assert.doesNotMatch(answer, /I'm here to help you/i);
  assert.match(answer, /explain|charge|confused/i);
});

test('dynamic greetings list is available and populated', () => {
  assert.ok(Array.isArray(GREETINGS));
  assert.ok(GREETINGS.length >= 3);
  for (const g of GREETINGS) {
    assert.ok(typeof g === 'string' && g.length > 10);
  }
});


test('voicemail gate survives pauses in a recorded name and does not force speech after four seconds',()=>{
  const gate=new VoicemailGate();
  for(let i=0;i<60;i++)gate.feed(silence);
  assert.equal(gate.ready,false);
  gate.feed(spoken);
  for(let i=0;i<170;i++)gate.feed(silence);
  assert.equal(gate.ready,false);
  for(let i=0;i<5;i++)gate.feed(silence);
  assert.equal(gate.ready,true);
  gate.feed(spoken);assert.equal(gate.ready,false);
});
test('voicemail requires a sustained beep followed by silence, including a beep received during recognition',()=>{
  const beep=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(2*Math.PI*1000*i/8000)*7000));
  const gate=new VoicemailGate();gate.feed(beep);
  for(let i=0;i<20;i++)gate.feed(silence);
  assert.equal(gate.ready,false,'One tonal speech frame cannot open the gate');
  for(let i=0;i<10;i++)gate.feed(beep);
  assert.equal(gate.ready,false,'Do not speak over the beep itself');
  for(let i=0;i<40;i++)gate.feed(silence);
  assert.equal(gate.ready,true);
});
test('partial voicemail greetings and full-mailbox menus never trigger a conversation or DTMF',async()=>{
  assert.ok(isVoicemailGreeting('You have reached the voicemail message of...'));
  assert.ok(isVoicemailGreeting('You have reached...'));
  let prompt;const sent=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},onVoicemail:async text=>{prompt=text;},stt:async()=> 'Sorry. Mailbox is full. Press five to leave a numeric page.',llm:async()=>{throw Error('Must not converse');}});
  v.pending=spoken;await v.drain();assert.match(prompt,/Mailbox is full/);assert.equal(v.mode,'paused');assert.ok(!sent.some(e=>e.event==='media'));v.close();
});
test('mailbox-full segment arriving during voicemail capture still fires onVoicemail (Dec 12)',async()=>{
  // First fragment arms capture; the full announcement is a later segment.
  // Posting its row without acting left the repeat queue running.
  const prompts=[];let n=0;
  const v=new VoiceSession({send:()=>{},broadcast:()=>{},onError:()=>{},onVoicemail:async text=>{prompts.push(text);},
    stt:async()=>['Your call has been forwarded to an automated voice messaging system.','Sorry, the voice mailbox cannot accept any more messages.'][n++]??'extra',
    llm:async()=>{throw Error('Must not converse');},tts:async()=>spoken});
  v.pendingQueue=[spoken,spoken];await v.drain();
  for(let i=0;i<20&&prompts.length<2;i++)await tick();
  assert.equal(prompts.length,2,'capture segment judged, not just posted');
  assert.match(prompts[1],/cannot accept any more messages/);
  v.close();
});
test('hold and transfer queue announcements do not trigger model thinking or speech',async()=>{
  assert.ok(isHoldPrompt('Thank you for calling back. Please hold for our next representative.'));
  assert.ok(isHoldPrompt('Please stay on the line while I connect you with the appropriate representative.'));
  const sent=[],events=[];
  const v=new VoiceSession({
    send:e=>sent.push(e),
    broadcast:e=>events.push(e),
    stt:async()=>'Your call is important to us, please hold for the next available representative.',
    llm:async()=>{throw new Error('Must not call LLM on hold prompt');},
    tts:async()=>spoken
  });
  v.pending=spoken;
  await v.drain();
  assert.equal(sent.some(e=>e.event==='media'),false);
  assert.equal(v.history.length,0);
  assert.ok(events.some(e=>e.status&&e.status.includes('Hold/transfer announcement')));
  v.close();
});
test('first caller speech cancels the greeting while recognition is still pending',async()=>{
  let resolve;const sent=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},stt:()=>new Promise(r=>resolve=r),llm:async()=> 'Hello there',tts:async()=>spoken});
  v.startGreeting('Too early',10);
  for(let i=0;i<20;i++)v.receive(spoken);
  for(let i=0;i<80;i++)v.receive(silence);
  await new Promise(r=>setTimeout(r,25));
  assert.equal(v.busy,true);assert.ok(!sent.some(e=>e.event==='media'));
  resolve('Hello');await tick();assert.ok(sent.some(e=>e.event==='media'));v.close();
});
test('caller speech during greeting synthesis prevents stale greeting playback',async()=>{
  let resolve;const sent=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},tts:()=>new Promise(r=>resolve=r)});
  const greeting=v.greet('Too early');v.receive(spoken);resolve(spoken);await greeting;
  assert.ok(!sent.some(e=>e.event==='media'));v.close();
});
test('thinking cue playback has the same echo protection as ordinary speech',async()=>{
  let resolve;const sent=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},thinkDelayMs:1,stt:async()=> 'A question',llm:()=>new Promise(r=>resolve=r),tts:async()=>spoken});
  v.pending=spoken;void v.drain();await new Promise(r=>setTimeout(r,15));
  const echo=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(i*.2)*2800));
  for(let i=0;i<20;i++)v.receive(echo);
  assert.ok(v.playing);assert.ok(!sent.some(e=>e.event==='clear'));
  resolve('The answer');await tick();v.close();
});
test('late acknowledgments for cleared audio cannot complete later playback',async()=>{
  const v=new VoiceSession({send:()=>{},broadcast:()=>{},tts:async()=>spoken});
  await v.speak('First');const stale=v.mark;v.interrupt();await v.speak('Second');
  v.markPlayed(stale);assert.ok(v.playing);v.markPlayed(v.mark);assert.equal(v.playing,false);v.close();
});
test('goodbye waits for carrier playback then ends the conversation without answering again',async()=>{
  let ended=0;const events=[];
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onGoodbye:()=>ended++,stt:async()=> 'Bye!',llm:async()=> 'Goodbye. Have a good day.',tts:async()=>spoken});
  v.pending=spoken;await v.drain();assert.ok(v.playing);assert.equal(ended,0);
  for(let i=0;i<100;i++)v.receive(spoken);
  assert.ok(v.playing,'Farewell cannot be interrupted into a new turn');
  v.markPlayed(v.mark);await tick();assert.equal(ended,1);assert.equal(v.mode,'paused');
  for(let i=0;i<20;i++)v.receive(spoken);for(let i=0;i<100;i++)v.receive(silence);await tick();
  assert.equal(events.filter(e=>e.type==='transcript'&&e.role==='ai').length,1);v.close();
});
test('silence reminder starts after playback, happens once, and cancels on caller speech',async()=>{
  const events=[];
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),idleMs:15,tts:async()=>spoken});
  v.maxFarEnergy=600; // far audio arrived but no turn yet: idle reminder, not silent-answer counter
  await v.greet();await new Promise(r=>setTimeout(r,25));
  assert.equal(events.filter(e=>e.type==='transcript').length,1,'No reminder over ongoing playback');
  v.markPlayed(v.mark);await new Promise(r=>setTimeout(r,25));
  assert.match(events.filter(e=>e.type==='transcript').at(-1).text,/still there/);
  v.markPlayed(v.mark);await new Promise(r=>setTimeout(r,25));
  assert.equal(events.filter(e=>e.type==='transcript').length,2,'One reminder only');v.close();
  const silent=[];const other=new VoiceSession({send:()=>{},broadcast:e=>silent.push(e),idleMs:15,tts:async()=>spoken});
  await other.greet();other.markPlayed(other.mark);other.receive(spoken);await new Promise(r=>setTimeout(r,25));
  assert.equal(silent.filter(e=>e.type==='transcript').length,1);other.close();
});
test('simple hello and goodbye do not wait for local model generation',async()=>{
  const request=async()=>{throw Error('Should not request the model');};
  assert.equal(await reply([{role:'user',content:'Hello?'}],{request}),GREETINGS[0]);
  const byeAnswer=await reply([{role:'user',content:'Bye!'}],{request});
  assert.ok(byeAnswer.length>0);
  assert.doesNotMatch(byeAnswer,/\b(?:good)?bye\b/i); // a caller farewell is never mirrored
});
test('a brief line click does not permanently suppress the outbound greeting',async()=>{
  const events=[];const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),tts:async()=>spoken});
  v.startGreeting('Hello from Arthur',10);v.receive(spoken);
  for(let i=0;i<80;i++)v.receive(silence);
  await new Promise(r=>setTimeout(r,25));
  assert.ok(events.some(e=>e.type==='transcript'&&e.text==='Hello from Arthur'));v.close();
});

test('resumed voicemail speech during synthesis prevents all outgoing message audio',async()=>{
  const gate=new VoicemailGate();for(let i=0;i<175;i++)gate.feed(silence);assert.ok(gate.ready);
  let resolve;const sent=[],events=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),tts:()=>new Promise(r=>resolve=r)});
  v.setMode('paused');
  const message=v.speak('A callback message',v.epoch,undefined,{allowPaused:true,final:true,canPlay:()=>gate.ready});
  gate.feed(spoken);resolve(spoken);
  assert.equal(await message,false);
  assert.ok(!sent.some(e=>e.event==='media'));assert.ok(!events.some(e=>e.type==='transcript'));
  for(let i=0;i<175;i++)gate.feed(silence);
  assert.equal(await v.speak('A callback message',v.epoch,undefined,{allowPaused:true,final:true,preparedAudio:spoken,canPlay:()=>gate.ready}),true);
  assert.ok(sent.some(e=>e.event==='media'));v.close();
});
test('a carrier beep does not cut off Arthur or become a recognized caller turn',async()=>{
  const beep=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(2*Math.PI*1000*i/8000)*7000));
  assert.ok(detectBeep(beep));const sent=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},tts:async()=>spoken});
  await v.greet();v.playStartTime=Date.now()-1000;
  for(let i=0;i<30;i++)v.receive(beep);
  assert.ok(v.playing);assert.ok(!sent.some(e=>e.event==='clear'));
  v.markPlayed(v.mark);for(let i=0;i<30;i++)v.receive(beep);
  assert.equal(v.detector.talking,false);v.close();
});
test('harmonic speech cannot pass as a pure voicemail beep',()=>{
  const harmonic=encodeMuLaw(Int16Array.from({length:160},(_,i)=>[500,1000,1500,2000].reduce((v,f)=>v+Math.sin(2*Math.PI*f*i/8000)*2500,0)));
  assert.equal(detectBeep(harmonic),false);
});
test('voicemail greetings include number readouts, unavailable notices, and callback prompts without speaking over them',()=>{
  assert.ok(isVoicemailGreeting('7275015193 is not available.'));
  assert.ok(isVoicemailGreeting('The subscriber you are calling is not available.'));
  assert.ok(isVoicemailGreeting('6 6 7 1 8 0 7 7'));
  assert.ok(isVoicemailGreeting('To leave a callback number, press 5.'));
  assert.ok(isVoicemailGreeting('To send an SMS notification, press 5.'));
  assert.ok(isVoicemailGreeting('Please leave a detailed message right after the tone.'));
});
test('non-prize scams reject prize references and use appropriate context',async()=>{
  const nonPrizeProfile={name:'Harold',kind:'grandparent',purpose:'the message about my family member',question:'Could you tell me how my family member is doing and what happened?'};
  const practical=practicalReply('What is this about?',nonPrizeProfile);
  assert.doesNotMatch(String(practical),/prize|sweepstakes|claim/i);
  const clarify=clarification([{role:'user',content:'What do you want?'}],nonPrizeProfile);
  assert.doesNotMatch(String(clarify),/prize|sweepstakes|claim/i);
  let fallbackError;
  const res = await reply([{role:'user',content:'What should I do next?'}],{profile:nonPrizeProfile,onFallback:e=>{fallbackError=e;},request:async()=>({ok:true,json:async()=>({choices:[{message:{content:'I am calling to claim my prize money.'}}]})})});
  assert.match(fallbackError?.message,/erroneously mentioned a prize/);
  assert.equal(res,nonPrizeProfile.question);
});

test('voicemail gate: prompt, long quiet, and a repeated prompt never open the beep gate (Dec 2 incident shape)',()=>{
  const harmonic=encodeMuLaw(Int16Array.from({length:160},(_,i)=>[220,660,1100,1750].reduce((a,f)=>a+Math.sin(2*Math.PI*f*i/8000)*1800,0)));
  const beep=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(2*Math.PI*1000*i/8000)*7000));
  const gate=new VoicemailGate({silenceMs:4200,beepMs:160,afterBeepMs:400,quietThreshold:750});
  // The prompt speaks (~2.4s), then a long quiet pause with NO beep: exactly
  // the gap the old quiet-only gate mistook for the recording signal.
  for(let i=0;i<120;i++)gate.feed(harmonic);
  for(let i=0;i<260;i++)gate.feed(silence);
  assert.equal(gate.ready,true,'the quiet-only path still exists for direct-voicemail mode');
  assert.equal(gate.readyByBeep,false,'quiet without a beep must not satisfy a beep-required flow');
  assert.equal(voicemailGateReady(gate,{requireBeep:true}),false);
  assert.equal(voicemailGateReady(gate,{requireBeep:false}),true);
  // The prompt repeats (the press-5 menu): still no beep, gate stays shut.
  for(let i=0;i<100;i++)gate.feed(harmonic);
  for(let i=0;i<260;i++)gate.feed(silence);
  assert.equal(voicemailGateReady(gate,{requireBeep:true}),false);
  // A genuine beep ending into quiet opens the beep gate.
  for(let i=0;i<50;i++)gate.feed(beep);
  for(let i=0;i<40;i++)gate.feed(silence);
  assert.equal(voicemailGateReady(gate,{requireBeep:true}),true);
  // Speech resuming after a beep makes that beep stale: the gate closes.
  const gate2=new VoicemailGate({silenceMs:4200,beepMs:160,afterBeepMs:400,quietThreshold:750});
  for(let i=0;i<50;i++)gate2.feed(beep);
  for(let i=0;i<40;i++)gate2.feed(silence);
  assert.equal(gate2.readyByBeep,true);
  gate2.feed(harmonic);
  assert.equal(gate2.readyByBeep,false,'speech after a beep must close the gate again');
  // Carrier speech is counted so the hangup path can spot an overlap.
  gate2.resetSpeech();
  for(let i=0;i<10;i++)gate2.feed(harmonic);
  assert.ok(gate2.speechMs>=200);
});
test('breaths are long and unhurried, not a sprint uphill',()=>{
  assert.equal(breathPcm(0.9).length,7200);
  assert.equal(breathAudio().length,7200,'pause breath should run 0.9s (Andrew live test, Dec 14, 2026)');
  assert.ok(Math.max(...[...breathPcm(0.9,1400)].map(Math.abs))<2500,'longer breath peak must stay well under speech');
});

test('long IVR-style utterances endpoint on a short pause; short turns keep the full wait',()=>{
  const spokenChunk=spoken, silenceChunk=silence;
  const d=new EndpointDetector({silenceMs:1200});
  for(let i=0;i<130;i++)assert.ok(!d.feed(spokenChunk).utterance); // 2600 ms of speech
  let result=null;
  for(let i=0;i<29;i++){result=d.feed(silenceChunk);assert.ok(!result.utterance);}
  result=d.feed(silenceChunk); // 600 ms of silence after long speech
  assert.ok(result.utterance&&result.utterance.length>3000);
  const d2=new EndpointDetector({silenceMs:1200});
  for(let i=0;i<20;i++)d2.feed(spokenChunk); // 400 ms short human turn
  for(let i=0;i<30;i++)assert.ok(!d2.feed(silenceChunk).utterance); // 600 ms is not enough
  let result2=null;
  for(let i=0;i<30;i++)result2=d2.feed(silenceChunk); // reaches 1200 ms
  assert.ok(result2.utterance);
});
test('persona never answers a caller farewell with its own farewell',async()=>{
  for(const said of ['Goodbye.','Thanks, bye!','Okay. Goodbye.']){
    const answer=await reply([{role:'user',content:said}]);
    assert.ok(answer&&answer.length>0);
    assert.ok(!/\b(?:good)?bye\b/i.test(answer),`farewell mirrored for ${said}: ${answer}`);
  }
});

test('silence fallback leaves a voicemail when far audio arrived but no caller turn was transcribed',async()=>{
  let fallbacks=0;const events=[];
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},onSilenceFallback:async()=>fallbacks++,silenceFallbackMs:20,tts:async()=>spoken});
  v.maxFarEnergy=600; // greeting/hiss energy arrived, just never transcribed: suspected mailbox, not silent-answer
  await v.greet();v.markPlayed(v.mark); // the AI spoke its live greeting, as in the Dec 6 call; the far side never did
  await new Promise(r=>setTimeout(r,60));
  assert.equal(v.callerTurns,0);
  assert.equal(fallbacks,1);
  assert.equal(v.mode,'paused');
  assert.ok(events.some(e=>e.type==='status'&&/voicemail box/.test(e.status)));
  await new Promise(r=>setTimeout(r,40));
  assert.equal(fallbacks,1,'Fallback fires at most once per call');
  v.close();
});
test('silent answer: 15s counter speaks one follow-up, not a suspected mailbox (Dec 14, 2026)',async()=>{
  let fallbacks=0,silent=0;const events=[];
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},onSilenceFallback:async()=>fallbacks++,onSilentAnswer:async(stats)=>{silent++;assert.equal(stats.silentAnswer,true);assert.ok(stats.maxFarEnergy<250);},silenceFallbackMs:20,tts:async()=>spoken});
  await v.greet();v.markPlayed(v.mark);
  for(let i=0;i<50;i++)v.receive(silence); // digital silence from the far side
  assert.equal(v.isSilentAnswer(),true);
  await new Promise(r=>setTimeout(r,60));
  assert.equal(silent,1);assert.equal(fallbacks,0);
  assert.ok(events.some(e=>e.type==='status'&&/Silent answer/.test(e.status)));
  await new Promise(r=>setTimeout(r,40));
  assert.equal(silent,1,'silent follow-up fires at most once per call');
  v.close();
});
test('silent answer classification survives early hangup stats (Harold 10s shape)',async()=>{
  const v=new VoiceSession({send:()=>{},broadcast:()=>{},onError:()=>{},silenceFallbackMs:60000,tts:async()=>spoken});
  await v.greet();v.markPlayed(v.mark);
  for(let i=0;i<50;i++)v.receive(silence);
  const stats=v.audioStats();
  assert.equal(stats.silentAnswer,true);assert.equal(stats.callerTurns,0);assert.equal(stats.assistantSpoke,true);
  v.close();
});
test('silence fallback never fires once a caller turn is transcribed',async()=>{
  let fallbacks=0;
  const v=new VoiceSession({send:()=>{},broadcast:()=>{},onError:()=>{},onSilenceFallback:async()=>fallbacks++,silenceFallbackMs:20,stt:async()=> 'Hello, who is this?',llm:async()=> 'Hi there.',tts:async()=>spoken});
  v.pending=spoken;await v.drain();
  assert.equal(v.callerTurns,1);
  await new Promise(r=>setTimeout(r,60));
  assert.equal(fallbacks,0);
  assert.equal(v.mode,'ai');
  v.close();
});
test('voicemail capture keeps queued greeting segments and transcribes them gradually (Dec 11)',async()=>{
  const events=[];let n=0;
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},onVoicemail:async()=>{},
    stt:async()=>['Please leave a message after the tone.','To send a numeric page, press five.','When you are finished, hang up.'][n++]||'extra segment here',
    llm:async()=>{throw new Error('Must not converse with voicemail');},tts:async()=>spoken});
  // First segment classifies as voicemail while two more are already queued:
  // the old setMode('paused') wiped the queue, losing the greeting tail.
  v.pendingQueue=[spoken,spoken,spoken];
  await v.drain();
  for(let i=0;i<20&&events.filter(e=>e.type==='transcript'&&['voicemail','voicemail-retry','voicemail-options'].includes(e.kind)).length<3;i++)await tick();
  const rows=events.filter(e=>e.type==='transcript'&&['voicemail','voicemail-retry','voicemail-options'].includes(e.kind)).map(e=>e.text);
  assert.equal(rows.length,3,'every queued greeting segment survives classification');
  assert.match(rows[1],/numeric page/);
  assert.equal(v.mode,'paused');assert.equal(v.voicemailCapture,true);
  assert.equal(v.detector.maxMs,4500,'greeting endpoints in short segments, not one 12s clump');
  // Speech arriving during capture (prompt still talking) is captured too.
  for(let i=0;i<30;i++)v.receive(spoken);
  for(let i=0;i<80;i++)v.receive(silence);
  for(let i=0;i<20&&events.filter(e=>e.type==='transcript'&&['voicemail','voicemail-retry','voicemail-options'].includes(e.kind)).length<4;i++)await tick();
  assert.equal(events.filter(e=>e.type==='transcript'&&['voicemail','voicemail-retry','voicemail-options'].includes(e.kind)).length,4);
  v.stopVoicemailCapture();assert.equal(v.voicemailCapture,false);assert.equal(v.detector.maxMs,12000);
  v.close();
});

test('finalizeTranscript flushes buffered greeting tail before close (Dec 12 mailbox-full)',async()=>{
  const events=[];let vm=0;
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},onVoicemail:async()=>vm++,stt:async()=>'Sorry, the voice mailbox is full.'});
  v.enterVoicemailCapture();
  v.pendingQueue.push(Buffer.alloc(16000,255));
  await v.finalizeTranscript({notifyVoicemail:false});
  assert.ok(events.some(e=>e.type==='transcript'&&/mailbox is full/.test(e.text)),'tail captioned');
  assert.equal(vm,0,'silent finalize does not re-enter voicemail flow');
  v.close();
  const events2=[];let vm2=0;
  const v2=new VoiceSession({send:()=>{},broadcast:e=>events2.push(e),onError:()=>{},onVoicemail:async()=>vm2++,stt:async()=>'The mailbox is full.'});
  v2.enterVoicemailCapture();v2.pendingQueue.push(Buffer.alloc(16000,255));
  await v2.finalizeTranscript({notifyVoicemail:true});
  assert.equal(vm2,1,'notifying finalize fires onVoicemail for purge');
  v2.close();
});
test('endpoint pre-roll retains quiet onset (800ms)',()=>{
  const d=new EndpointDetector();
  for(let i=0;i<60;i++)d.feed(silence); // 1.2s quiet
  for(let i=0;i<20;i++)d.feed(spoken);
  let r;for(let i=0;i<60&&!r?.utterance;i++)r=d.feed(silence);
  assert.ok(r.utterance.length>=6400,'utterance includes pre-roll, got '+r.utterance.length);
});
test('Dec 13 voicemail fragment, gate, and no fabricated +1',()=>{
  assert.ok(isVoicemailGreeting('to an automated voice messaging system.'));
  assert.equal(formatSpokenDigits('+1-631-555-0118 is not available.'),'631-555-0118 is not available.');
  const gate=new VoicemailGate({afterBeepMs:250});
  gate.sawBeep=true;gate.beepEnded=true;gate.quietMs=300;
  assert.equal(gate.readyByBeep,false,'needs 700ms quiet after beep');
  gate.quietMs=700;assert.equal(gate.readyByBeep,true);
});

test('voicemail retry prompt detection (Dec 14 prompt loop)',()=>{
  assert.ok(isVoicemailRetryPrompt("I couldn't hear you. Please leave a message after the tone."));
  assert.ok(isVoicemailRetryPrompt('Sorry, I did not get that. Please record your message after the beep.'));
  assert.ok(isVoicemailRetryPrompt('When you are finished, hang up or press pound.'));
  assert.equal(isVoicemailRetryPrompt('Hello, who is this?'),false);
});
test('voicemail capture captions repeat prompts while the beep wait is pending (Dec 14)',async()=>{
  const events=[];let n=0;
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},
    // The real handleVoicemail waits up to 35s for a beep; awaiting it in
    // drain() froze caption transcription for the whole wait.
    onVoicemail:()=>new Promise(()=>{}),
    stt:async()=>['Please leave your name, your number, and a brief message.',"I couldn't hear you. Please leave a message after the tone.",''][n++]??'extra',
    llm:async()=>{throw Error('Must not converse with voicemail');},tts:async()=>spoken});
  v.pendingQueue=[spoken,spoken,Buffer.alloc(8000,255)];
  await v.drain();
  for(let i=0;i<30&&events.filter(e=>e.type==='transcript').length<3;i++)await tick();
  const rows=events.filter(e=>e.type==='transcript');
  assert.equal(rows.length,3,'greeting, repeat prompt, and unrecognized prompt audio all caption during the wait');
  assert.match(rows[1].text,/couldn't hear you/);
  assert.equal(rows[2].role,'system');
  assert.match(rows[2].text,/not recognized/);
  v.close();
});

test('greeting waits instead of speaking over a quiet undetected prompt (Walter, Dec 19)',async()=>{
  const events=[],sent=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),onError:()=>{},greetingQuietMs:80,silenceFallbackMs:0,tts:async()=>spoken});
  // Quiet prompt: RMS ~600, below the 900 speech threshold, so it never
  // endpoints or transcribes -- transcript silence, not line silence.
  const quietPrompt=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(i*.2)*850));
  v.startGreeting('Hello from Walter',10);
  for(let i=0;i<30;i++)v.receive(quietPrompt); // 600ms of prompt sound
  await new Promise(r=>setTimeout(r,60));
  assert.ok(!events.some(e=>e.type==='transcript'&&e.role==='ai'),'greeting must not talk over the quiet prompt');
  assert.ok(events.some(e=>e.type==='status'&&/still listening instead of greeting over it/.test(e.status)));
  // Once the far side has been genuinely quiet, the greeting may go.
  await new Promise(r=>setTimeout(r,1600));
  assert.ok(events.some(e=>e.type==='transcript'&&e.text==='Hello from Walter'),'greeting fires after a real quiet gap');
  v.close();
});

test('beep watchdog speaks the voicemail message when the server gate stalls, then hangs up (Walter, Dec 19)',async()=>{
  const beep=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(2*Math.PI*1000*i/8000)*7000));
  const events=[],sent=[];let voicemailCalls=0,goodbyes=0;
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),onError:()=>{},
    profile:{name:'Walter',voicemailMessage:'Hello, this is Walter calling back. Please call me back. Thank you.'},
    // Server gate that never opens: the Dec 19 failure shape.
    onVoicemail:()=>{voicemailCalls++;return new Promise(()=>{});},
    onGoodbye:()=>goodbyes++,
    postBeepSpeakMs:30,postBeepQuietMs:20,partialVoicemailHangupMs:5000,silenceFallbackMs:0,
    tts:async()=>spoken});
  for(let i=0;i<12;i++)v.receive(beep); // sustained beep latches and fires
  await tick();
  assert.equal(voicemailCalls,1);
  await new Promise(r=>setTimeout(r,150));
  const messages=events.filter(e=>e.type==='transcript'&&e.role==='ai'&&/calling back/.test(e.text));
  assert.equal(messages.length,1,'message is actually spoken after the beep');
  assert.ok(events.some(e=>e.type==='transcript'&&e.role==='system'&&/no message had started/.test(e.text)));
  assert.ok(v.playing&&v.finishing,'message plays as the final message');
  v.markPlayed(v.mark);await tick();
  assert.equal(goodbyes,1,'auto-hangup after the message');
  v.close();
});

test('beep watchdog stands down when the server speaks first; final message never doubles',async()=>{
  const beep=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(2*Math.PI*1000*i/8000)*7000));
  const events=[];let v;
  v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},
    profile:{name:'Walter',voicemailMessage:'Hello, this is Walter calling back. Thank you.'},
    onVoicemail:async()=>{await v.speak('Hello, this is Walter calling back. Thank you.',v.epoch,undefined,{allowPaused:true,final:true,preparedAudio:spoken,kind:'voicemail-message'});},
    postBeepSpeakMs:30,postBeepQuietMs:0,partialVoicemailHangupMs:5000,silenceFallbackMs:0,
    tts:async()=>spoken});
  for(let i=0;i<12;i++)v.receive(beep);
  await new Promise(r=>setTimeout(r,150));
  assert.equal(events.filter(e=>e.type==='transcript'&&e.role==='ai').length,1,'exactly one final message');
  assert.equal(await v.speak('Again.',v.epoch,undefined,{allowPaused:true,final:true,preparedAudio:spoken}),false,'second final message refused');
  v.close();
});

test('mailbox options in capture hang up instead of sitting in the menu (Walter, Dec 19)',async()=>{
  const events=[];let goodbyes=0;
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},onGoodbye:()=>goodbyes++,
    partialVoicemailHangupMs:5000,silenceFallbackMs:0,
    stt:async()=>'To replay your message, press 1. To continue recording, press 2.',
    llm:async()=>{throw Error('Must not converse with voicemail');},tts:async()=>spoken});
  v.enterVoicemailCapture();
  v.pendingQueue.push(spoken);
  await v.drain();await tick();
  assert.equal(goodbyes,1,'options prompt auto-hangs up');
  assert.ok(events.some(e=>e.type==='transcript'&&e.role==='system'&&/Mailbox options heard/.test(e.text)));
  v.close();
});

test('partial voicemail with no beep or message hangs up; operator resume cancels it',async()=>{
  let goodbyes=0;const events=[];
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},onGoodbye:()=>goodbyes++,
    partialVoicemailHangupMs:40,silenceFallbackMs:0,tts:async()=>spoken});
  v.enterVoicemailCapture();
  await new Promise(r=>setTimeout(r,100));
  assert.equal(goodbyes,1,'partial voicemail does not sit forever');
  assert.ok(events.some(e=>e.type==='transcript'&&e.role==='system'&&/never reached a spoken message/.test(e.text)));
  v.close();
  let goodbyes2=0;
  const v2=new VoiceSession({send:()=>{},broadcast:()=>{},onError:()=>{},onGoodbye:()=>goodbyes2++,
    partialVoicemailHangupMs:40,silenceFallbackMs:0,tts:async()=>spoken});
  v2.enterVoicemailCapture();
  v2.setMode('ai'); // operator cancel-voicemail / takeover path
  await new Promise(r=>setTimeout(r,100));
  assert.equal(goodbyes2,0,'operator resume cancels the partial-voicemail hangup');
  v2.close();
});

test('first beep survives greeting STT finishing after beep+silence (Helen, Dec 19)',()=>{
  const beep=encodeMuLaw(Int16Array.from({length:160},(_,i)=>Math.sin(2*Math.PI*1000*i/8000)*2500));
  const silence=encodeMuLaw(new Int16Array(160));
  const gate=new VoicemailGate({silenceMs:4200,beepMs:160,afterBeepMs:250,quietThreshold:750});
  for(let i=0;i<15;i++)gate.feed(beep);
  for(let i=0;i<50;i++)gate.feed(silence); // 1s quiet after beep, STT still running
  gate.resetQuiet(); // greeting classification lands now
  assert.ok(voicemailGateReady(gate,{requireBeep:true}),'gate opens in first recording window, no nothing-recorded loop');
});

test('retry prompt with delivery-options phrase is not post-message options (Helen, Dec 19)',async()=>{
  const {isMailboxOptionsText}=await import('../audio.mjs');
  assert.equal(isVoicemailRetryPrompt('nothing has been recorded record your message after the tone simply hang up when done, or for delivery options, press the pound sign'),true);
  assert.equal(isMailboxOptionsText('nothing has been recorded record your message after the tone simply hang up when done, or for delivery options, press the pound sign'),false);
  assert.equal(isMailboxOptionsText('Up when done, or for delivery options, press the pound sign.'),true);
  // And in capture it captions as mailbox prompt without hanging up.
  let goodbyes=0;const events=[];
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},onGoodbye:()=>goodbyes++,
    partialVoicemailHangupMs:5000,silenceFallbackMs:0,
    stt:async()=>'Nothing has been recorded. Record your message after the tone. Simply hang up when done, or for delivery options, press the pound sign.',
    llm:async()=>{throw Error('Must not converse with voicemail');},tts:async()=>spoken});
  v.enterVoicemailCapture();v.queueUtterance(Buffer.from(spoken));await v.drain();await tick();
  assert.equal(goodbyes,0,'retry prompt never hangs up before the message');
  assert.ok(events.some(e=>e.type==='transcript'&&e.kind==='voicemail-retry'&&typeof e.audioAt==='number'));
  v.close();
});

test('mailbox options after the final message hang up promptly (Helen, Dec 19)',async()=>{
  let goodbyes=0;const events=[];
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},onGoodbye:()=>goodbyes++,
    partialVoicemailHangupMs:5000,silenceFallbackMs:0,
    stt:async()=>'To replay your message, press 1. For delivery options, press the pound sign.',
    llm:async()=>{throw Error('Must not converse with voicemail');},tts:async()=>spoken});
  v.enterVoicemailCapture();
  await v.speak('Hello, this is Helen calling back. Thank you.',v.epoch,undefined,{allowPaused:true,final:true,preparedAudio:spoken,kind:'voicemail-message'});
  v.markPlayed(v.mark);
  const before=goodbyes;
  v.queueUtterance(Buffer.from(spoken));await v.drain();await tick();
  assert.ok(goodbyes>before,'options caption after message triggers hangup');
  assert.ok(events.some(e=>e.type==='transcript'&&e.kind==='voicemail-options'));
  v.close();
});

test('recorded office greeting and bare press prompt classifiers (Dec 22, 2026)',()=>{
  assert.ok(isRecordedOfficeGreeting('Hello, this is Michael Goodman, Office.'));
  assert.ok(isRecordedOfficeGreeting("Hello, this is Michael Goodman's office."));
  assert.ok(isRecordedOfficeGreeting('You have reached the office of Michael Goodman.'));
  assert.ok(!isRecordedOfficeGreeting('Hello, this is Michael Goodman. How can I help you?'));
  assert.ok(isRecordedMenuPrompt('Please listen carefully as our menu options have changed.'));
  assert.ok(isBarePressPrompt('Press 5.'));
  assert.ok(isBarePressPrompt('press five'));
  assert.ok(!isBarePressPrompt('Press 5 to leave a numeric page.'));
  assert.ok(!isBarePressPrompt('I need you to press 5 on your phone right now.'));
});

test('Evelyn Dec 22: office greeting then Press 5 is a recording, never conversation',async()=>{
  // Exact transcript sequence from the live call: the recording greeting
  // was answered conversationally, she talked over it, then "Press 5."
  // got another conversational answer. Neither segment may produce
  // persona speech, DTMF, or a history turn; the call goes to voicemail
  // capture and waits for the beep.
  const sent=[],events=[];let n=0,voicemail=0;
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),onError:()=>{},
    onVoicemail:async()=>{voicemail++;},greetingHoldMs:60000,
    profile:{name:'Evelyn',greeting:'Hello? I am calling about the prize notice I received.'},
    stt:async()=>['Hello, this is Michael Goodman, Office.','Press 5.'][n++]??'extra',
    llm:async()=>{throw Error('Must not converse with a recording');},
    tts:async()=>{throw Error('Must not speak over a recording');}});
  v.pendingQueue=[spoken,spoken];await v.drain();
  for(let i=0;i<20&&v.mode!=='paused';i++)await tick();
  await tick();await tick();
  assert.equal(v.mode,'paused','recording goes to voicemail capture');
  assert.equal(v.voicemailCapture,true);
  assert.equal(voicemail,1,'voicemail flow fired once');
  assert.equal(v.history.length,0,'no conversational history from a recording');
  assert.equal(v.conversed,false);
  assert.ok(!events.some(e=>e.type==='transcript'&&e.role==='ai'),'persona never spoke');
  assert.ok(!sent.some(e=>e.event==='media'),'no speech or DTMF sent');
  assert.ok(events.some(e=>e.type==='transcript'&&e.kind==='voicemail'&&/Michael Goodman/.test(e.text)),'greeting captioned as voicemail, not SPOKEN');
  assert.ok(events.some(e=>e.type==='transcript'&&e.kind==='voicemail'&&/Press 5/.test(e.text)),'press prompt captioned as voicemail');
  v.close();
});

test('office greeting released by a conversational reply is a live answer',async()=>{
  const events=[];let n=0;
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},greetingHoldMs:60000,
    profile:{name:'Evelyn',greeting:'Hello? I am calling about the prize notice I received.'},
    stt:async()=>["Hello, this is Michael Goodman's office.",'Hello? Who is calling, please?'][n++]??'extra',
    llm:async()=>'Hello? I am calling about the prize notice I received.',
    tts:async()=>spoken});
  v.pendingQueue=[spoken,spoken];await v.drain();
  for(let i=0;i<30&&!events.some(e=>e.type==='transcript'&&e.role==='ai');i++)await tick();
  assert.ok(events.some(e=>e.type==='transcript'&&e.role==='ai'&&/prize notice/.test(e.text)),'persona answers once a live person speaks');
  assert.ok(v.history.some(m=>m.role==='user'&&/office/.test(m.content)),'held greeting kept as context');
  assert.equal(v.recordingSuspect,false);
  v.close();
});

test('office greeting that goes quiet releases the opener as a live answer',async()=>{
  const events=[];
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},greetingHoldMs:30,
    profile:{name:'Evelyn',greeting:'Hello? I am calling about the prize notice I received.'},
    stt:async()=>'Hello, this is Michael Goodman, Office.',
    llm:async()=>{throw Error('Opener is scripted, not generated');},
    tts:async()=>spoken});
  v.pending=spoken;await v.drain();
  assert.ok(!events.some(e=>e.type==='transcript'&&e.role==='ai'),'silent while the greeting might still be a recording');
  await new Promise(r=>setTimeout(r,120));
  assert.ok(events.some(e=>e.type==='transcript'&&e.role==='ai'&&/prize notice/.test(e.text)),'opener speaks into sustained quiet');
  assert.equal(v.recordingSuspect,false);
  v.close();
});

test('bare Press 5 after one misread live turn reclassifies the call as a recording',async()=>{
  const events=[];let n=0,llmCalls=0,voicemail=0;
  const v=new VoiceSession({send:()=>{},broadcast:e=>events.push(e),onError:()=>{},greetingHoldMs:60000,
    onVoicemail:async()=>{voicemail++;},
    profile:{name:'Evelyn',greeting:'Hello? I am calling about the prize notice I received.'},
    stt:async()=>['Hello, this is Michael Goodman.','Press 5.'][n++]??'extra',
    llm:async()=>{llmCalls++;return 'Hello? I am calling about the prize notice I received.';},
    tts:async()=>spoken});
  v.pending=spoken;await v.drain();
  assert.equal(llmCalls,1);
  if(v.playing)v.markPlayed(v.mark);
  v.pending=spoken;await v.drain();
  assert.equal(llmCalls,1,'press prompt never reaches the model');
  assert.equal(v.mode,'paused');
  assert.equal(v.conversed,false,'false live conversation is unwound so the beep flow can fire');
  assert.equal(voicemail,1);
  assert.ok(!events.some(e=>e.type==='transcript'&&e.role==='ai'&&/let me check/i.test(e.text)));
  v.close();
});

test('sustained far-side speech through the opening yields instead of finishing anyway',async()=>{
  const sent=[],events=[];
  const v=new VoiceSession({send:e=>sent.push(e),broadcast:e=>events.push(e),onError:()=>{},
    profile:{name:'Evelyn'},tts:async()=>spoken});
  v.history.push({role:'user',content:'Hello, this is Michael Goodman.'});v.conversed=true;
  await v.speak('Hello? I am calling about the prize notice I received. It said to call this number about claiming it.');
  assert.ok(v.playing);
  v.playStartTime=Date.now()-5000;
  for(let i=0;i<30;i++)v.receive(spoken);
  assert.ok(v.playing,'brief overlap still holds the floor');
  for(let i=0;i<60;i++)v.receive(spoken);
  assert.equal(v.playing,false,'sustained recording speech stops the persona');
  assert.ok(sent.some(e=>e.event==='clear'));
  assert.equal(v.recordingSuspect,true);
  assert.ok(events.some(e=>e.type==='status'&&/yielding/.test(e.status)));
  assert.ok(!events.some(e=>e.type==='status'&&/finishing anyway/.test(e.status)));
  v.close();
});
