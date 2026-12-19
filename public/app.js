const $=s=>document.querySelector(s),esc=s=>String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let active=null,ws=null,audioContext=null,listening=true,playTimes={},nodes=new Set(),trialRecorder=null,trialStream=null,trialUrl=null,ringbackTimer=null,wakeLock=null,reconnectTimer=null;
let currentWagonIndex=0,savedCases=[],twilioConfigured=false,systemStopped=false,calling=false,wagonSignature="",lastRemovedCase=null,editingCaseId=null,scrollIntent=0,restoredLastCall=false,lastCallSnapshot=null;
let testSoundPlaying=false;
// Andrew, Dec 14, 2026: call-monitor and test-sound volume +50% again
// (monitor 2.25 -> 3.375, recorded test sound 0.9 -> 1.35).
// Andrew live test, Dec 19, 2026: louder but VERY crackly. 3.375x on
// near-full-scale mu-law (a Google Voice beep/tone, the DTMF monitor copy,
// caller+persona summed) is hard clipping, which is the crackle. Monitor
// gain drops to 1.75 and a DynamicsCompressor limiter sits after it, so
// quiet speech stays up while hot tones are squashed instead of clipped.
const MONITOR_GAIN=1.75,TEST_SOUND_GAIN=1.35;
let audioEnabled=false,monitorGain=null,monitorCompressor=null,monitorAnalyser=null,audioResumePromise=null,lastAudioAt=0,lastScheduledAt=0,lastMonitorMessageAt=0,personaName="Arthur";
const caseRepeatCounts=new Map(),caseDirectVm=new Map(),settingsSyncTimers=new Map(),settingsSyncSeq=new Map();
try{
  const rep=JSON.parse(localStorage.getItem('scam_repeat_counts_v1')||'{}');
  for(const[k,v]of Object.entries(rep))caseRepeatCounts.set(k,Number(v)||1);
  const vm=JSON.parse(localStorage.getItem('scam_direct_vm_v1')||'{}');
  for(const[k,v]of Object.entries(vm))caseDirectVm.set(k,Boolean(v));
}catch{}
function savePersistentSettings(){
  try{
    localStorage.setItem('scam_repeat_counts_v1',JSON.stringify(Object.fromEntries(caseRepeatCounts)));
    localStorage.setItem('scam_direct_vm_v1',JSON.stringify(Object.fromEntries(caseDirectVm)));
  }catch{}
}
let repeatQueue={caseId:null,total:1,remaining:0,directVoicemail:false,duo:false,timer:null};
let callInMotion=false;
let activeDuoPartnerId=null,voicemailWaitStart=null;
// Stable Duo line numbers (Andrew, Dec 12, 2026): the first line placed is 1,
// its partner is 2, and the 1/2 toggle right of "Live transcript" flips the
// monitor (audio + transcript) between them without renumbering.
const duoLineNumbers=new Map();
function assignDuoLines(firstId,partnerId){if(firstId&&!duoLineNumbers.has(firstId))duoLineNumbers.set(firstId,1);if(partnerId&&!duoLineNumbers.has(partnerId))duoLineNumbers.set(partnerId,duoLineNumbers.get(firstId)===2?1:2);}

function syncStepperEditability(){
  const mobile=window.innerWidth<=800;
  document.querySelectorAll('.step-count-input').forEach(el=>{
    el.readOnly=mobile;
    el.tabIndex=mobile?-1:0;
  });
}
function updateCaseSettingsDom(id){
  const val=getRepeatCount(id),vm=isDirectVm(id);
  document.querySelectorAll(`.step-count[data-id="${id}"]`).forEach(el=>{
    if(el.tagName==='INPUT'){
      if(document.activeElement!==el)el.value=String(val);
    }else{
      el.textContent=val;
    }
  });
  document.querySelectorAll(`.vm-mode-btn[data-id="${id}"]`).forEach(el=>{
    el.textContent=vm?"📼 Direct VM: ON":"📼 Direct VM: OFF";
    el.classList.toggle("active",vm);
  });
}
function syncCaseSettingsToServer(id){
  const repeatCount=getRepeatCount(id),directVoicemail=isDirectVm(id);
  const item=savedCases.find(c=>c.id===id);
  if(item){item.repeatCount=repeatCount;item.directVoicemail=directVoicemail;}
  const prevTimer=settingsSyncTimers.get(id);
  if(prevTimer)clearTimeout(prevTimer);
  const seq=(settingsSyncSeq.get(id)||0)+1;
  settingsSyncSeq.set(id,seq);
  const timer=setTimeout(()=>{
    settingsSyncTimers.delete(id);
    void api('/api/cases/'+encodeURIComponent(id)+'/settings',{method:'PATCH',body:JSON.stringify({repeatCount,directVoicemail})}).then(updated=>{
      if(settingsSyncSeq.get(id)!==seq||!updated)return;
      if(updated.repeatCount!==undefined)caseRepeatCounts.set(id,Number(updated.repeatCount)||1);
      if(updated.directVoicemail!==undefined)caseDirectVm.set(id,Boolean(updated.directVoicemail));
      savePersistentSettings();
      updateCaseSettingsDom(id);
    }).catch(()=>{});
  },120);
  settingsSyncTimers.set(id,timer);
}
function getRepeatCount(id){
  const isVm=isDirectVm(id);
  const count=caseRepeatCounts.get(id);
  if(isVm){
    const val=count||2;
    return val%2!==0?Math.min(40,val+1):val;
  }
  return count||1;
}
function setRepeatCount(id,n,{sync=true}={}){
  const isVm=isDirectVm(id);
  const min=isVm?2:1;
  const parsed=Number(n);
  n=Number.isFinite(parsed)?Math.round(parsed):min;
  let val=Math.min(40,Math.max(min,n));
  if(isVm&&val%2!==0){
    const old=caseRepeatCounts.get(id)||2;
    val=n<old?Math.max(2,val-1):Math.min(40,val+1);
  }
  caseRepeatCounts.set(id,val);
  savePersistentSettings();
  updateCaseSettingsDom(id);
  if(sync)syncCaseSettingsToServer(id);
}
function isDirectVm(id){return Boolean(caseDirectVm.get(id));}
function toggleDirectVm(id){
  const next=!isDirectVm(id);
  caseDirectVm.set(id,next);
  if(next){
    const cur=caseRepeatCounts.get(id)||2;
    const evenVal=cur<2?2:(cur%2!==0?Math.min(40,cur+1):cur);
    setRepeatCount(id,evenVal,{sync:false});
  }else{
    const cur=caseRepeatCounts.get(id)||1;
    setRepeatCount(id,cur,{sync:false});
  }
  savePersistentSettings();
  updateCaseSettingsDom(id);
  syncCaseSettingsToServer(id);
  if(repeatQueue.caseId===id){
    repeatQueue.directVoicemail=next;
  }
  updateQueueUI();
}

function censorProfanity(text){
  if(!text)return '';
  const profanities=[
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
  let censored=String(text);
  for(const regex of profanities){
    censored=censored.replace(regex,m=>{
      if(m.length<=2)return m[0]+'*';
      return m[0]+'*'.repeat(m.length-2)+m[m.length-1];
    });
  }
  return censored;
}

function isVoicemailText(text){
  if(!text)return false;
  return /\b(?:voicemail|mailbox|record(?:ing)? your (?:message|name)|at the tone|leave a (?:message|detailed message|short message)|not available to take your call|after the beep|after the tone|forwarded to (?:an )?automated|tone to leave|press \d to|please hang up|call back later|remote mailbox is full|mailbox is full|busy|not here|in a meeting|call you (?:right )?back)\b/i.test(text);
}

function isRedditCase(c){return Boolean(c&&(c.fromReddit||c.source==='reddit'||/\breddit\b/i.test(`${c.label||''} ${c.reason||''}`)));}

let lastCalledCase=null;
function updateActiveCaseBar(item){
  const pill=$('#active-case-bar-pill');
  if(!item){
    if(pill)pill.hidden=true;
    return;
  }
  lastCalledCase=item;
  if(!pill)return;
  pill.hidden=false;
  const phoneEl=$('#bar-case-phone'),labelEl=$('#bar-case-label');
  if(phoneEl){
    phoneEl.textContent=ScamPhoneFormat.display(item.phone);
    phoneEl.classList.toggle('is-reddit',isRedditCase(item));
  }
  if(labelEl)labelEl.textContent=item.label?`(${item.label})`:'';
  const delBtn=$('#bar-case-del');
  if(delBtn)delBtn.dataset.id=item.id;
}

function updateQueueUI(queueData){
  if(queueData){
    if(queueData.active===false){
      repeatQueue.remaining=0;repeatQueue.duo=false;
    }else{
      if(queueData.duo!==undefined)repeatQueue.duo=Boolean(queueData.duo);
      repeatQueue.total=queueData.total||repeatQueue.total;
      repeatQueue.remaining=queueData.remaining!==undefined?queueData.remaining:repeatQueue.remaining;
      if(queueData.caseId)repeatQueue.caseId=queueData.caseId;
      if(queueData.directVoicemail!==undefined)repeatQueue.directVoicemail=queueData.directVoicemail;
    }
  }
  const cancelBtn=$('#cancel-queue'),queueCount=$('#queue-count');
  if(cancelBtn){
    if(repeatQueue.remaining>0){
      cancelBtn.hidden=false;
      if(queueCount)queueCount.textContent=repeatQueue.remaining;
    }else{
      cancelBtn.hidden=true;
    }
  }
  updateDuoUI();
  const switchBtn=$('#switch-to-live-ai');
  if(switchBtn){
    const current=active?callViews.get(active):null;
    const isVm=Boolean(current?.directVoicemail||repeatQueue.directVoicemail);
    switchBtn.hidden=!(active&&isVm);
  }
}

if(window.self!==window.top)document.documentElement.classList.add("framed");
const callViews=new Map(),endedCallIds=new Set();
try{const storedSound=localStorage.getItem('scam-monitor-sound');audioEnabled=storedSound?storedSound==='on':window.matchMedia('(hover: hover) and (pointer: fine)').matches;}catch{}

let wakeLockWanted=false;
async function requestWakeLock(){if('wakeLock' in navigator){try{if(!wakeLock||wakeLock.released){wakeLock=await navigator.wakeLock.request('screen');wakeLock.addEventListener('release',()=>{wakeLock=null;updateWakeLockUI();});updateWakeLockUI();}}catch{updateWakeLockUI();}}}
function releaseWakeLock(){if(wakeLock){wakeLock.release().catch(()=>{});wakeLock=null;updateWakeLockUI();}}
function updateWakeLockUI(){const el=$('#wake-lock-pill');if(!el)return;if(wakeLock&&!wakeLock.released){el.textContent='☀️ Screen Kept Awake';el.className='pill-awake';el.title='Screen Wake Lock is active. Display will stay on while viewing this dashboard.';}else{el.textContent='🌙 Screen Normal';el.className='pill-sleep';el.title='Tap to keep display awake.';}}
async function api(path,options={}){
  const r=await fetch(path,{headers:{'content-type':'application/json'},...options});
  const d=await r.json().catch(()=>({}));
  if(!r.ok){
    if(r.status===401){
      const reauthed=await fetch('/').then(()=>true).catch(()=>false);
      if(reauthed){
        const retry=await fetch(path,{headers:{'content-type':'application/json'},...options});
        const retryD=await retry.json().catch(()=>({}));
        if(retry.ok)return retryD;
      }
    }
    throw new Error(d.error||d.message||(r.status?`Request failed (${r.status} ${r.statusText})`:'Request failed'));
  }
  return d;
}
function message(text,isError=false,{undoCase=null}={}){
  lastRemovedCase=undoCase;$('#undo-remove').hidden=!undoCase;
  const el=$('#message');
  if(el){el.textContent=text;el.style.color=isError?'var(--red)':'var(--lime)';return;}
  if(isError){const cs=$('#call-status');if(cs)cs.textContent=text;}
}
async function action(fn){try{await fn();}catch(e){message(e.message,true);}}
function formatStatus(status){if(status==='ringing')return '🔔 Calling remote party…';if(status==='queued')return '⏳ Queued with carrier…';if(status==='initiated')return '📞 Initiating call…';if(status==='in-progress')return '🟢 Connected & listening';if(status==='audio-connecting')return 'Connected; opening live audio…';if(status==='dialing')return 'Dialing';if(status==='completed')return 'Call completed.';return status||'';}

function normalizePhone(raw){
  if(!raw)return'';
  let s=String(raw).trim().replace(/^(?:tel|callto):/i,'');
  s=s.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g,'');
  s=s.replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g,' ');
  s=s.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g,'-');
  s=s.replace(/[.\s\-]+$/,'');
  const hasPlus=/^\s*\+/.test(s),digits=s.replace(/\D/g,'');
  if(!digits)return'';
  if(hasPlus)return'+'+digits;
  if(digits.length===10&&/^[2-9]/.test(digits))return'+1'+digits;
  if(digits.length===11&&digits.startsWith('1'))return'+'+digits;
  if(digits.length>=8&&digits.length<=15)return'+'+digits;
  return digits;
}

const expandedMemories=new Set();
document.addEventListener('toggle',event=>{
  const el=event.target;
  if(!el.matches?.('.case-memory')||el.closest('[data-clone]'))return;
  if(el.open)expandedMemories.add(el.dataset.id);else expandedMemories.delete(el.dataset.id);
  // Keep carousel copies in sync so a hidden open copy cannot keep the row tall.
  for(const copy of document.querySelectorAll('.case-memory')){
    if(copy!==el&&copy.dataset.id===el.dataset.id&&copy.open!==el.open)copy.open=el.open;
  }
},true);
function renderWagon(){
  const track=$('#wagon-track');
  if(!track)return;
  const mobile=window.innerWidth<=800;
  const structuralCases=savedCases.map(({repeatCount,directVoicemail,...rest})=>rest);
  const signature=JSON.stringify([structuralCases,twilioConfigured,systemStopped]);
  if(signature===wagonSignature){
    for(const c of savedCases)updateCaseSettingsDom(c.id);
    syncStepperEditability();
    return;
  }
  wagonSignature=signature;
  if(!savedCases.length){
    track.innerHTML='<div class="empty small"><p class="muted">No cases saved yet. Add a target at the bottom.</p></div>';
    if($('#wagon-prev'))$('#wagon-prev').disabled=true;
    if($('#wagon-next'))$('#wagon-next').disabled=true;
    return;
  }
  if($('#wagon-prev'))$('#wagon-prev').disabled=savedCases.length<=1;
  if($('#wagon-next'))$('#wagon-next').disabled=savedCases.length<=1;
  if(currentWagonIndex>=savedCases.length)currentWagonIndex=savedCases.length-1;
  if(currentWagonIndex<0)currentWagonIndex=0;
  const cards=savedCases.map((c,i)=>({c,i}));
  const slots=savedCases.length>1?[{...cards.at(-1),clone:true},...cards,{...cards[0],clone:true}]:cards;
  track.innerHTML=slots.map(({c,i,clone=false})=>{
    const reddit=isRedditCase(c);
    return `
    <div class="wagon-card ${i===currentWagonIndex?'active':''} ${reddit?'is-reddit':''}" data-index="${i}" data-id="${c.id}" ${clone?'data-clone="true" inert aria-hidden="true"':''}>
      <div class="wagon-header">
        <strong class="wagon-title">${esc(c.label)}</strong>
        <div class="wagon-header-meta">
          ${reddit?'<span class="reddit-badge">Reddit</span>':''}
          ${c.pitchObserved?'<span class="pitch-badge">Pitch observed</span>':''}
          <button type="button" class="case-del" data-id="${c.id}" title="Move to Inactive numbers" ${callInMotion?'disabled':''}>✕</button>
        </div>
      </div>
      <div class="wagon-phone">${esc(ScamPhoneFormat.display(c.phone))}</div>
      <div class="wagon-reason">${esc(c.reason||'No extra context')}</div>
      <div class="wagon-action">
        <button type="button" class="wagon-call-btn" data-id="${c.id}" ${!twilioConfigured||systemStopped||callInMotion?'disabled':''}>📞 Call Target</button>
        <div class="wagon-config-row">
          <div class="call-stepper" title="Number of calls to place (1–40)">
            <button type="button" class="step-btn step-dec" data-id="${c.id}" ${callInMotion?'disabled':''}>-</button>
            <input type="text" inputmode="numeric" pattern="[0-9]*" class="step-count step-count-input" data-id="${c.id}" value="${getRepeatCount(c.id)}" aria-label="Number of calls to place" ${mobile||clone||window.matchMedia('(pointer: coarse)').matches?'readonly tabindex="-1"':''} ${callInMotion?'disabled':''}>
            <button type="button" class="step-btn step-inc" data-id="${c.id}" ${callInMotion?'disabled':''}>+</button>
          </div>
          <button type="button" class="vm-mode-btn ${isDirectVm(c.id)?'active':''}" data-id="${c.id}" title="Toggle Direct Voicemail Mode" ${callInMotion?'disabled':''}>
            📼 Direct VM: ${isDirectVm(c.id)?'ON':'OFF'}
          </button>
        </div>
        <button type="button" class="case-edit text-button" data-id="${c.id}" ${callInMotion?'disabled':''}>Edit case</button>
      </div>
    </div>
  `;}).join('');
  scrollWagon('instant');
  updateWagonSelection();
}

function setWagonIndex(idx){
  if(!savedCases.length)return;
  currentWagonIndex=((idx%savedCases.length)+savedCases.length)%savedCases.length;
  updateWagonSelection();
  scrollWagon();
}

function getCardCenterOffset(track,card){
  return card.getBoundingClientRect().left-track.getBoundingClientRect().left+track.scrollLeft-(track.clientWidth-card.offsetWidth)/2;
}

// Smooth carousel motion (Andrew, Dec 14, 2026): native smooth scrollTo
// fought scroll-snap and the settle timer, stuttering and sometimes
// stopping mid-card. This rAF ease-out always lands exactly on target,
// retargets smoothly if a new step arrives mid-flight (token cancel),
// and disables snap only while animating so snap cannot pull it back.
const trackAnimations=new WeakMap();
function cancelTrackAnimation(track){
  trackAnimations.set(track,(trackAnimations.get(track)||0)+1);
  track.style.scrollSnapType='';
}
function animateTrackScroll(track,left,duration=340,onDone=null){
  const token=(trackAnimations.get(track)||0)+1;
  trackAnimations.set(track,token);
  const startLeft=track.scrollLeft,delta=left-startLeft;
  if(Math.abs(delta)<1||duration<=0||window.matchMedia('(prefers-reduced-motion: reduce)').matches){
    track.scrollLeft=left;track.style.scrollSnapType='';
    if(onDone)onDone();
    return;
  }
  track.style.scrollSnapType='none';
  const start=performance.now();
  const frame=now=>{
    if(trackAnimations.get(track)!==token)return;
    const t=Math.min(1,(now-start)/duration);
    const eased=1-Math.pow(1-t,3);
    track.scrollLeft=startLeft+delta*eased;
    if(t<1)requestAnimationFrame(frame);
    else{track.scrollLeft=left;track.style.scrollSnapType='';if(onDone)onDone();}
  };
  requestAnimationFrame(frame);
}
// Animate to the copy of the target card nearest the current position:
// wrapping last->first (or first->last) slides one stride onto the clone
// and recenters instantly, instead of flying backwards through every case.
function animateToCard(track,cards,realCard){
  const nearest=cards.reduce((best,card)=>
    Math.abs(getCardCenterOffset(track,card)-track.scrollLeft)<Math.abs(getCardCenterOffset(track,best)-track.scrollLeft)?card:best,cards[0]);
  animateTrackScroll(track,getCardCenterOffset(track,nearest),340,()=>{
    if(nearest.dataset.clone)track.scrollLeft=getCardCenterOffset(track,realCard);
  });
  return nearest;
}

function scrollWagon(behavior='smooth'){
  const track=$('#wagon-track');
  const cards=track?[...track.querySelectorAll(`.wagon-card[data-index="${currentWagonIndex}"]`)]:[];
  const real=cards.find(c=>!c.dataset.clone);
  if(!real||!track.clientWidth)return;
  // Scroll only this horizontal container; never move the document during refresh.
  if(behavior==='instant'){cancelTrackAnimation(track);track.scrollLeft=getCardCenterOffset(track,real);return;}
  animateToCard(track,cards,real);
}

let currentTrashIndex=0,savedTrash=[],trashSignature="";
function renderTrashTrack(){
  const track=$('#trash-track');
  if(!track)return;
  const signature=JSON.stringify(savedTrash);
  if(signature===trashSignature)return;
  trashSignature=signature;
  if(!savedTrash.length){
    track.innerHTML='<div class="empty small"><p class="muted">No inactive numbers in recycle bin.</p></div>';
    if($('#trash-prev'))$('#trash-prev').disabled=true;
    if($('#trash-next'))$('#trash-next').disabled=true;
    return;
  }
  if($('#trash-prev'))$('#trash-prev').disabled=savedTrash.length<=1;
  if($('#trash-next'))$('#trash-next').disabled=savedTrash.length<=1;
  if(currentTrashIndex>=savedTrash.length)currentTrashIndex=savedTrash.length-1;
  if(currentTrashIndex<0)currentTrashIndex=0;
  const cards=savedTrash.map((c,i)=>({c,i}));
  const slots=savedTrash.length>1?[{...cards.at(-1),clone:true},...cards,{...cards[0],clone:true}]:cards;
  track.innerHTML=slots.map(({c,i,clone=false})=>{
    const reddit=isRedditCase(c);
    return `
    <div class="wagon-card trash-card ${i===currentTrashIndex?'active':''} ${reddit?'is-reddit':''}" data-trash-index="${i}" data-id="${c.id}" ${clone?'data-clone="true" inert aria-hidden="true"':''}>
      <div class="wagon-header">
        <strong class="wagon-title">${esc(c.label)}</strong>
        <div class="wagon-header-meta">
          ${reddit?'<span class="reddit-badge">Reddit</span>':''}
          ${c.pitchObserved?'<span class="pitch-badge">Pitch observed</span>':''}
          <span class="trash-badge">Inactive</span>
        </div>
      </div>
      <div class="wagon-phone muted-phone">${esc(ScamPhoneFormat.display(c.phone))}</div>
      <div class="wagon-reason">${esc(c.reason||'Verified disconnected or dead')}</div>
      <div class="wagon-action">
        <div class="trash-controls-row">
          <button type="button" class="trash-restore wagon-restore-btn" data-id="${c.id}" title="Restore to active cases">↩ Restore</button>
          <button type="button" class="trash-del wagon-purge-btn" data-id="${c.id}" title="Delete permanently">🗑 Delete</button>
        </div>
      </div>
    </div>
  `;}).join('');
  scrollTrash('instant');
}

function setTrashIndex(idx){
  if(!savedTrash.length)return;
  currentTrashIndex=((idx%savedTrash.length)+savedTrash.length)%savedTrash.length;
  updateTrashSelection();
  scrollTrash();
}

function scrollTrash(behavior='smooth'){
  const track=$('#trash-track');
  const cards=track?[...track.querySelectorAll(`.wagon-card[data-trash-index="${currentTrashIndex}"]`)]:[];
  const real=cards.find(c=>!c.dataset.clone);
  if(!real||!track.clientWidth)return;
  if(behavior==='instant'){cancelTrackAnimation(track);track.scrollLeft=getCardCenterOffset(track,real);return;}
  animateToCard(track,cards,real);
}

function updateTrashSelection(){
  $('#trash-track')?.querySelectorAll('.wagon-card').forEach(card=>card.classList.toggle('active',Number(card.dataset.trashIndex)===currentTrashIndex));
}
const renderedMarkup=new Map();
function updateHTML(selector,html){const el=$(selector);if(el&&renderedMarkup.get(selector)!==html){el.innerHTML=html;renderedMarkup.set(selector,html);}}

function hasUnclosedQuotes(value){
  let openQuote=null;
  for(const ch of String(value||'')){
    if(ch==='“'){if(openQuote!==null)return true;openQuote='“';}
    else if(ch==='”'){if(openQuote===null)return true;openQuote=null;}
    else if(ch==='"'){
      if(openQuote===null)openQuote='"';
      else if(openQuote==='"')openQuote=null;
      else return true;
    }
  }
  return openQuote!==null;
}
function contextProblem(value){
  const text=String(value||'').trim();
  if(!text)return 'Add case context before calling: describe the message, offer, prize, or problem.';
  if(/(?:https?:\/\/|ftp:\/\/|www\.)\S+|(?:^|[\s(])(?:[a-z\d-]+\.)+(?:com|org|net|io|co|gov|edu|info|biz|xyz|uk|us|ca|app|online|site|link)(?:\b|\/)/i.test(text))return 'Describe the situation in words instead of pasting links into the case context.';
  if(hasUnclosedQuotes(text))return 'Unclosed quote in case context: close "..." quotes around exact error messages (relayed only when asked).';
  return null;
}
function updateContextHint(value){
  const hint=$('#case-context-hint');if(!hint)return;
  const text=String(value||'').trim();
  const problem=text?contextProblem(text):null;
  hint.hidden=!problem;
  hint.textContent=problem||'';
}
function phoneKey10(raw){return String(raw||'').replace(/[^0-9]/g,'').slice(-10);}
let latestState=null,casePanelKey=null;
// The call panel is bound to the case currently open in the carousel: it shows
// THAT case's most recent saved call (outcome + transcript), or the case's own
// no-calls-yet state. The only number on screen is the open case's own, in the
// target chip; the old global most-recent-call line is gone.
function renderCaseCallPanel(){
  if(active)return;
  const openCase=savedCases[currentWagonIndex];
  if(!openCase)return;
  const byPhone=latestState?.lastCallByPhone||{};
  const key10=phoneKey10(openCase.phone);
  const caseCall=byPhone[key10]||(latestState?.lastCall&&phoneKey10(latestState.lastCall.phone)===key10?latestState.lastCall:null);
  const key=`${openCase.id}|${caseCall?caseCall.id:'none'}`;
  if(casePanelKey===key)return;
  casePanelKey=key;
  const sp=$('#session-pill');
  $('#transcript')?.replaceChildren();resetTranscriptScrollLock();
  if(caseCall){
    for(const t of caseCall.transcript||[])appendTranscript(t,{instant:true,targetPhone:caseCall.phone});
    showCallState({...caseCall,ended:true,reason:`Most recent call for this case (saved, not live) · ${caseCall.reason||caseCall.status||'Call ended'}`});
    if(sp){sp.textContent='Last call · not live';sp.className='pill slate';sp.hidden=false;}
  }else{
    showCallState({id:`nocall-${openCase.id}`,caseId:openCase.id,phone:openCase.phone,label:openCase.label||'',ended:true,reason:'No calls yet for this case.'});
    if(sp){sp.textContent='No calls yet';sp.className='pill slate';sp.hidden=false;}
  }
}

function updateCallControls(){
  const live=Boolean(active&&!endedCallIds.has(active));
  for(const sel of ["#stop","#play-default-voice","#send-dtmf"]){const el=$(sel);if(el)el.disabled=!live;}
  const input=$("#dtmf-input");if(input)input.disabled=!live;
  document.querySelectorAll(".keypad-key").forEach(b=>{b.disabled=!live;});
  document.body.classList.toggle("call-live",live);
  document.body.classList.toggle("call-ended",!live);
}
function showCallState(c){
  const previous=callViews.get(c.id);
  if(previous&&Number(c.revision||0)<Number(previous.revision||0))return;
  const next={...previous,...c};callViews.set(c.id,next);
  if(next.profile){
    personaName=next.profile.name;
    const charEl=$('#character-label');
    if(charEl)charEl.textContent=`${next.profile.name} · ${String(next.profile.voice).replace(/\(([A-Za-z ]+) \(([A-Za-z ]+)\)\)/, '($2)')}`;
  }
  const status=next.callStatus||next.status;
  const isMailboxFull=/\bmailbox\s+is\s+full\b/i.test(next.reason||'')||/\bremote mailbox is full\b/i.test(next.reason||'');
  const sessEl=$('#session-pill');
  if(sessEl){
    if(next.ended){
      sessEl.textContent=isMailboxFull?'Mailbox Full':'Call ended';
      sessEl.className=isMailboxFull?'pill amber':'pill slate';
    }else if(status==='ringing'){
      sessEl.textContent='Ringing';
      sessEl.className='pill amber';
    }else if(status==='in-progress'||status==='Connected'){
      sessEl.textContent=next.duo?'Duo Live':'Connected';
      sessEl.className='pill ready';
    }else if(['queued','initiated','dialing'].includes(status)){
      sessEl.textContent='Connecting';
      sessEl.className='pill slate';
    }else{
      sessEl.textContent='Preparing';
      sessEl.className='pill slate';
    }
  }
  const callStatusEl=$('#call-status');
  if(callStatusEl){
    if(next.ended){
      callStatusEl.textContent=next.reason||'Call ended.';
    }else if(status==='in-progress'){
      const isDuo = Boolean(next.duo||activeDuoPartnerId);
      const duoPrefix = isDuo ? '🟢 Duo Live · ' : '';
      callStatusEl.textContent=`${duoPrefix}Connected${next.activity?' · '+next.activity:' · Listening'}`;
    }else{
      const isDuo = Boolean(next.duo||activeDuoPartnerId);
      const duoPrefix = isDuo ? 'Duo · ' : '';
      callStatusEl.textContent=`${duoPrefix}${formatStatus(status)}`;
    }
  }
  if(status==='ringing')startRingback();else if(status==='in-progress'||next.ended)stopRingback();
  if(next.caseId){
    const item=savedCases.find(s=>s.id===next.caseId)||(next.phone?{id:next.caseId,phone:next.phone,label:next.label||''}:null);
    if(item)updateActiveCaseBar(item);
  }else if(next.phone){
    updateActiveCaseBar({id:next.id,phone:next.phone,label:next.label||''});
  }
  updateCallControls();
  updateAudioHealth();
  updateQueueUI();
  updateDuoUI();
}
function updateDuoUI(){
  const switchBtn=$('#switch-duo');
  const hasPartner=Boolean(active&&activeDuoPartnerId&&!endedCallIds.has(activeDuoPartnerId));
  if(switchBtn){
    switchBtn.hidden=!hasPartner;
    if(hasPartner)switchBtn.textContent='🔁 Switch Duo Line';
  }
  const toggle=$('#duo-line-toggle');
  if(toggle){
    // The 1/2 toggle stays up for the whole Duo run (Andrew, Dec 12, 2026):
    // queue-launched pairs appear between 15s refresh polls, one line can
    // end while its partner lives, and between batches no line is live --
    // hiding it in those windows read as "sometimes missing". It only
    // disappears when no Duo call or Duo queue is in motion; with no live
    // partner the buttons disable instead of vanishing.
    const duoInMotion=hasPartner||Boolean(active&&callViews.get(active)?.duo)||Boolean(repeatQueue.duo&&repeatQueue.remaining>0);
    toggle.hidden=!duoInMotion;
    if(duoInMotion){
      if(hasPartner)assignDuoLines(active,activeDuoPartnerId);
      const current=(active&&duoLineNumbers.get(active))||1;
      toggle.querySelectorAll('.duo-line-btn').forEach(btn=>{
        const on=Number(btn.dataset.duoLine)===current;
        btn.classList.toggle('active',on);
        btn.setAttribute('aria-pressed',String(on));
        btn.disabled=!hasPartner;
      });
    }
  }
}
function monitorDuoLine(line){
  if(!active||!activeDuoPartnerId||endedCallIds.has(activeDuoPartnerId))return;
  assignDuoLines(active,activeDuoPartnerId);
  if((duoLineNumbers.get(active)||1)===line)return;
  switchToDuoPartner(`Monitoring Duo line ${line}`);
}
function switchToDuoPartner(reason='Switched Duo Line'){
  if(!activeDuoPartnerId||endedCallIds.has(activeDuoPartnerId))return false;
  const oldActive=active;
  const newActive=activeDuoPartnerId;
  activeDuoPartnerId=oldActive;
  active=newActive;
  message(`${reason} — now monitoring partner line`);
  disconnect({keepAiTail:true});
  $('#transcript')?.replaceChildren();
  connect();
  updateDuoUI();
  void refresh();
  return true;
}
function checkDuoStuckCondition(callId, d){
  if(callId!==active||!activeDuoPartnerId||endedCallIds.has(activeDuoPartnerId))return;
  const stat=String(d.callStatus||d.status||'').toLowerCase();
  const act=String(d.activity||'').toLowerCase();
  const isWaitingVm=stat.includes('voicemail')||act.includes('waiting for prompt')||act.includes('voicemail detected');
  if(isWaitingVm){
    if(!voicemailWaitStart)voicemailWaitStart=Date.now();
    else if(Date.now()-voicemailWaitStart>12000){
      voicemailWaitStart=null;
      switchToDuoPartner('Current line waiting on voicemail prompt — auto-switched to partner line');
    }
  }else{
    voicemailWaitStart=null;
  }
}
async function callCaseId(caseId,{directVoicemail=false,count=1,duo=false}={}){
  if(!caseId||calling||active)return;
  const item=savedCases.find(c=>c.id===caseId),problem=contextProblem(item?.reason);
  if(problem){editCase(caseId);message(problem,true);return;}
  calling=true;
  if(item)updateActiveCaseBar(item);
  await action(async()=>{
    try{
      disconnect();
      if(audioEnabled)await audioReady({gesture:true});
      const sp=$('#session-pill');if(sp){sp.textContent='Preparing';sp.className='pill slate';}
      const cs=$('#call-status');if(cs)cs.textContent='Checking context and preparing a voice…';
      const c=await api('/api/calls',{method:'POST',body:JSON.stringify({caseId,approved:true,processingConsent:true,directVoicemail,count,duo})});
      active=c.id;endedCallIds.delete(c.id);
      activeDuoPartnerId=c.duoCallId||c.duoPartnerId||null;
      if(activeDuoPartnerId)assignDuoLines(active,activeDuoPartnerId);
      if(activeDuoPartnerId)endedCallIds.delete(activeDuoPartnerId);
      $('#transcript')?.replaceChildren();showCallState({...c,directVoicemail,duo});connect();
      if(c.queue)updateQueueUI(c.queue);
      updateDuoUI();
      message('Call placed. Open Live transcript in the call panel.');await refresh();
    }catch(e){stopRingback();const sp=$('#session-pill');if(sp){sp.textContent='No active call';sp.className='pill slate';}throw e;}finally{calling=false;}
  });
}

let refreshQueue=Promise.resolve();
function refresh(options={}){
  const pending=refreshQueue.catch(()=>{}).then(()=>refreshState(options));
  refreshQueue=pending;return pending;
}
async function refreshState({selectCaseId}={}){
  try{
    const s=await api('/api/state');
    // Wake lock is opt-in only (Andrew, Dec 8, 2026): request it solely when
    // the user has tapped the pill this session. Never on by default.
    if(wakeLockWanted)void requestWakeLock();
    twilioConfigured=!!s.twilioConfigured;
    systemStopped=!!s.stopped;
    const activeCalls=(s.calls||[]).filter(call=>!call.ended&&!endedCallIds.has(call.id));
    // Case-card interlock (Andrew, Dec 8, 2026): while any call is live or a
    // repeat queue is working, every case card's controls are inert -- only
    // ending the call stays available, and that lives in the call panel.
    callInMotion=activeCalls.length>0||(s.queue?.active===true);
    const currentCall=activeCalls.find(call=>call.id===active)||activeCalls[0];
    const queuedCaseId=s.queue?.active?s.queue.caseId:null;
    const rememberedCall=!restoredLastCall?s.lastCall:null;
    const nextCases=s.cases||[];
    const rememberedCaseId=rememberedCall?.caseId||nextCases.find(item=>normalizePhone(item.phone)===normalizePhone(rememberedCall?.phone))?.id;
    const selectedId=currentCall?.caseId||queuedCaseId||selectCaseId||rememberedCaseId||savedCases[currentWagonIndex]?.id;
    restoredLastCall=true;
    savedCases=nextCases;
    for(const item of savedCases){
      if(settingsSyncTimers.has(item.id))continue;
      if(item.directVoicemail!==undefined)caseDirectVm.set(item.id,Boolean(item.directVoicemail));
      if(item.repeatCount!==undefined)caseRepeatCounts.set(item.id,Number(item.repeatCount)||1);
    }
    savePersistentSettings();
    savedTrash=s.trash||[];
    const selectedIndex=savedCases.findIndex(c=>c.id===selectedId);
    if(selectedIndex>=0)currentWagonIndex=selectedIndex;
    $('#case-count').textContent=savedCases.length;
    $('#trash-count').textContent=savedTrash.length;
    if($('#empty-trash'))$('#empty-trash').hidden=!savedTrash.length;
    const st=s.stats||{totalCalls:0,totalDurationSeconds:0,totalVoicemails:0};
    if($('#stat-total-calls'))$('#stat-total-calls').textContent=st.totalCalls||0;
    if($('#stat-total-voicemails'))$('#stat-total-voicemails').textContent=st.totalVoicemails||0;
    if($('#stat-active-targets'))$('#stat-active-targets').textContent=savedCases.length;
    if($('#stat-total-time')){
      const sec=st.totalDurationSeconds||0,hrs=Math.floor(sec/3600),mins=Math.floor((sec%3600)/60),remSec=sec%60;
      $('#stat-total-time').textContent=hrs>0?`${hrs}h ${mins}m`:`${mins}m ${remSec}s`;
    }
    latestState=s;
    renderWagon();
    renderTrashTrack();
    updateQueueUI(s.queue);
    updateHTML('#events',s.events.slice(0,6).map(e=>`<div class="event"><i></i><div><strong>${esc(e.action.replaceAll('_',' '))}</strong><small>${esc(e.detail)} · ${new Date(e.at).toLocaleTimeString()}</small></div></div>`).join(''));
    const c=activeCalls.find(call=>call.id===active)||activeCalls[0];
    if(c){
      if(active!==c.id){
        // Follow the live call: switch the monitor whenever the call we are
        // watching is no longer among the server's active calls (ended,
        // replaced, or its 'ended' event was missed). Otherwise captions
        // for the new call never stream and only burst in at hangup.
        const monitoredGone=!active||endedCallIds.has(active)||!activeCalls.some(call=>call.id===active);
        if(monitoredGone){disconnect();active=c.id;connect();}
      }
      const partner=activeCalls.find(call=>call.id!==c.id);
      activeDuoPartnerId=partner?partner.id:(c.duoPartnerId||c.duoCallId||null);
      if(activeDuoPartnerId)assignDuoLines(c.id,activeDuoPartnerId);
      casePanelKey=null;
      showCallState(c);
      updateDuoUI();
    }else{
      if(active)disconnect();
      active=null;activeDuoPartnerId=null;updateAudioHealth();updateDuoUI();
      const sp=$('#session-pill');
      if(s.queue&&s.queue.active&&s.queue.remaining>0){
        casePanelKey=null;
        if(sp){sp.textContent='Queue Active';sp.className='pill live';}
        const cs=$('#call-status');if(cs)cs.textContent=`Queued: Next call starting shortly (${s.queue.remaining} remaining)…`;
        if(s.queue.caseId){
          const qIdx=savedCases.findIndex(x=>x.id===s.queue.caseId);
          if(qIdx>=0&&currentWagonIndex!==qIdx){currentWagonIndex=qIdx;renderWagon();}
        }
      }else if(savedCases.length){
        renderCaseCallPanel();
      }else if(sp&&!['Carrier Intercept','Call ended'].includes(sp.textContent)){
        sp.textContent='No active call';
        const cs=$('#call-status');if(cs)cs.textContent='Choose a saved case to call.';
      }
    }
  }catch(e){
    if(e.message==='Unauthorized'){
      void fetch('/').then(()=>refresh()).catch(()=>{});
    }else message(e.message);
  }
}

let ringbackEpoch=0;
const ringbackNodes=new Set();
function startRingback(){
  if(!audioEnabled||ringbackTimer)return;
  const epoch=++ringbackEpoch;
  // Reserve the timer before awaiting audio setup to avoid duplicate ringback loops.
  ringbackTimer=setInterval(()=>{},6000);
  void audioReady().then(()=>{
    if(epoch!==ringbackEpoch||!audioContext){return;}
    clearInterval(ringbackTimer);
    function tone(){
      if(audioContext.state!=='running')return;
      const now=audioContext.currentTime,g=audioContext.createGain();
      g.gain.setValueAtTime(.075,now);g.gain.setValueAtTime(0,now+2);g.connect(audioContext.destination);
      for(const frequency of [440,480]){
        const oscillator=audioContext.createOscillator();oscillator.frequency.value=frequency;oscillator.connect(g);
        ringbackNodes.add(oscillator);oscillator.onended=()=>{ringbackNodes.delete(oscillator);oscillator.disconnect();};
        oscillator.start(now);oscillator.stop(now+2);
      }
    }
    tone();ringbackTimer=setInterval(tone,6000);
  });
}
function stopRingback(){
  ringbackEpoch++;if(ringbackTimer){clearInterval(ringbackTimer);ringbackTimer=null;}
  for(const oscillator of ringbackNodes){try{oscillator.stop();}catch{}}
  ringbackNodes.clear();
}

function speakInactiveNotice(onDone){
  if('speechSynthesis' in window){
    window.speechSynthesis.cancel();
    const u=new SpeechSynthesisUtterance("We're sorry, this number has been disconnected or is no longer in service. Goodbye.");
    const voices=window.speechSynthesis.getVoices();
    const v=voices.find(v=>v.name.includes('Samantha')||v.name.includes('Victoria')||v.name.includes('Karen')||v.lang.startsWith('en'));
    if(v)u.voice=v;
    u.rate=0.92;
    let finished=false;
    const finish=()=>{if(!finished){finished=true;onDone?.();}};
    u.onend=finish;
    u.onerror=finish;
    setTimeout(finish,4500);
    window.speechSynthesis.speak(u);
  }else{
    onDone?.();
  }
}

let currentStreamingTurn=null;
// Transcript auto-scroll lock (Andrew, Dec 14, 2026): following the live
// tail is a lock the operator controls. Scrolling up unlocks it and the
// view stays put while lines stream in; scrolling back to the bottom
// re-locks and following resumes. The old code captured "near bottom" once
// when a line started and then yanked to the bottom every caption tick,
// fighting any attempt to scroll up mid-stream (glitchy da-da-da climb,
// never reaching the top).
let transcriptScrollLocked=true,transcriptScrollWired=false;
function transcriptDistanceFromBottom(t){return t.scrollHeight-t.clientHeight-t.scrollTop;}
function scrollTranscriptToBottom(t){if(t&&transcriptScrollLocked)t.scrollTop=t.scrollHeight;}
function wireTranscriptScroll(t){
  if(!t||transcriptScrollWired)return;
  transcriptScrollWired=true;
  // Wheel-up unlocks immediately, before the scroll event lands, so the
  // next 60ms caption tick cannot yank the view back down mid-gesture.
  t.addEventListener('wheel',e=>{if(e.deltaY<0)transcriptScrollLocked=false;},{passive:true});
  // Scrollbar drags and touch drags land here: away from the bottom
  // unlocks, back within a line of the bottom re-locks.
  t.addEventListener('scroll',()=>{transcriptScrollLocked=transcriptDistanceFromBottom(t)<=32;},{passive:true});
}
function resetTranscriptScrollLock(){transcriptScrollLocked=true;scrollTranscriptToBottom($('#transcript'));}
// Caption pacing is tied to the AI audio the operator actually hears. The
// monitor schedules every AI buffer on the WebAudio clock (playTimes), so a
// caption's words now advance with the audible playback position of its own
// audio instead of a free-running timer started when the text was generated
// (which raced seconds ahead whenever audio was queued behind a cue or the
// greeting). If no audio is flowing (sound off), a wall-clock fallback paces
// the line so captions still complete.
let aiCaptionQueue=[],aiFlushedBytes=0,aiCaptionTimer=null;
function aiAudibleBytes(){
  if(!audioContext||!playTimes['ai'])return aiFlushedBytes;
  const ahead=Math.max(0,playTimes['ai']-audioContext.currentTime);
  return Math.max(0,aiFlushedBytes-Math.round(ahead*8000));
}
function attributeAiAudio(byteCount){
  let offset=0;
  for(const cap of aiCaptionQueue){
    if(offset>=byteCount)break;
    if(cap.startByte===null)cap.startByte=aiFlushedBytes+offset;
    const take=Math.min(byteCount-offset,Math.max(0,cap.bytesTotal-cap.bytesSeen));
    cap.bytesSeen+=take;offset+=take;
  }
  aiFlushedBytes+=byteCount;
}
function finishCaption(cap){
  const bodyEl=cap.el.querySelector('.transcript-body');
  if(bodyEl)bodyEl.textContent=cap.fullText;
  cap.el.querySelector('.typing-cursor')?.remove();
  if(currentStreamingTurn?.el===cap.el)currentStreamingTurn=null;
}
function tickAiCaptions(){
  const cap=aiCaptionQueue[0];
  if(!cap){clearInterval(aiCaptionTimer);aiCaptionTimer=null;return;}
  let progress=0;
  if(cap.startByte!==null&&cap.bytesTotal>0){const leadBytes=7200;progress=(aiAudibleBytes()-cap.startByte-leadBytes)/Math.max(1,cap.bytesTotal-leadBytes);}
  else if(Date.now()-cap.enqueuedAt>600)progress=(Date.now()-cap.enqueuedAt)/cap.durationMs;
  progress=Math.max(0,Math.min(1,progress));
  const words=cap.fullText.split(/\s+/);
  const shown=Math.min(words.length,Math.ceil(progress*words.length));
  const bodyEl=cap.el.querySelector('.transcript-body');
  if(bodyEl)bodyEl.textContent=words.slice(0,shown).join(' ');
  scrollTranscriptToBottom($('#transcript'));
  if(progress>=1){aiCaptionQueue.shift();finishCaption(cap);}
}
function finalizeStreamingTurn(){
  if(currentStreamingTurn){
    const cap=aiCaptionQueue.find(c=>c.el===currentStreamingTurn.el);
    if(cap){aiCaptionQueue=aiCaptionQueue.filter(c=>c!==cap);finishCaption(cap);}
    else{
      const bodyEl=currentStreamingTurn.el?.querySelector('.transcript-body');
      if(bodyEl&&currentStreamingTurn.fullText)bodyEl.textContent=currentStreamingTurn.fullText;
      currentStreamingTurn.el?.querySelector('.typing-cursor')?.remove();
      currentStreamingTurn=null;
    }
  }
}

function streamWordsIntoElement(p, cleanText, durationMs, transcript){
  const dur = durationMs || Math.max(1200, cleanText.split(/\s+/).length * 280);
  const cap={el:p,fullText:cleanText,durationMs:dur,bytesTotal:Math.round(dur*8),bytesSeen:0,startByte:null,enqueuedAt:Date.now()};
  aiCaptionQueue.push(cap);
  currentStreamingTurn={el:p,timer:null,fullText:cleanText};
  if(!aiCaptionTimer)aiCaptionTimer=setInterval(tickAiCaptions,60);
  scrollTranscriptToBottom(transcript);
}

function appendTranscript(d,{instant=false,targetPhone}={}){
  const transcript=$('#transcript');if(!transcript)return;
  wireTranscriptScroll(transcript);
  // DTMF lines render instantly as system rows (Andrew, Dec 19, 2026: the
  // saved [Tone: #] never showed live). As role 'ai' they entered the
  // caption-pacing queue, which waits on AI-audio bytes that had already
  // flushed before the tone caption was emitted, so the line sat behind
  // earlier captions. An optimistic line from the key press is deduped
  // against the saved line when it arrives, never doubled.
  const toneMatch=/^\[Tone:\s*([0-9*#])\]$/.exec(String(d.text||'').trim());
  if(toneMatch){
    if(d.kind!=='dtmf-optimistic'){
      const pending=transcript.querySelector(`p[data-optimistic-tone="${toneMatch[1]}"]`);
      if(pending){pending.removeAttribute('data-optimistic-tone');scrollTranscriptToBottom(transcript);return pending;}
    }
    const toneEl=document.createElement('p');toneEl.className='kind-system kind-dtmf';
    if(d.kind==='dtmf-optimistic')toneEl.dataset.optimisticTone=toneMatch[1];
    toneEl.innerHTML=`<span class="transcript-tag system-tag">⌁ Tone</span> <span class="transcript-body">${esc('[Tone: '+toneMatch[1]+']')}</span>`;
    transcript.append(toneEl);
    while(transcript.children.length>100)transcript.firstChild.remove();
    scrollTranscriptToBottom(transcript);
    return toneEl;
  }
  finalizeStreamingTurn();
  $('#scammer-live-pulse')?.remove();
  const p=document.createElement('p');
  const isVm=['voicemail','voicemail-retry','voicemail-options'].includes(d.kind)||(d.role==='caller'&&d.kind!=='screening'&&isVoicemailText(d.text));
  const isUnclear=d.kind==='unclear';
  const isAi=d.role==='ai';
  const isSystem=d.role==='system'||d.kind==='voicemail-system';
  const isVmMessage=isAi&&d.kind==='voicemail-message';
  const transcriptText=d.role==='caller'?ScamPhoneFormat.matchTranscriptNumbers(d.text,targetPhone):d.text;
  const cleanText=censorProfanity(transcriptText);
  if(isSystem){
    // Retro-label persona rows spoken before the beep: they went over the
    // mailbox greeting, they were not heard by a person (Andrew, Dec 14).
    for(const prev of transcript.querySelectorAll('p.kind-ai:not(.kind-voicemail-message)')){
      if(prev.querySelector('.overlap-tag'))continue;
      prev.classList.add('kind-voicemail-overlap');
      prev.insertAdjacentHTML('afterbegin','<span class="transcript-tag overlap-tag">📼 Over greeting</span> ');
    }
    p.className='kind-system';
    p.innerHTML=`<span class="transcript-tag system-tag">⚙️ System</span> <span class="transcript-body">${esc(cleanText)}</span>`;
    transcript.append(p);
  }else if(isUnclear){
    p.className='kind-unclear';
    p.innerHTML=`<span class="transcript-tag unclear-tag">⚠️ Unclear audio</span> <span class="transcript-body">${esc(cleanText)}</span>`;
    transcript.append(p);
  }else if(isVm){
    p.className='kind-voicemail';
    const vmLabel=d.kind==='screening'?'☎️ Screening':d.kind==='voicemail-options'?'📼 Mailbox options':d.kind==='voicemail-retry'?'📼 Mailbox prompt':'📼 Voicemail';
    p.innerHTML=`<span class="transcript-tag vm-tag">${vmLabel}</span> <span class="transcript-body">${esc(cleanText)}</span>`;
    transcript.append(p);
  }else if(isAi){
    p.className=isVmMessage?'kind-ai kind-voicemail-message':'kind-ai';
    // Label with the persona of the call that produced this turn (stamped
    // server-side), not whichever persona the panel last displayed.
    const speakerName=(d.persona||(d.profile&&d.profile.name)||personaName)+(isVmMessage?' · voicemail message':'');
    if(!instant&&cleanText.length>3){
      p.innerHTML=`<strong class="transcript-speaker">${esc(speakerName)}:</strong> <span class="transcript-body"></span><span class="typing-cursor">▌</span>`;
      transcript.append(p);
      streamWordsIntoElement(p,cleanText,d.durationMs,transcript);
    }else{
      p.innerHTML=`<strong class="transcript-speaker">${esc(speakerName)}:</strong> <span class="transcript-body">${esc(cleanText)}</span>`;
      transcript.append(p);
    }
  }else{
    p.className='kind-speech';
    p.innerHTML=`<span class="transcript-tag speech-tag">🟢 Spoken</span> <strong class="transcript-speaker">Scammer:</strong> <span class="transcript-body">${esc(cleanText)}</span>`;
    transcript.append(p);
  }
  // Late STT captions slot into audio order (Helen, Dec 19, 2026): a
  // mailbox prompt segment that finished transcribing after the persona
  // spoke must not read as post-message options.
  const audioKey=d.audioAt||(d.at?Date.parse(d.at):Date.now());
  p.dataset.audioAt=audioKey;
  let later=[...transcript.children].find(el=>el!==p&&Number(el.dataset.audioAt||0)>audioKey);
  if(later)transcript.insertBefore(p,later);
  while(transcript.children.length>100)transcript.firstChild.remove();
  scrollTranscriptToBottom(transcript);
  return p;
}

function connect(){
  if(!active)return;
  clearTimeout(reconnectTimer);
  const callId=active;
  const socket=new WebSocket(`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}/monitor?id=${encodeURIComponent(callId)}`);
  ws=socket;
  socket.onclose=()=>{
    if(ws!==socket||active!==callId)return;
    message('Live monitor disconnected; reconnecting…');
    reconnectTimer=setTimeout(()=>{if(ws===socket&&active===callId)connect();},2000);
  };
  socket.onmessage=e=>{
    if(ws!==socket||active!==callId)return;
    lastMonitorMessageAt=Date.now();
    const d=JSON.parse(e.data);
    if(d.type!=='audio'&&d.type!=='clear'){
      const previous=callViews.get(callId);if(previous&&Number(d.revision||0)<Number(previous.revision||0))return;
    }
    if(d.type==='snapshot'){
      if(d.profile)personaName=d.profile.name;
      const targetPhone=savedCases.find(item=>item.id===d.caseId)?.phone||d.phone;
      $('#transcript').replaceChildren();resetTranscriptScrollLock();for(const t of d.transcript||[])appendTranscript(t,{instant:true,targetPhone});
      if(d.duoPartnerId&&!endedCallIds.has(d.duoPartnerId)){activeDuoPartnerId=d.duoPartnerId;assignDuoLines(callId,activeDuoPartnerId);}
      showCallState({...d,id:callId});
      if(d.queue)updateQueueUI(d.queue);
      updateDuoUI();
    }
    if(d.type==='audio'){
      stopRingback();lastAudioAt=Date.now();
      const current=callViews.get(callId)||{};
      if(current.status!=='in-progress'&&current.callStatus!=='in-progress')showCallState({...current,id:callId,status:'in-progress',callStatus:'in-progress'});
      play(d.payload,d.track);updateAudioHealth();
    }
    if(d.type==='clear'){finalizeStreamingTurn();clearAudio('ai');}
    if(d.type==='transcript_end')finalizeStreamingTurn();
    if(d.type==='caller_activity'){
      // suppressed to prevent glitchy flashing
    }
    if(d.type==='state_updated'){
      if(d.message){message(d.message);if(/mailbox|purged|permanently deleted|auto-binned|disconnected/i.test(d.message)){const cs=$('#call-status');if(cs)cs.textContent=d.message;}}
      void refresh();
    }
    if(d.type==='queue'){
      updateQueueUI(d.queue);
      if(d.message)message(d.message);
      // A queue-launched Duo pair starts server-side; refresh now so the
      // monitor and 1/2 toggle pick up both lines immediately instead of
      // waiting for the 15s poll (the "toggle sometimes missing" window).
      void refresh();
    }
    if(d.type==='transcript'){
      const current=callViews.get(callId)||{};
      const targetPhone=savedCases.find(item=>item.id===(d.caseId||current.caseId))?.phone||d.phone||current.phone;
      appendTranscript(d,{targetPhone});
    }
    if(['status','mode','transcript'].includes(d.type)){
      const current=callViews.get(callId)||{};
      showCallState({...current,...d,id:callId,status:d.callStatus||current.status,callStatus:d.callStatus||current.callStatus,activity:d.activity??(d.type==='status'?d.status:current.activity)});
      checkDuoStuckCondition(callId,d);
    }
    if(d.type==='ended'){
      endedCallIds.add(callId);
      // Let already-scheduled monitor audio drain (Andrew, Dec 12, 2026):
      // clearAudio() here cut the tail of a completed voicemail clip.
      // Only the caller track stops; the persona tail plays out.
      clearAudio('caller');
      stopRingback();
      if(audioEnabled)void hangupTone();
      const text=d.reason||(d.status==='completed'?'Call completed.':'Call ended: '+(d.status||'completed'));
      const isDrop=d.status==='failed'||(d.duration<=2&&d.status==='completed');
      const isMailboxFull=/\bmailbox\s+is\s+full\b/i.test(d.reason||'')||/\bremote mailbox is full\b/i.test(d.reason||'');
      if(isMailboxFull){
        if(repeatQueue.timer){clearTimeout(repeatQueue.timer);repeatQueue.timer=null;}
        repeatQueue.remaining=0;
        // Name the deleted case (Andrew, Dec 15, 2026): the carousel
        // advances to the next case, which can carry a near-identical
        // label, so a generic banner left him unsure whether the case
        // on screen was the full-mailbox one or its lookalike neighbor.
        const purgedLabel=d.label||'Target';
        message(`🎯 ${purgedLabel} mailbox is full — case permanently deleted, auto-calling stopped. The carousel now shows the next case.`);
        {const cs=$('#call-status');if(cs)cs.textContent=`🎯 ${purgedLabel} mailbox filled — case permanently deleted, queue stopped. Next case shown.`;}
      }else{
        message(text,isDrop||d.status==='busy');
      }
      if(d.queue)updateQueueUI(d.queue);
      if(callId===active&&activeDuoPartnerId&&!endedCallIds.has(activeDuoPartnerId)){
        const nextId=activeDuoPartnerId;
        activeDuoPartnerId=null;
        message(`Duo line finished (${text}). Switching monitor to partner line…`);
        disconnect({keepAiTail:true});
        active=nextId;
        $('#transcript')?.replaceChildren();
        connect();
        updateDuoUI();
        void refresh();
        return;
      }
      if(callId===activeDuoPartnerId){
        activeDuoPartnerId=null;
        updateDuoUI();
      }
      showCallState({...d,id:callId,ended:true});
      // Unlock Call Target immediately (Andrew, Dec 14, 2026): refresh()
      // raced the server still listing the call active, leaving the button
      // disabled/gray until the 15s poll or a page refresh.
      if(!d.queue?.active){callInMotion=false;renderWagon();}
      for(const ms of [600,1800,3500])setTimeout(()=>void refresh(),ms);
      if(callId===active)active=null;
      const sp=$('#session-pill');
      const cs=$('#call-status');
      if(isDrop){
        if(sp){sp.textContent='Carrier Intercept';sp.className='pill amber';}
        if(cs)cs.textContent='⚠️ Announcement: Number disconnected or out of service';
        speakInactiveNotice(()=>{
          if(sp){sp.textContent='Call ended';sp.className='pill slate';}
          if(cs)cs.textContent='Call completed. Choose a saved case to call.';
          refresh();
        });
      }else{
        if(cs)cs.textContent=text;
        if(sp){sp.textContent='Call ended';sp.className='pill slate';}
        refresh();
      }
    }
  };
}

function disconnect({keepAiTail=false}={}){clearTimeout(reconnectTimer);if(keepAiTail)clearAudio('caller');else clearAudio();stopRingback();lastAudioAt=0;if(!keepAiTail)lastScheduledAt=0;if(ws){ws.onclose=null;ws.onmessage=null;ws.close();ws=null;}}
function decode(u){u=(~u)&255;const n=(((u&15)<<3)+132)<<((u>>4)&7);return ((u&128)?132-n:n-132)/32768;}
let keepAliveNode=null;
function ensureKeepAlive(){
  if(!audioEnabled||!audioContext||audioContext.state!=='running'||keepAliveNode)return;
  try{
    const buf=audioContext.createBuffer(1,audioContext.sampleRate*2,audioContext.sampleRate);
    keepAliveNode=audioContext.createBufferSource();
    keepAliveNode.buffer=buf;keepAliveNode.loop=true;
    const g=audioContext.createGain();g.gain.value=0;
    keepAliveNode.connect(g);g.connect(audioContext.destination);
    keepAliveNode.start(0);
  }catch{}
}
function stopKeepAlive(){
  if(keepAliveNode){try{keepAliveNode.stop();keepAliveNode.disconnect();}catch{}keepAliveNode=null;}
}

function updateAudioHealth(){
  $('#enable-audio').textContent=audioEnabled?'Sound on':'Sound off';$('#enable-audio').setAttribute('aria-checked',String(audioEnabled));
  // Test sound availability (Andrew, Dec 8, 2026): locked while a test
  // is playing (one-shot), and locked during a live call when Sound is
  // ON (you are listening to the call). With Sound OFF it stays usable
  // even mid-call -- the test plays through the analyser tap.
  const tView=active?callViews.get(active):null;
  const callLive=!!tView&&['in-progress','ringing','Connected'].includes(tView.callStatus||tView.status);
  // Andrew's rule (Dec 8, 2026; supersedes the same-day analyser-tap
  // exception above): Test Sound is pressable only when Sound is ON, no
  // test is playing, and no call is live. With Sound OFF it stays locked,
  // so an accidental tap cannot fire a silent test.
  $('#test-sound').disabled=testSoundPlaying||!audioEnabled||callLive;
  $('#test-sound').title=audioEnabled?'':'Turn Sound on to use Test Sound';
}

function buildMonitorGraph(initialGain){
  monitorGain=audioContext.createGain();monitorGain.gain.value=initialGain;
  monitorCompressor=audioContext.createDynamicsCompressor();
  monitorCompressor.threshold.value=-16;monitorCompressor.knee.value=12;
  monitorCompressor.ratio.value=16;monitorCompressor.attack.value=0.002;monitorCompressor.release.value=0.18;
  monitorAnalyser=audioContext.createAnalyser();
  monitorGain.connect(monitorCompressor);monitorCompressor.connect(monitorAnalyser);monitorAnalyser.connect(audioContext.destination);
}
async function audioReady({gesture=false}={}){
  if(!audioEnabled){updateAudioHealth();return false;}
  try{
    if(!audioContext||audioContext.state==='closed'){
      const Constructor=window.AudioContext||window.webkitAudioContext;
      audioContext=new Constructor({latencyHint:'interactive'});
      buildMonitorGraph(MONITOR_GAIN);
      audioContext.onstatechange=()=>{updateAudioHealth();if(audioContext?.state==='running')ensureKeepAlive();};
    }
    if(gesture){
      try{
        const p=$('#ios-silent-player');
        if(p&&p.paused)p.play().catch(()=>{});
      }catch{}
      try{if(navigator.audioSession)navigator.audioSession.type='playback';}catch{}
      // Starting a source in the actual click/tap handler unlocks older iOS audio.
      const unlock=audioContext.createBufferSource();unlock.buffer=audioContext.createBuffer(1,1,22050);unlock.connect(monitorGain);unlock.start(0);
      unlock.onended=()=>unlock.disconnect();
    }
    if(audioContext.state!=='running'){
      if(!audioResumePromise)audioResumePromise=Promise.race([audioContext.resume(),new Promise(resolve=>setTimeout(resolve,1200))]).finally(()=>{audioResumePromise=null;});
      await audioResumePromise;
    }
    if(audioContext.state==='running'){
      ensureKeepAlive();
      for(const track of Object.keys(audioQueue))if(audioQueue[track]?.length)flushAudio(track);
    }
    updateAudioHealth();return audioContext.state==='running';
  }catch(e){return false;}
}
let audioRebuilding=false;
// Hard recovery for a wedged audio graph. iOS can strand an AudioContext in
// 'interrupted'/'suspended' after the tab is backgrounded, and resume() alone
// does not always restart it: the page's silent player keeps the audio
// session alive (other apps' music ducks, the tab shows a speaker icon) yet
// no call audio is heard. A brand-new AudioContext created inside a user
// gesture always starts, so rebuilding the whole graph is the guaranteed
// recovery path; recoverMonitorAudio() falls back to it whenever a plain
// resume does not reach 'running'.
async function rebuildAudioGraph(){
  if(audioRebuilding||!audioEnabled)return false;
  audioRebuilding=true;
  try{
    stopKeepAlive();clearAudio();
    const old=audioContext;
    audioContext=null;monitorGain=null;monitorCompressor=null;monitorAnalyser=null;audioResumePromise=null;
    playTimes={};audioQueue={};
    for(const k of Object.keys(queueTimers))clearTimeout(queueTimers[k]);
    queueTimers={};
    if(old&&old.state!=='closed'){try{await old.close();}catch{}}
    return await audioReady({gesture:true});
  }finally{audioRebuilding=false;}
}
async function recoverMonitorAudio(){
  const ready=await audioReady({gesture:true});
  if(ready)return true;
  return rebuildAudioGraph();
}
// A backgrounded tab can leave the monitor WebSocket half-open: it looks
// connected but no audio or transcript ever arrives again. On return, if a
// call is live and the socket is closed or has been silent too long, bounce
// it so the server re-snapshots and audio flows again.
function recoverMonitorSocket(){
  if(!active)return;
  const view=callViews.get(active)||{};
  const live=['in-progress','ringing','Connected'].includes(view.callStatus||view.status);
  if(!live)return;
  if(!ws||ws.readyState!==WebSocket.OPEN||Date.now()-lastMonitorMessageAt>10000){disconnect();connect();}
}
const soundBuffers={};
async function loadSoundBuffer(url){
  if(soundBuffers[url])return soundBuffers[url];
  const res=await fetch(url);if(!res.ok)throw new Error('sound fetch failed: '+url);
  const buf=await audioContext.decodeAudioData(await res.arrayBuffer());
  soundBuffers[url]=buf;return buf;
}
async function playSoundFile(url,volume,{onEnded=null,tapAnalyser=false}={}){
  if(!audioContext||audioContext.state!=='running')return false;
  try{
    const buf=await loadSoundBuffer(url);
    const src=audioContext.createBufferSource();src.buffer=buf;
    const g=audioContext.createGain();g.gain.value=volume;
    src.connect(g);g.connect(tapAnalyser&&monitorAnalyser?monitorAnalyser:(monitorGain||audioContext.destination));
    src.start();src.onended=()=>{try{src.disconnect();g.disconnect();}catch{} if(onEnded)onEnded();};
    return true;
  }catch{return false;}
}
async function testLiveSound(onDone){
  if(!audioContext){if(onDone)onDone();return;}
  if(audioContext.state!=='running'){updateAudioHealth();if(onDone)onDone();return;}
  // The default test sound is the recorded effect in sounds/ (Andrew's
  // pick, Dec 8, 2026), baked at 60% volume and played at 0.9 gain
  // (playback raised +50% Dec 8 and again +50% Dec 14, 2026, to
  // TEST_SOUND_GAIN=1.35); the
  // synthesized tone below remains
  // as the fallback if the file cannot be loaded or decoded. It plays
  // through the analyser tap, so it stays audible when Sound is off
  // (monitor bus muted) -- Test sound must work with Sound off, even
  // during a call (Andrew's rule, Dec 8, 2026).
  if(await playSoundFile('/sounds/test-sound.mp3',TEST_SOUND_GAIN,{tapAnalyser:true,onEnded:onDone}))return;
  const t0=audioContext.currentTime+0.03;
  const master=audioContext.createGain();master.gain.value=1.2;
  const shaper=audioContext.createWaveShaper();const curve=new Float32Array(256);for(let i=0;i<256;i++){const x=i/128-1;curve[i]=Math.tanh(2.4*x);}shaper.curve=curve;
  const filter=audioContext.createBiquadFilter();filter.type='lowpass';filter.Q.value=1.2;
  filter.frequency.setValueAtTime(1600,t0);filter.frequency.exponentialRampToValueAtTime(700,t0+0.9);
  master.connect(shaper);shaper.connect(filter);filter.connect(monitorGain||audioContext.destination);
  // Single clean test tone (Andrew's call, Dec 8, 2026): one continuous
  // burst with a smooth swell and decay. The previous recipe played two
  // short bursts with a sputtering gain curve, which read as a stutter
  // instead of one sustained tone.
  const dur=0.9;
  const g=audioContext.createGain();g.connect(master);
  g.gain.setValueAtTime(0.0001,t0);
  g.gain.exponentialRampToValueAtTime(0.5,t0+0.08);
  g.gain.setValueAtTime(0.5,t0+dur-0.25);
  g.gain.exponentialRampToValueAtTime(0.0001,t0+dur);
  const o=audioContext.createOscillator();o.type='sawtooth';
  o.frequency.setValueAtTime(205,t0);o.frequency.exponentialRampToValueAtTime(110,t0+dur);
  const sub=audioContext.createOscillator();sub.type='square';
  sub.frequency.setValueAtTime(205/2,t0);sub.frequency.exponentialRampToValueAtTime(110/2,t0+dur);
  const sg=audioContext.createGain();sg.gain.value=0.3;sub.connect(sg);sg.connect(g);
  o.connect(g);
  o.start(t0);sub.start(t0);o.stop(t0+dur+0.05);sub.stop(t0+dur+0.05);
  setTimeout(()=>{try{o.disconnect();sub.disconnect();g.disconnect();}catch{}},(dur+0.4)*1000+1200);
  setTimeout(()=>{try{master.disconnect();shaper.disconnect();filter.disconnect();}catch{}},2600);
  if(onDone)setTimeout(onDone,1600);
}
$('#enable-audio').onclick=()=>{
  audioEnabled=!audioEnabled;
  try{localStorage.setItem('scam-monitor-sound',audioEnabled?'on':'off');}catch{}
  if(audioEnabled){
    if(monitorGain)monitorGain.gain.value=MONITOR_GAIN;
    void recoverMonitorAudio().then(()=>{if(active&&(callViews.get(active)?.callStatus||callViews.get(active)?.status)==='ringing')startRingback();});
  }else{
    if(monitorGain)monitorGain.gain.value=0;
    stopKeepAlive();
    try{const p=$('#ios-silent-player');if(p&&!p.paused)p.pause();}catch{}
    clearAudio();stopRingback();lastAudioAt=0;lastScheduledAt=0;
    if(audioContext&&audioContext.state==='running')void audioContext.suspend().catch(()=>{});
    try{if(navigator.audioSession)navigator.audioSession.type='auto';}catch{}
  }
  updateAudioHealth();
};
async function testAudioReady(){
  if(audioEnabled)return recoverMonitorAudio();
  // Sound off: build/resume the graph just so the test can play through
  // the analyser tap; the monitor bus itself stays muted (gain 0), so
  // call audio remains off.
  try{
    if(!audioContext||audioContext.state==='closed'){
      const Constructor=window.AudioContext||window.webkitAudioContext;
      audioContext=new Constructor({latencyHint:'interactive'});
      buildMonitorGraph(0);
      audioContext.onstatechange=()=>{updateAudioHealth();};
    }
    if(monitorGain)monitorGain.gain.value=0;
    if(audioContext.state!=='running')await audioContext.resume();
    return audioContext.state==='running';
  }catch{return false;}
}
$('#test-sound').onclick=()=>{void (async()=>{
  // One-shot (Andrew, Dec 8, 2026): a press locks the button until the
  // sound has finished playing -- no spamming it, desktop or mobile.
  if(testSoundPlaying)return;
  const btn=$('#test-sound');
  const ready=await testAudioReady();
  if(!ready){updateAudioHealth();return;}
  testSoundPlaying=true;btn.disabled=true;
  const done=()=>{if(!testSoundPlaying)return;testSoundPlaying=false;updateAudioHealth();};
  await testLiveSound(done);
  // Self-check: the test tone routes through monitorAnalyser, so a graph
  // wedged in the state where the context claims 'running' but nothing
  // is audible leaves the analyser flat. Detect that, rebuild the graph
  // once, and replay -- Test Sound becomes its own recovery, no server
  // restart needed. (Andrew's report, Dec 8, 2026.)
  if(monitorAnalyser){
    await new Promise(r=>setTimeout(r,300));
    if(monitorAnalyser){
      const buf=new Float32Array(monitorAnalyser.fftSize);monitorAnalyser.getFloatTimeDomainData(buf);
      let peak=0;for(const v of buf)peak=Math.max(peak,Math.abs(v));
      if(peak<0.005){const ok=await rebuildAudioGraph();if(ok)await testLiveSound(done);}
    }
  }
  setTimeout(done,6000);
})();};


let audioQueue={},queueTimers={};
function clearAudio(track){
  if(!track||track==='ai'){for(const cap of [...aiCaptionQueue])finishCaption(cap);aiCaptionQueue=[];}
  for(const n of nodes)if(!track||n.track===track){try{n.stop();}catch{}nodes.delete(n);}
  if(track){
    delete playTimes[track];delete audioQueue[track];
    if(queueTimers[track]){clearTimeout(queueTimers[track]);delete queueTimers[track];}
  }else{
    playTimes={};audioQueue={};
    for(const k of Object.keys(queueTimers))clearTimeout(queueTimers[k]);
    queueTimers={};
  }
}

function play(payload,track){
  if(!audioEnabled||!payload)return;
  if(!audioQueue[track])audioQueue[track]=[];
  const raw=atob(payload);
  for(let i=0;i<raw.length;i++)audioQueue[track].push(raw.charCodeAt(i));
  // Caller audio arrives as 20ms mu-law frames. Flushing every ~30ms made
  // tiny 8kHz buffers that the browser resamples independently, so filter
  // state reset at every boundary -- periodic crackle on pure tones (the
  // Google Voice beep especially). Accumulate 160ms caller buffers; the
  // 170ms timer only flushes a held tail. AI audio is already paced into
  // 100ms chunks server-side and flushes immediately.
  if(audioQueue[track].length>=(track==='caller'?1280:640)||track==='ai'){
    flushAudio(track);
  }else if(!queueTimers[track]){
    queueTimers[track]=setTimeout(()=>flushAudio(track),170);
  }
}

function flushAudio(track){
  if(!audioEnabled){delete audioQueue[track];return;}
  if(queueTimers[track]){clearTimeout(queueTimers[track]);delete queueTimers[track];}
  const bytes=audioQueue[track];
  if(!bytes||!bytes.length)return;
  if(!audioContext||audioContext.state!=='running'){
    // Keep a bounded queue until a user gesture resumes mobile monitor audio.
    if(bytes.length>40000)audioQueue[track]=bytes.slice(-40000);
    void audioReady();return;
  }
  audioQueue[track]=[];
  if(track==='ai')attributeAiAudio(bytes.length);
  const b=audioContext.createBuffer(1,bytes.length,8000),pcm=b.getChannelData(0);
  for(let i=0;i<bytes.length;i++)pcm[i]=decode(bytes[i]);
  const n=audioContext.createBufferSource();
  n.buffer=b;
  n.track=track;
  n.connect(monitorGain||audioContext.destination);
  lastScheduledAt=Date.now();updateAudioHealth();
  const now=audioContext.currentTime;
  let t=playTimes[track]||0;
  if(t<now){
    // Start/underrun: 90ms of jitter headroom (was 45ms, which underran
    // again on the next late frame) and a 4ms fade-in so resuming after a
    // gap does not click.
    t=now+0.09;
    const fade=Math.min(32,pcm.length);for(let i=0;i<fade;i++)pcm[i]*=i/fade;
  }
  // Never drop scheduled buffers to resync (Andrew, Dec 11-12, 2026): the
  // old >3s drift drop truncated persona lines, then caller/voicemail
  // audio, mid-clip. A lagging monitor that plays everything late beats
  // one that cuts; the schedule drains on its own between calls.
  playTimes[track]=t+b.duration;
  nodes.add(n);
  n.__startAt=t;
  n.onended=()=>nodes.delete(n);
  n.start(t);
}

async function control(action){return api('/api/call/control',{method:'POST',body:JSON.stringify({id:active,action})});}
window.addEventListener('keydown',e=>{
  if(['INPUT','TEXTAREA','SELECT'].includes(document.activeElement?.tagName))return;
  const key=e.key;
  if(active){
    if(/^[0-9*#]$/.test(key)){
      e.preventDefault();
      void sendDtmfDigits(key);
    }
  }else{
    if(key==='1'){
      e.preventDefault();
      if(savedCases.length&&savedCases[currentWagonIndex]){
        triggerCallForCase(savedCases[currentWagonIndex].id);
      }
    }else if(key==='ArrowLeft'){
      e.preventDefault();
      setWagonIndex(currentWagonIndex-1);
    }else if(key==='ArrowRight'){
      e.preventDefault();
      setWagonIndex(currentWagonIndex+1);
    }
  }
});


$('#wagon-track')?.addEventListener('click',e=>{
  if(e.target.closest('.step-count-input'))return;
  const dec=e.target.closest('.step-dec');
  if(dec){const id=dec.dataset.id;const step=isDirectVm(id)?2:1;setRepeatCount(id,getRepeatCount(id)-step);return;}
  const inc=e.target.closest('.step-inc');
  if(inc){const id=inc.dataset.id;const step=isDirectVm(id)?2:1;setRepeatCount(id,getRepeatCount(id)+step);return;}
  const vm=e.target.closest('.vm-mode-btn');
  if(vm){toggleDirectVm(vm.dataset.id);return;}
  const edit=e.target.closest('.case-edit');if(edit){editCase(edit.dataset.id);return;}
  const delBtn=e.target.closest('.case-del');
  if(delBtn){
    action(async()=>{
      await archiveCase(delBtn.dataset.id);
    });
    return;
  }
  const callBtn=e.target.closest('.wagon-call-btn');
  if(callBtn){
    triggerCallForCase(callBtn.dataset.id);
    return;
  }
  const card=e.target.closest('.wagon-card');
  if(card&&card.dataset.index!==undefined){
    setWagonIndex(Number(card.dataset.index));
  }
});
$('#wagon-track')?.addEventListener('focusin',e=>{
  const input=e.target.closest('.step-count-input');
  if(!input)return;
  if(window.innerWidth<=800){input.blur();return;}
  input.select();
});
$('#wagon-track')?.addEventListener('input',e=>{
  const input=e.target.closest('.step-count-input');
  if(!input||window.innerWidth<=800)return;
  let digits=input.value.replace(/\D/g,'').slice(0,2);
  if(digits&&Number(digits)>40)digits='40';
  if(input.value!==digits)input.value=digits;
});
const commitStepperInput=input=>{
  if(!input||window.innerWidth<=800)return;
  const id=input.dataset.id;
  const digits=input.value.replace(/\D/g,'');
  const target=digits?Number(digits):getRepeatCount(id);
  setRepeatCount(id,target);
  input.value=String(getRepeatCount(id));
};
$('#wagon-track')?.addEventListener('change',e=>{
  const input=e.target.closest('.step-count-input');
  if(input)commitStepperInput(input);
});
$('#wagon-track')?.addEventListener('focusout',e=>{
  const input=e.target.closest('.step-count-input');
  if(input)commitStepperInput(input);
});
$('#wagon-track')?.addEventListener('keydown',e=>{
  const input=e.target.closest('.step-count-input');
  if(!input||window.innerWidth<=800)return;
  if(e.key==='Enter'){e.preventDefault();commitStepperInput(input);input.blur();}
  else if(e.key==='Escape'){e.preventDefault();input.value=String(getRepeatCount(input.dataset.id));input.blur();}
});

function updateWagonSelection(){
  $('#wagon-track')?.querySelectorAll('.wagon-card').forEach(card=>card.classList.toggle('active',Number(card.dataset.index)===currentWagonIndex));
  if(!active&&savedCases[currentWagonIndex]){
    updateActiveCaseBar(savedCases[currentWagonIndex]);
    renderCaseCallPanel();
  }
}

function bindSnappyCarousel({trackSelector,indexAttr,getIndex,setIndex,scrollToIndex,updateSelection}){
  const track=$(trackSelector);
  if(!track)return;
  let touchActive=false,touchStartX=0,touchStartY=0,touchStartTime=0,startScrollLeft=0,startSlotIndex=-1,gestureLockSlot=null,scrollTimer=null;
  let wheelAccum=0,wheelAccumY=0,wheelLastAt=0,wheelStepped=false,animatingUntil=0,wheelLockUntil=0,wheelPeak=0,wheelPrevAbs=0,wheelDecayed=false;
  const getSlots=()=>[...track.querySelectorAll('.wagon-card')];
  const findNearestSlot=(slots,centerX)=>{
    let bestIdx=-1,bestDist=Infinity;
    slots.forEach((card,idx)=>{
      const rect=card.getBoundingClientRect(),delta=Math.abs(rect.left+rect.width/2-centerX);
      if(delta<bestDist){bestDist=delta;bestIdx=idx;}
    });
    return {slotIndex:bestIdx,card:slots[bestIdx]||null,distance:bestDist};
  };
  const settle=()=>{
    if(touchActive||!track.clientWidth)return;
    // A locked gesture settles only once its own smooth scroll has landed.
    // An early scroll-event settle would consume the lock mid-animation and
    // snap to whatever card happens to be nearest the center.
    if(gestureLockSlot!==null&&performance.now()<animatingUntil){clearTimeout(scrollTimer);scrollTimer=setTimeout(settle,animatingUntil-performance.now()+40);return;}
    const slots=getSlots();
    if(!slots.length)return;
    let card,distance=0;
    const lockedSlot=gestureLockSlot;
    gestureLockSlot=null;
    if(lockedSlot!==null&&slots[lockedSlot]){
      card=slots[lockedSlot];
      const center=track.getBoundingClientRect().left+track.clientWidth/2;
      const rect=card.getBoundingClientRect();
      distance=Math.abs(rect.left+rect.width/2-center);
    }else{
      const center=track.getBoundingClientRect().left+track.clientWidth/2;
      const found=findNearestSlot(slots,center);
      card=found.card;distance=found.distance;
    }
    if(!card)return;
    setIndex(Number(card.dataset[indexAttr]));
    updateSelection();
    // Real end cards have a neighboring copy, so the gesture never hits a scroll edge.
    // After the copy settles, recenter on its identical real card without animation.
    if(card.dataset.clone){
      scrollToIndex('instant');
    }else if(distance>2){
      animateTrackScroll(track,getCardCenterOffset(track,card),260);
    }
  };
  // One gesture, one step — and the step actually moves the view. (The old
  // wheel path only mutated the index state: nothing scrolled, so the step
  // was invisible, and a later settle or render silently discarded it or
  // compounded several into a jump. That was the borked swipe.)
  const stepCarousel=(dir,slots)=>{
    const logical=[...new Set(slots.filter(s=>!s.dataset.clone).map(s=>Number(s.dataset[indexAttr])))].sort((a,b)=>a-b);
    if(!logical.length)return;
    let pos=logical.indexOf(getIndex());if(pos<0)pos=0;
    const target=logical[(pos+dir+logical.length)%logical.length];
    setIndex(target);updateSelection();
    const copies=slots.filter(s=>Number(s.dataset[indexAttr])===target);
    const real=copies.find(s=>!s.dataset.clone);
    if(!real)return;
    const card=copies.reduce((best,c)=>
      Math.abs(getCardCenterOffset(track,c)-track.scrollLeft)<Math.abs(getCardCenterOffset(track,best)-track.scrollLeft)?c:best,copies[0]);
    gestureLockSlot=slots.indexOf(card);
    animatingUntil=performance.now()+360;
    wheelLockUntil=performance.now()+500;
    clearTimeout(scrollTimer);
    animateTrackScroll(track,getCardCenterOffset(track,card),340);
    scrollTimer=setTimeout(settle,400);
  };
  track.addEventListener('wheel',e=>{
    const slots=getSlots();
    if(slots.length<=1)return;
    const now=performance.now();
    // One swipe, one case (Andrew's desktop retest, Dec 14, 2026): a tiny
    // trackpad swipe flew through many cases and a later swipe sometimes
    // locked up entirely. Causes: sparse momentum events each re-armed the
    // old 220ms gesture window and stepped again, diagonal events escaped
    // preventDefault and native-scrolled the track with momentum, and a
    // momentum tail kept extending the gesture so the next deliberate
    // swipe was swallowed as part of it.
    // Fixes: normalize deltaMode (line/page wheels), own diagonal
    // gestures, require a 450ms quiet gap to re-arm after a step, enforce
    // a 500ms minimum between steps (a gesture that crosses the threshold
    // during lockout is consumed, never fired late), and re-arm early on
    // a fresh impulse (delta decayed, then jumps) or a direction reversal
    // so a deliberate next swipe is not eaten by the momentum tail.
    const unit=e.deltaMode===1?16:e.deltaMode===2?track.clientWidth:1;
    const dx=e.deltaX*unit,dy=e.deltaY*unit,adx=Math.abs(dx);
    if(wheelStepped&&wheelPeak>0&&adx<Math.max(3,wheelPeak*0.15))wheelDecayed=true;
    const newImpulse=wheelStepped&&wheelDecayed&&adx>=12&&adx>wheelPrevAbs*2.5;
    const reversal=wheelStepped&&wheelAccum!==0&&Math.sign(dx)!==Math.sign(wheelAccum)&&adx>=28&&now>=wheelLockUntil;
    if(newImpulse||reversal||now-wheelLastAt>(wheelStepped?450:220)){
      wheelAccum=0;wheelAccumY=0;wheelStepped=false;wheelPeak=0;wheelDecayed=false;
    }
    wheelLastAt=now;wheelPrevAbs=adx;wheelPeak=Math.max(wheelPeak,adx);
    wheelAccum+=dx;wheelAccumY+=dy;
    const ax=Math.abs(wheelAccum),ay=Math.abs(wheelAccumY);
    if(Math.max(ax,ay)<2)return;
    // Clearly vertical gestures belong to the page. Diagonal ones are the
    // carousel's: letting their horizontal component native-scroll is what
    // flung the track through cases on momentum.
    if(ay>ax*1.4)return;
    e.preventDefault();
    if(wheelStepped)return;
    if(ax>=28){
      wheelStepped=true;
      if(now>=wheelLockUntil)stepCarousel(Math.sign(wheelAccum),slots);
    }
  },{passive:false});
  track.addEventListener('touchstart',e=>{
    if(e.touches.length!==1)return;
    cancelTrackAnimation(track);
    clearTimeout(scrollTimer);
    touchActive=true;
    gestureLockSlot=null;
    touchStartX=e.touches[0].clientX;
    touchStartY=e.touches[0].clientY;
    touchStartTime=performance.now();
    startScrollLeft=track.scrollLeft;
    const slots=getSlots(),center=track.getBoundingClientRect().left+track.clientWidth/2;
    startSlotIndex=findNearestSlot(slots,center).slotIndex;
  },{passive:true});
  track.addEventListener('touchmove',()=>{
    if(!touchActive||startSlotIndex<0)return;
    const slots=getSlots();
    const stride=slots.length>1?Math.abs(slots[1].offsetLeft-slots[0].offsetLeft):(track.clientWidth||300);
    const minLeft=startScrollLeft-stride,maxLeft=startScrollLeft+stride;
    if(track.scrollLeft<minLeft)track.scrollLeft=minLeft;
    else if(track.scrollLeft>maxLeft)track.scrollLeft=maxLeft;
  },{passive:true});
  const onTouchEnd=e=>{
    if(!touchActive)return;
    touchActive=false;
    const slots=getSlots();
    if(!slots.length)return;
    const dx=track.scrollLeft-startScrollLeft;
    const touch=e.changedTouches?.[0];
    const fingerDx=touch?touchStartX-touch.clientX:0;
    const fingerDy=touch?Math.abs(touch.clientY-touchStartY):0;
    const gestureDx=Math.abs(dx)>6?dx:(Math.abs(fingerDx)>fingerDy?fingerDx:0);
    const dt=Math.max(1,performance.now()-touchStartTime);
    const stride=slots.length>1?Math.abs(slots[1].offsetLeft-slots[0].offsetLeft):(track.clientWidth||300);
    if(startSlotIndex>=0&&Math.abs(gestureDx)>10){
      const crossedEnough=Math.abs(gestureDx)>=Math.min(40,stride*0.14)||Math.abs(gestureDx)/dt>=0.25;
      const targetSlotIdx=crossedEnough
        ?Math.max(0,Math.min(slots.length-1,startSlotIndex+Math.sign(gestureDx)))
        :startSlotIndex;
      const targetCard=slots[targetSlotIdx];
      if(targetCard){
        gestureLockSlot=targetSlotIdx;
        clearTimeout(scrollTimer);
        const targetLeft=getCardCenterOffset(track,targetCard);
        if(Math.abs(track.scrollLeft-targetLeft)<=1){
          settle();
        }else{
          animatingUntil=performance.now()+320;
          animateTrackScroll(track,targetLeft,300);
          scrollTimer=setTimeout(settle,360);
        }
        return;
      }
    }
    if(startSlotIndex>=0)gestureLockSlot=startSlotIndex;
    clearTimeout(scrollTimer);
    scrollTimer=setTimeout(settle,80);
  };
  track.addEventListener('touchend',onTouchEnd,{passive:true});
  track.addEventListener('touchcancel',onTouchEnd,{passive:true});
  track.addEventListener('scroll',()=>{
    if(touchActive)return;
    // Always (re)schedule settle, even with a gesture lock held: if the
    // step timer was cleared by a rerender or another gesture, the lock
    // must still expire instead of wedging the carousel (Dec 14, 2026).
    clearTimeout(scrollTimer);
    const wait=gestureLockSlot!==null?Math.max(90,animatingUntil-performance.now()+40):90;
    scrollTimer=setTimeout(settle,wait);
  },{passive:true});
  track.addEventListener('scrollend',()=>{
    if(touchActive)return;
    clearTimeout(scrollTimer);
    settle();
  },{passive:true});
}

bindSnappyCarousel({
  trackSelector:'#wagon-track',
  indexAttr:'index',
  getIndex:()=>currentWagonIndex,
  setIndex:idx=>{currentWagonIndex=idx;},
  scrollToIndex:scrollWagon,
  updateSelection:updateWagonSelection
});
window.addEventListener('resize',()=>{scrollWagon('instant');scrollTrash('instant');syncStepperEditability();});

async function archiveCase(id){
  const item=savedCases.find(c=>c.id===id);if(!item)return;
  await api('/api/cases/'+id,{method:'DELETE'});
  await refresh();message('Moved case to inactive numbers',false,{undoCase:item});
}
$('#undo-remove').onclick=()=>action(async()=>{
  const item=lastRemovedCase;if(!item)return;
  try{
    await api('/api/cases/'+item.id+'/restore',{method:'POST'});
    await refresh({selectCaseId:item.id});message('Restored case to active numbers');
  }catch(e){message(e.message,true,{undoCase:item});}
});

let caseOcrRevision=0,scanningCaseImage=false;
function syncCaseInputMode(){
  const mobile=window.innerWidth<=800;
  document.querySelectorAll('.case-manual-fields input, .case-manual-fields textarea').forEach(el=>{
    if(el.dataset.origRequired===undefined)el.dataset.origRequired=el.required?'1':'0';
    el.required=!mobile&&el.dataset.origRequired==='1';
    if(el.name==='reason')el.setCustomValidity(mobile?'':contextProblem(el.value)||'');
  });
}
syncCaseInputMode();
window.addEventListener('resize',syncCaseInputMode,{passive:true});

function setOcrStatus(text,isError=false){
  const el=$('#ocr-case-status');
  if(!el)return;
  if(!text){el.hidden=true;el.textContent='';el.classList.remove('is-error');return;}
  el.hidden=false;
  el.textContent=text;
  el.classList.toggle('is-error',Boolean(isError));
}

function updateOcrSourceUI(){
  const srcEl=$('#case-source-input'),btn=$('#ocr-source-toggle'),phoneEl=$('#ocr-preview-phone');
  const isReddit=srcEl?.value==='reddit';
  if(btn){
    btn.textContent=isReddit?'Reddit (Orange)':'Direct / Other (Green)';
    btn.classList.toggle('is-reddit',isReddit);
  }
  if(phoneEl)phoneEl.classList.toggle('is-reddit',isReddit);
}

function renderOcrPreview(data){
  const preview=$('#ocr-case-preview');
  if(!preview)return;
  preview.hidden=false;
  const form=$('#case-form');
  const phone=data.phone||'';
  if(form){
    form.elements.scam_target_phone.value=phone;
    form.elements.label.value=data.label||'';
    form.elements.reason.value=data.reason||'';
    form.elements.reason.setCustomValidity(window.innerWidth<=800?'':contextProblem(form.elements.reason.value)||'');
    updateContextHint(form.elements.reason.value);
    if(form.elements.source)form.elements.source.value=data.fromReddit?'reddit':'';
  }
  const phoneEl=$('#ocr-preview-phone');
  if(phoneEl)phoneEl.textContent=data.phoneCandidates?.[0]?.display||phone||'No phone # found';
  const titleEl=$('#ocr-preview-title');
  if(titleEl)titleEl.textContent=data.label||'';
  const reasonEl=$('#ocr-preview-reason');
  if(reasonEl)reasonEl.textContent=data.reason||'';
  const badge=$('#ocr-desc-badge');
  if(badge)badge.hidden=!data.generatedDescription;
  const choices=$('#ocr-phone-choices');
  if(choices){
    const cands=data.phoneCandidates||[];
    if(cands.length>1){
      choices.hidden=false;
      choices.innerHTML=cands.map((c,i)=>`<button type="button" class="ocr-phone-chip ${i===0?'active':''}" data-phone="${esc(c.phone)}" data-display="${esc(c.display||c.phone)}">${esc(c.display||c.phone)}</button>`).join('');
    }else{
      choices.hidden=true;
      choices.innerHTML='';
    }
  }
  updateOcrSourceUI();
}

function resetCaseForm(){
  caseOcrRevision++;scanningCaseImage=false;$('#save-case').disabled=false;
  $('#pick-case-image').disabled=false;
  editingCaseId=null;$('#case-form').reset();$('#case-form-title').textContent='Add a case';$('#save-case').textContent='Save case →';$('#cancel-edit').hidden=true;
  if($('#case-source-input'))$('#case-source-input').value='';
  if($('#case-image-input'))$('#case-image-input').value='';
  if($('#ocr-case-preview'))$('#ocr-case-preview').hidden=true;
  setOcrStatus('');
  $('#case-form textarea').setCustomValidity('');
  updateContextHint('');
}
function editCase(id){
  const item=savedCases.find(c=>c.id===id);if(!item)return;
  caseOcrRevision++;scanningCaseImage=false;$('#save-case').disabled=false;
  $('#pick-case-image').disabled=false;
  editingCaseId=id;const form=$('#case-form');form.elements.scam_target_phone.value=item.phone;form.elements.label.value=item.label;form.elements.reason.value=item.reason||'';form.elements.reason.setCustomValidity(contextProblem(form.elements.reason.value)||'');updateContextHint(form.elements.reason.value);
  if(form.elements.source)form.elements.source.value=isRedditCase(item)?'reddit':'';
  form.querySelector('[type=checkbox]').checked=true;$('#case-form-title').textContent='Edit case';$('#save-case').textContent='Save changes';$('#cancel-edit').hidden=false;
  renderOcrPreview({phone:item.phone,label:item.label,reason:item.reason,fromReddit:isRedditCase(item)});
  setOcrStatus('');
  form.scrollIntoView({behavior:'instant',block:'center'});if(window.innerWidth>800)form.elements.reason.focus({preventScroll:true});
}
$('#cancel-edit').onclick=resetCaseForm;
$('#case-form textarea').oninput=e=>{e.target.setCustomValidity(contextProblem(e.target.value)||'');updateContextHint(e.target.value);};
$('#pick-case-image')?.addEventListener('click',()=>$('#case-image-input')?.click());
$('#ocr-repick-btn')?.addEventListener('click',()=>$('#case-image-input')?.click());
$('#ocr-source-toggle')?.addEventListener('click',()=>{
  const src=$('#case-source-input');
  if(!src)return;
  src.value=src.value==='reddit'?'':'reddit';
  updateOcrSourceUI();
});
$('#ocr-phone-choices')?.addEventListener('click',e=>{
  const chip=e.target.closest('.ocr-phone-chip');
  if(!chip)return;
  const form=$('#case-form');
  if(form)form.elements.scam_target_phone.value=chip.dataset.phone||'';
  if($('#ocr-preview-phone'))$('#ocr-preview-phone').textContent=chip.dataset.display||chip.dataset.phone||'';
  $('#ocr-phone-choices').querySelectorAll('.ocr-phone-chip').forEach(b=>b.classList.toggle('active',b===chip));
});
$('#case-image-input')?.addEventListener('change',async e=>{
  const file=e.target.files?.[0];
  if(!file)return;
  e.target.value='';
  const revision=++caseOcrRevision;
  scanningCaseImage=true;$('#save-case').disabled=true;
  const form=$('#case-form');
  for(const name of ['scam_target_phone','label','reason'])form.elements[name].value='';
  form.elements.reason.setCustomValidity('');
  $('#ocr-case-preview').hidden=true;
  const pickBtn=$('#pick-case-image');
  if(pickBtn)pickBtn.disabled=true;
  setOcrStatus('Scanning screenshot with OCR and extracting phone # + case details…');
  try{
    const dataUrl=await new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result);
      reader.onerror=()=>reject(new Error('Could not read selected image file.'));
      reader.readAsDataURL(file);
    });
    const res=await api('/api/cases/ocr',{method:'POST',body:JSON.stringify({image:dataUrl,filename:file.name||'screenshot.png'})});
    if(revision!==caseOcrRevision)return;
    renderOcrPreview(res);
    if(!res.phone){
      setOcrStatus('No valid phone number found in that image. Please try another screenshot.',true);
    }else{
      setOcrStatus('Extracted phone # and case details! Confirm below and tap Save case.');
    }
  }catch(err){
    if(revision!==caseOcrRevision)return;
    setOcrStatus(err.message||'Could not scan image.',true);
    message(err.message||'Could not scan image.',true);
  }finally{
    if(revision===caseOcrRevision){scanningCaseImage=false;$('#save-case').disabled=false;}
    if(revision===caseOcrRevision&&pickBtn)pickBtn.disabled=false;
  }
});
for(const event of ['wheel','touchmove','pointerdown','keydown'])window.addEventListener(event,()=>{scrollIntent++;},{passive:true});
let savingCase=false;
$('#case-form').onsubmit=e=>{
  e.preventDefault();if(savingCase||scanningCaseImage)return;
  const intentAtSave=scrollIntent,editId=editingCaseId;
  action(async()=>{
    savingCase=true;$('#save-case').disabled=true;
    try{
      const d=Object.fromEntries(new FormData(e.target)),p=normalizePhone(d.scam_target_phone||'');
      if(!p||!/^\+[1-9]\d{7,14}$/.test(p))throw new Error(window.innerWidth<=800?'Please insert a screenshot with a valid phone number first.':'Please enter a valid phone number.');
      const problem=contextProblem(d.reason);if(problem)throw new Error(problem);
      d.phone=p;delete d.scam_target_phone;
      d.fromReddit=d.source==='reddit';
      const created=await api(editId?'/api/cases/'+editId:'/api/cases',{method:editId?'PATCH':'POST',body:JSON.stringify({...d,confirmed:true})});
      resetCaseForm();message(editId?'Case updated.':'Case saved: '+p);await refresh({selectCaseId:created.id});
      // A delayed response must not override navigation the user began meanwhile.
      if(scrollIntent===intentAtSave){
        if(document.activeElement instanceof HTMLElement)document.activeElement.blur();
        window.scrollTo({top:0,left:0,behavior:'instant'});
      }
    }finally{savingCase=false;$('#save-case').disabled=false;}
  });
};

$('#trash-track')?.addEventListener('click',e=>{
  const rBtn=e.target.closest('.trash-restore');
  if(rBtn){
    action(async()=>{
      await api('/api/cases/'+rBtn.dataset.id+'/restore',{method:'POST'});
      message('Restored number to active cases');
      refresh({selectCaseId:rBtn.dataset.id});
    });
    return;
  }
  const dBtn=e.target.closest('.trash-del');
  if(dBtn){
    if(confirm('Permanently delete this inactive number?'))action(async()=>{
      await api('/api/trash/'+dBtn.dataset.id,{method:'DELETE'});
      message('Permanently deleted');
      refresh();
    });
    return;
  }
  const card=e.target.closest('.wagon-card');
  if(card&&card.dataset.trashIndex!==undefined){
    setTrashIndex(Number(card.dataset.trashIndex));
  }
});
bindSnappyCarousel({
  trackSelector:'#trash-track',
  indexAttr:'trashIndex',
  getIndex:()=>currentTrashIndex,
  setIndex:idx=>{currentTrashIndex=idx;},
  scrollToIndex:scrollTrash,
  updateSelection:updateTrashSelection
});

$('#wagon-prev')?.addEventListener('click',()=>setWagonIndex(currentWagonIndex-1));
$('#wagon-next')?.addEventListener('click',()=>setWagonIndex(currentWagonIndex+1));
$('#trash-prev')?.addEventListener('click',()=>setTrashIndex(currentTrashIndex-1));
$('#trash-next')?.addEventListener('click',()=>setTrashIndex(currentTrashIndex+1));

$('#bar-case-del')?.addEventListener('click',e=>{
  const id=e.target.dataset.id||lastCalledCase?.id;
  if(!id)return;
  action(async()=>{
    await archiveCase(id);
    const pill=$('#active-case-bar-pill');
    if(pill)pill.hidden=true;
  });
});

$('#cancel-queue')?.addEventListener('click',()=>action(async()=>{
  await api('/api/queue/cancel',{method:'POST'}).catch(()=>{});
  if(repeatQueue.timer){clearTimeout(repeatQueue.timer);repeatQueue.timer=null;}
  const left=repeatQueue.remaining;
  repeatQueue.remaining=0;repeatQueue.caseId=null;
  updateQueueUI();
  message(`Queue canceled (${left} remaining calls aborted).`);
}));

$('#switch-to-live-ai')?.addEventListener('click',()=>action(async()=>{
  if(!active)return;
  await api('/api/call/control',{method:'POST',body:JSON.stringify({id:active,action:'cancel-voicemail'})});
  if(activeDuoPartnerId&&!endedCallIds.has(activeDuoPartnerId)){
    await api('/api/call/control',{method:'POST',body:JSON.stringify({id:activeDuoPartnerId,action:'cancel-voicemail'})}).catch(()=>{});
  }
  const current=callViews.get(active);
  if(current)current.directVoicemail=false;
  repeatQueue.directVoicemail=false;
  updateQueueUI();
  message('Switched active call to live AI conversation.');
}));

if($('#switch-duo'))$('#switch-duo').onclick=()=>switchToDuoPartner('Operator switched Duo Line');
document.querySelectorAll('.duo-line-btn').forEach(btn=>btn.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();monitorDuoLine(Number(btn.dataset.duoLine));}));

if($('#empty-trash')){
  // Two-click arm instead of confirm(): the modal froze live call status
  // rendering while a call was going (Andrew, Dec 14, 2026). First click
  // arms for 5s, second empties; the call panel keeps updating throughout.
  let emptyTrashArmedUntil=0,emptyTrashTimer=null;
  $('#empty-trash').onclick=()=>{
    const btn=$('#empty-trash');
    if(Date.now()>emptyTrashArmedUntil){
      emptyTrashArmedUntil=Date.now()+5000;
      btn.textContent='Confirm empty?';
      clearTimeout(emptyTrashTimer);
      emptyTrashTimer=setTimeout(()=>{btn.textContent='Empty bin';emptyTrashArmedUntil=0;},5000);
      return;
    }
    clearTimeout(emptyTrashTimer);emptyTrashArmedUntil=0;btn.textContent='Empty bin';btn.disabled=true;
    action(async()=>{
      try{
        await api('/api/trash',{method:'DELETE'});
        message('Recycle bin emptied');
        void refresh();
      }finally{btn.disabled=false;}
    });
  };
}

async function hangupTone(){
  await audioReady();if(!audioContext||audioContext.state!=='running')return;
  // The default hangup sound is the recorded effect in sounds/ (Andrew's
  // pick, Dec 8, 2026), baked at 50% volume and played at 0.75 gain
  // (playback raised +50% at Andrew's request, Dec 8, 2026); the
  // synthesized two-tone below remains as the fallback.
  if(await playSoundFile('/sounds/hangup-sound.mp3',0.75))return;
  const now=audioContext.currentTime;
  const gvTones=[{f:493.88,dur:0.13,gap:0.02},{f:392.00,dur:0.26,gap:0}];
  let start=now;
  for(const tone of gvTones){
    const osc=audioContext.createOscillator(),gain=audioContext.createGain();
    osc.type='sine';osc.frequency.setValueAtTime(tone.f,start);
    gain.gain.setValueAtTime(0,start);gain.gain.linearRampToValueAtTime(0.225,start+0.015);
    gain.gain.exponentialRampToValueAtTime(0.001,start+tone.dur);
    osc.connect(gain);gain.connect(monitorGain||audioContext.destination);
    osc.start(start);osc.stop(start+tone.dur);
    osc.onended=()=>{try{osc.disconnect();gain.disconnect();}catch{}};
    start+=tone.dur+tone.gap;
  }
}

$('#stop').onclick=()=>action(async()=>{
  if(repeatQueue.timer){clearTimeout(repeatQueue.timer);repeatQueue.timer=null;}
  repeatQueue.remaining=0;
  activeDuoPartnerId=null;
  const hadCall=!!active;
  // Flush every scheduled monitor buffer NOW: without this, up to a
  // couple of seconds of already-scheduled call audio keeps playing
  // after the hangup lands. (Andrew's report, Dec 8, 2026.)
  clearAudio();
  void audioReady({gesture:true});
  const d=await api('/api/hangup',{method:'POST'});
  if(d.ok&&hadCall&&audioEnabled)void hangupTone();
  await refresh();
  message(d.error||(hadCall?'Call ended. Ready for the next call.':'No active call.'));
});

function showOptimisticDtmf(digit){
  return appendTranscript({role:'system',kind:'dtmf-optimistic',text:`[Tone: ${digit}]`});
}
// Immediate feedback on the press itself (Andrew, Dec 19, 2026): the
// optimistic [Tone: n] transcript line and status appear before the
// request, not after the server's per-digit send delay. The saved line
// dedupes against the optimistic one; a failed send removes it.
async function sendDtmfDigits(digits){
  const clean=String(digits||'').split('').filter(d=>/^[0-9*#]$/.test(d)).join('');
  if(!clean||!active)return false;
  const pending=clean.split('').map(showOptimisticDtmf);
  message(`Sending tone${clean.length>1?'s':''}: ${clean} — AI paused, you have control`);
  try{
    await api('/api/call/control',{method:'POST',body:JSON.stringify({id:active,action:'dtmf',digits:clean})});
  }catch(e){
    for(const el of pending)el?.remove();
    message(e.message||'Failed to send tones',true);
    return false;
  }
  message(`Sent tone${clean.length>1?'s':''}: ${clean} — AI paused, you have control`);
  return true;
}
async function sendPinDigits(){
  const input=$('#dtmf-input');
  if(!input)return;
  const val=String(input.value||'').trim();
  if(!val){message('Enter PIN or digits first (e.g. 1, 5, #).',true);return;}
  if(!active){message('No active call to send tones to.',true);return;}
  if(await sendDtmfDigits(val))input.value='';
}
if($('#send-dtmf'))$('#send-dtmf').onclick=()=>void sendPinDigits();
if($('#dtmf-input'))$('#dtmf-input').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();void sendPinDigits();}};

function playLocalDtmf(digit){
  if(!audioEnabled||!audioContext||audioContext.state!=='running')return;
  const freqs={'1':[697,1209],'2':[697,1336],'3':[697,1477],'4':[770,1209],'5':[770,1336],'6':[770,1477],'7':[852,1209],'8':[852,1336],'9':[852,1477],'*':[941,1209],'0':[941,1336],'#':[941,1477]}[digit];
  if(!freqs)return;
  try{
    const now=audioContext.currentTime,g=audioContext.createGain();
    // Short local key beep with a click-free envelope (was an abrupt
    // 120ms square-edged cut at full gain).
    g.gain.setValueAtTime(0,now);g.gain.linearRampToValueAtTime(.05,now+.008);
    g.gain.setValueAtTime(.05,now+.07);g.gain.linearRampToValueAtTime(0,now+.095);
    g.connect(monitorGain||audioContext.destination);
    for(const f of freqs){
      const osc=audioContext.createOscillator();osc.frequency.value=f;osc.connect(g);
      osc.start(now);osc.stop(now+.1);osc.onended=()=>osc.disconnect();
    }
  }catch{}
}

$('#dial-keypad')?.addEventListener('click',e=>{
  const btn=e.target.closest('.keypad-key');
  if(!btn)return;
  const key=btn.dataset.key;
  if(!key)return;
  void audioReady({gesture:true});
  btn.classList.add('keypad-active');
  setTimeout(()=>btn.classList.remove('keypad-active'),150);
  if(!active){playLocalDtmf(key);message('No active call to send tones to.',true);return;}
  void sendDtmfDigits(key);
});

if($('#play-default-voice'))$('#play-default-voice').onclick=()=>action(async()=>{
  void audioReady({gesture:true});
  if(!active){message('No active call to speak on.',true);return;}
  try{
    await api('/api/call/control',{method:'POST',body:JSON.stringify({id:active,action:'speak'})});
    message('Speaking callback info (313-555-0100)…');
  }catch(e){message(e.message||'Failed to trigger speech',true);}
});
$('#clear-data').onclick=()=>{
  if(confirm('Delete local cases, recycle bin, and activity?'))action(async()=>{
    await api('/api/data',{method:'DELETE'});
    refresh();
  });
};

setInterval(()=>{void api('/api/heartbeat',{method:'POST'}).catch(()=>{});void refresh();},15000);

const wakeBtn=$('#wake-lock-pill');
if(wakeBtn)wakeBtn.onclick=()=>{if(wakeLock&&!wakeLock.released){wakeLockWanted=false;releaseWakeLock();}else{wakeLockWanted=true;void requestWakeLock();}};
['click','touchstart','touchend','pointerdown'].forEach(ev=>window.addEventListener(ev,()=>{
  if(audioEnabled&&(!audioContext||audioContext.state!=='running'))void recoverMonitorAudio();
},{passive:true}));
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){if(audioEnabled)void audioReady({gesture:true});recoverMonitorSocket();if(wakeLockWanted)void requestWakeLock();void refresh();}});
window.addEventListener('pageshow',()=>{if(audioEnabled)void audioReady({gesture:true});recoverMonitorSocket();void refresh();});
window.addEventListener('focus',()=>{void refresh();});
window.addEventListener('pagehide',()=>{trialStream?.getTracks().forEach(t=>t.stop());});
if($('#phone-input'))$('#phone-input').value='';
function syncTranscriptDesktop(){const panel=$('#transcript-panel');if(panel)panel.open=true;}
// Andrew, Dec 14, 2026: no tap-to-collapse on the Live transcript header.
// The label stays, the panel stays open; only the Duo 1/2 toggle in the
// summary remains interactive.
document.addEventListener('click',e=>{
  const summary=e.target.closest?.('#transcript-panel > summary');
  if(summary&&!e.target.closest('.duo-line-toggle'))e.preventDefault();
});
document.addEventListener('keydown',e=>{
  if((e.key==='Enter'||e.key===' ')&&e.target.closest?.('#transcript-panel > summary')&&!e.target.closest('.duo-line-toggle'))e.preventDefault();
});
syncTranscriptDesktop();
window.addEventListener('resize',syncTranscriptDesktop,{passive:true});
void refresh();

document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='visible'){
    if(audioEnabled){void audioReady();ensureKeepAlive();}
    if(wakeLockWanted&&wakeLock===null)void requestWakeLock();
  }
});

function triggerCallForCase(caseId){
  const total=getRepeatCount(caseId),directVm=isDirectVm(caseId);
  if(repeatQueue.timer){clearTimeout(repeatQueue.timer);repeatQueue.timer=null;}
  const step=directVm?2:1;
  repeatQueue={caseId,total,remaining:total>step?total-step:0,directVoicemail:directVm,timer:null};
  callCaseId(caseId,{directVoicemail:directVm,count:total,duo:directVm});
}
