import { EndpointDetector, transcribe, reply, synthesize, breathAudio, GREETING, THINKING_CUE, getRandomThinkingCue, encodeMuLaw, decodeMuLaw, isVoicemailGreeting,isCarrierFragment, dtmfTone, detectIvrMenu, isGoodbye, detectBeep, detectTelephonyTone, callerEnded, isPersonalVoicemailGreeting, isHoldPrompt, isCallScreeningPrompt, isIvrMenuText, formatSpokenDigits, isFullMailboxText, isVoicemailRetryPrompt, isMailboxOptionsText, isRecordedOfficeGreeting, isRecordedMenuPrompt, isBarePressPrompt } from './audio.mjs';

// Answer wait (Andrew, Dec 14, 2026): persona does not speak on answer.
// Listen first so the scammer (or voicemail greeting/beep) speaks first;
// greeting only fires into sustained silence after this window.
export const ANSWER_WAIT_MS=6000;
export class VoiceSession {
  constructor({send,broadcast,onError=()=>{},onVoicemail=()=>{},onSilenceFallback=()=>{},onSilentAnswer=()=>{},onFirstSpeech=()=>{},onGoodbye=()=>{},onSilenceTimeout=()=>{},onTelephonyToneTimeout=()=>{},thinkDelayMs=400,silenceMs=1200,idleMs=10000,silenceHangupMs=15000,silenceFallbackMs=15000,telephonyToneHangupMs=8000,greetingQuietMs=2500,postBeepSpeakMs=3500,postBeepQuietMs=700,partialVoicemailHangupMs=32000,greetingHoldMs=5000,profile,stt=transcribe,llm=reply,tts=synthesize}) {
    Object.assign(this,{send,broadcast,onError,onVoicemail,onSilenceFallback,onSilentAnswer,onFirstSpeech,onGoodbye,onSilenceTimeout,onTelephonyToneTimeout,thinkDelayMs,idleMs,silenceHangupMs,silenceFallbackMs,telephonyToneHangupMs,greetingQuietMs,postBeepSpeakMs,postBeepQuietMs,partialVoicemailHangupMs,greetingHoldMs,profile,stt,llm,tts});
    this.detector=new EndpointDetector({silenceMs});this.baseSilenceMs=silenceMs;
    this.history=[];this.mode='ai';this.epoch=0;this.serial=0;this.playing=false;this.busy=false;this.pending=null;this.pendingQueue=[];
    this.frames=0;this.playBargeFrames=0;this.playStartTime=0;this.breathPlayed=false;this.playInterim=false;this.playKind='answer';this.carrierSuspect=false;this.closed=false;this.heardSpeech=false;this.voiceFrames=0;this.followups=0;
    this.lastThinkingCue='';this.beepHeardMs=0;this.beepLatched=false;this.lastBeepAt=0;this.beepVoicemailFired=false;this.conversed=false;this.openingText='';this.callerSilenceMs=0;this.silenceTickAt=0;this.silenceTimer=null;this.silenceTimedOut=false;
    this.voicemailCapture=false;this.captureBeepFlushed=false;this.telephonyToneMs=0;this.telephonyToneTimedOut=false;this.lastVoicedAt=0;this.callerTurns=0;this.silenceFallbackFired=false;this.silenceFallbackTimer=null;this.connectedAt=Date.now();
    this.everVoiced=false;this.firstVoiceAt=0;this.maxFarEnergy=0;this.farVoicedMs=0;this.lastFarAudioAt=0;this.playFinal=false;this.silentAnswerFired=false;this.firstTurnResolved=false;this.lastToneAt=0;this.screeningNamed=false;this.ivrPresses=0;
    this.overlapHeldMs=0;this.overlapHeldEpisodes=0;this.playOverlapNoted=false;this.busyOverlapNoted=false;
    this.farSoundMs=0;this.lastFarSoundAt=0;this.greetingDeferNoted=false;this.recordingSuspect=false;this.heldGreetingText='';this.heldGreetingAt=0;this.greetingHoldTimer=null;this.liveConfirmed=false;this.openingOverlapFrames=0;this.voicemailWatchdogTimer=null;this.partialVoicemailTimer=null;this.beepWatchdogArmed=false;this.voicemailHangupFired=false;this.finalMessageStarted=false;
    this.armSilenceFallback();
  }
  emit(type,data={}) { if(type==='transcript'&&data.role==='caller')this.callerTurns++; this.broadcast({type,...data}); }
  // A substantive caller turn has been classified (voicemail/IVR/hold turns
  // return before a user row is pushed), so a live person is on the line.
  hasLiveTurn(){return !this.recordingSuspect&&(this.conversed||this.history.some(m=>m.role==='user'));}
  cancelGreetingHold(){clearTimeout(this.greetingHoldTimer);this.greetingHoldTimer=null;}
  // Office-greeting hold (Dec 22, 2026): the greeting might be a recording,
  // so the persona stays silent and listens. A menu/beep/next prompt segment
  // reclassifies the call before this timer fires; sustained quiet means a
  // live person answered and is waiting, so the opener finally speaks.
  armGreetingHold(){
    this.cancelGreetingHold();
    this.greetingHoldTimer=setTimeout(()=>{this.greetingHoldTimer=null;void this.releaseGreetingHold();},this.greetingHoldMs);
    this.greetingHoldTimer.unref?.();
  }
  async releaseGreetingHold(){
    if(this.closed||this.mode!=='ai'||!this.recordingSuspect||!this.heldGreetingText)return;
    const heldFor=Date.now()-this.heldGreetingAt;
    const farRecent=this.lastFarAudioAt&&Date.now()-this.lastFarAudioAt<2500;
    if(this.busy||this.playing||this.pending||this.pendingQueue.length||this.detector.talking||farRecent){
      if(heldFor<25000){this.armGreetingHold();return;}
      // Far-side audio kept coming for 25s without ever becoming a live
      // turn: that is a recording, not a person waiting for a reply.
      const opening=this.openingText;this.heldGreetingText='';
      this.enterVoicemailCapture();
      this.emit('transcript',{role:'system',kind:'voicemail-system',text:'The office greeting kept playing without a live reply, so this is treated as a recording instead of a conversation.'});
      void Promise.resolve().then(()=>this.onVoicemail(opening,{requireBeep:true})).catch(this.onError);
      return;
    }
    const held=this.heldGreetingText;this.heldGreetingText='';this.recordingSuspect=false;this.carrierSuspect=false;
    this.history.push({role:'user',content:held});
    this.emit('status',{status:'Office greeting went quiet; treating it as a live answer and speaking the opener'});
    this.busy=true;const controller=new AbortController();this.controller=controller;
    try{this.conversed=true;await this.speak(this.profile?.greeting||GREETING,this.epoch,controller.signal,{});}
    catch(e){if(e.name!=='AbortError')this.onError(e);}
    finally{this.busy=false;if(this.controller===controller)this.controller=null;if(this.pendingQueue.length||this.pending)void this.drain();else if(!this.playing)this.armIdle();}
  }
  cancelIdle() { clearTimeout(this.idleTimer); }
  pauseCallerSilence() {
    clearTimeout(this.silenceTimer);this.silenceTimer=null;
    if(this.silenceTickAt){this.callerSilenceMs+=Math.max(0,Date.now()-this.silenceTickAt);this.silenceTickAt=0;}
  }
  resetCallerSilence() {
    clearTimeout(this.silenceTimer);this.silenceTimer=null;
    this.callerSilenceMs=0;this.silenceTickAt=0;
  }
  resumeCallerSilence() {
    clearTimeout(this.silenceTimer);this.silenceTimer=null;
    if(this.closed||this.mode!=='ai'||this.finishing||this.playing||this.busy||this.silenceTimedOut||!this.silenceHangupMs||this.silenceHangupMs<=0)return;
    const remaining=Math.max(0,this.silenceHangupMs-this.callerSilenceMs);
    this.silenceTickAt=Date.now();
    this.silenceTimer=setTimeout(()=>{
      this.silenceTimer=null;
      if(this.closed||this.mode!=='ai'||this.finishing||this.playing||this.busy||this.silenceTimedOut)return;
      if(this.detector.talking&&Date.now()-this.lastVoicedAt<2000){this.resumeCallerSilence();return;}
      if(this.isSilentAnswer()&&!this.silenceFallbackFired){this.callerSilenceMs=Math.max(0,this.silenceHangupMs-1200);this.resumeCallerSilence();return;}
      this.silenceTimedOut=true;
      void Promise.resolve().then(()=>this.onSilenceTimeout()).catch(this.onError);
    },remaining);
    this.silenceTimer.unref?.();
  }
  armIdle() {
    this.cancelIdle();
    this.resumeCallerSilence();
    if(this.closed||this.mode!=='ai'||this.finishing||this.followups>=1||!this.history.some(m=>m.role==='assistant'))return;
    this.idleTimer=setTimeout(()=>{
      if(this.closed||this.mode!=='ai'||this.finishing)return;
      if(this.busy||this.playing||this.detector.talking){this.armIdle();return;}
      if(this.isSilentAnswer())return; // 15s silent-answer counter owns the one follow-up (Dec 14, 2026)
      this.followups++;
      void this.greet("Hello? Are you still there?",{followup:true});
    },this.idleMs);
    this.idleTimer.unref?.();
  }
  armSilenceFallback() {
    clearTimeout(this.silenceFallbackTimer);this.silenceFallbackTimer=null;
    if(!this.silenceFallbackMs||this.silenceFallbackMs<=0)return;
    this.silenceFallbackTimer=setTimeout(()=>this.checkSilenceFallback(),this.silenceFallbackMs);
    this.silenceFallbackTimer.unref?.();
  }
  checkSilenceFallback() {
    this.silenceFallbackTimer=null;
    if(this.closed||this.silenceFallbackFired)return;
    // A transcribed caller turn, a live conversation, a beep-armed voicemail,
    // or any mode change means this is not the silent-mailbox case: the
    // transcript-driven paths own the call and the fallback must not fire.
    if(this.mode!=='ai'||this.finishing||this.conversed||this.callerTurns>0||this.beepVoicemailFired)return;
    // Something is still in flight - our greeting, a recognition, or the far
    // side mid-utterance. Never pre-empt it: re-check shortly, inside a hard
    // cap so a pathological session cannot defer forever.
    if(this.playing||this.busy||this.pending||this.pendingQueue.length||this.detector.talking){
      if(Date.now()-this.connectedAt<30000){this.silenceFallbackTimer=setTimeout(()=>this.checkSilenceFallback(),1200);this.silenceFallbackTimer.unref?.();}
      return;
    }
    // Undetected far-side sound (Walter, Dec 19, 2026): a quiet mailbox
    // prompt can sit below the speech threshold and never transcribe.
    // Silence after it is not proof of a live answer, and speaking into
    // the prompt tail helps nobody: keep listening until it has been
    // quiet for a real gap (beep/classification usually lands first).
    if(this.farSoundMs>=300&&Date.now()-this.lastFarSoundAt<this.greetingQuietMs&&Date.now()-this.connectedAt<30000){this.silenceFallbackTimer=setTimeout(()=>this.checkSilenceFallback(),500);this.silenceFallbackTimer.unref?.();return;}
    this.silenceFallbackFired=true;
    if(this.isSilentAnswer()){
      // Answered into digital silence (Margaret/Harold, Dec 14, 2026): no
      // greeting, beep, hiss, or speech ever arrived. That is not evidence
      // of a mailbox. Speak one follow-up callback message, then classify
      // silent-answer with delivery unconfirmed.
      this.silentAnswerFired=true;
      this.emit('status',{status:'Silent answer: no far-side audio for 15s; speaking one follow-up message'});
      void Promise.resolve().then(()=>this.onSilentAnswer(this.audioStats())).catch(this.onError);
      return;
    }
    this.setMode('paused');
    this.emit('status',{status:'No caller speech heard; treating the line as a voicemail box and leaving the message'});
    void Promise.resolve().then(()=>this.onSilenceFallback()).catch(this.onError);
  }
  audioStats(){
    return {maxFarEnergy:Math.round(this.maxFarEnergy),farVoicedMs:Math.round(this.farVoicedMs),everVoiced:this.everVoiced,callerTurns:this.callerTurns,conversed:this.conversed,assistantSpoke:this.history.some(m=>m.role==='assistant'),connectedMs:Date.now()-this.connectedAt,silentAnswer:this.isSilentAnswer(),beepLatched:this.beepLatched,beepHeardMs:Math.round(this.beepHeardMs),telephonyToneMs:Math.round(this.telephonyToneMs),overlapHeldMs:Math.round(this.overlapHeldMs),overlapHeldEpisodes:this.overlapHeldEpisodes,lastFarAudioAgeMs:this.lastFarAudioAt?Date.now()-this.lastFarAudioAt:null};
  }
  isSilentAnswer(){
    return !this.conversed&&this.callerTurns===0&&!this.everVoiced&&!this.beepLatched&&this.maxFarEnergy<250&&this.history.some(m=>m.role==='assistant');
  }
  startGreeting(text=GREETING,delayMs=ANSWER_WAIT_MS,listenFirst=delayMs>=ANSWER_WAIT_MS) {
    if(delayMs>=ANSWER_WAIT_MS)this.emit('status',{status:'Answered — listening first, letting them speak…'});
    clearTimeout(this.greetingTimer);
    this.resumeCallerSilence();
    this.greetingTimer=setTimeout(()=>{
      if(this.closed||this.mode!=='ai'||this.heardSpeech||this.history.length||this.beepLatched||this.beepVoicemailFired)return;
      // Quiet prompt guard (Walter, Dec 19, 2026): the greeting fired
      // into mere transcript silence while a mailbox prompt was sounding
      // below the speech/recognition thresholds, so Walter talked over
      // it. Any sustained far-side sound that has not become a caller
      // turn defers the greeting until a genuine quiet gap; a prompt,
      // its beep, or the silence fallback then owns the call instead.
      if(this.farSoundMs>=300&&Date.now()-this.lastFarSoundAt<this.greetingQuietMs){
        if(Date.now()-this.connectedAt<20000){
          if(!this.greetingDeferNoted){this.greetingDeferNoted=true;this.emit('status',{status:'Far-side sound heard but no clear speech yet; still listening instead of greeting over it…'});}
          this.startGreeting(text,1200,listenFirst);return;
        }
        if(listenFirst){
          this.enterVoicemailCapture();
          this.emit('transcript',{role:'system',kind:'voicemail-system',text:'Far-side sound was heard but no speech was recognized, so this is treated as a suspected mailbox instead of greeting over it.'});
          void Promise.resolve().then(()=>this.onVoicemail('Far-side sound heard but no speech was recognized',{requireBeep:false})).catch(this.onError);
          return;
        }
      }
      // A fast carrier announcement (e.g. "mailbox is full") may already be
      // mid-transcription: never greet over it. Wait for the first turn to be
      // classified before speaking (hard cap so we never sit silent forever).
      if(this.everVoiced&&!this.firstTurnResolved&&(this.detector.talking||this.pending||this.pendingQueue.length||this.busy)&&Date.now()-this.firstVoiceAt<(this.detector.talking?30000:12000)){this.startGreeting(text,1200,listenFirst);return;}
      // Ringback/dial tones in the last moments mean the line has not really
      // been answered yet; greet into a live line, not into tones.
      if(this.lastToneAt&&Date.now()-this.lastToneAt<2500){this.startGreeting(text,1200,listenFirst);return;}
      if(this.detector.talking||this.busy||this.playing||this.voiceFrames>=2){this.startGreeting(text,1200,listenFirst);return;}
      void this.greet(text);
    },delayMs);
    this.greetingTimer.unref?.();
  }
  interrupt() {
    const wasPlaying=this.playing,playDur=Date.now()-(this.playStartTime||0);
    this.cancelIdle();this.pauseCallerSilence();this.epoch++;this.controller?.abort();this.mark=null;clearTimeout(this.playbackTimer);
    if(this.playFinal||this.finishing)this.finalMessageStarted=false; // operator interrupted the final message: a later forced callback may speak again
    this.send({event:'clear'});this.playing=false;this.playStartTime=0;this.playBargeFrames=0;this.playOverlapNoted=false;this.frames=0;
    if(wasPlaying&&playDur<2000&&this.history.at(-1)?.role==='assistant')this.history.pop();
    this.emit('clear');if(!this.closed)this.emit('status',{status:'Listening'});
  }
  setMode(mode) {
    if(!['ai','paused','human'].includes(mode))throw new Error('Invalid mode');
    clearTimeout(this.greetingTimer);this.cancelGreetingHold();if(mode!=='paused')this.cancelVoicemailTimers();this.interrupt();this.mode=mode;this.voicemailCapture=false;this.detector.maxMs=12000;this.pending=null;this.pendingQueue=[];this.detector.reset();this.emit('mode',{mode});
    if(mode==='ai')this.armIdle();else this.resetCallerSilence();
  }
  // Voicemail capture (Andrew, Dec 11, 2026): classifying the greeting used
  // to setMode('paused'), which wiped the pending queue and reset the
  // recognizer -- greeting segments still queued or buffered vanished, so
  // the transcript kept only part of the prompt and arrived in one clump.
  // Capture mode pauses conversation WITHOUT discarding anything: the
  // greeting keeps endpointing in short segments and transcribing in
  // order while the beep gate waits, so rows appear gradually as the
  // prompt is spoken. Conversation/LLM/DTMF never run on captured rows.
  enterVoicemailCapture(){
    if(this.closed)return;
    clearTimeout(this.greetingTimer);this.cancelGreetingHold();this.cancelIdle();this.resetCallerSilence();
    this.mode='paused';this.voicemailCapture=true;this.captureBeepFlushed=false;
    this.detector.maxMs=4500;this.detector.silenceMs=500; // greeting segments endpoint fast so later lines (mailbox full) caption before carrier hangup
    this.emit('mode',{mode:'paused'});
    this.armPartialVoicemailHangup();
    if(this.beepLatched)this.armPostBeepWatchdog();
    if(this.pendingQueue.length||this.pending)void this.drain();
  }
  stopVoicemailCapture(){
    this.voicemailCapture=false;this.detector.maxMs=12000;this.detector.silenceMs=this.baseSilenceMs;
    this.pending=null;this.pendingQueue=[];this.detector.reset();
  }
  cancelVoicemailTimers(){
    clearTimeout(this.voicemailWatchdogTimer);this.voicemailWatchdogTimer=null;
    clearTimeout(this.partialVoicemailTimer);this.partialVoicemailTimer=null;
    this.beepWatchdogArmed=false;
  }
  // Partial voicemail (Walter, Dec 19, 2026): capture/beep fired, the
  // message never started, and the session sat through mailbox options
  // until the operator hung up. A mailbox that never reaches a spoken
  // message is hung up on, not handed back to live conversation.
  fireVoicemailHangup(text){
    // Options AFTER the message (Helen, Dec 19, 2026) must hang up at once:
    // the old finalMessageStarted guard blocked exactly that case and the
    // call sat through the menu. Only a message still playing is protected.
    if(this.closed||this.voicemailHangupFired||this.conversed||(this.finalMessageStarted&&this.playing))return;
    this.voicemailHangupFired=true;this.cancelVoicemailTimers();
    this.emit('transcript',{role:'system',kind:'voicemail-system',text});
    this.emit('status',{status:'Voicemail message window passed; hanging up'});
    void Promise.resolve().then(()=>this.onGoodbye()).catch(this.onError);
  }
  armPartialVoicemailHangup(extend=false){
    if(this.closed||this.finalMessageStarted||this.voicemailHangupFired||!this.partialVoicemailHangupMs||this.partialVoicemailHangupMs<=0)return;
    if(this.partialVoicemailTimer&&!extend)return;
    clearTimeout(this.partialVoicemailTimer);
    this.partialVoicemailTimer=setTimeout(()=>{
      this.partialVoicemailTimer=null;
      if(this.closed||this.finalMessageStarted||this.conversed||this.mode==='ai'||this.mode==='human')return;
      // A beep watchdog still inside its speak window gets to finish.
      if(this.beepWatchdogArmed&&this.lastBeepAt&&Date.now()-this.lastBeepAt<this.postBeepSpeakMs+10000){this.armPartialVoicemailHangup(true);return;}
      this.fireVoicemailHangup('Voicemail prompt never reached a spoken message; hanging up instead of sitting in the mailbox menu.');
    },this.partialVoicemailHangupMs);
    this.partialVoicemailTimer.unref?.();
  }
  armPostBeepWatchdog(){
    if(this.closed||this.finalMessageStarted||this.beepWatchdogArmed||this.conversed)return;
    this.beepWatchdogArmed=true;this.armPartialVoicemailHangup();
    clearTimeout(this.voicemailWatchdogTimer);
    this.voicemailWatchdogTimer=setTimeout(()=>{this.voicemailWatchdogTimer=null;void this.speakVoicemailAfterBeep();},this.postBeepSpeakMs);
    this.voicemailWatchdogTimer.unref?.();
  }
  // After a genuine beep the mailbox is recording for a limited window.
  // The server gate normally speaks the message, but on Dec 19 it never
  // opened and the recording timed out into mailbox options. If no final
  // message has started by the watchdog deadline, speak it here (the
  // final-message guard in speak() prevents a double message if the
  // server path lands at the same moment), then hang up via onGoodbye.
  async speakVoicemailAfterBeep(){
    const deadline=Date.now()+10000;
    while(!this.closed&&!this.finalMessageStarted&&!this.conversed&&this.mode!=='human'){
      const quietFor=Date.now()-Math.max(this.lastFarAudioAt||0,this.lastBeepAt||0,this.lastToneAt||0);
      if(quietFor>=this.postBeepQuietMs)break;
      if(Date.now()>=deadline){this.fireVoicemailHangup('Mailbox options or prompt speech followed the beep and no message could be left; hanging up.');return;}
      await new Promise(r=>setTimeout(r,150));
    }
    if(this.closed||this.finalMessageStarted||this.conversed||this.mode==='human')return;
    const message=this.profile?.voicemailMessage||this.profile?.callbackMessage||`Hello, this is ${this.profile?.name||'Arthur'} calling back about ${this.profile?.purpose||'the message I received'}. Please call me back. Thank you.`;
    this.emit('transcript',{role:'system',kind:'voicemail-system',text:'Mailbox is recording and no message had started, so leaving the message now.'});
    this.emit('status',{status:'Leaving the voicemail message after the beep'});
    try{
      const preparedAudio=await this.tts(message,{voice:this.profile?.voice,rate:this.profile?.rate||148});
      if(this.closed||this.finalMessageStarted||this.conversed||this.mode==='human')return;
      const sent=await this.speak(message,this.epoch,undefined,{allowPaused:true,final:true,preparedAudio,kind:'voicemail-message'});
      if(!sent&&!this.finalMessageStarted)this.fireVoicemailHangup('Voicemail message could not be played after the beep; hanging up.');
    }catch(e){if(e.name!=='AbortError')this.onError(e);this.fireVoicemailHangup('Voicemail message could not be prepared after the beep; hanging up.');}
  }
  async greet(text=GREETING,{followup=false}={}) {
    if(this.closed||this.mode!=='ai'||this.busy||this.playing||this.detector.talking||this.frames>0||(!followup&&(this.heardSpeech||this.history.length)))return;
    const controller=new AbortController();this.controller=controller;this.busy=true;this.greetingPreparing=true;this.pauseCallerSilence();
    try { await this.speak(text,this.epoch,controller.signal,{greeting:true}); }
    catch(e) { if(e.name!=='AbortError')this.onError(e); }
    finally { this.greetingPreparing=false;this.busy=false;this.maybeFireBeepVoicemail();if(this.controller===controller)this.controller=null;if(this.pendingQueue.length||this.pending)void this.drain();else if(!this.playing)this.resumeCallerSilence(); }
  }
  // Forced callback / voicemail message (Andrew, Dec 15, 2026): pressing
  // Speak callback info used to talk immediately, even 1.6s after answer
  // while a greeting/beep/goodbye was still playing, and far-side audio
  // could then barge in and cut the message. Wait for a genuine quiet
  // gap first (and for the listen-first window if nothing has been heard
  // yet, so a greeting that has not started cannot be stepped on). If the
  // far side never goes quiet, do not speak over it at all.
  async waitForFarQuiet({quietMs=900,maxWaitMs=15000,minConnectedMs=ANSWER_WAIT_MS}={}) {
    const deadline=Date.now()+maxWaitMs;let announced=false;
    while(!this.closed){
      const now=Date.now();
      const last=Math.max(this.lastFarAudioAt||0,this.lastBeepAt||0,this.lastToneAt||0,this.lastVoicedAt||0);
      const quietFor=last?now-last:now-this.connectedAt;
      if(!this.detector.talking&&quietFor>=quietMs&&now-this.connectedAt>=minConnectedMs)return true;
      if(now>=deadline)return false;
      if(!announced){announced=true;this.emit('status',{status:'Waiting for the far side to finish before speaking the callback message…'});}
      await new Promise(r=>setTimeout(r,100));
    }
    return false;
  }
  async speakDirect(text,options={}) {
    clearTimeout(this.greetingTimer);
    this.cancelIdle();
    if(!(await this.waitForFarQuiet(options))){
      if(!this.closed)this.emit('status',{status:'Far side never went quiet; callback message not spoken over it'});
      return false;
    }
    this.interrupt();
    this.mode='ai';
    this.pending=null;
    this.detector.reset();
    const controller=new AbortController();
    this.controller=controller;
    this.busy=true;
    this.pauseCallerSilence();
    try {
      // Synthesize first, then re-check quiet: a greeting or beep that
      // started during TTS must not be talked over either.
      const preparedAudio=await this.tts(text,{signal:controller.signal,voice:this.profile?.voice,rate:this.profile?.rate||148});
      if(!(await this.waitForFarQuiet({...options,minConnectedMs:0}))){
        if(!this.closed)this.emit('status',{status:'Far side started again; callback message not spoken over it'});
        return false;
      }
      await this.speak(text,this.epoch,controller.signal,{allowPaused:true,remember:true,final:true,preparedAudio});
      return true;
    } catch(e) {
      if(e.name!=='AbortError')this.onError(e);
      return false;
    } finally {
      this.busy=false;this.maybeFireBeepVoicemail();
      if(this.controller===controller)this.controller=null;
      if(this.pendingQueue.length||this.pending)void this.drain();
      else if(!this.playing)this.armIdle();
    }
  }
  async sendDtmf(digit) {
    const audio=dtmfTone(digit);if(!audio||this.closed)return;
    for(let i=0;i<audio.length;i+=1600){if(this.closed)return;const chunk=audio.subarray(i,i+1600);this.send({event:'media',media:{payload:chunk.toString('base64')}});this.emit('audio',{track:'ai',payload:chunk.toString('base64')});}
    // The caption is emitted only after the tone has actually been sent, so
    // the on-screen [Tone: n] line is proof of transmission, not intent.
    this.emit('transcript',{role:'ai',text:`[Tone: ${digit}]`});
    await new Promise(r=>setTimeout(r,400));
  }
  // Fire the latched beep the moment the session is free to act on it.
  maybeFireBeepVoicemail(){
    if(!this.beepLatched||this.beepVoicemailFired||this.conversed||this.playing||this.busy||this.pendingQueue.length||this.pending||this.mode!=='ai'||this.finishing||this.closed)return;
    // Flush the greeting tail before firing (Andrew, Dec 8, 2026): the rest
    // of the greeting -- the name, "at the tone, please record your
    // message" -- can still be buffered in the recognizer when the beep
    // sounds. Firing immediately stranded it: the mode change stops the
    // audio feed, so the pending tail was never transcribed and the
    // record kept only the greeting's first fragment. Transcribe what is
    // buffered first; drain()'s finally re-calls this and the beep fires
    // then. The mailbox keeps recording throughout, so the message
    // still lands.
    const tail=this.detector.flush();
    if(tail)this.queueUtterance(tail);
    if(this.pendingQueue.length){void this.drain();return;}
    this.beepVoicemailFired=true;this.beepLatched=false;this.setMode('paused');
    this.emit('transcript',{role:'system',kind:'voicemail-system',text:'Voicemail beep heard after the greeting prompt. This is a mailbox, not a live conversation — leaving the message after the beep.'});
    this.emit('status',{status:'Voicemail beep detected; leaving a message after the beep'});
    void Promise.resolve().then(()=>this.onVoicemail('Voicemail beep detected',{requireBeep:true})).catch(this.onError);
    this.armPostBeepWatchdog();
  }
  queueUtterance(utterance){
    if(!utterance)return;
    // Caption order is AUDIO order, not STT-completion order (Helen,
    // Dec 19, 2026): a prompt segment still transcribing when the persona
    // spoke captioned after her message and read as post-message options.
    utterance.audioAt=Date.now()-Math.round(utterance.length/8);
    this.pendingQueue.push(utterance);
  }
  receive(bytes) {
    if(this.closed)return;
    this.emit('audio',{track:'caller',payload:bytes.toString('base64')});
    {const pcm=decodeMuLaw(bytes);let sum=0;for(const sample of pcm)sum+=sample*sample;const rms=Math.sqrt(sum/Math.max(1,pcm.length));if(rms>=650)this.lastFarAudioAt=Date.now();if(rms>=300){this.farSoundMs+=bytes.length/8;this.lastFarSoundAt=Date.now();}}
    if(this.voicemailCapture&&!this.finishing){
      if(detectBeep(bytes,{minRms:600,minConcentration:.60})){
        this.beepHeardMs+=bytes.length/8;this.lastBeepAt=Date.now();
        if(this.beepHeardMs>=160)this.beepLatched=true;
        // Flush the greeting tail ahead of the beep so it transcribes too.
        if(this.beepLatched&&!this.captureBeepFlushed){this.captureBeepFlushed=true;this.armPostBeepWatchdog();const tail=this.detector.flush();if(tail){this.queueUtterance(tail);void this.drain();}}
        return;
      }
      if(Date.now()-this.lastBeepAt>300){this.beepHeardMs=0;this.captureBeepFlushed=false;}
      if(detectTelephonyTone(bytes))return;
      const {utterance}=this.detector.feed(bytes);
      if(utterance){this.queueUtterance(utterance);void this.drain();}
      return;
    }
    if(this.mode!=='ai'||this.finishing)return;
    const pcm=decodeMuLaw(bytes);let sum=0;for(const sample of pcm)sum+=sample*sample;
    const energy=Math.sqrt(sum/Math.max(1,pcm.length));
    const beepTone=detectBeep(bytes),telephonyTone=detectTelephonyTone(bytes),tone=beepTone||telephonyTone;
    const voiced=energy>=this.detector.threshold&&!tone;
    if(!tone){this.maxFarEnergy=Math.max(this.maxFarEnergy,energy);if(voiced)this.farVoicedMs+=bytes.length/8;}
    if(voiced){
      this.lastVoicedAt=Date.now();
      if(!this.everVoiced){this.everVoiced=true;this.firstVoiceAt=Date.now();}
    }
    if(tone)this.lastToneAt=Date.now();
    // Andrew's rule for menu-then-beep voicemail systems: a genuine beep means
    // "leave the message after the beep", whatever menu came before it. If the
    // greeting text was never classified as voicemail (menus often are not),
    // the beep itself arms the voicemail flow. Opening phase only: once a real
    // conversation has happened, a beep-like tone must not hijack the call.
    if(beepTone){this.beepHeardMs+=bytes.length/8;this.lastBeepAt=Date.now();if(this.beepHeardMs>=160)this.beepLatched=true;}
    else if(Date.now()-this.lastBeepAt>300)this.beepHeardMs=0;
    // A beep that lands while recognition or playback has the session busy
    // must not be lost: it latches here and fires the moment the session
    // frees up, while the mailbox is still recording. (Dec 8, 2026: the
    // carrier greeting's transcription was still in flight when the beep
    // played; the old check required a free session on a beep frame
    // itself, so the beep passed, the accumulator reset, and Florence
    // never spoke.)
    this.maybeFireBeepVoicemail();
    if(telephonyTone&&!this.playing){
      this.telephonyToneMs+=bytes.length/8;
      if(!this.telephonyToneTimedOut&&this.telephonyToneHangupMs>0&&this.telephonyToneMs>=this.telephonyToneHangupMs){
        this.telephonyToneTimedOut=true;
        this.emit('status',{status:'Dial tone detected on answered line; hanging up'});
        void Promise.resolve().then(()=>this.onTelephonyToneTimeout()).catch(this.onError);
      }
    }else if(voiced){
      this.telephonyToneMs=0;
    }
    this.voiceFrames=voiced?this.voiceFrames+bytes.length/160:0;
    if(this.voiceFrames>=2){
      this.resetCallerSilence();
      if(!this.playing&&!this.busy)this.resumeCallerSilence();
    }
    if(this.voiceFrames>=5){
      this.heardSpeech=true;clearTimeout(this.greetingTimer);this.cancelIdle();this.onFirstSpeech();
    }
    // Playback protection takes precedence even while a thinking cue is playing.
    // Do not feed quiet echo into recognition as if it were a new caller turn.
    if(this.playing){
      // A final callback/voicemail message is never barged into by far-side
      // audio (greeting tail, goodbye, tones): let it finish (Dec 15, 2026).
      if(this.playFinal)return;
      const elapsed=Date.now()-this.playStartTime;
      const isVoiceEnergy=energy>=(this.playKind==='greeting'?1000:1350);
      // Barge-in rudeness (Andrew, Dec 15, 2026): an impatient live caller
      // talked over the persona, the persona yielded, then sat through
      // endpointing + recognition + generation all over again while the
      // caller gave up. Once a live turn exists, a thinking cue or a real
      // answer holds the floor to the end of the sentence, like a hard-of-
      // hearing older person who does not get talked over. The greeting
      // still yields almost immediately: never talk over the person (or
      // mailbox) that just answered, before a live turn is established.
      // Operator takeover/hangup/speak-callback still interrupt explicitly.
      if(this.hasLiveTurn()&&this.playKind!=='greeting'){
        // Opening-phase yield (Dec 22, 2026): hold-the-floor was designed
        // for a confirmed live caller, but when the "live turn" was really
        // a recording greeting, it made Evelyn talk over the recording for
        // seconds at a time ("finishing anyway", 7.5s of held overlap).
        // Until the far side has actually responded to the persona
        // (liveConfirmed), sustained far-side speech through our opening
        // means we misread a recording: yield, stop speaking, and let the
        // next prompt segment classify the call. Brief interjections
        // still hold the floor as before.
        if(!this.liveConfirmed){
          this.openingOverlapFrames=voiced&&isVoiceEnergy?this.openingOverlapFrames+bytes.length/160:Math.max(0,this.openingOverlapFrames-1);
          if(this.openingOverlapFrames>=75){
            this.openingOverlapFrames=0;this.recordingSuspect=true;
            this.emit('status',{status:'Far side kept speaking through the opening; yielding and listening for a recording prompt instead of talking over it'});
            this.interrupt();
            return;
          }
        }
        if(voiced&&isVoiceEnergy){
          this.overlapHeldMs+=bytes.length/8;
          this.playBargeFrames+=bytes.length/160;
          if(this.playBargeFrames>=10&&!this.playOverlapNoted){
            this.playOverlapNoted=true;this.overlapHeldEpisodes++;
            // Only announce holding the floor once a live caller is
            // confirmed; in the opening phase this may still turn out to
            // be a recording we are about to yield to (Dec 22, 2026).
            if(this.liveConfirmed)this.emit('status',{status:`Talk-over detected — ${this.profile?.name||'the persona'} is finishing anyway`});
          }
        }else this.playBargeFrames=Math.max(0,this.playBargeFrames-1);
        return;
      }
      const graceMs=this.playKind==='greeting'?200:650;
      const framesNeeded=this.playKind==='greeting'?5:(this.playInterim?12:22);
      this.playBargeFrames=elapsed>graceMs&&voiced&&isVoiceEnergy?this.playBargeFrames+bytes.length/160:Math.max(0,this.playBargeFrames-1);
      if(this.playBargeFrames<framesNeeded)return;
      this.interrupt();if(this.conversed)this.detector.reset();
    }else if(this.busy){
      this.frames=voiced&&energy>=1350?this.frames+bytes.length/160:Math.max(0,this.frames-1);
      if(this.hasLiveTurn()&&!this.greetingPreparing){
        // Talking while the persona is thinking no longer aborts the reply
        // being generated (that abort was the slow recalculation). Fall
        // through to the endpoint detector below so the interjection is
        // buffered and answered as the next turn, after this reply lands.
        if(voiced&&energy>=1350){
          this.overlapHeldMs+=bytes.length/8;
          if(this.frames>=10&&!this.busyOverlapNoted){
            this.busyOverlapNoted=true;this.overlapHeldEpisodes++;
            this.emit('status',{status:`Talk-over while thinking — ${this.profile?.name||'the persona'} is keeping the reply instead of starting over`});
          }
        }
      }else if((this.greetingPreparing&&voiced)||(this.frames>=6&&!(this.transcribing&&!this.conversed)))this.interrupt();
    }else{this.frames=0;this.busyOverlapNoted=false;}
    if(tone)return;
    const {utterance}=this.detector.feed(bytes);
    if(utterance){this.queueUtterance(utterance);void this.drain();}
    else if(this.detector.talking&&voiced&&this.detector.silence===0)this.breathPlayed=false;
    // A breath the moment the caller pauses (~350 ms in), before endpointing,
    // transcription, or generation: the line never sounds empty while we think.
    if(!utterance&&this.detector.talking&&this.detector.silence>=350&&!this.breathPlayed&&!this.playing&&!this.busy&&!this.finishing&&this.history.some(m=>m.role==='assistant')){
      this.breathPlayed=true;
      const b=breathAudio();
      for(let i=0;i<b.length;i+=1600){if(this.closed)break;const chunk=b.subarray(i,i+1600),payload=chunk.toString('base64');this.send({event:'media',media:{payload}});this.emit('audio',{track:'ai',payload});}
    }
  }
  async drain() {
    if(this.busy||this.playing||(!this.pendingQueue.length&&!this.pending)||this.closed||(this.mode!=='ai'&&!this.voicemailCapture)||this.finishing)return;
    this.cancelIdle();this.pauseCallerSilence();this.busy=true;this.busyOverlapNoted=false;
    if(this.pending){this.pendingQueue.unshift(this.pending);this.pending=null;}
    const input=this.pendingQueue.shift();const epoch=this.epoch,controller=new AbortController();this.controller=controller;
    const audioAt=input.audioAt||Date.now()-Math.round(input.length/8);
    let cueTimer,cuePromise;
    try {
      // Ringback/dial-tone cadence that slips past the per-frame tone check
      // can endpoint into a fake utterance of pure tone. If most of the
      // buffer is telephony tone, drop it silently instead of transcribing
      // noise into UNCLEAR turns or letting the model answer tones.
      let toneFrames=0,totalFrames=0;
      for(let off=0;off+160<=input.length;off+=160){totalFrames++;const frame=input.subarray(off,off+160);if(detectTelephonyTone(frame)||detectBeep(frame))toneFrames++;}
      if(totalFrames>=10&&toneFrames/totalFrames>0.6){if(this.voicemailCapture)this.emit('transcript',{role:'system',kind:'voicemail-system',text:'Voicemail tone heard.',durationMs:Math.round(input.length/8)});this.emit('status',{status:'Ignored telephony tones (no speech)'});return;}
      this.emit('status',{status:'Listening completed; recognizing speech'});
      this.transcribing=true;
      const text=await this.stt(input,{signal:controller.signal}),clean=String(text||'').replace(/[^a-z0-9]/gi,'').toLowerCase();
      if(/^(thankyouforwatching|thanksforwatching|pleasesubscribe|subtitlesby)/.test(clean)){
        this.emit('transcript',{role:'caller',kind:'unclear',text:'No clear words recognized. This may be noise or speech the configured recognizer could not transcribe.',durationMs:Math.round(input.length/8)});
        return;
      }
      const displayText=formatSpokenDigits(text);this.transcribing=false;
      if(this.epoch!==epoch)return;
      if(this.mode!=='ai'){
        // A greeting segment that finishes transcribing after the voicemail
        // flow already paused the session still belongs in the transcript:
        // post it as a voicemail row instead of dropping it (Andrew, Dec 8).
        const captureKind=this.conversed?'speech':isMailboxOptionsText(displayText)?'voicemail-options':isVoicemailRetryPrompt(displayText)?'voicemail-retry':'voicemail';
        if(text&&String(text).trim().length>=3&&(!this.conversed||this.finalFlush))this.emit('transcript',{role:'caller',text:displayText,kind:captureKind,durationMs:Math.round(input.length/8),audioAt});
        else if(this.voicemailCapture&&input.length/8>=800)this.emit('transcript',{role:'system',kind:'voicemail-system',text:'Voicemail prompt audio heard, but the words were not recognized.',durationMs:Math.round(input.length/8)});
        // Capture segments must still be judged (Andrew, Dec 12, 2026): the
        // first greeting fragment arms capture, then a later segment says
        // the mailbox is full. Posting that row without acting on it left
        // the repeat queue running against a full box. Judge the joined
        // capture text so a split announcement still counts.
        this.captureText=[this.captureText,displayText].filter(Boolean).join(' ');
        if(!this.conversed&&isFullMailboxText(this.captureText)&&!this.finalFlushSilent)void Promise.resolve().then(()=>this.onVoicemail(this.captureText,{requireBeep:true})).catch(this.onError);
        // Mailbox options mean recording has already stopped (Walter,
        // Dec 19, 2026): speaking now records nothing, and sitting
        // through the menu only wastes the line. Hang up; if a message
        // was left, hanging up is also what sends it.
        if(!this.conversed&&!this.finalFlush&&isMailboxOptionsText(displayText)){
          this.fireVoicemailHangup('Mailbox options heard; the recording window has passed, so hanging up instead of sitting in the menu.');
          return;
        }
        if(!this.conversed&&isVoicemailRetryPrompt(displayText))this.armPartialVoicemailHangup(true);
        return;
      }
      const durationMs=Math.round(input.length/8);
      if(!text||clean.length<3||(this.history.length===0&&['you','the','um','uh','a','to'].includes(clean))){
        this.emit('transcript',{role:'caller',kind:'unclear',text:'No clear words recognized. This may be noise or speech the configured recognizer could not transcribe.',durationMs});
        return;
      }
      // Phantom-turn guard: Whisper can invent a lone short word ("Bye.")
      // from a click or near-silence. A one-word stub on faint, brief audio
      // is not a person speaking; never let it steer or end the call.
      if(/^(bye|good ?bye|thank you|thanks|you|ok|okay|yes|hello|hi|hey)$/.test(clean)){
        const pcm=decodeMuLaw(input);let sumSq=0;for(const sample of pcm)sumSq+=sample*sample;
        const rms=Math.sqrt(sumSq/Math.max(1,pcm.length));
        if(durationMs<2000&&rms<1500){
          this.emit('transcript',{role:'caller',kind:'unclear',text:'No clear words recognized. This may be noise or speech the configured recognizer could not transcribe.',durationMs});
          return;
        }
      }
      // A truncated carrier announcement is the first half of a voicemail
      // greeting, not a person: hold the turn so the rest of the greeting
      // (and the beep) can take the voicemail path instead of being answered.
      // Classification is anchored on what is SAID, accumulated across the
      // whole opening: a greeting endpointed into fragments is judged on the
      // joined text, so a menu line or a tail fragment cannot be mistaken
      // for a live person one piece at a time.
      const opening=this.conversed?text:[this.openingText,text].filter(Boolean).join(' ');
      if(!this.conversed)this.openingText=opening;
      if(isCarrierFragment(text)&&!isVoicemailGreeting(opening)&&!isPersonalVoicemailGreeting(opening)){
        this.carrierSuspect=true;
        this.emit('transcript',{role:'caller',text:displayText,kind:'voicemail',durationMs});
        this.emit('status',{status:'Carrier announcement detected; listening for the greeting and beep'});
        return;
      }
      // Call screening (Google Voice) is not voicemail: state just a first
      // name and stay on the line so the callee can choose to connect.
      if(isCallScreeningPrompt(text)&&!this.screeningNamed){
        this.screeningNamed=true;
        this.emit('transcript',{role:'caller',text:displayText,kind:'screening',durationMs});
        this.emit('status',{status:'Call screening prompt; stating my name and waiting to be connected'});
        await this.speak(String(this.profile?.name||'Arthur').split(' ')[0],epoch,controller.signal,{remember:true});
        return;
      }
      // Voicemail and full-mailbox prompts must take precedence over menu digits.
      if(isVoicemailGreeting(text)||isPersonalVoicemailGreeting(text)||isVoicemailGreeting(opening)||isPersonalVoicemailGreeting(opening)){
        this.enterVoicemailCapture();this.emit('transcript',{role:'caller',text:displayText,kind:'voicemail',durationMs});
        void Promise.resolve().then(()=>this.onVoicemail(opening,{requireBeep:true})).catch(this.onError);return;
      }
      const userTurns=this.history.filter(m=>m.role==='user').length;
      // Strong recorded-prompt wording or a bare press fragment in the
      // opening phase is a recording menu, never conversation -- even if
      // an earlier greeting fragment was misread as a live turn and the
      // persona already spoke (Dec 22, 2026: "Press 5." after the office
      // greeting got a conversational answer because a user turn existed
      // and the bare fragment failed the IVR-menu test). Reclassify the
      // whole call: ignore the menu, wait for the beep, leave the message.
      if(!this.liveConfirmed&&userTurns<=1&&(isRecordedMenuPrompt(text)||isBarePressPrompt(text))){
        this.recordingSuspect=true;this.conversed=false;this.heldGreetingText='';this.cancelGreetingHold();
        this.enterVoicemailCapture();this.emit('transcript',{role:'caller',text:displayText,kind:'voicemail',durationMs});
        this.emit('status',{status:'Recording menu prompt detected; ignoring the menu and waiting for the beep instead of answering it'});
        void Promise.resolve().then(()=>this.onVoicemail(opening,{requireBeep:true})).catch(this.onError);return;
      }
      // Ambiguous office greeting: hold the reply and listen (see
      // isRecordedOfficeGreeting). A second office/prompt segment while
      // held confirms the recording; a conversational segment or quiet
      // releases the hold as a live answer.
      if(!this.liveConfirmed&&userTurns===0&&isRecordedOfficeGreeting(text)){
        if(this.heldGreetingText){
          this.recordingSuspect=true;this.heldGreetingText='';this.cancelGreetingHold();
          this.enterVoicemailCapture();this.emit('transcript',{role:'caller',text:displayText,kind:'voicemail',durationMs});
          this.emit('status',{status:'Office greeting continued; treating the far side as a recording and waiting for the beep'});
          void Promise.resolve().then(()=>this.onVoicemail(opening,{requireBeep:true})).catch(this.onError);return;
        }
        this.recordingSuspect=true;this.carrierSuspect=true;this.heldGreetingText=displayText;this.heldGreetingAt=Date.now();
        this.emit('transcript',{role:'caller',text:displayText,kind:'voicemail',durationMs});
        this.emit('status',{status:'Office greeting could be a recording; listening for a menu or beep instead of answering over it'});
        this.armGreetingHold();return;
      }
      // A "press N" menu in a call whose opening already smells like
      // voicemail (callback number, mailbox, leave-a-message) is a voicemail
      // menu: per Andrew's rule the menu is ignored and the message is left
      // after the beep - the digit is NOT pressed.
      if(!this.conversed&&detectIvrMenu(text)&&(this.carrierSuspect||this.recordingSuspect||/callback|leave a (?:message|callback)|mailbox|voice ?mail/i.test(opening))){
        this.enterVoicemailCapture();this.emit('transcript',{role:'caller',text:displayText,kind:'voicemail',durationMs});this.emit('status',{status:'Voicemail menu detected; ignoring the menu and waiting for the beep'});void Promise.resolve().then(()=>this.onVoicemail(opening,{requireBeep:true})).catch(this.onError);return;
      }
      const ivrDigit=detectIvrMenu(text);
      if(ivrDigit&&this.ivrPresses<6&&(!this.history.some(m=>m.role==='user')||isIvrMenuText(text))){
        this.ivrPresses++;
        this.emit('transcript',{role:'caller',text:displayText,kind:'speech',durationMs});this.emit('status',{status:`IVR menu detected; pressing ${ivrDigit}`});await this.sendDtmf(ivrDigit);return;
      }
      if(isHoldPrompt(text)){
        this.emit('transcript',{role:'caller',text:displayText,kind:'voicemail',durationMs});
        this.emit('status',{status:'Hold/transfer announcement detected; waiting for live representative'});
        return;
      }
      this.followups=0;this.resetCallerSilence();
      if(this.heldGreetingText){this.history.push({role:'user',content:this.heldGreetingText});this.heldGreetingText='';this.recordingSuspect=false;this.carrierSuspect=false;this.cancelGreetingHold();}
      if(this.history.some(m=>m.role==='assistant'))this.liveConfirmed=true;
      this.history.push({role:'user',content:displayText});this.emit('transcript',{role:'caller',text:displayText,kind:'speech',durationMs});this.emit('status',{status:'Thinking'});
      const thinkCadenceDelay = (this.thinkDelayMs && this.thinkDelayMs <= 50)
        ? this.thinkDelayMs
        : Math.round((this.thinkDelayMs || 400) + (Math.random() * 120 - 60));
      const cue=getRandomThinkingCue(this.lastThinkingCue);
      this.lastThinkingCue=cue.text;
      const cueRate=Math.round((this.profile?.rate||148)*(cue.rateScale||0.84));
      cueTimer=setTimeout(()=>{
        if(this.epoch===epoch&&!controller.signal.aborted&&this.mode==='ai')cuePromise=this.speak(cue.text,epoch,controller.signal,{remember:false,interim:true,ttsText:cue.speech,rate:cueRate}).catch(e=>{if(e.name!=='AbortError'&&!controller.signal.aborted)this.onError(e);});
      },thinkCadenceDelay);
      const answer=await this.llm(this.history,{signal:controller.signal,profile:this.profile,onFallback:e=>{this.emit('status',{status:'Using a scripted clarification; Apple could not answer this turn'});this.onError(e);}});
      clearTimeout(cueTimer);
      if(this.epoch!==epoch||this.mode!=='ai')return;
      // Synthesize the answer while any thinking cue is still playing, and keep
      // stalling with fresh cues if generation runs long: after a cue ends the
      // caller hears the answer (or another cue), never dead air.
      let answerAudio=null,answerErr=null,answerReady=false;
      const answerAudioPromise=Promise.resolve().then(()=>this.tts(answer,{signal:controller.signal,voice:this.profile?.voice,rate:this.profile?.rate||148})).then(a=>{answerAudio=a;answerReady=true;},e=>{answerErr=e;answerReady=true;});
      if(cuePromise){await cuePromise;await new Promise(r=>setTimeout(r,80));}
      let stallAt=Date.now()+1400;
      while(!answerReady){
        await Promise.race([answerAudioPromise,new Promise(r=>setTimeout(r,200))]);
        if(this.epoch!==epoch||this.mode!=='ai')return;
        if(Date.now()>=stallAt){
          const stallCue=getRandomThinkingCue(this.lastThinkingCue);this.lastThinkingCue=stallCue.text;
          const stallRate=Math.round((this.profile?.rate||148)*(stallCue.rateScale||0.84));
          await this.speak(stallCue.text,epoch,controller.signal,{remember:false,interim:true,ttsText:stallCue.speech,rate:stallRate}).catch(()=>{});
          if(this.epoch!==epoch||this.mode!=='ai')return;
          stallAt=Date.now()+2200;
        }
      }
      if(answerErr)throw answerErr;
      if(this.recordingSuspect&&!this.liveConfirmed){
        this.emit('status',{status:'Far side kept speaking through the opening; holding the reply and listening for a recording prompt'});
        return;
      }
      this.conversed=true;
      if(this.epoch!==epoch||this.mode!=='ai')return;
      await this.speak(answer,epoch,controller.signal,{final:isGoodbye(answer)&&callerEnded(text)&&!isIvrMenuText(text),preparedAudio:answerAudio});
    }catch(e){
      if(e.name!=='AbortError'&&!controller.signal.aborted){
        if(this.history.at(-1)?.role==='user')this.history.pop();
        this.emit('status',{status:'This turn failed; AI is listening for the next turn'});this.onError(e);
      }
    }finally{
      clearTimeout(cueTimer);this.firstTurnResolved=true;this.busy=false;this.transcribing=false;this.maybeFireBeepVoicemail();if(this.controller===controller)this.controller=null;
      if(this.pendingQueue.length||this.pending)void this.drain();else if(!this.playing)this.armIdle();
    }
  }
  async speak(text,epoch=this.epoch,signal,{remember=true,interim=false,final=false,allowPaused=false,preparedAudio,canPlay=()=>true,rate,ttsText,greeting=false,kind}={}) {
    if(final&&this.finalMessageStarted)return false; // one final message only: server gate and beep watchdog must not double-speak
    const rateToUse = rate || this.profile?.rate || 148;
    let audio=preparedAudio||await this.tts(ttsText||text,{signal,voice:this.profile?.voice,rate:rateToUse});
    if(this.closed||signal?.aborted||epoch!==this.epoch||(this.mode!=='ai'&&!(allowPaused&&this.mode==='paused'))||!canPlay())return false;
    if(final){if(this.finalMessageStarted)return false;this.finalMessageStarted=true;this.cancelVoicemailTimers();}
    this.cancelIdle();this.pauseCallerSilence();
    if(interim)audio=encodeMuLaw(decodeMuLaw(audio).map(v=>v*.6));
    if(remember)this.history.push({role:'assistant',content:text});this.history=this.history.slice(-12);
    const durationMs=Math.round(audio.length/8);
    this.emit('transcript',{role:'ai',text,interim,durationMs,audioAt:Date.now(),...(kind?{kind}:{})});
    this.emit('transcript_start',{role:'ai',text,interim,durationMs});
    this.playing=true;this.finishing=final;this.playFinal=final;this.playStartTime=Date.now();this.playBargeFrames=0;this.openingOverlapFrames=0;this.playOverlapNoted=false;this.playInterim=interim;this.playKind=greeting?'greeting':(interim?'cue':'answer');
    this.emit('status',{status:interim?'Thinking':'Speaking'});
    // A mark confirms carrier playback; it does not prove that a person heard it.
    this.mark=`speech-${epoch}-${++this.serial}`;
    for(let i=0;i<audio.length;i+=1600){
      if(epoch!==this.epoch||this.closed||signal?.aborted)return;
      const chunk=audio.subarray(i,i+1600),payload=chunk.toString('base64');
      this.send({event:'media',media:{payload}});this.emit('audio',{track:'ai',payload});
    }
    this.send({event:'mark',mark:{name:this.mark}});
    clearTimeout(this.playbackTimer);
    const mark=this.mark;
    this.playbackTimer=setTimeout(()=>{
      if(this.mark!==mark||this.closed)return;
      this.emit('status',{status:'Carrier playback acknowledgment missing'});
      this.onError(new Error('Carrier did not acknowledge speech playback'));
      if(final){this.mark=null;this.mode='paused';void Promise.resolve().then(()=>this.onGoodbye()).catch(this.onError);}
      else{this.interrupt();if(this.conversed)this.detector.reset();this.armIdle();}
    },Math.ceil(audio.length/8)+(final?5000:15000));
    this.playbackTimer.unref?.();
    return true;
  }
  markPlayed(name) {
    if(!this.mark||name!==this.mark||this.closed)return;
    this.mark=null;clearTimeout(this.playbackTimer);this.playing=false;this.playFinal=false;this.maybeFireBeepVoicemail();this.playStartTime=0;this.playBargeFrames=0;this.playOverlapNoted=false;
    // Clear echo residue, but never wipe an interjection buffered while the
    // persona was thinking: it endpoints next and is answered as a turn.
    if(this.conversed&&!this.detector.talking)this.detector.reset();
    this.emit('transcript_end',{role:'ai'});
    this.emit('playback',{status:'completed'});
    if(this.finishing){
      this.finishing=false; // options captions after the message must drain (Helen, Dec 19, 2026)
      this.cancelVoicemailTimers();
      this.mode='paused';this.pending=null;this.emit('status',{status:'Message finished; ending call'});
      void Promise.resolve().then(()=>this.onGoodbye()).catch(this.onError);
    }else{
      this.emit('status',{status:this.busy?'Thinking':'Listening'});
      if(this.pendingQueue.length||this.pending)void this.drain();else this.armIdle();
    }
  }
  operatorAudio(bytes) { if(this.mode==='human'&&!this.closed){this.send({event:'media',media:{payload:bytes.toString('base64')}});this.emit('audio',{track:'operator',payload:bytes.toString('base64')});} }
  // Final caption flush (Andrew, Dec 12, 2026): carrier hangup after a
  // mailbox-full announcement discarded the buffered greeting tail --
  // close() reset the detector and aborted recognition, so "mailbox is
  // full" never captioned and the case never purged. Before closing,
  // transcribe everything still buffered/queued/in flight, in order.
  // notifyVoicemail=false when the caller (endCall/status) will judge and
  // purge itself, avoiding re-entrant endCall deadlock.
  async finalizeTranscript({notifyVoicemail=true,timeoutMs=9000}={}){
    if(this.finalizePromise)return this.finalizePromise;
    this.finalizePromise=(async()=>{
      const deadline=Date.now()+timeoutMs;
      this.finalFlush=true;this.finalFlushSilent=!notifyVoicemail;
      clearTimeout(this.greetingTimer);this.cancelIdle();this.resetCallerSilence();
      if(this.mode==='ai'){this.mode='paused';this.voicemailCapture=true;this.detector.maxMs=4500;this.detector.silenceMs=500;}
      else if(this.voicemailCapture){/* keep capturing */}
      else {this.voicemailCapture=true;}
      const tail=this.detector.flush();if(tail)this.queueUtterance(tail);
      while(Date.now()<deadline){
        if(this.pending){this.pendingQueue.unshift(this.pending);this.pending=null;}
        if(this.pendingQueue.length&&!this.busy&&!this.playing)void this.drain();
        if(!this.busy&&!this.pendingQueue.length&&!this.pending){
          const late=this.detector.flush();if(late){this.queueUtterance(late);continue;}
          break;
        }
        await new Promise(r=>setTimeout(r,100));
      }
      this.finalFlush=false;this.finalFlushSilent=false;
    })();
    try{await this.finalizePromise;}finally{/* keep promise: idempotent */}
  }
  close() {
    if(this.closed)return;
    this.closed=true;clearTimeout(this.greetingTimer);this.cancelGreetingHold();clearTimeout(this.silenceFallbackTimer);this.cancelVoicemailTimers();this.cancelIdle();this.resetCallerSilence();clearTimeout(this.playbackTimer);
    // A finished utterance may still have a short browser playout tail. Only
    // cancel active speech/generation, and never clear twice on socket closure.
    if(this.playing||this.busy)this.interrupt();else{this.epoch++;this.controller?.abort();}
    this.pending=null;this.history=[];this.detector.reset();
  }
}
