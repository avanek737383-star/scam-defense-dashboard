// Case-record helpers that act on stored call outcomes: permanent purge
// (mailbox-full automation) and observed-pitch flagging. Post-call summary
// notes and case memory were removed on Dec 8, 2026: nothing in the product
// read them (their only display surface was removed from the case cards),
// and the per-call local-model jobs they spawned failed on the model's
// safety guardrails and stalled dashboard shutdown.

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

// Move a case to the Recycle Bin (Inactive numbers) automatically, e.g.
// a disconnected / no-longer-in-service announcement (Andrew, Dec 14,
// 2026). Unlike purgeCaseRecord this keeps the case and its call records
// in the bin permanently until Andrew restores or empties it. Returns the
// moved item, or null if it was not an active case.
export function binCaseRecord(lists,caseId,reason='Auto-binned',now=new Date()){
  if(!lists||!caseId)return null;
  if(!Array.isArray(lists.cases))lists.cases=[];
  if(!Array.isArray(lists.trash))lists.trash=[];
  if(lists.trash.some(item=>item?.id===caseId))return null;
  const idx=lists.cases.findIndex(item=>item?.id===caseId);
  if(idx<0)return null;
  const [item]=lists.cases.splice(idx,1);
  item.archivedAt=now.toISOString();
  item.autoBinnedReason=reason;
  lists.trash.unshift(item);
  return item;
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
