import {isCarrierFragment} from './audio.mjs';

// A post-call note is a record of what the PERSON on the other end said.
// Machine turns (carrier voicemail greetings, call screening, unclear audio)
// are not caller statements and must never be summarized into a case file.
export function hasSubstantiveCallerSpeech(transcript){
  return (transcript||[]).some(turn=>turn&&turn.role==='caller'&&!['voicemail','screening','unclear'].includes(turn.kind)&&!isCarrierFragment(turn.text));
}

export async function appendPostCallNote({callSummary,cases,trash,summarize,persist,findCaseById}) {
  if(!callSummary.caseId||!hasSubstantiveCallerSpeech(callSummary.transcript))return null;
  const findCase=()=>findCaseById?findCaseById(callSummary.caseId):[...cases,...trash].find(item=>item.id===callSummary.caseId);
  const initial=findCase();if(!initial)return null;
  const text=await summarize({label:initial.label,reason:initial.reason,transcript:callSummary.transcript});
  if(!text)return null;
  const item=findCase();if(!item)return null;
  item.callNotes??=[];
  if(item.callNotes.some(note=>note.callId===callSummary.id))return null;
  item.callNotes.unshift({callId:callSummary.id,createdAt:callSummary.endedAt,text:String(text).slice(0,1000)});
  await persist();
  return item;
}

// Serialize each case's read/merge/write cycle, including simultaneous duo calls.
const memoryUpdates=new WeakMap();
export function updateCaseMemory({item,isPresent=()=>true,merge,persist}) {
  const previous=memoryUpdates.get(item)||Promise.resolve();
  const pending=previous.catch(()=>{}).then(async()=>{
    while(isPresent()){
      const covered=new Set(item.masterSummary?.callIds||[]);
      const notes=(item.callNotes||[]).filter(n=>n?.callId&&n.text&&!covered.has(n.callId))
        .slice().sort((a,b)=>(Date.parse(a.createdAt)||0)-(Date.parse(b.createdAt)||0)).slice(0,5);
      if(!notes.length)return;
      const text=await merge({label:item.label,reason:item.reason,master:item.masterSummary?.text||'',notes});
      if(!text)throw new Error('Empty case memory update');
      if(!isPresent())return;
      item.masterSummary={text:String(text).slice(0,2400),updatedAt:new Date().toISOString(),callIds:[...covered,...notes.map(n=>n.callId)]};
      await persist();
    }
  });
  memoryUpdates.set(item,pending);
  return pending.finally(()=>{if(memoryUpdates.get(item)===pending)memoryUpdates.delete(item);});
}

// Permanently remove a case from the case log, wherever it currently sits.
// Used by the mailbox-full automation: that outcome skips the Recycle Bin
// (the soft-delete path) entirely. Returns the removed item, or null.
export function purgeCaseRecord(lists,caseId){
  if(!lists||!caseId)return null;
  for(const key of ['cases','trash']){
    const list=Array.isArray(lists[key])?lists[key]:[];
    const idx=list.findIndex(item=>item?.id===caseId);
    if(idx>=0)return list.splice(idx,1)[0];
  }
  return null;
}

// Conservative observed-pitch detection over the callee's own transcript
// turns. Voicemail prompts, screening prompts, and unclear audio are never
// the callee pitching. A case is only flagged when at least two distinct
// marker categories appear and at least one is a strong pitch marker, so a
// lone claims number or a bail-out can never trip it. This is a confirmation
// tier only: cases stay callable regardless of the result.
const PITCH_RULES=[
  {id:'claim-fee',re:/\b(?:processing|insurance|delivery|release|handling|claim) fee\b/i},
  {id:'claim-fee',re:/\bpay\b[^.]{0,60}\b(?:fee|tax|insurance)\b[^.]{0,40}\b(?:claim|release|deliver|receive|unlock|process)\b/i},
  {id:'gift-cards',re:/\b(?:gift|itunes|google play|steam|prepaid|reloadable|vanilla visa)\b[^.]{0,30}\bcards?\b/i,needs:/\b(?:buy|purchase|get|pick up|scratch|read|send|give|tell)\b/i},
  {id:'wire-payment',re:/\b(?:western union|moneygram|wire transfer|zelle|cash ?app|venmo|bitcoin|cryptocurrency)\b/i,needs:/\b(?:send|transfer|pay|deposit|use)\b/i},
  {id:'bank-details',re:/\b(?:bank account|account number|routing number|card number|social security|ssn|debit card|credit card number|one[- ]time (?:code|passcode)|verification code)\b/i,needs:/\b(?:give|tell|provide|enter|need|confirm|verify|read|say)\b/i},
  {id:'secrecy',re:/\b(?:do not|don't|never)\b[^.]{0,40}\b(?:tell|mention|inform)\b[^.]{0,30}\b(?:anyone|anybody|family|your bank|the police)\b/i},
  {id:'secrecy',re:/\bkeep (?:this|it) (?:a )?secret\b/i},
  {id:'claims-routine',re:/\b(?:claim|case|reference|confirmation|prize) (?:number|id|code)\b[^.]{0,30}\b(?:is|:)\s*[a-z0-9-]{3,}/i}
];
const PITCH_STRONG=new Set(['claim-fee','gift-cards','wire-payment','bank-details','secrecy']);
export function detectObservedPitch(turns){
  const text=(Array.isArray(turns)?turns:[])
    .filter(t=>t&&t.role==='caller'&&t.text&&!['voicemail','screening','unclear'].includes(t.kind))
    .map(t=>String(t.text)).join('\n');
  if(!text.trim())return {pitched:false,markers:[]};
  const found=new Set();
  for(const rule of PITCH_RULES){
    if(rule.re.test(text)&&(!rule.needs||rule.needs.test(text)))found.add(rule.id);
  }
  const strong=[...found].filter(id=>PITCH_STRONG.has(id));
  return {pitched:found.size>=2&&strong.length>=1,markers:[...found]};
}
