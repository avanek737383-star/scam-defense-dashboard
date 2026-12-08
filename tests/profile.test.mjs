import test from 'node:test';
import assert from 'node:assert/strict';
import {createCallProfile,contextError,availableVoiceProfiles,extractQuotedMessages,parseQuotedMessages} from '../call-profile.mjs';
import {reply,summarizePostCall,mergeCaseMemory,personaPrompt,isPersonalVoicemailGreeting} from '../audio.mjs';
import {VoiceSession} from '../voice-session.mjs';
import {PacedMonitorAudio} from '../monitor-audio.mjs';
const item={label:'PCH case',reason:'A PCH notice says I won a prize. Ask how to claim it and why there is a fee.'};
const profile=createCallProfile(item,{random:()=>0});
const noModel=async()=>{throw new Error('This should use a direct contextual reply');};
test('case context is required and raw links are rejected',()=>{
 for(const value of ['', '   ','https://example.com/a','See www.example.com','Visit example.net/support'])assert.ok(contextError(value));
 assert.equal(contextError('PCH says I won a prize and must pay a release fee.'),null);
 assert.throws(()=>createCallProfile({reason:''}),{status:422});
});
test('unclosed quotes fail with a hint while closed quotes extract exact error messages to relay only when asked',async()=>{
 assert.match(contextError('Popup says "Error 0x80070422 without closing'),/unclosed quote/i);
 assert.match(contextError('Popup says Error 0x80070422"'),/unclosed quote/i);
 assert.match(contextError('Popup says “Error 0x80070422'),/unclosed quote/i);
 assert.equal(contextError("It says I didn't authorize the charge and I'm locked out."),null);
 const smart=parseQuotedMessages('Alert says “Error 0x80070422: Card locked” and "Call Apple Support".');
 assert.equal(smart.unclosed,false);
 assert.deepEqual(smart.messages,['Error 0x80070422: Card locked','Call Apple Support']);
 const quotedReason='Got an Apple Pay popup saying "Error 0x80070422: Pre-authorization failed for $149.99" asking me to call.';
 assert.equal(contextError(quotedReason),null);
 const qp=createCallProfile({label:'Apple Pay',reason:quotedReason},{random:()=>0});
 assert.deepEqual(qp.quotedMessages,['Error 0x80070422: Pre-authorization failed for $149.99']);
 const prompt=personaPrompt(qp);
 assert.match(prompt,/ONLY read, quote, or share this exact wording when the caller specifically asks/);
 assert.match(prompt,/Error 0x80070422: Pre-authorization failed for \$149\.99/);
 // Unprompted fallback when caller did NOT ask for the exact error text does not leak the quoted message.
 const unasked=await reply([{role:'user',content:'Hold on for my supervisor.'}],{profile:qp,request:async()=>{throw new Error('offline');}});
 assert.doesNotMatch(unasked,/0x80070422/);
 // Fallback when caller DOES ask what the error/message says relays the exact quoted string.
 const asked=await reply([{role:'user',content:'What does the exact error message on your screen say?'}],{profile:qp,request:async()=>{throw new Error('offline');}});
 assert.match(asked,/Error 0x80070422: Pre-authorization failed for \$149\.99/);
});
test('PCH greetings and clarification stay about the prize, without fabricated billing references',async()=>{
 assert.equal(profile.kind,'prize');assert.match(profile.greeting,/prize/);assert.doesNotMatch(profile.greeting,/charge|refund|737113|seven hundred/i);
 const hello=await reply([{role:'user',content:'Hello.'}],{profile,request:noModel});assert.equal(hello,profile.greeting);
 const repeated=await reply([{role:'assistant',content:profile.greeting},{role:'user',content:'Hello?'}],{profile,request:noModel});assert.notEqual(repeated,profile.greeting);assert.match(repeated,/prize/);
 assert.match(await reply([{role:'user',content:'How can I help you?'}],{profile,request:noModel}),/prize/);
 const fallback=await reply([{role:'user',content:'What now?'}],{profile,request:noModel});assert.match(fallback,/prize/);
 assert.doesNotMatch(await reply([{role:'user',content:'What is your reference number?'}],{profile,request:noModel}),/737113|charge/);
});
test('context is sent to the model on ordinary turns',async()=>{
 let body;await reply([{role:'user',content:'Can you explain why there is a fee?'}],{profile,request:async(_url,options)=>{body=JSON.parse(options.body);return {ok:true,json:async()=>({choices:[{message:{content:'Why would I need to pay before claiming the prize?'}}]})};}});
 assert.ok(body.messages[0].content.includes(item.reason));assert.match(personaPrompt(profile),/Arthur/);
});
test('manual case notes stay out of the live call profile and prompt',()=>{
 const note='Manual observation recorded after the call.';
 const notedProfile=createCallProfile({...item,notes:note},{random:()=>0});
 assert.equal(notedProfile.context,item.reason);
 assert.doesNotMatch(personaPrompt(notedProfile),/Manual observation recorded after the call/);
});
test('post-call summaries and master memory stay local-only and never reach the calling model',async()=>{
 const selected={...item,masterSummary:{text:'Caller claimed a release fee was required.'},callNotes:[{callId:'old',text:'Individual archival detail.'}]};
 const recalled=createCallProfile(selected,{random:()=>0});
 assert.equal(recalled.context,item.reason);
 assert.equal(recalled.caseMemory,undefined);
 assert.equal(recalled.priorCallNotes,undefined);
 let body;
 await reply([{role:'user',content:'The fee has changed.'}],{profile:recalled,request:async(_url,options)=>{
  body=JSON.parse(options.body);return {ok:true,json:async()=>({choices:[{message:{content:'What is the fee for?'}}]})};
 }});
 const prompt=body.messages[0].content;
 assert.doesNotMatch(prompt,/Caller claimed a release fee/);
 assert.doesNotMatch(prompt,/Individual archival detail/);
 assert.ok(prompt.includes(item.reason));
});
test('updated case description overrides stale label keywords and keeps full context up to 500 chars',async()=>{
 const updatedReason='At first: received a message about a payment authorization for $149.99 associated with an App Store Transaction. But this was never made and it says to contact Apple Support at this number';
 const updated=createCallProfile({label:'Apple Pay - Refund Scammers',reason:updatedReason},{random:()=>0});
 assert.equal(updated.kind,'billing');
 assert.doesNotMatch(updated.greeting,/refund/i);
 const prompt=personaPrompt(updated);
 assert.ok(prompt.includes('contact Apple Support at this number'));
 assert.doesNotMatch(prompt,new RegExp(updated.address.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
 assert.equal(await reply([{role:'user',content:'What is your mailing address?'}],{profile:updated,request:noModel}),`I live at ${updated.address}.`);
});
test('mid-call greetings, supervisor transfers, computer pivots, and repeated replies do not loop the opener',async()=>{
 const updatedReason='Received a message about a payment authorization for $149.99 associated with an App Store Transaction.';
 const billingProfile=createCallProfile({label:'Apple Pay - Refund Scammers',reason:updatedReason},{random:()=>0});
 let modelCalls=0;
 const midCallHelp=await reply([
  {role:'assistant',content:'I received an alert about a $149.99 App Store payment authorization.'},
  {role:'user',content:'How can I help you today? What message did you receive?'}
 ],{profile:billingProfile,request:async()=>{modelCalls++;return {ok:true,json:async()=>({choices:[{message:{content:'It was a $149.99 payment authorization message for the App Store.'}}]})};}});
 assert.equal(modelCalls,1);
 assert.match(midCallHelp,/\$149\.99/);
 const midCallHello=await reply([
  {role:'assistant',content:'I received an alert about a $149.99 App Store payment authorization.'},
  {role:'user',content:'Hello.'}
 ],{profile:billingProfile,request:noModel});
 assert.equal(midCallHello,"Yes, I'm still here. Go ahead.");
 const midCallHearMe=await reply([
  {role:'assistant',content:'I received an alert about a $149.99 App Store payment authorization.'},
  {role:'user',content:'Can you hear me?'}
 ],{profile:billingProfile,request:noModel});
 assert.equal(midCallHearMe,'Yes, I can hear you fine. Go ahead.');
 // Soft repeat triggers one retry with higher temperature before succeeding.
 let attempts=0;
 const retried=await reply([
  {role:'assistant',content:'What is this authorization for?'},
  {role:'user',content:'Can you get on your computer?'}
 ],{profile:billingProfile,request:async()=>{
  attempts++;
  return {ok:true,json:async()=>({choices:[{message:{content:attempts===1?'What is this authorization for?':'Why would I need my computer for an App Store alert?'}}]})};
 }});
 assert.equal(attempts,2);
 assert.match(retried,/computer/i);
 // If the model is unavailable, clarification adapts to computer and supervisor turns without repeating.
 const computerFallback=await reply([
  {role:'assistant',content:billingProfile.question},
  {role:'user',content:'Go to your computer and open Chrome.'}
 ],{profile:billingProfile,request:async()=>{throw new Error('offline');}});
 assert.match(computerFallback,/phone|computer|what you mean/i);
 const supervisorFallback=await reply([
  {role:'assistant',content:billingProfile.question},
  {role:'user',content:'Hold on for my senior supervisor.'}
 ],{profile:billingProfile,request:async()=>{throw new Error('offline');}});
 assert.match(supervisorFallback,/hold|supervisor|line/i);
});
test('master memory updates send only the old master and new summaries to the local model',async()=>{
 let payload;
 const result=await mergeCaseMemory({label:'Test',reason:'Original context',master:'Old claim',notes:[{createdAt:'2026-11-29',text:'Conflicting new claim'}]},{request:async(_url,options)=>{
  payload=JSON.parse(options.body);return {ok:true,json:async()=>({choices:[{message:{content:'Both claims remain unresolved.'}}]})};
 }});
 assert.equal(result,'Both claims remain unresolved.');
 assert.match(payload.messages[0].content,/must not silently overwrite/);
 assert.match(payload.messages[1].content,/Old claim/);
 assert.match(payload.messages[1].content,/Conflicting new claim/);
 const prev=process.env.APPLE_FM_BASE_URL;process.env.APPLE_FM_BASE_URL='https://example.invalid/v1';
 try{await assert.rejects(mergeCaseMemory({notes:[]}),/local model endpoint/);}
 finally{if(prev===undefined)delete process.env.APPLE_FM_BASE_URL;else process.env.APPLE_FM_BASE_URL=prev;}
});
test('post-call summary contains caller statements only and is factual',async()=>{
 let payload;
 const note=await summarizePostCall({
  label:'Test case',
  reason:'A test message to verify local post-call summaries.',
  transcript:[{role:'ai',text:'AI private dialogue'},{role:'caller',text:'The caller requested a gift card.'}]
 },{
  request:async(_url,options)=>{
   payload=JSON.parse(options.body);
   return {ok:true,json:async()=>({choices:[{message:{content:'Claims: Caller requested a gift card.'}}]})};
  }
 });
 assert.equal(note,'Claims: Caller requested a gift card.');
 assert.match(payload.messages[0].content,/Do not write dialogue, suggested replies, tactics, or next steps/);
 assert.match(payload.messages[1].content,/The caller requested a gift card/);
 assert.doesNotMatch(payload.messages[1].content,/AI private dialogue/);
});
test('post-call summaries refuse non-local model endpoints',async()=>{
 const previous=process.env.APPLE_FM_BASE_URL;
 let requested=false;
 process.env.APPLE_FM_BASE_URL='https://example.invalid/v1';
 try{
  await assert.rejects(
   summarizePostCall({label:'Test',reason:'Test',transcript:[{role:'caller',text:'Caller statement.'}]},{request:async()=>{requested=true;}}),
   /require a local model endpoint/
  );
 }finally{
  if(previous===undefined)delete process.env.APPLE_FM_BASE_URL;
  else process.env.APPLE_FM_BASE_URL=previous;
 }
 assert.equal(requested,false);
});
test('property cases use a property-specific opening and question',()=>{
 const property=createCallProfile({label:'Property scam',reason:'A suspicious rental property listing.'},{random:()=>0});
 assert.equal(property.kind,'property');assert.match(property.greeting,/property/i);assert.match(property.question,/property/i);
});
test('name greetings and repeated model replies fall back to a fresh contextual question',async()=>{
 const frank=createCallProfile(item,{random:()=>0});
 const selfGreeting=await reply([{role:'user',content:'What is happening?'}],{profile:frank,request:async()=>({ok:true,json:async()=>({choices:[{message:{content:`Hello, ${frank.name}. I am calling about this.`}}]})})});
 assert.doesNotMatch(selfGreeting,new RegExp(`^Hello, ${frank.name}`, 'i'));
 const repeated='Could you explain what I need to know about the prize notice?';
 const varied=await reply([{role:'assistant',content:repeated},{role:'user',content:'What happens next?'}],{profile:frank,request:async()=>({ok:true,json:async()=>({choices:[{message:{content:repeated}}]})})});
 assert.notEqual(varied,repeated);assert.match(varied,/prize/i);
});
test('the next call changes voice and opener while keeping each persona internally consistent',()=>{
 const next=createCallProfile(item,{previous:profile,random:()=>0});assert.notEqual(next.voice,profile.voice);assert.notEqual(next.openingIndex,profile.openingIndex);assert.notEqual(next.greeting,profile.greeting);
 assert.ok(next.voicemailMessage.includes(next.name));assert.ok(next.voicemailMessage.includes(next.purpose));
 assert.doesNotMatch(next.voicemailMessage,/737113|charge|refund/);
});
test('who are you gets the selected name, while AI identity is answered honestly',async()=>{
 const female=createCallProfile(item,{random:()=>.5});
 assert.equal(await reply([{role:'user',content:'Who are you?'}],{profile:female,request:noModel}),`I'm ${female.name}.`);
 assert.equal(await reply([{role:'user',content:'Who am I speaking with?'}],{profile:female,request:noModel}),`I'm ${female.name}.`);
 assert.equal(await reply([{role:'user',content:'Are you an AI?'}],{profile:female,request:noModel}),`I'm an AI voice assistant called ${female.name}.`);
});
test('internal model identity, wrong billing context and unsolicited farewells use a contextual fallback',async()=>{
 for(const content of ["I'm the foundation model.",'You were charged seven hundred dollars.','Goodbye. Have a good day.']){
  const answer=await reply([{role:'user',content:'What should I do next?'}],{profile,request:async()=>({ok:true,json:async()=>({choices:[{message:{content}}]})})});
  assert.match(answer,/prize/);assert.doesNotMatch(answer,/foundation|charged|Goodbye/);
 }
});
test('personal recorded greetings wait for a beep without generating a farewell',async()=>{
 const text="Hi, it's Gabriel. I'm busy. I'm in a meeting. I'll call you right back, okay? It's Gabriel. I'll call you right back.";
 assert.ok(isPersonalVoicemailGreeting(text));let options,generated=false;
 const v=new VoiceSession({send:()=>{},broadcast:()=>{},profile,stt:async()=>text,llm:async()=>{generated=true;return 'Goodbye';},onVoicemail:async(_text,o)=>{options=o;}});
 v.pending=Buffer.alloc(160);await v.drain();assert.equal(generated,false);assert.equal(v.mode,'paused');assert.equal(options.requireBeep,true);v.close();
});
test('speech synthesis receives the selected voice and rate',async()=>{
 let options;const v=new VoiceSession({send:()=>{},broadcast:()=>{},profile,tts:async(_text,o)=>{options=o;return Buffer.alloc(160,255);}});
 await v.greet(profile.greeting);assert.equal(options.voice,profile.voice);assert.equal(options.rate,profile.rate);v.close();
});
test('operator speech is paced, byte-preserving and clear cancels pending media',()=>{
 const sent=[],timers=new Map();let serial=0,clock=0;
 const paced=new PacedMonitorAudio(e=>sent.push(e),{setTimer:(fn,delay)=>{timers.set(++serial,{fn,delay});return serial;},clearTimer:id=>timers.delete(id),now:()=>clock});
 const original=Buffer.from(Array.from({length:3200},(_,i)=>i%256));paced.push(original.toString('base64'));
 assert.equal(sent.length,1);assert.equal(Buffer.from(sent[0].payload,'base64').length,800);
 for(let i=0;i<3;i++){const [id,timer]=timers.entries().next().value;timers.delete(id);assert.equal(timer.delay,100);clock+=timer.delay;timer.fn();}
 assert.deepEqual(Buffer.concat(sent.map(e=>Buffer.from(e.payload,'base64'))),original);
 paced.clear();assert.equal(timers.size,0);assert.equal(paced.chunks.length,0);
});
test('older-character voice profiles resolve to installed system voices',async()=>{
 const voices=await availableVoiceProfiles();assert.ok(voices.length>=3);assert.ok(voices.some(v=>v.voice.includes('Flo')));assert.ok(voices.some(v=>v.voice==='Daniel'));
});

test('monitor scheduling catches up after a delayed tick instead of accumulating drift',()=>{
 let now=0;const timers=[],sent=[];
 const paced=new PacedMonitorAudio(e=>sent.push(e),{now:()=>now,setTimer:(fn,delay)=>{timers.push({fn,delay});return timers.length;},clearTimer:()=>{}});
 paced.push(Buffer.alloc(2400).toString('base64'));assert.equal(timers[0].delay,100);
 now=130;timers[0].fn();assert.equal(timers[1].delay,70);
 now=200;timers[1].fn();assert.equal(timers[2].delay,100);assert.equal(sent.length,3);paced.clear();
});
test('natural playback completion preserves the monitor tail and close is idempotent',async()=>{
 const sent=[];const v=new VoiceSession({send:e=>sent.push(e),broadcast:()=>{},tts:async()=>Buffer.alloc(160,255)});
 await v.greet();v.markPlayed(v.mark);const before=sent.length;v.close();v.close();
 assert.equal(sent.length,before,'No clear after confirmed playback completion');
});

test('openers match the case funnel: inbound types follow instructions to call, outbound types return a missed call',()=>{
  const prize=createCallProfile({label:'PCH case',reason:'A PCH notice says I won a prize. Ask how to claim it.'},{random:()=>0});
  assert.equal(prize.funnel,'inbound');
  assert.match(prize.greeting,/letter/i);assert.match(prize.greeting,/call this number/i);
  const gov=createCallProfile({label:'Agency notice',reason:'A social security government notice about my benefits.'},{random:()=>0});
  assert.equal(gov.kind,'government');assert.equal(gov.funnel,'outbound');
  assert.match(gov.greeting,/returning|missed a call|calling back/i);
  const comp=createCallProfile({label:'Popup warning',reason:'A computer popup says a virus was detected and to call support.'},{random:()=>0});
  assert.equal(comp.kind,'computer');assert.equal(comp.funnel,'inbound');
  assert.match(comp.greeting,/popped up|pop-up|showed/i);
  const acct=createCallProfile({label:'Bank alert',reason:'A bank fraud alert about my account being locked.'},{random:()=>0});
  assert.equal(acct.kind,'account');assert.equal(acct.funnel,'outbound');
  assert.match(acct.greeting,/missed a call|returning|calling back/i);
  const gen=createCallProfile({label:'Misc',reason:'A message about something unusual arrived yesterday morning.'},{random:()=>0});
  assert.equal(gen.kind,'general');
  assert.ok(['Hello, I am calling about the message I received. Could you tell me more about it?','Hi there. I wanted to ask about the message that was sent to me. What happens next?','Hello? I have a few questions about the message I received. Can you explain it?'].includes(gen.greeting),'the generic fallback stays equal to the previous behavior');
});
