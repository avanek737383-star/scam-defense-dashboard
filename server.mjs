import http from 'node:http';
import crypto from 'node:crypto';
import {readFile,writeFile,mkdir,rename,access,readdir,mkdtemp,rm} from 'node:fs/promises';
import {join,extname} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {WebSocketServer,WebSocket} from 'ws';
import {VoiceSession} from './voice-session.mjs';
import {applyCarrierStatus} from './call-state.mjs';
import {purgeCaseRecord,binCaseRecord,detectObservedPitch} from './case-notes.mjs';
import {availableVoiceProfiles,createCallProfile,contextError,getCallbackMessage} from './call-profile.mjs';
import {PacedMonitorAudio} from './monitor-audio.mjs';
import {transcribe,reply,synthesize,wav,decodeMuLaw,VoicemailGate,voicemailGateReady,GREETING,GREETINGS,getRandomGreeting,THINKING_CUE,THINKING_CUES,VOICEMAIL_MESSAGE,normalizePhoneNumber,isFullMailboxText,isDisconnectedNumberText,isVoicemailRetryPrompt,personaPrompt,WHISPER_MODEL_PATH,WHISPER_CLI_PATH,FFMPEG_PATH} from './audio.mjs';
import {modelHealth,modelLabel,warmModel,unloadModel} from './model.mjs';
import {FahGate} from './fah-gate.mjs';
import {runImageOcr,extractCaseFromOcr} from './case-ocr.mjs';
export {normalizePhoneNumber};
const root=fileURLToPath(new URL('.',import.meta.url)),dataDir=process.env.DATA_DIR||join(root,'data');
// Dan FAH yield gate (Dec 22 2026): pause folding for calls, unload the
// model + resume folding after 5 idle minutes. Disabled unless FAH_GATE=1
// (Mac rollback keeps folding untouched). State survives restarts so the
// fail-safe timer can resume folding even if this process dies.
const fahGate=new FahGate({stateFile:join(dataDir,'fah-gate-state.json'),onIdleUnload:()=>unloadModel()});
await mkdir(dataDir,{recursive:true,mode:0o700});
const store={cases:[],trash:[],events:[],stats:{totalCalls:0,totalDurationSeconds:0,totalVoicemails:0},stopped:false};let diskBaseline={cases:[],trash:[],events:[]};try{const rawState=await readFile(join(dataDir,'state.json'),'utf8');Object.assign(store,JSON.parse(rawState));diskBaseline=JSON.parse(rawState);}catch(e){if(e.code!=='ENOENT')throw new Error('Stored dashboard data is invalid; restore it before starting.');}if(!store.trash)store.trash=[];
let lastCall=null;
const lastCallByPhone={};
const phoneKey10=p=>String(p||'').replace(/[^0-9]/g,'').slice(-10);
try{
  const callsDir=join(dataDir,'calls'),files=await readdir(callsDir);
  let count=0,dur=0,vms=0;
  for(const f of files){
    if(!f.endsWith('.json'))continue;
    try{
      const d=JSON.parse(await readFile(join(callsDir,f),'utf8'));
      count++;
      if(d.startedAt&&Number.isFinite(Date.parse(d.startedAt))&&(!lastCall||Date.parse(d.startedAt)>Date.parse(lastCall.startedAt)))lastCall=d;
      const dk=phoneKey10(d.phone);if(dk&&d.startedAt&&Number.isFinite(Date.parse(d.startedAt))&&(!lastCallByPhone[dk]||Date.parse(d.startedAt)>Date.parse(lastCallByPhone[dk].startedAt)))lastCallByPhone[dk]=d;
      if(d.startedAt&&d.endedAt)dur+=Math.max(0,(new Date(d.endedAt)-new Date(d.startedAt))/1000);
      if(d.classification!=='silent-answer'&&(d.transcript?.some(t=>t.role==='ai'&&t.text&&(/calling back|call me back|313-555-0100/i.test(t.text)))||(d.reason&&/voicemail/i.test(d.reason))))vms++;
    }catch{}
  }
  store.stats={totalCalls:count,totalDurationSeconds:Math.round(dur),totalVoicemails:vms};
}catch{}
// State-save reconciliation (Dec 9, 2026): the server holds state in memory
// and rewrites state.json from that memory, so an edit made directly to the
// file while the server runs (a logging script appending an event, a note
// added file-side) used to be silently destroyed by the next save — that is
// how the Dec 8 Helen-reply log entry vanished. persist() now re-reads the
// file before writing and three-way merges it against diskBaseline, the
// content this server last loaded or wrote: records an outside editor ADDED
// survive, records the server itself deleted stay deleted, and fields the
// server changed win over the outside copy (notes and record arrays merge).
const stateFile=join(dataDir,'state.json');
const sameJson=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function unionArrayValues(mem,disk){const out=[...mem];for(const v of disk)if(!out.some(x=>sameJson(x,v)))out.push(v);return out;}
function keyedRecordUnion(mem,disk){const keyOf=o=>o&&typeof o==='object'?(o.id||o.callId||null):null;if(!mem.every(o=>keyOf(o))||!disk.every(o=>keyOf(o)))return null;const seen=new Set(mem.map(keyOf)),out=[...mem];for(const o of disk)if(!seen.has(keyOf(o))){out.push(o);seen.add(keyOf(o));}return out;}
function mergeNotesText(mem,disk){if(mem===disk)return mem;if(!mem)return disk;if(!disk)return mem;if(disk.includes(mem))return disk;if(mem.includes(disk))return mem;const lines=String(mem).split('\n'),seen=new Set(lines.map(l=>l.trim()));for(const l of String(disk).split('\n'))if(!seen.has(l.trim())){lines.push(l);seen.add(l.trim());}return lines.join('\n');}
function mergeRecordFields(mem,disk,base){const out={...mem};for(const k of Object.keys(disk)){if(!(k in mem)){out[k]=disk[k];continue;}const mv=mem[k],dv=disk[k],bv=base?base[k]:undefined;if(sameJson(mv,dv))continue;if(base&&sameJson(mv,bv)){out[k]=dv;continue;}if(base&&sameJson(dv,bv))continue;if(Array.isArray(mv)&&Array.isArray(dv)){out[k]=keyedRecordUnion(mv,dv)||unionArrayValues(mv,dv);continue;}if(k==='notes'&&typeof mv==='string'&&typeof dv==='string'){out[k]=mergeNotesText(mv,dv);continue;}}return out;}
function locateRecords(lists){const m=new Map();for(const name of['cases','trash'])for(const c of lists[name]||[])if(c&&c.id)m.set(c.id,{list:name,rec:c});return m;}
function reconcileCases(disk){const baseMap=locateRecords(diskBaseline),diskMap=locateRecords(disk),memMap=locateRecords(store),merged={cases:[],trash:[]};for(const[id,m]of memMap){const d=diskMap.get(id),b=baseMap.get(id);let rec=m.rec,list=m.list;if(d){rec=mergeRecordFields(m.rec,d.rec,b?b.rec:null);if(d.list!==m.list&&b&&d.list!==b.list&&m.list===b.list)list=d.list;}merged[list].push(rec);}for(const[id,d]of diskMap){if(memMap.has(id))continue;const b=baseMap.get(id);if(b&&sameJson(d.rec,b.rec))continue;merged[d.list].push(d.rec);}store.cases=merged.cases;store.trash=merged.trash;}
function reconcileEvents(disk){const baseById=new Map((diskBaseline.events||[]).filter(e=>e&&e.id).map(e=>[e.id,e])),byId=new Map();for(const e of store.events)if(e&&e.id)byId.set(e.id,e);for(const e of disk.events||[]){if(!e||!e.id||byId.has(e.id))continue;const b=baseById.get(e.id);if(b&&sameJson(e,b))continue;byId.set(e.id,e);}store.events=[...byId.values()].sort((a,b)=>String(b.at||'').localeCompare(String(a.at||'')));}
function reconcileWithDisk(disk){if(!disk||typeof disk!=='object')return;reconcileCases(disk);reconcileEvents(disk);}
let persistQueue=Promise.resolve(),persistScheduled=false;
function persist(){
  // Coalesce bursts (audit + empty-bin + call status): one queued write
  // snapshots the latest store when it runs, so redundant full-state
  // writes cannot pile up behind a live call (Andrew, Dec 14, 2026).
  if(persistScheduled)return persistQueue;
  persistScheduled=true;
  persistQueue=persistQueue.catch(()=>{}).then(async()=>{persistScheduled=false;try{const disk=JSON.parse(await readFile(stateFile,'utf8'));if(!sameJson(disk,diskBaseline))reconcileWithDisk(disk);}catch(e){if(e.code!=='ENOENT')console.error('State save: could not re-read state.json to reconcile outside edits:',e.message);}const snapshot=JSON.stringify(store,null,2);const tmp=join(dataDir,'state.json.tmp');await writeFile(tmp,snapshot,{mode:0o600});await rename(tmp,stateFile);diskBaseline=JSON.parse(snapshot);});
  return persistQueue;
}
// Migrate the former latched stop into the new hangup-only control.
if(store.stopped){store.stopped=false;await persist();}
function audit(action,detail='',extra=null){const event={id:crypto.randomUUID(),at:new Date().toISOString(),action,detail};if(extra)Object.assign(event,extra);store.events.unshift(event);store.events=store.events.slice(0,150);void persist().catch(()=>console.error('Could not save dashboard state'));}
// Deletion audit trail (Dec 9, 2026): a permanently destroyed case leaves no
// record of itself behind, and the events ring holds only the newest 150,
// so every destructive case-lifecycle event snapshots the case's identifying
// fields (id, phone, label, when it was trashed) into the event itself. The
// event stays self-sufficient after the case is gone: a future disappearance
// must explain itself.
const caseSnapshot=item=>({id:item.id,phone:item.phone,label:item.label,...(item.archivedAt?{trashedAt:item.archivedAt}:{})});
const sessions=new Map(),calls=new Map(),monitors=new Set();let modelLoaded=false,caffeinate=null,trialBusy=false,hangupInProgress=false;
const publicBase=()=>String(process.env.WEBHOOK_PUBLIC_BASE_URL||'').replace(/\/$/,'');
const json=(res,status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(data));};
const xml=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
function twiml(res,body){res.writeHead(200,{'content-type':'text/xml'});res.end('<?xml version="1.0" encoding="UTF-8"?><Response>'+body+'</Response>');}
async function body(req,max=2*1024*1024){let n=0,chunks=[];for await(const c of req){n+=c.length;if(n>max)throw Object.assign(new Error('Request too large'),{status:413});chunks.push(c);}return Buffer.concat(chunks);}
async function parse(req){const b=await body(req);return b.length?JSON.parse(b.toString()):{};}
function sid(req){return (req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('sid='))?.slice(4);}
function auth(req){const key=sid(req),s=sessions.get(key);if(!s)return false;s.last=Date.now();return true;}
function validOrigin(req){if(!req.headers.origin)return true;try{return new URL(req.headers.origin).host===req.headers.host;}catch{return false;}}
// Hub embed (Dec 18, 2026 WSOD): dashboard is framed by the Service Launcher
// hub on a different tailnet host, so the session cookie must be
// cross-site-capable there; localhost direct use keeps Lax.
function sessionCookie(req,key,httpOnly=false){const host=String(req.headers.host||"");const tailnet=host.includes(".ts.net")||String(req.headers["x-forwarded-proto"]||"")==="https";const base=`sid=${key}; Path=/; Max-Age=2592000`;const attrs=tailnet?"; SameSite=None; Secure; Partitioned":"; SameSite=Lax";return base+attrs+(httpOnly?"; HttpOnly":"");}
export function signature(req,params={},trailingSlash=false,websocket=false){const token=process.env.TWILIO_AUTH_TOKEN;if(!token||!publicBase())return false;const data=Object.keys(params).sort().reduce((s,k)=>s+k+params[k],(websocket?publicBase().replace(/^https:/,'wss:'):publicBase())+req.url+(trailingSlash&&!req.url.endsWith('/')?'/':''));const expected=crypto.createHmac('sha1',token).update(data).digest('base64'),got=req.headers['x-twilio-signature']||'';return Buffer.byteLength(got)===Buffer.byteLength(expected)&&crypto.timingSafeEqual(Buffer.from(got),Buffer.from(expected));}
function callSnapshot(c){return {id:c.id,caseId:c.caseId,phone:c.phone,label:c.label,status:c.status,mode:c.voice?.mode||(c.status==='in-progress'?'audio-connecting':'dialing'),activity:c.activity||'',revision:c.revision||0,ended:c.ended,reason:c.reason||'',duo:Boolean(c.isDuo||c.duoPartnerId),duoPartnerId:c.duoPartnerId||null,directVoicemail:Boolean(c.directVoicemail),profile:c.profile?{name:c.profile.name,voice:c.profile.voice,kind:c.profile.kind,greeting:c.profile.greeting}:null};}
function sendMonitors(callId,event){for(const m of monitors)if((!m.callId||m.callId===callId)&&sessions.has(m.sid)&&m.ws.readyState===WebSocket.OPEN)m.ws.send(JSON.stringify(event));}
function broadcastAll(event){for(const m of monitors)if(sessions.has(m.sid)&&m.ws.readyState===WebSocket.OPEN)m.ws.send(JSON.stringify(event));}
const serverQueue={active:false,caseId:null,total:1,remaining:0,directVoicemail:false,duo:false,timer:null};
function getQueueSnapshot(){return {active:serverQueue.active,caseId:serverQueue.caseId,total:serverQueue.total,remaining:serverQueue.remaining,directVoicemail:serverQueue.directVoicemail,duo:serverQueue.duo};}
function cancelServerQueue(reason='Queue cancelled'){if(serverQueue.timer){clearTimeout(serverQueue.timer);serverQueue.timer=null;}const had=serverQueue.remaining;serverQueue.active=false;serverQueue.remaining=0;serverQueue.caseId=null;broadcastAll({type:'queue',queue:getQueueSnapshot(),reason});if(had>0)audit('QUEUE_CANCELLED',`${had} remaining calls aborted: ${reason}`);}
function broadcast(callId,event){
 const c=calls.get(callId);
 if(c&&event.type==='audio'&&event.track==='ai'){
   c.monitorAudio??=new PacedMonitorAudio(e=>sendMonitors(callId,e));
   c.monitorAudio.push(event.payload);
   return;
 }
 if(c&&event.type==='clear'){
   c.monitorAudio?.clear();
 }
 if(c&&event.type!=='audio'){
   if(event.type==='transcript'){c.transcript??=[];const row={at:new Date().toISOString(),role:event.role,text:event.text,...(event.kind?{kind:event.kind}:{}),...(event.audioAt?{audioAt:event.audioAt}:{}),...(c.profile?.name?{persona:c.profile.name}:{})};
     // Late STT captions slot into audio order, not arrival order (Helen, Dec 19, 2026).
     const key=row.audioAt||Date.parse(row.at);let idx=c.transcript.length;
     while(idx>0){const prev=c.transcript[idx-1];const pk=prev.audioAt||Date.parse(prev.at);if(pk<=key)break;idx--;}
     c.transcript.splice(idx,0,row);
     // A full-mailbox segment can finish transcribing after the call (and
     // its queue-advance check) already ended. Cancel the remaining queue
     // the moment it lands instead of launching more calls at a full box
     // (Andrew, Dec 12, 2026).
     if(event.role==='caller'&&hasFullMailboxText(joinedTranscriptText(c))){cancelServerQueue('Remote mailbox is full');purgeFullMailboxCase(c.caseId,'Remote mailbox full');} // purge even for a single call, not only queued runs (Dec 12, 2026)
     // Disconnected announcement: auto-bin to Inactive numbers the moment
     // the segment lands, no manual binning (Andrew, Dec 14, 2026).
     if(event.role==='caller'&&hasDisconnectedText(joinedCallerText(c)))autoBinDisconnectedCase(c.caseId);
     // Prompt loop (Andrew, Dec 14, 2026): the mailbox repeated its
     // "couldn't hear you / leave a message" prompt because no beep was
     // confirmed. That repeat proves recording is waiting, so arm the
     // message for the quiet gap after the prompt.
     if(event.role==='caller'&&c.voicemailActive&&isVoicemailRetryPrompt(event.text)){
       c.voicemailPromptRepeats=(c.voicemailPromptRepeats||0)+1;
       c.voicemailRepeatReady=true;
       audit('VOICEMAIL_PROMPT_REPEAT',`repeat=${c.voicemailPromptRepeats}: ${event.text}`);
       c.voicemailListener?.();
       queueMicrotask(()=>{broadcast(c.id,{type:'transcript',role:'system',kind:'voicemail-system',text:'Voicemail prompt repeated — the mailbox is waiting, so the message will go in the quiet gap after the prompt.'});broadcast(c.id,{type:'status',status:'Voicemail prompt repeated; leaving the message in the quiet gap…'});});
     }
   }
   if(event.type==='status')c.activity=['queued','initiated','ringing','in-progress','completed','failed','busy','no-answer','canceled'].includes(event.status)?'':event.status;
   c.revision=(c.revision||0)+1;event={...callSnapshot(c),...event,callStatus:c.status,revision:c.revision};
   // Stamp transcript turns with the persona of the call that produced
   // them, so the client labels each turn with its own call's persona
   // instead of whichever persona the panel last displayed.
   if(event.type==='transcript'&&c.profile?.name)event.persona=c.profile.name;
 }
 sendMonitors(callId,event);
}
function classifySilentAnswer(c,dur=0){
  const stats=c.voice?.audioStats?.()||c.voiceStats;
  if(!stats?.silentAnswer||c.transcript?.some(t=>t.role==='caller')||!c.transcript?.some(t=>t.role==='ai'))return null;
  c.silentAnswer=true;c.classification='silent-answer';c.voiceStats=stats;
  const secs=dur||Math.round((stats.connectedMs||0)/1000);
  const reason=`Silent answer: no far-side audio${secs?` (${secs}s)`:''}; follow-up message ${c.silentFollowupSpoken?'spoken':'not reached before hangup'}, delivery unconfirmed`;
  if(!c.silentAnswerAudited){c.silentAnswerAudited=true;audit('SILENT_ANSWER',`${c.phone}: maxFarEnergy=${stats.maxFarEnergy} farVoicedMs=${stats.farVoicedMs} connectedMs=${stats.connectedMs}`);}
  return reason;
}
async function logCallSummary(c){if(c.logged)return;c.logged=true;if(c.caseId&&![...store.cases,...store.trash].some(item=>item.id===c.caseId))return;try{const callsDir=join(dataDir,'calls');await mkdir(callsDir,{recursive:true,mode:0o700});const ts=new Date().toISOString().replace(/[:.]/g,'-');const safeNum=(c.phone||'unknown').replace(/[^0-9]/g,'');const logPath=join(callsDir,`call_${ts}_${safeNum}.json`);const summary={id:c.id,caseId:c.caseId,sid:c.sid,phone:c.phone,label:c.label,startedAt:c.startedAt,endedAt:new Date().toISOString(),status:c.status,reason:c.reason||'',classification:c.classification||null,farAudio:c.voiceStats||c.voice?.audioStats?.()||null,profile:c.profile,transcript:c.transcript||[]};await writeFile(logPath,JSON.stringify(summary,null,2),{mode:0o600});if(c.caseId&&![...store.cases,...store.trash].some(item=>item.id===c.caseId)){await rm(logPath,{force:true});return;}lastCall=summary;const lk=phoneKey10(summary.phone);if(lk)lastCallByPhone[lk]=summary;audit('CALL_TRANSCRIPT_SAVED',`${c.phone}: ${summary.transcript.length} turns`);if(!store.stats)store.stats={totalCalls:0,totalDurationSeconds:0,totalVoicemails:0};store.stats.totalCalls=(store.stats.totalCalls||0)+1;const dur=c.startedAt&&c.endedAt?Math.max(0,Math.round((new Date(c.endedAt)-new Date(c.startedAt))/1000)):0;store.stats.totalDurationSeconds=(store.stats.totalDurationSeconds||0)+dur;if(c.classification!=='silent-answer'&&(summary.transcript.some(t=>t.role==='ai'&&t.text&&t.text.includes('calling back about'))||(c.reason&&c.reason.toLowerCase().includes('voicemail')))){store.stats.totalVoicemails=(store.stats.totalVoicemails||0)+1;}void persist().catch(()=>console.error('Could not save dashboard state'));postCallChain=postCallChain.then(()=>flagPitchIfObserved(summary)).catch(err=>{console.error('Post-call processing failed:',err);});}catch(err){console.error('Failed to log call summary:',err);}}
async function deleteCaseRecords(caseIds){
 const deleted=new Set(caseIds);
 if(lastCall&&deleted.has(lastCall.caseId))lastCall=null;for(const k of Object.keys(lastCallByPhone))if(lastCallByPhone[k]&&deleted.has(lastCallByPhone[k].caseId))delete lastCallByPhone[k];
 const dir=join(dataDir,'calls');
 let files;try{files=await readdir(dir);}catch(err){if(err.code==='ENOENT')return;throw err;}
 const jsonFiles=files.filter(f=>f.endsWith('.json'));
 // Parallel batches: emptying the bin used to read hundreds of call
 // records one at a time while a call was live (Andrew, Dec 14, 2026).
 for(let i=0;i<jsonFiles.length;i+=32){
   await Promise.all(jsonFiles.slice(i,i+32).map(async file=>{
     const path=join(dir,file);
     let record;try{record=JSON.parse(await readFile(path,'utf8'));}catch(err){if(err.code==='ENOENT'||err instanceof SyntaxError)return;throw err;}
     if(deleted.has(record.caseId))await rm(path,{force:true});
   }));
 }
}
async function flagPitchIfObserved(callSummary){
  if(!callSummary?.caseId)return;
  const item=[...store.cases,...store.trash].find(x=>x.id===callSummary.caseId);
  if(!item||item.pitchObserved)return;
  const result=detectObservedPitch(callSummary.transcript||[]);
  if(!result.pitched)return;
  item.pitchObserved=true;
  item.pitchObservedAt=callSummary.endedAt||new Date().toISOString();
  item.pitchCallId=callSummary.id;
  await persist();
  audit('PITCH_OBSERVED',item.label+' ('+result.markers.join(', ')+')');
  broadcastAll({type:'state_updated',message:'Pitch observed on '+item.label+' — flagged on the case.'});
}
let postCallChain=Promise.resolve();
async function loadModel(){await fahGate.activity();if(modelLoaded)return;await modelHealth();modelLoaded=true;}
async function release(){if([...calls.values()].some(c=>!c.ended)||trialBusy)return;if(caffeinate){caffeinate.kill();caffeinate=null;}modelLoaded=false;fahGate.release();}
// Auto-reset after call (Andrew, Dec 22 2026): no start/stop controls and no
// launcher restart between calls. When the last call ends the dashboard
// resets itself ready for the next one: per-call voice/monitor state is
// dropped, the model flag clears (next dial re-warms), hangup state clears,
// and the FAH idle countdown starts (model unload + folding resume at 5m).
function resetAfterCall(){if([...calls.values()].some(c=>!c.ended))return;for(const c of calls.values()){c.voice=null;c.ws=null;c.monitorAudio=null;c.cancelVoicemail=null;c.voicemailListener=null;}hangupInProgress=false;modelLoaded=false;fahGate.release();broadcastAll({type:'reset',queue:getQueueSnapshot()});}
function awake(){if(process.platform!=='darwin')return;if(!caffeinate){caffeinate=spawn('/usr/bin/caffeinate',['-dimsu'],{stdio:'ignore'});caffeinate.on('error',()=>{caffeinate=null;});}}
async function twilio(path,params){let r;try{r=await fetch(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/${path}.json`,{method:'POST',headers:{authorization:'Basic '+Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64'),'content-type':'application/x-www-form-urlencoded'},body:params,signal:AbortSignal.timeout(15000)});}catch(e){throw new Error(`Failed to connect to Twilio: ${e.message}`);}const d=await r.json();if(!r.ok)throw new Error(d.message||'Twilio request failed');return d;}
function getOutboundNumbers(){const raw=process.env.TWILIO_PHONE_NUMBERS||process.env.TWILIO_PHONE_NUMBER||'';return raw.split(/[\s,]+/).map(s=>s.trim()).filter(Boolean);}
let lastOutboundNumber=null;
export function normalizeCaseSettings({repeatCount,directVoicemail},fallback={}){
 const vm=directVoicemail!==undefined?Boolean(directVoicemail):Boolean(fallback.directVoicemail);
 const min=vm?2:1;
 const raw=repeatCount!==undefined?Number(repeatCount):Number(fallback.repeatCount);
 let val=Number.isFinite(raw)?Math.round(raw):min;
 val=Math.min(40,Math.max(min,val));
 if(vm&&val%2!==0)val=val<40?val+1:40;
 return {repeatCount:val,directVoicemail:vm};
}
export function pickOutboundNumber(){const list=getOutboundNumbers();if(!list.length)return process.env.TWILIO_PHONE_NUMBER;if(list.length===1)return list[0];const candidates=list.filter(n=>n!==lastOutboundNumber),pool=candidates.length?candidates:list;const chosen=pool[Math.floor(Math.random()*pool.length)];lastOutboundNumber=chosen;return chosen;}
function configured(){return !!(process.env.TWILIO_ACCOUNT_SID&&process.env.TWILIO_AUTH_TOKEN&&getOutboundNumbers().length&&publicBase());}
async function readiness(){const files=[WHISPER_MODEL_PATH(),WHISPER_CLI_PATH(),FFMPEG_PATH()];const a=await Promise.all(files.map(p=>access(p).then(()=>true,()=>false)));return a.every(Boolean);}
async function startCallFlow(item,{directVoicemail=false,fromNumber=null}={}){
  const profile=createCallProfile(item,{voices:await availableVoiceProfiles(),previous:lastProfiles.get(item.phone)});
  const speechOptions={voice:profile.voice,rate:profile.rate};
  await Promise.all([
    warmModel(personaPrompt(profile)),
    synthesize(profile.greeting,speechOptions),
    ...THINKING_CUES.map(cue=>synthesize(cue.speech,{voice:profile.voice,rate:Math.round((profile.rate||148)*(cue.rateScale||0.84))})),
    synthesize(profile.voicemailMessage,speechOptions),
    synthesize(getCallbackMessage(profile),speechOptions)
  ]);
  const c={id:crypto.randomUUID(),caseId:item.id,phone:item.phone,label:item.label,profile,revision:0,startedAt:new Date().toISOString(),nonce:crypto.randomBytes(32).toString('hex'),status:'requesting',ended:false,transcript:[],directVoicemail:Boolean(directVoicemail)};
  calls.set(c.id,c);
  const callerId=fromNumber||pickOutboundNumber();
  const params=new URLSearchParams({To:item.phone,From:callerId,Url:publicBase()+'/twilio/voice/outbound?id='+c.id,StatusCallback:publicBase()+'/twilio/voice/status?id='+c.id});
  if(['true','1'].includes(process.env.ENABLE_RECORDING)){params.append('Record','true');params.append('RecordingChannels','dual');}
  for(const event of ['initiated','ringing','answered','completed'])params.append('StatusCallbackEvent',event);
  c.requestPromise=twilio('Calls',params);
  const result=await c.requestPromise;
  c.sid=result.sid;
  c.callerId=callerId;
  applyCarrierStatus(c,result.status||'queued');
  lastProfiles.set(item.phone,profile);
  audit('OUTBOUND_CALL_APPROVED',`${item.label} (via ${callerId})`);
  return c;
}

const joinedTranscriptText=c=>(c?.transcript||[]).map(t=>t.text||'').join(' ');
function hasFullMailboxText(value){return isFullMailboxText(value);}
function purgeFullMailboxCase(caseId, reason='Remote mailbox is full') {
  if(!caseId) return;
  if(serverQueue.caseId===caseId)cancelServerQueue('Remote mailbox is full');
  const removed = purgeCaseRecord(store, caseId);
  if(removed){
    void persist();
    void deleteCaseRecords([caseId]).catch(err=>console.error('Could not delete case records:',err));
    audit('CASE_AUTO_PURGED', `${removed.label} (${reason} — permanently deleted)`,{case:caseSnapshot(removed)});
    broadcastAll({type:'state_updated', message:`${removed.label} mailbox is full — case permanently deleted.`});
  }
}

const joinedCallerText=c=>(c?.transcript||[]).filter(t=>t.role==='caller').map(t=>t.text||'').join(' ');
function hasDisconnectedText(value){return isDisconnectedNumberText(value);}
// Auto-bin (Andrew, Dec 14, 2026): a disconnected / no-longer-in-service
// announcement moves the case to Inactive numbers permanently -- it stays
// in the recycle bin with its records until Andrew restores or empties
// it -- and cancels any repeat queue so we stop dialing a dead number.
function autoBinDisconnectedCase(caseId,reason='Number disconnected / no longer in service'){
  if(!caseId)return false;
  if(serverQueue.caseId===caseId)cancelServerQueue(reason);
  const moved=binCaseRecord(store,caseId,reason);
  if(!moved)return false;
  void persist();
  audit('CASE_AUTO_BINNED',`${moved.label} (${reason} — moved to Inactive numbers)`,{case:caseSnapshot(moved)});
  broadcastAll({type:'state_updated',message:`${moved.label} number disconnected / no longer in service — auto-binned to Inactive numbers.`});
  return true;
}

function checkQueueAdvance(endedCall){
  if(hasDisconnectedText(joinedCallerText(endedCall))){
    cancelServerQueue('Number disconnected / no longer in service');
    autoBinDisconnectedCase(endedCall?.caseId);
    return;
  }
  const hasFullMailbox=hasFullMailboxText((endedCall?.reason||'')+' '+joinedTranscriptText(endedCall));
  if(hasFullMailbox){
    cancelServerQueue('Remote mailbox is full');
    purgeFullMailboxCase(endedCall?.caseId, 'Remote mailbox full');
    return;
  }
  if(!serverQueue.active||serverQueue.remaining<=0)return;
  const activeCalls=[...calls.values()].filter(c=>!c.ended);
  if(activeCalls.length>0)return;
  if(serverQueue.timer)return;
  const nextBatch=(serverQueue.duo&&getOutboundNumbers().length>=2)?2:1;
  broadcastAll({type:'queue',queue:getQueueSnapshot(),message:`Call batch ended. Queuing next ${nextBatch} call(s) in 2.5s (${serverQueue.remaining} remaining)…`});
  serverQueue.timer=setTimeout(async()=>{
    serverQueue.timer=null;
    if(!serverQueue.active||serverQueue.remaining<=0)return;
    // Recheck at launch time: a full-mailbox segment may have landed during
    // the 2.5s wait, after the ended-call check already passed.
    if([...calls.values()].some(c=>c.caseId===serverQueue.caseId&&hasDisconnectedText(joinedCallerText(c)))){cancelServerQueue('Number disconnected / no longer in service');autoBinDisconnectedCase(serverQueue.caseId);return;}
    if([...calls.values()].some(c=>c.caseId===serverQueue.caseId&&hasFullMailboxText(joinedTranscriptText(c)))){cancelServerQueue('Remote mailbox is full');purgeFullMailboxCase(serverQueue.caseId,'Remote mailbox full');return;}
    const targetCase=store.cases.find(x=>x.id===serverQueue.caseId);
    if(!targetCase){cancelServerQueue('Target case not found');return;}
    try{
      if(serverQueue.duo&&getOutboundNumbers().length>=2){
        serverQueue.remaining=Math.max(0,serverQueue.remaining-2);
        if(serverQueue.remaining<=0)serverQueue.active=false;
        const [next1,next2]=await Promise.all([
          startCallFlow(targetCase,{directVoicemail:serverQueue.directVoicemail,fromNumber:getOutboundNumbers()[0]}),
          startCallFlow(targetCase,{directVoicemail:serverQueue.directVoicemail,fromNumber:getOutboundNumbers()[1]})
        ]);
        next1.duoPartnerId=next2.id;
        next2.duoPartnerId=next1.id;
        next1.isDuo=true;
        next2.isDuo=true;
      }else{
        serverQueue.remaining=Math.max(0,serverQueue.remaining-1);
        if(serverQueue.remaining<=0)serverQueue.active=false;
        await startCallFlow(targetCase,{directVoicemail:serverQueue.directVoicemail});
      }
      broadcastAll({type:'queue',queue:getQueueSnapshot()});
    }catch(err){
      console.error('Failed to launch queued call:',err);
      cancelServerQueue('Queue error: '+err.message);
    }
  },2500);
}

async function endCall(c,reason='Call ended by operator') {
 if(c.ended)return;
 if(c.ending)return c.ending;
 c.ending=(async()=>{
   clearTimeout(c.greetingTimer);c.cancelVoicemail?.();
   if(!c.sid&&c.requestPromise){try{const created=await c.requestPromise;c.sid=created?.sid;}catch{}}
   if(c.sid){
     try{
       const result=await twilio('Calls/'+c.sid,new URLSearchParams({Status:'completed'}));
       c.status=result.status||'completed';
     }catch(e){
       if(/not in-progress|already completed|not found/i.test(e.message)){
         c.status='completed';
       }else{
         throw e;
       }
     }
   }
   c.ended=true;if(!c.status||c.status==='requesting')c.status='completed';c.reason=reason;
   await c.voice?.finalizeTranscript?.({notifyVoicemail:false}).catch(()=>{});
   const silentReason=classifySilentAnswer(c);if(silentReason&&!/operator|dashboard shut down/i.test(c.reason))c.reason=silentReason;
   if(hasDisconnectedText(joinedCallerText(c)))c.reason='Number disconnected / no longer in service — auto-binned to Inactive numbers';
   else if(hasFullMailboxText(joinedTranscriptText(c))&&!/mailbox is full/i.test(c.reason))c.reason='Remote mailbox is full; no message left';
   c.voice?.close();c.ws?.close();
   broadcast(c.id,{type:'ended',status:c.status,reason:c.reason});
   await logCallSummary(c);audit('CALL_ENDED',c.reason);resetAfterCall();
   if(hasDisconnectedText(joinedCallerText(c)))autoBinDisconnectedCase(c.caseId);
   else if(hasFullMailboxText(joinedTranscriptText(c)))purgeFullMailboxCase(c.caseId,'Remote mailbox full');
   checkQueueAdvance(c);
 })();
 try{return await c.ending;}finally{c.ending=null;}
}
async function handleVoicemail(c,ws,text,{requireBeep=false,viaSilenceFallback=false}={}) {
 const finish=reason=>endCall(c,reason);
 if(hasDisconnectedText(text)||hasDisconnectedText(joinedCallerText(c))){
   audit('DISCONNECTED_NUMBER','Announcement heard; no message attempted, case auto-binned');
   autoBinDisconnectedCase(c.caseId);
   await finish('Number disconnected / no longer in service — auto-binned to Inactive numbers; no message left');
   return;
 }
 if(hasFullMailboxText(text)){
   audit('VOICEMAIL_FULL','No message attempted');
   purgeFullMailboxCase(c.caseId, 'Remote mailbox full');
   await finish('Remote mailbox is full; no message left');
   return;
 }
 if(c.voicemailActive||c.voicemailCompleted)return;
 c.voicemailActive=true;c.voicemailPromptRepeats=0;c.voicemailRepeatReady=false;
 c.voice?.enterVoicemailCapture?.();
 audit(viaSilenceFallback?'VOICEMAIL_SILENCE_FALLBACK':'VOICEMAIL_DETECTED',viaSilenceFallback?'No far-side speech was transcribed after the answer; leaving the message as a suspected mailbox':'Waiting for a sustained beep or prompt silence');
 broadcast(c.id,{type:'status',status:viaSilenceFallback?'No greeting heard; leaving a voicemail message…':'Voicemail detected; waiting for prompt to finish…'});
 c.voicemailGate.resetQuiet();
 const message=c.profile?.voicemailMessage||VOICEMAIL_MESSAGE;
 const promptReady=()=>voicemailGateReady(c.voicemailGate,{requireBeep})||(c.voicemailRepeatReady&&c.voicemailGate.quietMs>=900);
 // Prepare the whole message first. The prompt may resume during slow synthesis.
 let audio;
 try{audio=await synthesize(message,{voice:c.profile?.voice,rate:c.profile?.rate});}catch{c.voicemailActive=false;await finish('Could not prepare voicemail message');return;}
 const waitStarted=Date.now();let deadline=waitStarted+35000;
 while(!c.ended&&!c.ending&&ws.readyState===WebSocket.OPEN&&c.voice&&!c.voice.closed&&c.voicemailActive){
   const ready=await new Promise(resolve=>{
     let done=false;
     const cleanup=result=>{if(done)return;done=true;clearTimeout(timer);clearInterval(repeatTimer);c.voicemailListener=null;c.cancelVoicemail=null;resolve(result);};
     const timer=setTimeout(()=>cleanup(false),Math.max(0,deadline-Date.now()));
     const repeatTimer=setInterval(()=>{if(c.voicemailRepeatReady)deadline=Math.min(waitStarted+60000,Math.max(deadline,Date.now()+15000));if(promptReady())cleanup(true);},250);repeatTimer.unref?.();
     c.cancelVoicemail=()=>cleanup(false);
     c.voicemailListener=()=>{if(promptReady())cleanup(true);};
     c.voicemailListener();
   });
   if(c.ended||c.ending||ws.readyState!==WebSocket.OPEN||!c.voice||c.voice.closed||!c.voicemailActive)return;
   if(!ready){
     c.voicemailActive=false;
     if(c.operatorTakeover){c.operatorTakeover=false;broadcast(c.id,{type:'status',status:'Operator took control during voicemail'});return;}
     // No genuine beep was confirmed before the deadline. Never speak on a
     // latched or partial tone (that is how a message gets talked over a
     // repeating prompt with no recording running): hand the line back to
     // listening so the prompt can be classified again, or the carrier can
     // end the call.
     if(requireBeep){audit('VOICEMAIL_NO_BEEP',`sawBeep=${c.voicemailGate?.sawBeep} toneMs=${c.voicemailGate?.toneMs} quietMs=${c.voicemailGate?.quietMs} speechMs=${c.voicemailGate?.speechMs} beepDone=${c.voicemailGate?.beepDone}`);c.voice.setMode('ai');broadcast(c.id,{type:'status',status:'No voicemail beep confirmed; listening again'});}
     else await finish('Voicemail greeting did not finish; no message left');
     return;
   }
   // Settle after the beep (Andrew, Dec 11, 2026): the message started
   // 1-2s early -- the gate opened 250ms after the beep ended, before the
   // mailbox was really recording. Wait a full 1.5s of quiet first; if
   // the prompt resumes talking during the settle, go back to waiting
   // instead of talking over it. Greeting capture keeps transcribing
   // throughout.
   c.voicemailGate.resetSpeech();
   const readyByRepeat=Boolean(c.voicemailRepeatReady&&!voicemailGateReady(c.voicemailGate,{requireBeep}));
   const settleUntil=Date.now()+(readyByRepeat?700:1500);
   while(Date.now()<settleUntil&&c.voicemailActive&&!c.ended&&!c.ending&&ws.readyState===WebSocket.OPEN)await new Promise(r=>setTimeout(r,100));
   if(c.ended||c.ending||ws.readyState!==WebSocket.OPEN||!c.voice||c.voice.closed||!c.voicemailActive)return;
   if(c.voicemailGate.speechMs>=600){/* Prompt genuinely resumed (600ms+, not carrier hiss: Helen, Dec 19, 2026, where 200ms of hiss invalidated the first beep and the mailbox looped to "nothing has been recorded"). Invalidate beep and wait for a genuine one; never talk over it (Dec 13, 2026). A repeat-armed mailbox stays armed and keeps its beep for the next quiet gap. */ if(!c.voicemailRepeatReady){c.voicemailGate.sawBeep=false;c.voicemailGate.beepEnded=false;c.voicemailGate.beepDone=false;}c.voicemailGate.resetQuiet();continue;}
   if(hasDisconnectedText(joinedCallerText(c))){
     c.voicemailActive=false;
     autoBinDisconnectedCase(c.caseId);
     await finish('Number disconnected / no longer in service — auto-binned to Inactive numbers; no message left');
     return;
   }
   try{
     c.voice.stopVoicemailCapture?.();
     c.voicemailCompleted=true;
     c.voicemailActive=false;
     c.voicemailGate.resetSpeech();
     const sent=await c.voice.speak(message,c.voice.epoch,undefined,{allowPaused:true,final:true,preparedAudio:audio,kind:'voicemail-message'});
     if(sent){audit('VOICEMAIL_LEAVING_MESSAGE',readyByRepeat?'Voicemail message sent after repeated prompt (no beep confirmed)':'Voicemail message sent');return;}
   }catch{await finish('Could not play voicemail message');return;}
 }
}

const attempts=new Map(),lastProfiles=new Map();let pendingDial=null,dialEpoch=0;
// Bulk-imported (Reddit) case text must not carry quote marks: quotes are the
// dashboard's exact-error-relay syntax, and imported quotes are not errors.
const stripImportQuotes=s=>String(s??'').replace(/[\u201c\u201d"]/g,'').replace(/\s+/g,' ');
const server=http.createServer(async(req,res)=>{try{const url=new URL(req.url,'http://localhost');if(!validOrigin(req))return json(res,403,{error:'Cross-origin request rejected'});
 if(req.method==='POST'&&url.pathname==='/api/login'){const now=Date.now(),key=req.socket.remoteAddress||'local';const attempt=attempts.get(key);if(attempt&&now-attempt.at<60000&&attempt.count>=10)return json(res,429,{error:'Try again in one minute'});const b=await parse(req);if(b.username!==(process.env.DASHBOARD_USER||'operator')||b.password!==process.env.DASHBOARD_PASSWORD){attempts.set(key,{at:attempt?.at&&now-attempt.at<60000?attempt.at:now,count:attempt&&now-attempt.at<60000?attempt.count+1:1});return json(res,401,{error:'Invalid credentials'});}attempts.delete(key);const key2=crypto.randomBytes(24).toString('hex');sessions.set(key2,{last:now});awake();void loadModel().catch(()=>audit('MODEL_UNAVAILABLE','Check the local persona model service'));res.setHeader('set-cookie',sessionCookie(req,key2,true));return json(res,200,{ok:true});}
 if(url.pathname.startsWith('/api/')&&!auth(req))return json(res,401,{error:'Unauthorized'});
 if(req.method==='POST'&&url.pathname==='/api/logout'){const key=sid(req);sessions.delete(key);for(const m of monitors)if(m.sid===key)m.ws.close();await release();return json(res,200,{ok:true});}
 if(req.method==='POST'&&url.pathname==='/api/heartbeat')return json(res,200,{ok:true});
 if(req.method==='GET'&&url.pathname==='/api/state')return json(res,200,{...store,cases:store.cases||[],trash:store.trash||[],stats:store.stats||{totalCalls:0,totalDurationSeconds:0,totalVoicemails:0},calls:[...calls.values()].map(callSnapshot),lastCall,lastCallByPhone,queue:getQueueSnapshot(),ai:{...modelLabel(),loaded:modelLoaded,loading:false},fah:fahGate.status(),twilioConfigured:configured(),speechReady:await readiness(),webhook:publicBase()+'/twilio/voice/incoming'});
 if(req.method==='POST'&&url.pathname==='/api/queue/cancel'){cancelServerQueue('Operator canceled queue');return json(res,200,{ok:true});}
 if(req.method==='POST'&&url.pathname==='/api/ai/load'){await loadModel();return json(res,200,{ok:true});}
 if(req.method==='POST'&&url.pathname==='/api/setup'){const b=await parse(req),phone=normalizePhoneNumber(b.phone);if(!/^AC[a-f\d]{32}$/i.test(b.accountSid||'')||!/^[a-f\d]{32}$/i.test(b.authToken||'')||!phone)return json(res,400,{error:'Check the Account SID, auth token, and valid Twilio number.'});const values={TWILIO_ACCOUNT_SID:b.accountSid,TWILIO_AUTH_TOKEN:b.authToken,TWILIO_PHONE_NUMBER:phone};let env=await readFile(join(root,'.env'),'utf8');for(const[k,v]of Object.entries(values)){const line=k+'='+v;env=env.match(new RegExp('^'+k+'=.*$','m'))?env.replace(new RegExp('^'+k+'=.*$','m'),line):env+'\n'+line;process.env[k]=v;}await writeFile(join(root,'.env'),env,{mode:0o600});audit('TWILIO_CONFIGURED','Credentials saved locally');return json(res,200,{ok:true});}
 if(req.method==='POST'&&url.pathname==='/api/cases/ocr'){
   const raw=await body(req,20*1024*1024);
   const ct=String(req.headers['content-type']||'').toLowerCase();
   let imgBuf=null,ext='.png';
   if(ct.includes('application/json')){
     const b=raw.length?JSON.parse(raw.toString('utf8')):{};
     const src=String(b.image||'');
     const m=src.match(/^data:image\/([a-z0-9+.-]+);base64,(.+)$/i);
     if(m){
       const sub=m[1].toLowerCase();
       ext=sub==='jpeg'?'.jpg':sub==='heic'||sub==='heif'?'.heic':'.'+sub.replace(/[^a-z0-9]/g,'');
       imgBuf=Buffer.from(m[2],'base64');
     }else if(src){
       imgBuf=Buffer.from(src,'base64');
       if(b.ext)ext=String(b.ext).startsWith('.')?String(b.ext):'.'+String(b.ext);
     }
     if(b.filename&&extname(String(b.filename)))ext=extname(String(b.filename)).toLowerCase();
   }else if(ct.startsWith('image/')){
     imgBuf=raw;
     const sub=ct.split('/')[1]?.split(';')[0]?.trim();
     if(sub)ext=sub==='jpeg'?'.jpg':'.'+sub.replace(/[^a-z0-9]/g,'');
   }
   if(!imgBuf||!imgBuf.length)return json(res,400,{error:'Please select a valid image file.'});
   const dir=await mkdtemp(join(tmpdir(),'scam-ocr-'));
   try{
     const imgPath=join(dir,'upload'+ext.replace(/[^a-z0-9.]/gi,''));
     await writeFile(imgPath,imgBuf,{mode:0o600});
     const ocrResult=await runImageOcr(imgPath);
     const extracted=await extractCaseFromOcr(ocrResult);
     return json(res,200,extracted);
   }finally{await rm(dir,{recursive:true,force:true});}
 }
 if(req.method==='POST'&&url.pathname==='/api/cases'){const b=await parse(req);const phone=normalizePhoneNumber(b.phone),label=String(b.label??'').trim();if(!phone)return json(res,400,{error:'Please enter a valid phone number (e.g. (555) 555-0115 or +15555550115).'});if(!label)return json(res,400,{error:'Please enter a case label.'});if(b.confirmed!==true)return json(res,400,{error:'Please confirm that this is a verified case or permitted test.'});const error=contextError(b.reason);if(error)return json(res,422,{error});const isReddit=Boolean(b.fromReddit||b.source==='reddit');const settings=normalizeCaseSettings(b);const c={id:crypto.randomUUID(),phone,label:(isReddit?stripImportQuotes(label):label).slice(0,100),reason:(isReddit?stripImportQuotes(b.reason):String(b.reason||'')).slice(0,500),notes:String(b.notes||'').trim().slice(0,2000),confirmedAt:new Date().toISOString(),...settings,...(isReddit?{source:'reddit',fromReddit:true}:{})};store.cases.unshift(c);audit('CASE_CONFIRMED',c.label);return json(res,201,c);}
 if(req.method==='PATCH'&&url.pathname.startsWith('/api/cases/')&&url.pathname.endsWith('/settings')){
   const caseId=url.pathname.slice('/api/cases/'.length,-'/settings'.length);
   const c=store.cases.find(x=>x.id===caseId);if(!c)return json(res,404,{error:'Case not found'});
   const b=await parse(req);
   Object.assign(c,normalizeCaseSettings(b,c));
   await persist();
   broadcastAll({type:'state_updated'});
   return json(res,200,c);
 }
 if(req.method==='PATCH'&&url.pathname.startsWith('/api/cases/')){
   const c=store.cases.find(c=>c.id===url.pathname.slice('/api/cases/'.length));if(!c)return json(res,404,{error:'Case not found'});
   const b=await parse(req),error=contextError(b.reason);if(error)return json(res,422,{error});
   const phone=normalizePhoneNumber(b.phone||c.phone);if(!phone)return json(res,400,{error:'Enter a valid phone number.'});
   const label=b.label===undefined?c.label:String(b.label).trim();if(!label)return json(res,400,{error:'Please enter a case label.'});
   const patchReddit=b.fromReddit!==undefined||b.source!==undefined?Boolean(b.fromReddit||b.source==='reddit'):Boolean(c.fromReddit||c.source==='reddit');
   Object.assign(c,{phone,label:(patchReddit?stripImportQuotes(label):label).slice(0,100),reason:(patchReddit?stripImportQuotes(String(b.reason).trim()):String(b.reason).trim()).slice(0,500)});
   if(b.notes!==undefined)c.notes=String(b.notes).trim().slice(0,2000);
   if(b.fromReddit!==undefined||b.source!==undefined){
     if(patchReddit){c.source='reddit';c.fromReddit=true;}
     else{delete c.source;delete c.fromReddit;}
   }
   await persist();audit('CASE_UPDATED',c.label);return json(res,200,c);
 }
 if(req.method==='DELETE'&&url.pathname.startsWith('/api/cases/')){const caseId=url.pathname.slice('/api/cases/'.length);const item=store.cases.find(c=>c.id===caseId);if(!item)return json(res,404,{error:'Case not found'});store.cases=store.cases.filter(c=>c.id!==caseId);item.archivedAt=new Date().toISOString();if(!store.trash)store.trash=[];store.trash.unshift(item);await persist();audit('CASE_TRASHED',item.label,{case:caseSnapshot(item)});return json(res,200,{ok:true,archived:true});}
 if(req.method==='POST'&&url.pathname.startsWith('/api/cases/')&&url.pathname.endsWith('/restore')){const caseId=url.pathname.slice('/api/cases/'.length, -'/restore'.length);if(!store.trash)store.trash=[];const item=store.trash.find(c=>c.id===caseId);if(!item)return json(res,404,{error:'Case not found in recycle bin'});store.trash=store.trash.filter(c=>c.id!==caseId);const snapshot=caseSnapshot(item);delete item.archivedAt;delete item.autoBinnedReason;store.cases.unshift(item);await persist();audit('CASE_RESTORED',item.label,{case:snapshot});return json(res,200,{ok:true,restored:true});}
 if(req.method==='DELETE'&&url.pathname.startsWith('/api/trash/')){const caseId=url.pathname.slice('/api/trash/'.length);if(!store.trash)store.trash=[];const item=store.trash.find(c=>c.id===caseId);if(!item)return json(res,404,{error:'Item not found'});store.trash=store.trash.filter(c=>c.id!==caseId);await persist();await deleteCaseRecords([caseId]);audit('CASE_DELETED',item.label,{case:caseSnapshot(item)});return json(res,200,{ok:true});}
 if(req.method==='DELETE'&&url.pathname==='/api/trash'){const destroyed=store.trash.map(caseSnapshot);const deleted=destroyed.map(item=>item.id);store.trash=[];await persist();await deleteCaseRecords(deleted);audit('TRASH_EMPTIED',destroyed.length?destroyed.length+' case'+(destroyed.length===1?'':'s')+' permanently deleted: '+destroyed.map(item=>item.label).join(', '):'Trash emptied (no cases)',{cases:destroyed});return json(res,200,{ok:true});}
 if(req.method==='POST'&&url.pathname==='/api/calls'){
   const b=await parse(req),item=store.cases.find(c=>c.id===b.caseId);
   if(store.stopped||hangupInProgress)return json(res,409,{error:'Please wait for the current call to finish hanging up.'});
   if(!item||b.approved!==true||b.processingConsent!==true)return json(res,400,{error:'Confirm the case, call approval, and permission for live audio processing.'});
   const error=contextError(item.reason);if(error)return json(res,422,{error});
   const outboundNums=getOutboundNumbers();
   const isDuo=Boolean(b.duo||(b.directVoicemail&&outboundNums.length>=2));
   const maxActive=isDuo?2:1;
   if(pendingDial||[...calls.values()].filter(c=>!c.ended).length>=maxActive)return json(res,409,{error:'Finish the active call first.'});
   if(!configured())return json(res,503,{error:'Reconnect Twilio locally before calling.'});
   const epoch=dialEpoch,requestId=crypto.randomUUID();pendingDial=requestId;
   try{
     await loadModel();if(!await readiness())return json(res,503,{error:'Local speech dependencies are missing.'});
     const count=Math.max(1,Number(b.count||1));
     if(serverQueue.timer){clearTimeout(serverQueue.timer);serverQueue.timer=null;}
     serverQueue.caseId=item.id;
     serverQueue.total=count;
     serverQueue.directVoicemail=Boolean(b.directVoicemail);
     serverQueue.duo=isDuo;
     serverQueue.active=count>(isDuo?2:1);
     serverQueue.remaining=Math.max(0,count-(isDuo?2:1));
     if(isDuo&&outboundNums.length>=2){
       const [c1,c2]=await Promise.all([
         startCallFlow(item,{directVoicemail:b.directVoicemail,fromNumber:outboundNums[0]}),
         startCallFlow(item,{directVoicemail:b.directVoicemail,fromNumber:outboundNums[1]})
       ]);
       c1.duoPartnerId=c2.id;
       c2.duoPartnerId=c1.id;
       c1.isDuo=true;
       c2.isDuo=true;
       if(epoch!==dialEpoch){await Promise.all([endCall(c1,'Call canceled during dialing'),endCall(c2,'Call canceled during dialing')]);return json(res,409,{error:'Call was canceled.'});}
       broadcastAll({type:'queue',queue:getQueueSnapshot()});
       return json(res,201,{...callSnapshot(c1),duoCallId:c2.id,queue:getQueueSnapshot()});
     }else{
       const c=await startCallFlow(item,{directVoicemail:b.directVoicemail});
       if(epoch!==dialEpoch){await endCall(c,'Call canceled during dialing');return json(res,409,{error:'Call was canceled.'});}
       broadcastAll({type:'queue',queue:getQueueSnapshot()});
       return json(res,201,{...callSnapshot(c),queue:getQueueSnapshot()});
     }
   }finally{if(pendingDial===requestId)pendingDial=null;}
 }
 if(req.method==='POST'&&url.pathname==='/api/call/control'){const b=await parse(req),c=calls.get(b.id);if(!c||c.ended)return json(res,404,{error:'No active call'});if(b.action==='end'){if(c.duoPartnerId){const partner=calls.get(c.duoPartnerId);if(partner&&!partner.ended)void endCall(partner,'Call ended by operator');}await endCall(c);}else if(c.voice){if(b.action==='dtmf'&&(b.digit||b.digits)){
    const digits=String(b.digits||b.digit).split('').filter(d=>/^[0-9*#]$/.test(d)).join('');
    if(!digits)return json(res,400,{error:'No valid tone digits'});
    // An operator sending tones or a PIN is taking the wheel: pause the AI so
    // it cannot talk over the menu, leave a voicemail, or hang up mid-navigation.
    c.operatorControl=true;if(c.voicemailActive){c.operatorTakeover=true;broadcast(c.id,{type:'status',status:'Tone sent - voicemail watch still armed; a beep will still trigger the message'});}
    if(c.voice.mode==='ai')c.voice.setMode('paused');
    // Broadcast BEFORE the tones go out (Andrew, Dec 19, 2026: # gave no live
    // output): every monitor sees the press immediately instead of after the
    // per-digit send delay. The [Tone: n] transcript line itself is still
    // emitted by the voice session after transmission, so the saved record
    // stays proof of sending; the pressing client shows an optimistic line
    // instantly and dedupes it against that saved line.
    broadcast(c.id,{type:'status',status:`Operator control: sending tone${digits.length>1?'s':''} ${digits} — AI paused, your tones are in charge (Resume AI hands it back)`});
    audit('OPERATOR_DTMF_CONTROL','Operator sent tones; AI paused');
    for(const d of digits)await c.voice.sendDtmf(d);
   }else if(b.action==='speak'||b.action==='default-voice'){c.voicemailActive=false;c.cancelVoicemail?.();const msg=getCallbackMessage(c.profile);broadcast(c.id,{type:'status',status:'Speaking callback message…'});audit('OPERATOR_SPEAK_CALLBACK',msg);await c.voice.speakDirect(msg);}else if(b.action==='cancel-voicemail'){c.directVoicemail=false;c.voicemailActive=false;c.cancelVoicemail?.();c.voice.setMode('ai');broadcast(c.id,{type:'status',status:'Voicemail mode canceled — switched to live AI conversation'});audit('OPERATOR_CANCEL_VOICEMAIL');c.voice.startGreeting(c.profile?.greeting||getRandomGreeting(),400);}else{if(b.action==='resume')c.operatorControl=false;if(b.action==='takeover')c.operatorControl=true;c.voice.setMode(b.action==='takeover'?'human':b.action==='resume'?'ai':'paused');}}else return json(res,409,{error:'Audio stream is not connected yet'});return json(res,200,{ok:true});}
 if(req.method==='POST'&&['/api/hangup','/api/emergency-stop'].includes(url.pathname)){
   if(hangupInProgress)return json(res,409,{error:'Call hangup is already in progress.'});
   cancelServerQueue('Hang up initiated by operator');
   hangupInProgress=true;dialEpoch++;
   try{
     const results=await Promise.allSettled([...calls.values()].filter(c=>!c.ended).map(c=>{c.voice?.setMode('paused');return endCall(c,'Call ended by operator');}));
     audit('OPERATOR_HANGUP');
     return json(res,200,{ok:results.every(r=>r.status==='fulfilled'),error:results.some(r=>r.status==='rejected')?'A call could not be ended. Tap Hang up call again.':null});
   }finally{hangupInProgress=false;}
 }
 if(req.method==='POST'&&url.pathname==='/api/resume'){store.stopped=false;await persist();return json(res,200,{ok:true});}
 if(req.method==='DELETE'&&url.pathname==='/api/data'){if([...calls.values()].some(c=>!c.ended))return json(res,409,{error:'End the active call first.'});store.cases=[];store.trash=[];store.events=[];calls.clear();await persist();return json(res,200,{ok:true});}
 if(req.method==='POST'&&url.pathname==='/api/trial'){if(trialBusy)return json(res,409,{error:'A local trial is already running'});trialBusy=true;awake();try{await loadModel();const ct=req.headers['content-type']||'';let text;if(ct.startsWith('application/json'))text=String((await parse(req)).text||'').trim().slice(0,1000);else text=await transcribe(await body(req),{format:'audio'});if(!text)return json(res,400,{error:'No speech recognized. Try a longer phrase.'});const answer=await reply([{role:'user',content:text}]);const audio=await synthesize(answer);return json(res,200,{text,answer,audio:wav(decodeMuLaw(audio)).toString('base64')});}finally{trialBusy=false;await release();}}
 if(url.pathname.startsWith('/api/'))return json(res,404,{error:'Not found'});
 if(req.method!=='GET')return json(res,405,{error:'Method not allowed'});const route=url.pathname==='/'?'index.html':url.pathname.slice(1);if(!['index.html','app.js','phone-format.js','style.css','favicon.ico','favicon.svg','favicon.png','apple-touch-icon.png','sounds/test-sound.mp3','sounds/hangup-sound.mp3'].includes(route))return json(res,404,{error:'Not found'});const file=join(root,'public',route);const headers={'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.mp3':'audio/mpeg'}[extname(file)],'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'self' https://nucwol3-ssd.taile72a68.ts.net:8462"};if(url.pathname==='/'||url.pathname==='/index.html'){let key=sid(req);if(!key||!sessions.has(key)){key=crypto.randomUUID();sessions.set(key,{user:'operator',last:Date.now()});}headers['set-cookie']=sessionCookie(req,key);}res.writeHead(200,headers);res.end(await readFile(file));
 }catch(e){console.error('Request handler error:',e);if(!res.headersSent)json(res,e.status||500,{error:e.message||'Request failed'});else res.end();}});
const webhook=http.createServer(async(req,res)=>{try{if(req.method!=='POST')return json(res,404,{error:'Not found'});const url=new URL(req.url,'http://localhost');if(!['/twilio/voice/incoming','/twilio/voice/outbound','/twilio/voice/status'].includes(url.pathname))return json(res,404,{error:'Not found'});const params=Object.fromEntries(new URLSearchParams((await body(req,64000)).toString()));if(!signature(req,params))return json(res,403,{error:'Invalid Twilio signature'});if(params.AccountSid!==process.env.TWILIO_ACCOUNT_SID)return json(res,403,{error:'Wrong account'});
 if(url.pathname==='/twilio/voice/incoming'){if(store.stopped)return twiml(res,'<Hangup/>');const c={id:crypto.randomUUID(),caseId:null,phone:params.From||'Unknown',label:'Inbound: '+(params.From||'Unknown'),startedAt:new Date().toISOString(),nonce:crypto.randomBytes(32).toString('hex'),status:'in-progress',ended:false,transcript:[],direction:'inbound'};c.sid=params.CallSid;calls.set(c.id,c);audit('INBOUND_CALL_RECEIVED',c.phone);void fahGate.activity();void loadModel().catch(()=>{});const wsUrl=publicBase().replace(/^https:/,'wss:')+'/twilio/media';return twiml(res,`<Connect><Stream url="${xml(wsUrl)}"><Parameter name="id" value="${xml(c.id)}"/><Parameter name="nonce" value="${c.nonce}"/></Stream></Connect><Hangup/>`);}const c=calls.get(url.searchParams.get('id'));if(!c||c.ended||store.stopped)return twiml(res,'<Hangup/>');if(c.sid&&c.sid!==params.CallSid)return json(res,403,{error:'Wrong call'});if(!c.sid)c.sid=params.CallSid;
 if(url.pathname==='/twilio/voice/status'){if(!applyCarrierStatus(c,params.CallStatus,params.SequenceNumber))return json(res,200,{ok:true,ignored:true});const dur=Number(params.CallDuration||params.Duration||0);let reason='';let hasFullMailbox=hasFullMailboxText(joinedTranscriptText(c));if(c.status==='busy')reason='Line busy / call rejected by remote carrier';else if(c.status==='no-answer')reason='No answer from remote number';else if(c.status==='failed')reason='Call failed (inactive or invalid number)';else if(c.status==='canceled')reason='Call was canceled';else if(hasFullMailbox)reason='Remote mailbox is full ('+(dur?dur+'s':c.status)+')';else if(c.status==='completed'&&dur<=2&&(!c.transcript||c.transcript.length===0))reason='Line disconnected immediately by remote carrier (inactive or shut down number)';else reason='Call ended ('+(dur?dur+'s':c.status)+')';broadcast(c.id,{type:'status',status:c.status,reason,duration:dur});if(['completed','failed','busy','no-answer','canceled'].includes(c.status)){c.ended=true;c.reason=reason;c.cancelVoicemail?.();await c.voice?.finalizeTranscript?.({notifyVoicemail:false}).catch(()=>{});hasFullMailbox=hasFullMailboxText(joinedTranscriptText(c));const hasDisconnected=hasDisconnectedText(joinedCallerText(c));const silentReason=c.status==='completed'?classifySilentAnswer(c,dur):null;if(silentReason)c.reason=silentReason;if(hasDisconnected)c.reason='Number disconnected / no longer in service — auto-binned to Inactive numbers';else if(hasFullMailbox&&!/mailbox is full/i.test(c.reason))c.reason='Remote mailbox is full ('+(dur?dur+'s':c.status)+')';c.voice?.close();c.ws?.close();broadcast(c.id,{type:'ended',status:c.status,reason:c.reason,duration:dur});await logCallSummary(c);resetAfterCall();if(hasDisconnected)autoBinDisconnectedCase(c.caseId);else if(hasFullMailbox)purgeFullMailboxCase(c.caseId,'Remote mailbox full');checkQueueAdvance(c);}audit('CALL_STATUS',c.status+(reason?': '+reason:''));return json(res,200,{ok:true});}
 // Connect the called party directly to the AI stream. Do not Dial the same target again.
 const wsUrl=publicBase().replace(/^https:/,'wss:')+'/twilio/media';return twiml(res,`<Connect><Stream url="${xml(wsUrl)}"><Parameter name="id" value="${xml(c.id)}"/><Parameter name="nonce" value="${c.nonce}"/></Stream></Connect><Hangup/>`);
 }catch(e){json(res,500,{error:'Webhook failed'});audit('WEBHOOK_ERROR');}});
const mediaWss=new WebSocketServer({noServer:true,maxPayload:64000});
webhook.on('upgrade',(req,socket,head)=>{if(!['/twilio/media','/twilio/media/'].includes(req.url)||!(signature(req)||signature(req,{},true)||signature(req,{},false,true)||signature(req,{},true,true))){audit('MEDIA_HANDSHAKE_REJECTED','Invalid path or signature');socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}mediaWss.handleUpgrade(req,socket,head,ws=>mediaWss.emit('connection',ws));});
mediaWss.on('connection',ws=>{let c;const deadline=setTimeout(()=>ws.close(1008,'Start required'),5000);ws.on('error',()=>{});ws.on('message',raw=>{try{const msg=JSON.parse(raw.toString());if(msg.event==='start'){if(c)return ws.close(1008,'Duplicate start');const p=msg.start?.customParameters||{};c=calls.get(p.id);if(!c||c.ended||c.ws||store.stopped||p.nonce!==c.nonce||msg.start.callSid!==c.sid||msg.start.accountSid!==process.env.TWILIO_ACCOUNT_SID||msg.start.mediaFormat?.encoding!=='audio/x-mulaw'||msg.start.mediaFormat?.sampleRate!==8000||msg.start.mediaFormat?.channels!==1){c=null;return ws.close(1008,'Call not authorized');}clearTimeout(deadline);c.ws=ws;c.streamSid=msg.start.streamSid;applyCarrierStatus(c,'in-progress');c.voicemailGate=new VoicemailGate({silenceMs:4200,beepMs:160,afterBeepMs:250,quietThreshold:750});c.voice=new VoiceSession({profile:c.profile,send:e=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({...e,streamSid:c.streamSid}));},broadcast:e=>broadcast(c.id,e),onVoicemail:(text,options)=>handleVoicemail(c,ws,text,options),onSilenceFallback:async()=>{if(c.directVoicemail||c.voicemailActive||c.voicemailCompleted)return;await handleVoicemail(c,ws,'Silence fallback: no voicemail greeting was transcribed',{requireBeep:false,viaSilenceFallback:true});},onSilentAnswer:async(stats)=>{if(c.directVoicemail||c.voicemailActive||c.voicemailCompleted||c.ended)return;c.silentAnswer=true;c.classification='silent-answer';c.voiceStats=stats;if(!c.silentAnswerAudited){c.silentAnswerAudited=true;audit('SILENT_ANSWER',`${c.phone}: no far-side audio for 15s (maxFarEnergy=${stats.maxFarEnergy}); speaking one follow-up message`);}broadcast(c.id,{type:'status',status:'Silent answer: speaking one follow-up message…'});c.silentFollowupSpoken=true;await c.voice.speakDirect(getCallbackMessage(c.profile));},silenceFallbackMs:(c.direction==='inbound'||c.directVoicemail)?0:15000,onGoodbye:async()=>{if(c.operatorControl){broadcast(c.id,{type:'status',status:'Operator control is on; staying on the line instead of hanging up'});return;}await new Promise(r=>setTimeout(r,1500));if(c.voicemailCompleted){if(c.voicemailGate&&c.voicemailGate.speechMs>=1500)audit('VOICEMAIL_OVERLAPPED','Carrier audio overlapped the voicemail message; delivery unconfirmed');const quietDeadline=Date.now()+3000;while(!c.ended&&Date.now()<quietDeadline&&!(c.voicemailGate&&c.voicemailGate.quietMs>=1200))await new Promise(r=>setTimeout(r,200));/* Options speech after the message means recording stopped: hang up promptly instead of sitting through the menu (Helen, Dec 19, 2026). */}await endCall(c, `${c.profile?.name || "Arthur"} finished speaking; call completed`);},onSilenceTimeout:async()=>{if(c.operatorControl)return;audit('CALL_SILENCE_AUTO_HANGUP',`${c.phone}: 15s caller silence`);await endCall(c,'Caller silent for 15s; auto-hung up');},onTelephonyToneTimeout:async()=>{audit('CALL_DIALTONE_AUTO_HANGUP',`${c.phone}: continuous dial tone detected`);await endCall(c,'Dial tone detected on answered line; auto-hung up');},onError:e=>{audit('VOICE_ERROR',e.name==='AbortError'?'Interrupted':'Speech engine failed');}});audit('AI_STREAM_CONNECTED');broadcast(c.id,{type:'status',status:'in-progress',mode:'ai'});if(c.direction==='inbound'){c.voice.startGreeting("Hello, this is Arthur. Who's calling?",1500);}else if(c.directVoicemail){handleVoicemail(c,ws,"Direct voicemail mode",{requireBeep:false});}else{c.voice.startGreeting(c.profile?.greeting||getRandomGreeting());}}

 else if(c&&msg.event==='media'&&msg.media?.track==='inbound'){const b=Buffer.from(msg.media.payload||'','base64');if(b.length<=8000){c.voicemailGate.feed(b);c.voicemailListener?.();c.voice?.receive(b);if(c.voice)c.voiceStats=c.voice.audioStats();}}
 else if(c&&msg.event==='mark')c.voice?.markPlayed(msg.mark?.name);else if(msg.event==='stop')ws.close();}catch{ws.close(1008,'Invalid message');}});
 ws.on('close',()=>{clearTimeout(deadline);if(c){c.cancelVoicemail?.();const v=c.voice;c.ws=null;void (async()=>{await v?.finalizeTranscript?.({notifyVoicemail:!c.ending}).catch(()=>{});if(hasDisconnectedText(joinedCallerText(c)))autoBinDisconnectedCase(c.caseId);else if(hasFullMailboxText(joinedTranscriptText(c)))purgeFullMailboxCase(c.caseId,'Remote mailbox full');v?.close();if(c.voice===v)c.voice=null;})();if(!c.ended){c.status='audio-disconnected';broadcast(c.id,{type:'status',status:c.status});}void release();}});
});
const monitorWss=new WebSocketServer({noServer:true,maxPayload:16000});
server.on('upgrade',(req,socket,head)=>{const url=new URL(req.url,'http://localhost');if(url.pathname!=='/monitor'||!auth(req)||!validOrigin(req)||!calls.has(url.searchParams.get('id'))){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}monitorWss.handleUpgrade(req,socket,head,ws=>monitorWss.emit('connection',ws,req,url.searchParams.get('id')));});
monitorWss.on('connection',(ws,req,callId)=>{const m={ws,sid:sid(req),callId};monitors.add(m);const current=calls.get(callId);ws.send(JSON.stringify({type:'snapshot',...callSnapshot(current),transcript:current.transcript||[],queue:getQueueSnapshot()}));ws.on('error',()=>{});ws.on('close',()=>{monitors.delete(m);const c=calls.get(callId);if(c?.voice?.mode==='human'&&![...monitors].some(x=>x.callId===callId))c.voice.setMode('paused');});ws.on('message',raw=>{try{if(!sessions.has(m.sid))return ws.close();sessions.get(m.sid).last=Date.now();const msg=JSON.parse(raw.toString()),c=calls.get(callId);if(msg.type==='microphone'&&c?.voice){const b=Buffer.from(msg.payload||'','base64');if(b.length<=4096)c.voice.operatorAudio(b);}}catch{ws.close(1008);}});});
const expiry=setInterval(()=>{const now=Date.now();for(const[key,s]of sessions)if(now-s.last>2592000000){sessions.delete(key);for(const m of monitors)if(m.sid===key)m.ws.close();}void release();},60000);expiry.unref();
if(fahGate.pausedByUs&&fahGate.deadline&&Date.now()>=fahGate.deadline)void fahGate.idleExpire();else fahGate.arm();
server.listen(Number(process.env.PORT||8787),'127.0.0.1',()=>console.log('Dashboard: http://127.0.0.1:'+Number(process.env.PORT||8787)));
webhook.listen(Number(process.env.WEBHOOK_PORT||8788),'127.0.0.1',()=>console.log('Twilio listener ready (signature required)'));
let shutting=false;async function shutdown(){if(shutting)return;shutting=true;clearInterval(expiry);const wasStopped=store.stopped;store.stopped=true;const results=await Promise.race([Promise.allSettled([...calls.values()].filter(c=>!c.ended).map(c=>endCall(c,'Dashboard shut down'))),new Promise(r=>setTimeout(()=>r(null),6000))]);if(!results||results.some(r=>r.status==='rejected'))console.error('A Twilio call could not be ended; check Twilio Console.');for(const c of calls.values())c.voice?.close();sessions.clear();if(caffeinate){caffeinate.kill();caffeinate=null;}modelLoaded=false;await fahGate.shutdown();store.stopped=wasStopped;await persist();await persistQueue;server.close();webhook.close();for(const m of monitors)m.ws.close();process.exit(0);}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
