import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
export const VOICE_PROFILES=[
  {name:'Arthur',voice:'Daniel',rate:150,address:'418 Elmwood Street, Plainfield, NJ 07060'},
  {name:'Margaret',voice:'Samantha',rate:150,address:'724 Oak Ridge Road, Morristown, NJ 07960'},
  {name:'Walter',voice:'Eddy (English (UK))',rate:145,address:'156 Chestnut Court, Cranford, NJ 07016'},
  {name:'Dorothy',voice:'Flo (English (UK))',rate:145,address:'832 Highland Avenue, Westfield, NJ 07090'},
  {name:'George',voice:'Reed (English (UK))',rate:145,address:'215 Willow Creek Way, Bridgewater, NJ 08807'},
  {name:'Edith',voice:'Shelley (English (UK))',rate:145,address:'509 Maplewood Terrace, Summit, NJ 07901'},
  {name:'Harold',voice:'Reed (English (US))',rate:145,address:'340 Pine Grove Circle, Scotch Plains, NJ 07076'},
  {name:'Florence',voice:'Flo (English (US))',rate:145,address:'612 Meadowbrook Lane, Clark, NJ 07066'},
  {name:'Edward',voice:'Eddy (English (US))',rate:145,address:'927 Beechwood Drive, New Providence, NJ 07974'},
  {name:'Evelyn',voice:'Sandy (English (US))',rate:145,address:'183 Sycamore Valley Rd, Berkeley Heights, NJ 07922'},
  {name:'Helen',voice:'Shelley (English (US))',rate:145,address:'745 Orchard Crest Blvd, Livingston, NJ 07039'},
  {name:'Frank',voice:'Rocko (English (US))',rate:145,address:'318 Mountain View Ave, Millburn, NJ 07041'}
];
let installed;
export async function availableVoiceProfiles(){
  // Dan/Linux (Dec 22 2026): persona voices are Edge neural voices keyed by
  // these names (espeak-ng is only the offline fallback), so every profile
  // is available without macOS `say`.
  if(process.platform!=='darwin')return VOICE_PROFILES;
  if(!installed)installed=run('/usr/bin/say',['-v','?'],{timeout:10000}).then(({stdout})=>{
    const names=stdout.split('\n').map(line=>line.match(/^(.+?)\s+en_(?:US|GB)\s/)?.[1]?.trim()).filter(Boolean);
    const profiles=VOICE_PROFILES.filter(p=>names.some(name=>name===p.voice||name.startsWith(p.voice+' (')));
    if(!profiles.length)throw new Error('No supported English character voices are installed.');return profiles;
  });
  return installed;
}
export function parseQuotedMessages(text){
  const s=String(text||'');
  const messages=[];
  let openQuote=null,start=-1;
  for(let i=0;i<s.length;i++){
    const ch=s[i];
    if(ch==='“'){
      if(openQuote!==null)return {messages,unclosed:true};
      openQuote='“';start=i+1;
    }else if(ch==='”'){
      if(openQuote===null)return {messages,unclosed:true};
      const inner=s.slice(start,i).trim();
      if(inner)messages.push(inner);
      openQuote=null;start=-1;
    }else if(ch==='"'){
      if(openQuote===null){openQuote='"';start=i+1;}
      else if(openQuote==='"'){
        const inner=s.slice(start,i).trim();
        if(inner)messages.push(inner);
        openQuote=null;start=-1;
      }else return {messages,unclosed:true};
    }
  }
  if(openQuote!==null)return {messages,unclosed:true};
  return {messages,unclosed:false};
}
export function extractQuotedMessages(text){
  return parseQuotedMessages(text).messages;
}
export function contextError(value){
  const text=String(value||'').trim();
  if(!text)return 'Add case context before calling: describe the message, offer, prize, or problem.';
  if(/(?:https?:\/\/|ftp:\/\/|www\.)\S+|(?:^|[\s(])(?:[a-z\d-]+\.)+(?:com|org|net|io|co|gov|edu|info|biz|xyz|uk|us|ca|app|online|site|link)(?:\b|\/)/i.test(text))return 'Describe the situation in words instead of pasting links into the case context.';
  if(parseQuotedMessages(text).unclosed)return 'Unclosed quote in case context: close "..." quotes around exact error messages (relayed only when asked).';
  return null;
}
export function contextKind(text){
  if(/\b(?:pch|prize|lottery|sweepstakes?|publishers? clearing house|winner|jackpot|giveaway|cash\s+awards?|readers?\s+digest)\b/i.test(text))return 'prize';
  if(/\b(?:grand(?:son|daughter|child|parent)|bail|arrest(?:ed)?|jail|inmate|police\s+custody)\b/i.test(text))return 'grandparent';
  if(/\b(?:debt|loan|relief|credit\s+card|consolidation|settlement)\b/i.test(text))return 'debt';
  if(/\b(?:warranty|vehicle|car|auto|solar|electric(?:ity)?|power\s+bill|utility|gas\s+bill)\b/i.test(text))return 'service';
  if(/\b(?:refund|reimbursement)\b/i.test(text))return 'refund';
  if(/\b(?:computer|microsoft|virus|malware|windows|tech(?:nical)? support)\b/i.test(text))return 'computer';
  if(/\b(?:delivery|parcel|package|shipping|usps|fedex|ups)\b/i.test(text))return 'delivery';
  if(/\b(?:tax|irs|social security|government)\b/i.test(text))return 'government';
  if(/\b(?:investment|crypto|bitcoin|trading)\b/i.test(text))return 'investment';
  if(/\b(?:charity|donation|fundraiser)\b/i.test(text))return 'donation';
  if(/\b(?:property|real estate|landlord|tenant|rental|rent|lease|housing|home listing)\b/i.test(text))return 'property';
  if(/\b(?:charge|billing|billed|invoice|subscription|paypal|payment|transaction|authorization|pre-authorization|app\s+store)\b/i.test(text))return 'billing';
  if(/\b(?:bank|account|credit union|fraud alert|apple\s+pay|disabled|locked|suspended|unlock)\b/i.test(text))return 'account';
  return 'general';
}
// The opening story matches the funnel the case type uses. Inbound-funnel
// types (a letter, popup, or notice told the persona to call this number)
// open as someone following those instructions. Outbound types (the persona
// was the one who got called) open as the target returning a missed call.
// Selection is purely from this server-side kind table; the case label is
// never fed to the model.
const topics={
  prize:{funnel:'inbound',purpose:'the prize notice I received',question:'What do I need to do to claim the prize?',openers:[
    'Hello, I received a letter saying I won a prize, and it told me to call this number. What do I need to do to claim it?',
    'Hi there. I got a notice that I won a prize and it said to call here. Can you tell me how this works?',
    'Hello? I am calling about the prize notice I received. It said to call this number about claiming it.',
    'Good afternoon. I was notified that I won a prize, and the message said to call in. What happens next?']},
  grandparent:{funnel:'outbound',purpose:'the message about my family member',question:'Could you tell me how my family member is doing and what happened?',openers:[
    'Hello, I received a call about an emergency with my family. Can you tell me what happened?',
    'Hi there. I am calling back about the message regarding my grandchild. Is everyone okay?',
    'Hello? I received a message saying someone was arrested or needed bail. What is going on?',
    'Good afternoon. I am returning a call about a family emergency. Can you explain what happened?']},
  debt:{funnel:'outbound',purpose:'the debt relief notice I received',question:'Could you explain how this relief program is supposed to work?',openers:[
    'Hello, I am returning a call about debt relief. Someone left me a message. Could you explain what this is about?',
    'Hi there. I missed a call about a debt reduction program. What are the details?',
    'Hello? I am calling back about the relief program message that was left for me. Can you explain it?']},
  service:{funnel:'outbound',purpose:'the service notice I received',question:'Could you explain what is needed for my account or service?',openers:[
    'Hello, I am returning a call about my service or vehicle. Could you explain what this is regarding?',
    'Hi there. I missed a call about a service notice. What do I need to do?',
    'Hello? I am calling back about the message regarding my service account. Can you explain it?']},
  refund:{funnel:'inbound',purpose:'the refund message I received',question:'Could you explain how this refund works?',openers:[
    'Hello, I got a message saying a refund is waiting for me, and it told me to call this number. Could you explain how this works?',
    'Hi there. I received a notice about a refund and it said to call here to claim it. Can you help me understand it?',
    'Hello? I am calling about the refund message I received. It said to call this number. What is the next step?']},
  computer:{funnel:'inbound',purpose:'the computer warning I received',question:'Could you explain what the computer warning means?',openers:[
    'Hello, a warning popped up on my computer and it told me to call this number right away. Could you explain what the problem is?',
    'Hi there. My computer showed a message with this phone number to call. What should I be looking at?',
    'Hello? A pop-up on my screen said there was a problem and to call this number. What does that mean?']},
  delivery:{funnel:'inbound',purpose:'the delivery notice I received',question:'What do I need to know about this delivery?',openers:[
    'Hello, I got a text about a package problem and it said to call this number. Could you explain what happened?',
    'Hi there. I received a delivery notice telling me to call here. What do I need to do next?',
    'Hello? I am following the instructions in the delivery message I received. Can you explain it?']},
  government:{funnel:'outbound',purpose:'the official notice I received',question:'Could you explain what the notice is asking me to do?',openers:[
    'Hello, I missed a call from this number about an official notice. I am returning the call. Could you explain what it is asking me to do?',
    'Hi there. Someone called me about an official matter and I am calling back. What do I need to know?',
    'Hello? I am returning a call regarding the notice that was sent to me. Could you explain it?']},
  investment:{funnel:'inbound',purpose:'the investment offer I received',question:'Could you explain how this offer is supposed to work?',openers:[
    'Hello, I received an investment offer. Could you explain how it is supposed to work?',
    'Hi there. I wanted to ask a few questions about the investment message I received.',
    'Hello? I am calling about the offer. What should I understand before considering it?']},
  donation:{funnel:'outbound',purpose:'the donation request I received',question:'Could you explain what this donation would support?',openers:[
    'Hello, I am returning a call — someone phoned me about a donation. Could you explain what it would support?',
    'Hi there. I missed a call from a fundraiser. What is it for?',
    'Hello? I am calling back about the donation request that was left for me. Can you tell me more?']},
  property:{funnel:'inbound',purpose:'the property message I received',question:'Could you explain what I need to know about the property?',openers:[
    'Hello, I am calling about the property message I received. Could you tell me more?',
    'Hi there. I wanted to ask about the property listing. What should I know about it?',
    'Hello? I received a message about a property and wanted to understand what happens next.']},
  billing:{funnel:'outbound',purpose:'the billing message I received',question:'Could you explain what this charge is for?',openers:[
    'Hello, I am returning a call about a charge on my account. Could you explain what the charge is for?',
    'Hi there. I missed a call about a billing message. What happened?',
    'Hello? I am calling back about a charge that was mentioned to me. Could you help me understand it?',
    'Good afternoon. Someone called me about a charge. Can you explain it?']},
  account:{funnel:'outbound',purpose:'the account alert I received',question:'Could you explain what the account alert means?',openers:[
    'Hello, I missed a call saying there was an alert about my account. I am calling back. Could you explain what it means?',
    'Hi there. I am returning a call about an account notice. What do I need to know?',
    'Hello? Someone called me about my account. Can you explain what happened?']},
  general:{funnel:'inbound',purpose:'the message I received',question:'Could you explain what I need to understand next?',openers:[
    'Hello, I am calling about the message I received. Could you tell me more about it?',
    'Hi there. I wanted to ask about the message that was sent to me. What happens next?',
    'Hello? I have a few questions about the message I received. Can you explain it?']}
};
export function getCallbackMessage(profile){
  const name=profile?.name||'Arthur';
  const address=profile?.address||'418 Elmwood Street, Plainfield, NJ 07060';
  return `My name is ${name}, call me back at 313-555-0100, and my address is ${address}.`;
}
export function createCallProfile(item,{voices=VOICE_PROFILES,previous,random=Math.random}={}){
  const error=contextError(item.reason);if(error)throw Object.assign(new Error(error),{status:422});
  // Classify from the case description first so stale label tags (e.g. "Refund")
  // never override an updated case description; fall back to label only if general.
  const reasonKind=contextKind(item.reason);
  const kind=reasonKind!=='general'?reasonKind:contextKind(item.label||''),topic=topics[kind];
  const voiceOptions=voices.filter(v=>v.voice!==previous?.voice),pool=voiceOptions.length?voiceOptions:voices;
  const character=pool[Math.min(pool.length-1,Math.floor(random()*pool.length))];
  const openings=topic.openers.filter((_,i)=>kind!==previous?.kind||i!==previous?.openingIndex);
  const greeting=openings[Math.min(openings.length-1,Math.floor(random()*openings.length))];
  const rateJitter=Math.floor(random()*25)-12;
  const rate=Math.max(130,Math.min(175,(character.rate||150)+rateJitter));
  const profile={...character,rate,kind,funnel:topic.funnel,purpose:topic.purpose,question:topic.question,context:String(item.reason).trim(),quotedMessages:extractQuotedMessages(item.reason),label:item.label||'Case',greeting,openingIndex:topic.openers.indexOf(greeting)};
  // Stored case history is never fed into live calls.
  profile.address=character.address||'418 Elmwood Street, Plainfield, NJ 07060';
  profile.callbackMessage=getCallbackMessage(profile);
  profile.voicemailMessage=`Hello, this is ${profile.name} at ${profile.address} calling back about ${profile.purpose}. Please call me back at 313-555-0100. Thank you.`;
  return profile;
}
