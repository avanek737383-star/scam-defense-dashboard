import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractQuotedMessages } from './call-profile.mjs';
import { modelChat } from './model.mjs';
// Platform defaults (Dan migration, Dec 22 2026): Mac paths stay the darwin
// defaults; Linux/Dan uses repo-local whisper + system ffmpeg. Env overrides win.
const IS_MAC = process.platform === 'darwin';
const REPO_DIR = dirname(fileURLToPath(import.meta.url));
export const WHISPER_MODEL_PATH = () => process.env.WHISPER_MODEL || (IS_MAC ? '/Users/avanek/.cache/whisper/ggml-small.en.bin' : join(REPO_DIR, 'models', 'ggml-small.en.bin'));
export const WHISPER_CLI_PATH = () => process.env.WHISPER_CLI || (IS_MAC ? '/opt/homebrew/bin/whisper-cli' : join(REPO_DIR, 'bin', 'whisper-cli'));
export const FFMPEG_PATH = () => process.env.FFMPEG_CLI || (IS_MAC ? '/opt/homebrew/bin/ffmpeg' : '/usr/bin/ffmpeg');
const run = promisify(execFile);
export const GREETINGS=[
  "Hello, I got a text message or email about a charge on my account. Can you help me?",
  "Hello? I received a notification about an unauthorized charge on my account. What is this for?",
  "Hi there, I'm calling about a message I received regarding a pending charge on my card.",
  "Hello? Yes, I got an alert saying my account was billed. Can you help me figure out what happened?",
  "Hello, this is Arthur. I received a billing message and wanted to check if this charge actually went through."
];
export const GREETING=GREETINGS[0];
export function getRandomGreeting(){return GREETINGS[Math.floor(Math.random()*GREETINGS.length)];}
export const THINKING_CUE="Hmm... let me see here.";
export const THINKING_CUES=[
  {text:"Hmm... let me see here.",speech:"Hmm, [[slnc 240]] let me see here.",rateScale:0.82},
  {text:"Well... let me check.",speech:"Well, [[slnc 220]] let me check.",rateScale:0.8},
  {text:"Hold on just a second...",speech:"Hold on [[slnc 180]] just a second.",rateScale:0.86},
  {text:"Oh, let's see now...",speech:"Oh, [[slnc 210]] let's see now.",rateScale:0.8},
  {text:"Just a moment here...",speech:"Just a moment [[slnc 180]] here.",rateScale:0.84}
];
export function getRandomThinkingCue(previousText='',random=Math.random){
  const pool=THINKING_CUES.filter(c=>c.text!==previousText);
  const list=pool.length?pool:THINKING_CUES;
  return list[Math.min(list.length-1,Math.floor(random()*list.length))];
}
export const VOICEMAIL_MESSAGE="Hello, this is Arthur calling back about the message with reference number 737113. Please call me back at 313-555-0100. Thank you.";
export function formatSpokenDigits(text){
  // Whisper renders spoken phone numbers inconsistently: spaced single
  // digits ("2 4 5 5 2 2 1"), hyphenated fragments, or plain runs. Captions
  // get one consistent shape (Andrew, Dec 8, 2026): join spaced digit runs,
  // then format 10-digit numbers as XXX-XXX-XXXX and 7-digit runs as
  // XXX-XXXX. Bare digit runs (reference numbers) are left untouched.
  return String(text||'').replace(/\+1[- ](?=\d{3}[- ]\d{3}[- ]\d{4})/g,'').replace(/(?:\d[ -]){3,}\d/g,m=>{
    const digits=m.replace(/\D/g,'');
    if(digits.length===10)return `${digits.slice(0,3)}-${digits.slice(3,6)}-${digits.slice(6)}`;
    if(digits.length===7)return `${digits.slice(0,3)}-${digits.slice(3)}`;
    if(digits.length===11&&digits.startsWith('1'))return `${digits.slice(1,4)}-${digits.slice(4,7)}-${digits.slice(7)}`;
    return digits;
  });
}

export function normalizePhoneNumber(raw){
  if(!raw)return null;
  let s=String(raw).trim().replace(/^(?:tel|callto):/i,'');
  s=s.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g,'');
  s=s.replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g,' ').replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g,'-');
  s=s.replace(/[.\s\-]+$/,'');
  const hasPlus=/^\s*\+/.test(s),digits=s.replace(/\D/g,'');
  if(!digits)return null;
  let n=null;
  if(hasPlus)n='+'+digits;
  else if(digits.length===10&&/^[2-9]/.test(digits))n='+1'+digits;
  else if(digits.length===11&&digits.startsWith('1'))n='+'+digits;
  else if(digits.length>=8&&digits.length<=15)n='+'+digits;
  if(n&&/^\+[1-9]\d{7,14}$/.test(n))return n;
  return null;
}
const speechCache=new Map();
const dtmfFreqs={'1':[697,1209],'2':[697,1336],'3':[697,1477],'4':[770,1209],'5':[770,1336],'6':[770,1477],'7':[852,1209],'8':[852,1336],'9':[852,1477],'*':[941,1209],'0':[941,1336],'#':[941,1477]};
const digitWords={'0':'0','zero':'0','1':'1','one':'1','2':'2','two':'2','3':'3','three':'3','4':'4','four':'4','5':'5','five':'5','6':'6','six':'6','7':'7','seven':'7','8':'8','eight':'8','9':'9','nine':'9','*':'*','star':'*','#':'#','pound':'#'};

// Andrew live test, Dec 19, 2026: a pressed # sounded slow/drawn and very
// crackly in the monitor. The old tone was 250ms at 0.45 per sine (0.90
// full-scale peak, hard-clipped by the monitor gain) with an abrupt end.
// 140ms is a normal keypad tone (IVRs/Google Voice register it easily),
// 0.30 per sine peaks at 0.60, and 6ms fades remove the start/end click.
export const DTMF_TONE_MS=140;
export function dtmfTone(digit,durationMs=DTMF_TONE_MS){const freqs=dtmfFreqs[digit];if(!freqs)return null;const samples=Math.floor(durationMs*8);const pcm=new Int16Array(samples);const fade=Math.min(48,Math.floor(samples/2));for(let i=0;i<samples;i++){const t=i/8000;const env=fade&&i<fade?i/fade:fade&&i>=samples-fade?(samples-1-i)/fade:1;pcm[i]=(Math.sin(2*Math.PI*freqs[0]*t)+Math.sin(2*Math.PI*freqs[1]*t))*0.30*env*32767;}return encodeMuLaw(pcm);}
export function detectIvrMenu(text){
  if(!text)return null;
  // A language choice outranks every other menu option: when a menu offers
  // "continue in English, press 1" alongside other languages or surveys,
  // take the English digit even if another option was spoken first.
  const lang=text.match(/\b(?:continue in|for|in)\s+english\b[^.]{0,60}?\b(?:press|dial|oprima|presione)\s*([0-9]|one|two|three|four|five|six|seven|eight|nine|zero)\b/i)||text.match(/\benglish\b[^.]{0,40}?\b(?:press|dial)\s*([0-9]|one|two|three|four|five|six|seven|eight|nine|zero)\b/i);
  if(lang){const d=digitWords[lang[1].toLowerCase()];if(d)return d;}
  const direct=text.match(/\b(?:press|dial|enter|hit)\s*([0-9]|one|two|three|four|five|six|seven|eight|nine|zero|star|pound|\*|#)\b/i);
  if(direct){const d=digitWords[direct[1].toLowerCase()];if(d)return d;}
  const opt=text.match(/\b(?:to\s+(?:speak|leave|reach|continue|talk|connect)|for\s+(?:english|spanish|customer|support|security|agent|representative|operator|a\s+page|numeric))\b.{0,50}\b(?:press|dial)\s*([0-9]|one|two|three|four|five|six|seven|eight|nine|zero|star|pound|\*|#)\b/i);
  if(opt){const d=digitWords[opt[1].toLowerCase()];if(d)return d;}
  if(/\b(?:to speak|representative|agent|continue|english|camera|security).*(?:press|dial)\s*(?:1|one)\b/i.test(text))return '1';
  return null;
}
export function isVoicemailGreeting(text){
  if(!text)return false;
  return /\b(?:leave|record)\s+(?:(?:a|your)\s+)?(?:detailed\s+|brief\s+|short\s+|quick\s+)?message\b|\bleave\s+(?:your\s+)?name\b|\b(?:did not|didn't)\s+(?:get|receive)\s+(?:your\s+)?message\b|\b(?:not available|unavailable|cannot take|can't take|unable to take|is not accepting)\b|\byou(?: have|'ve) reached\b|\b(?:reached|welcome to)\b.{0,50}\b(?:voicemail|voice mail|wireless customer|subscriber|automated voice|claims department|claims office|prize claims|winner services)\b|\b(?:at|after)\s+the\s+(?:tone|beep)\b|\bforwarded\s+to\s+(?:an?\s+)?(?:automatic|automated)?\s*(?:voice\s+)?(?:mail|message|messaging|system)\b|\bautomated voice messaging(?: system)?\b|\bvoice messaging system\b|\bthe person you(?:'re| are) trying to reach\b|\bthe number you (?:have )?dialed\b[^.]{0,60}\b(?:not available|unavailable|disconnected|no longer in service)\b|\bmailbox\s+is\s+full\b|\bplease\s+try\s+your\s+call\s+again\s+later\b|\bto\s+(?:leave\s+a\s+(?:callback|message|numeric|page)|send\s+an?\s+sms)\b|^\s*(?:\d\s*){4,}\.?\s*$/i.test(text);
}
// Mailbox-full announcements (Andrew, Dec 12, 2026): carriers phrase this
// several ways and Whisper splits it across greeting segments, so match the
// variants, not just the exact "mailbox is full" -- including
// "voicemail is full" with no "box" (Andrew, Dec 15, 2026).
export function isFullMailboxText(text){
  const t=String(text||'').replace(/\s+/g,' ');
  return /\b(?:voice\s*mail(?:\s*box)?|mail\s*box)\b[^.]{0,48}\bfull\b/i.test(t)
    || /\bfull\b[^.]{0,24}\b(?:voice\s*mail(?:\s*box)?|mail\s*box)\b/i.test(t)
    || /\b(?:voice\s*mail(?:\s*box)?|mail\s*box)\b[^.]{0,48}\b(?:cannot|can not|can't|unable to|not)\b[^.]{0,24}\baccept\b/i.test(t)
    || /\bnot accepting (?:any )?(?:more )?messages\b/i.test(t)
    || /\bcannot accept any more messages\b/i.test(t);
}
// Disconnected-number carrier announcements (Andrew, Dec 14, 2026; the
// Roman Corbitt 404 case had to be binned by hand after one of these).
// Match announcement phrasing only -- a live person saying a number is
// "not available" is temporary and must not auto-bin the case.
export function isDisconnectedNumberText(text){
  const t=String(text||'').replace(/\s+/g,' ');
  return /\b(?:number|subscriber|line)\b[^.]{0,80}\b(?:has been disconnected|is disconnected|disconnected or (?:is )?no longer in service|no longer in service|not in service|out of service|not a working number)\b/i.test(t)
    || /\bhas been disconnected or is no longer in service\b/i.test(t)
    || /\bno longer in service\b/i.test(t)
    || /\bnot a working number\b/i.test(t)
    || /\bcall cannot be completed as dialed\b/i.test(t)
    || /\bplease check the number (?:and|then) (?:dial|try) again\b/i.test(t);
}
export function isHoldPrompt(text){if(!text)return false;return /\b(?:please\s+hold|hold\s+(?:on|the\s+line)|stay\s+on\s+the\s+line|hold\s+for\s+(?:our|the\s+next|a)\s+representative|next\s+available\s+(?:representative|agent|operator)|connect\s+you\s+with|transferring\s+you|transfer\s+your\s+call|your\s+call\s+is\s+important\s+to\s+us|all\s+(?:representatives|agents|operators)\s+are\s+(?:currently\s+)?busy|calls\s+are\s+recorded\s+for\s+quality|call\s+may\s+be\s+monitored|one\s+moment\s+please|locat(?:ed|ing)\s+your\s+file)\b/i.test(text);}
export function isGoodbye(text){return /\b(?:goodbye|good-bye|bye(?: bye)?|have a (?:good|nice|great) (?:day|night|evening))\b/i.test(text);}

export function callerEnded(text){
  // "Please do not hang up" is an IVR asking us to STAY on the line, not a
  // caller ending the call: strip negated hang-up instructions first.
  const t=String(text||'').replace(/\b(?:do not|don't|please do not|never)\s+hang up\b/gi,'');
  return /\b(?:goodbye|good-bye|bye(?: bye)?|have a (?:good|nice|great) (?:day|night|evening)|stop calling|hang up|end (?:this|the) call)\b/i.test(t);
}
export function isIvrMenuText(text){
  if(!text)return false;
  const t=String(text);
  const presses=(t.match(/\b(?:press|dial|oprima|presione|hit|enter)\b/gi)||[]).length;
  if(!presses)return false;
  return presses>=2||/\benglish\b|\bespa(?:\u00f1|n)ol\b|\bspanish\b|\bmenu\b|\boptions?\b/i.test(t);
}
export function isCallScreeningPrompt(text){
  if(!text)return false;
  // Google Voice-style screening ("please state your name after the tone and
  // Google Voice will try to connect you") is NOT voicemail: the callee is
  // deciding whether to pick up, and the right move is to state a name.
  return /\bstate your name\b/i.test(text)&&/\bgoogle voice\b|\btry to connect you\b|\bscreen(?:ing|ed)?\b/i.test(text);
}
export function isCarrierFragment(text){
  const t=String(text||'').replace(/\s+/g,' ').trim().toLowerCase();
  if(!t)return false;
  // Truncated carrier announcements ("Your call has been...") are the first
  // half of a voicemail greeting, not a person speaking: the rest of the
  // greeting (and the beep) is still coming.
  return /^your call has been\b/.test(t)
    || /\bautomated voice messaging(?: system)?\b/.test(t)
    || /^to an? automated\b/.test(t)
    || /\bforwarded to an? automated\b/.test(t)
    || /^the person you(?:'re| are) trying to reach\b/.test(t)&&t.length<48
    || /^the number you (?:have )?dialed\b/.test(t)&&t.length<48
    || /^you have reached the (?:voice ?mail|mailbox)\b/.test(t)&&t.length<48;
}
export function isPersonalVoicemailGreeting(text){return /\b(?:busy|in a meeting|not here|not available)\b/i.test(text)&&/\b(?:call you (?:right )?back|leave (?:me )?a message)\b/i.test(text);}
// Recorded office greetings (Evelyn / Michael Goodman, Dec 22, 2026): the
// far side was a voicemail/IVR recording whose only transcribed segment was
// "Hello, this is Michael Goodman, Office." -- a greeting fragment with no
// leave-a-message / not-available wording, so it classified as a live
// scammer and Evelyn answered over the recording. A name-plus-office
// greeting is ambiguous (a live receptionist can say it too), so the
// session holds its reply and listens for the next segment instead of
// conversing: a menu/beep confirms the recording, a conversational reply
// or sustained quiet confirms a live person.
export function isRecordedOfficeGreeting(text){
  if(!text)return false;
  const t=String(text).replace(/\s+/g,' ');
  return /\bthis is [^,.]{1,48},\s*(?:the\s+)?office\b/i.test(t)
    || /\bthis is (?:the\s+)?office of\b/i.test(t)
    || /\byou(?:'ve| have) reached (?:the\s+)?office of\b/i.test(t)
    || /\bwelcome to (?:the\s+)?office of\b/i.test(t)
    || /\bthank you for calling (?:the\s+)?office of\b/i.test(t)
    || /\b(?:hello|hi),?\s+this is [^,.]{1,48}(?:'s|\u2019s) office\b/i.test(t);
}
// Strong recorded-prompt wording: nobody live opens a call this way, so
// these go straight to voicemail capture without a hold.
export function isRecordedMenuPrompt(text){
  if(!text)return false;
  const t=String(text).replace(/\s+/g,' ');
  return /\bmenu options have changed\b/i.test(t)
    || /\bplease listen carefully\b/i.test(t)
    || /\boffice hours are\b/i.test(t)
    || /\bif this is an emergency\b/i.test(t)
    || /\bthank you for calling\b[^.]{0,80}\b(?:office hours|press|menu)\b/i.test(t);
}
// A bare "Press 5." with nothing around it is a recording-menu fragment,
// never a conversational turn (Dec 22, 2026: it arrived after the office
// greeting, failed the IVR-menu test because a user turn already existed,
// and Evelyn answered it with "Well... let me check." plus her question).
export function isBarePressPrompt(text){
  if(!text)return false;
  return /^\s*(?:please\s+)?(?:press|dial|hit|enter)\s+(?:[0-9]|one|two|three|four|five|six|seven|eight|nine|zero|star|pound|\*|#)[.!]?\s*$/i.test(String(text));
}
// Voicemail retry prompts (Andrew, Dec 14, 2026): a custom greeting was
// detected, then the mailbox looped "I couldn't hear you ... leave a
// message" because the beep was never confirmed. A retry prompt is proof
// the mailbox is waiting for speech, so the message can go in the quiet
// gap after it instead of waiting forever for a beep the detector missed.
export function isVoicemailRetryPrompt(text){
  const t=String(text||'').replace(/\s+/g,' ');
  return /\bnothing has been (?:recorded|said yet)\b/i.test(t)
    || /\b(?:couldn'?t|could not|didn'?t|did not|can'?t|cannot|unable to)\s+(?:hear|understand)\s+(?:you|anything|that)\b/i.test(t)
    || /\b(?:didn'?t|did not)\s+(?:get|receive)\s+(?:that|anything|your message)\b/i.test(t)
    || /\bplease\s+(?:speak|say something|leave|record)\b[^.]{0,80}\b(?:message|after the (?:tone|beep))\b/i.test(t)
    || /\b(?:leave|record)\s+(?:a\s+|your\s+)?(?:brief\s+|short\s+)?message\s+(?:after|at)\s+the\s+(?:tone|beep)\b/i.test(t)
    || /\bwhen\s+(?:you(?:'re| are)\s+)?finished\b[^.]{0,60}\b(?:hang up|press\s+(?:pound|#|star|\*))\b/i.test(t);
}
// Post-message mailbox options (Andrew, Dec 19, 2026): "for delivery
// options press pound" ALSO appears inside the pre-recording retry prompt
// ("Nothing has been recorded... simply hang up when done, or for delivery
// options..."), so that phrase alone must never hang up before the message
// or caption as post-message options. A retry marker wins.
export function isMailboxOptionsText(text){
  const t=String(text||'');
  if(isVoicemailRetryPrompt(t))return false;
  return /\bto replay your message\b|\bto continue recording\b|\bdelete and re-?record\b|\bfor delivery options\b|\bto send this message now\b|\bmessage (?:sent|saved|delivered)\b/i.test(t);
}
function stripStrayDigits(text){
  // A lone digit in a case note ("leave 1 or 2 messages", "press 2") is an
  // instruction fragment, not a case fact: drop standalone single digits from
  // unquoted text. Quoted spans keep their exact wording, digits included, and
  // multi-digit numbers (amounts, references, phone numbers) are untouched.
  return String(text).split(/("[^"]*"|\u201c[^\u201d]*\u201d)/g).map((part,i)=>i%2===1?part:part.replace(/(?<![\d.,])\d(?![\d,])(?!\.\d)/g,'')).join('');
}
export function sanitizeContext(text,{keepDigits=false}={}){
  if(!text)return '';
  return (keepDigits?String(text):stripStrayDigits(String(text)))
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\b(?:if\s+preview\s+on|don'?t\s+(?:leave|attempt)\s+more\s+than|don'?t\s+attempt\s+a\s+fill|works\s+with)\b.*$/gi, '')
    .replace(/\b(?:verizon|t-?mobile|at\s?&\s?t|att|sprint|xfinity|comcast|spectrum|boost\s+mobile|cricket(?:\s+wireless)?|metro\s*(?:by\s+t-?mobile|pcs)?|u\.?s\.?\s+cellular|straight\s+talk)\b/gi, '')
    .replace(/\b(?:lazy|boys)\b/gi, '')
    .replace(/\bwith\s+iphone\b/gi, '')
    .replace(/\b(?:beggar(?:s|ing)?|liar(?:s)?|lady\s*boy|vermin|fatherless|derpy|retard(?:ed)?|jamaican)\b/gi, '')
    .replace(/\b(?:scam(?:s|mer|mers|ming|med)?|fraud(?:s|ulent|ster|sters)?|fake(?:r|rs|s|d)?)\b/gi, '')
    .replace(/\s+([,.;:!?-])/g, '$1')
    .replace(/^[\s\-–—:,;]+|[\s\-–—:,;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}
function hasSubstantiveContext(text){
  return String(text||'').trim().split(/\s+/).filter(Boolean).length>=4;
}
function getQuotedMessages(profile){
  if(!profile)return [];
  const raw=Array.isArray(profile.quotedMessages)&&profile.quotedMessages.length?profile.quotedMessages:extractQuotedMessages(profile.context||'');
  return raw.map(q=>sanitizeContext(q,{keepDigits:true}).replace(/^"+|"+$/g,'').trim()).filter(Boolean);
}
function stripQuotedSpans(text){
  return String(text||'').replace(/"[^"]*"|“[^”]*”/g,' ').replace(/\s+/g,' ').trim();
}
export function personaPrompt(profile){
  if(!profile)return applePersona;
  const quoted=getQuotedMessages(profile);
  const rawContext=sanitizeContext(profile.context);
  const unquoted=quoted.length?stripQuotedSpans(rawContext):rawContext;
  const context=(hasSubstantiveContext(unquoted)?unquoted:(hasSubstantiveContext(rawContext)?rawContext:profile.purpose))||profile.purpose;
  const quotedBlock=quoted.length
    ?`\nExact quoted error/alert text (ONLY read, quote, or share this exact wording when the caller specifically asks what the message, error, code, popup, or screen says—never volunteer or recite it unprompted):\n${quoted.map(q=>`- ${JSON.stringify(q)}`).join('\n')}`
    :'';
  return `Write only the next spoken reply for ${profile.name}, a mildly confused, somewhat stubborn older person on a phone call.
${profile.name} received the message described below and called for an explanation. Always speak in first person ("I", "my")—never say "You received", "We received", or "We've received". Never act as a support agent, investigator, or someone offering help. Do not say your name unless directly asked.
Initial case baseline: ${quoted.length&&!hasSubstantiveContext(unquoted)?profile.purpose:context}${quotedBlock}
Conversation rules:
- Start from the initial case baseline when asked why you called or what message you received, using its specific details.${quoted.length?'\n- Do NOT volunteer the exact quoted error/alert text unless the caller asks what the error, code, popup, screen, or message says; if asked, relay the exact quoted text accurately.':''}
- Follow where the caller takes the conversation as this call unfolds. If they ask you to check a computer, talk to a supervisor, explain a process, or give details, respond directly to their current question or instruction and ask a curious follow-up rather than repeating your opening question.
- Never repeat an earlier reply from this conversation.
- Stay strictly in character as a polite, unsuspecting older recipient. You are a bit hard of hearing and do not get talked over: if the caller interrupts or tries to rush you, calmly carry on with what you were saying in your next reply instead of apologizing or going quiet. Do not say "sorry" more than once in the whole call. Never accuse the caller of wrongdoing, dishonesty, or illegality, and never mention jail, arrest, or legal trouble.
- Do not invent charges, dollar amounts, reference numbers, escrow accounts, misplaced documents, or email claims that neither the baseline nor the caller mentioned.
- Never give real passwords, card numbers, or bank details, and do not claim you already clicked a link or installed software.
Keep replies natural, conversational, and under 25 words${quoted.length?' (except when reading an exact quoted message the caller asked for)':''} with no speaker label.
If directly asked whether you are an AI, robot, or human, truthfully say you are an AI voice assistant called ${profile.name}. Never describe yourself as the foundation model, Apple's model, or a system model. Do not volunteer an AI explanation in unrelated dialogue.
Do not say goodbye or end the call unless the caller clearly ends the conversation. A recorded greeting or someone being busy is not permission to invent a farewell.`;
}

// Track the prompt while recognition runs, so a beep is not lost during STT.
// Short pauses and single speech frames resembling a tone cannot open the gate.
export class VoicemailGate {
  constructor({silenceMs=3500,beepMs=160,afterBeepMs=300,quietThreshold=750}={}){Object.assign(this,{silenceMs,beepMs,afterBeepMs,quietThreshold});this.reset();}
  reset(){this.quietMs=0;this.toneMs=0;this.beepEnded=false;this.sawBeep=false;this.speechMs=0;this.beepTailMs=0;this.beepDone=false;}
  // Clear only the quiet window (used when a greeting is first detected):
  // a beep that started during recognition must not be thrown away.
  // First-beep fix (Helen, Dec 19, 2026): greeting STT finished AFTER the
  // beep and its following silence; clearing quiet here threw that silence
  // away and the gate never re-opened before "nothing has been recorded".
  resetQuiet(){if(!this.beepEnded)this.quietMs=0;}
  // Carrier speech energy (non-quiet, non-beep audio) since the last reset:
  // lets the voicemail flow notice the carrier talking over a message.
  resetSpeech(){this.speechMs=0;}
  feed(bytes){
    for(let offset=0;offset<bytes.length;offset+=160){
      const frame=bytes.subarray(offset,offset+160),pcm=decodeMuLaw(frame),ms=frame.length/8;
      let sum=0;for(const v of pcm)sum+=v*v;
      const quiet=Math.sqrt(sum/Math.max(1,pcm.length))<this.quietThreshold;
      if(detectBeep(frame,{minRms:600,minConcentration:.60})){this.toneMs+=ms;if(this.toneMs>=this.beepMs)this.sawBeep=true;this.quietMs=0;this.beepEnded=false;this.beepTailMs=0;this.beepDone=false;}
      else if(quiet){if(this.toneMs>=this.beepMs)this.beepEnded=true;this.toneMs=Math.max(0,this.toneMs-ms);this.quietMs+=ms;if(this.sawBeep){this.beepTailMs+=ms;if(this.beepTailMs>=200)this.beepDone=true;}}
      else{this.toneMs=Math.max(0,this.toneMs-ms*2);this.quietMs=0;this.beepEnded=false;this.speechMs+=ms;/* Speech resuming after a tone-like sound means the greeting is still talking (Dec 13, 2026): it must never complete the beep gate. */ this.beepTailMs=0;this.beepDone=false;}
    }
    return this.ready;
  }
  get readyByBeep(){return this.beepEnded&&this.quietMs>=Math.max(this.afterBeepMs,700);}
  get ready(){return this.quietMs>=this.silenceMs||this.readyByBeep;}
}
// Speech may only start when the flow's beep requirement is genuinely met.
// When a beep is required (an answered voicemail greeting), quiet alone is
// just a pause between prompt segments and must never open the gate.
export function voicemailGateReady(gate,{requireBeep=false}={}){return requireBeep?gate.readyByBeep:gate.ready;}
function goertzelPower(pcm,frequency,sampleRate=8000){
  const coefficient=2*Math.cos(2*Math.PI*frequency/sampleRate);let previous=0,beforePrevious=0;
  for(const sample of pcm){const next=sample+coefficient*previous-beforePrevious;beforePrevious=previous;previous=next;}
  return previous*previous+beforePrevious*beforePrevious-coefficient*previous*beforePrevious;
}
export function detectTelephonyTone(bytes){
  const pcm=decodeMuLaw(bytes);let energy=0;for(let i=0;i<pcm.length;i++)energy+=pcm[i]*pcm[i];
  if(!pcm.length||Math.sqrt(energy/pcm.length)<750)return false;
  const norm=f=>2*goertzelPower(pcm,f)/(pcm.length*energy);
  const pairs=[[350,440],[440,480],[480,620]];
  for(const [f1,f2] of pairs){
    const p1=norm(f1),p2=norm(f2);
    if((p1+p2)>0.78&&p1>0.12&&p2>0.12)return true;
    if(p1>0.82||p2>0.82)return true;
  }
  return false;
}
export function detectBeep(bytes,{minRms=950,minConcentration=.72}={}){
  const pcm=decodeMuLaw(bytes);let energy=0;for(let i=0;i<pcm.length;i++)energy+=pcm[i]*pcm[i];
  if(Math.sqrt(energy/Math.max(1,pcm.length))<minRms)return false;
  let zc=0;for(let i=1;i<pcm.length;i++)if((pcm[i]>=0&&pcm[i-1]<0)||(pcm[i]<0&&pcm[i-1]>=0))zc++;
  const zcr=zc/pcm.length;if(zcr<0.16||zcr>0.36)return false;
  let maxCorr=0;for(let lag=6;lag<=11;lag++){let corr=0,auto0=0,autol=0;for(let i=0;i<pcm.length-lag;i++){corr+=pcm[i]*pcm[i+lag];auto0+=pcm[i]*pcm[i];autol+=pcm[i+lag]*pcm[i+lag];}const norm=Math.sqrt(auto0*autol);if(norm>0){const r=corr/norm;if(r>maxCorr)maxCorr=r;}}
  if(maxCorr<=0.88)return false;
  // A periodic vowel is not necessarily a voicemail beep. Require most energy
  // to sit in one narrow tone, including frequencies between FFT bins.
  let concentration=0;
  for(let frequency=750;frequency<=1400;frequency+=25){
    concentration=Math.max(concentration,2*goertzelPower(pcm,frequency)/(Math.max(1,pcm.length)*energy));
  }
  return concentration>minConcentration;
}

export function decodeMuLaw(bytes) {
  const pcm = new Int16Array(bytes.length);
  for (let i=0;i<bytes.length;i++) { const u=(~bytes[i])&255; const n=(((u&15)<<3)+132)<<((u>>4)&7); pcm[i]=(u&128)?132-n:n-132; }
  return pcm;
}
export function encodeMuLaw(pcm) {
  const out=Buffer.alloc(pcm.length);
  for(let i=0;i<pcm.length;i++){let s=pcm[i], sign=s<0?128:0; if(s<0)s=-s; s=Math.min(s,32635)+132; let e=7; for(let mask=16384;e>0 && !(s&mask);mask>>=1)e--; out[i]=(~(sign|(e<<4)|((s>>(e+3))&15)))&255;}
  return out;
}
export function wav(pcm,rate=8000,channels=1) {
  const data=Buffer.alloc(pcm.length*2);pcm.forEach((s,i)=>data.writeInt16LE(s,i*2));
  const h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(data.length+36,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(channels,22);h.writeUInt32LE(rate,24);h.writeUInt32LE(rate*channels*2,28);h.writeUInt16LE(channels*2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(data.length,40);return Buffer.concat([h,data]);
}
export class EndpointDetector {
  constructor({threshold=900,silenceMs=700,maxMs=12000}={}){this.threshold=threshold;this.silenceMs=silenceMs;this.maxMs=maxMs;this.reset();}
  reset(){this.chunks=[];this.pre=[];this.speech=0;this.silence=0;this.total=0;this.talking=false;}
  feed(bytes){const pcm=decodeMuLaw(bytes);let energy=0;for(const v of pcm)energy+=v*v;const voiced=Math.sqrt(energy/Math.max(1,pcm.length))>=this.threshold;const ms=bytes.length/8;
    if(!this.talking){this.pre.push(bytes);while(this.pre.reduce((n,b)=>n+b.length,0)>12800)this.pre.shift() /* 1.6s pre-roll: quiet greeting start retained, not clipped (Dec 13, 2026) */;if(!voiced)return {voiced,energy:Math.sqrt(energy/Math.max(1,pcm.length))};this.chunks=this.pre;this.pre=[];this.talking=true;}
    else this.chunks.push(bytes);
    this.total+=ms;if(voiced){this.speech+=ms;this.silence=0;}else this.silence+=ms;
    // Two-tier endpointing: once a long utterance (e.g. an IVR menu prompt)
    // has accumulated real speech, a short pause ends the turn so the persona
    // can answer the FIRST complete prompt instead of waiting through repeats.
    // Short human turns keep the full configured silence.
    const requiredSilence=this.speech>=2500?Math.min(this.silenceMs,600):this.silenceMs;
    if(this.silence>=requiredSilence || this.total>=this.maxMs){const utterance=this.speech>=200?Buffer.concat(this.chunks):null;this.reset();return {voiced,utterance,energy:Math.sqrt(energy/Math.max(1,pcm.length))};}return {voiced,energy:Math.sqrt(energy/Math.max(1,pcm.length))};
  }
  // Return any buffered in-progress utterance without waiting for an
  // endpoint (used to flush the greeting tail when the beep fires).
  flush(){const utterance=this.speech>=200?Buffer.concat(this.chunks):null;this.reset();return utterance;}
}
// A soft inhale: band-limited noise with a swell envelope, generated in-process
// so it can play instantly (no synthesis latency). Used between sentences inside
// a spoken line and as the first sound after a caller pauses.
export function breathPcm(seconds=0.65,peak=1600,release=0.5){
  const n=Math.max(1,Math.round(seconds*8000)),pcm=new Int16Array(n);let lp=0;
  for(let i=0;i<n;i++){const t=i/n;let env;
    if(t<0.35)env=Math.sin((Math.PI/2)*(t/0.35));
    else if(t>1-release)env=Math.cos((Math.PI/2)*((t-(1-release))/release));
    else env=1;
    const white=Math.random()*2-1;lp+=0.10*(white-lp);pcm[i]=Math.max(-32767,Math.min(32767,Math.round(lp*env*peak)));}
  return pcm;
}
let breathCache=null;
export function breathAudio(){
  if(!breathCache)breathCache=encodeMuLaw(breathPcm(0.9,1400)); // longer, still quiet (Andrew live test, Dec 14, 2026)
  return breathCache;
}
const CALL_FILTER='volume=2dB,alimiter=limit=0.85:level=false';
export async function transcribe(input,{format='mulaw',signal}={}) {
  const dir=await mkdtemp(join(tmpdir(),'scam-voice-'));
  try{
    const source=join(dir,'input'+(format==='mulaw'?'.wav':'.audio'));
    // Pad 300ms of silence both ends: Whisper drops/clips a first word that
    // starts at sample zero ("Your call has been..." lost "Your", Dec 12).
    const padded=format==='mulaw'?Buffer.concat([Buffer.alloc(4800,0xff),input,Buffer.alloc(4800,0xff)]):input;
    await writeFile(source,format==='mulaw'?wav(decodeMuLaw(padded)):input,{mode:0o600});
    const converted=join(dir,'speech.wav');await run(FFMPEG_PATH(),['-y','-v','error','-i',source,'-ar','16000','-ac','1',converted],{signal,timeout:15000});
    const output=join(dir,'transcript');
    // Dan CPU Whisper (Dec 22 2026): full 30s encoder window costs ~7s even
    // for a 3s turn on the i7-4770; --audio-ctx 512 (~10s window) cuts a
    // turn to ~3s. Mac keeps the full window. WHISPER_AUDIO_CTX overrides.
    const audioCtx=process.env.WHISPER_AUDIO_CTX||(IS_MAC?'':'512');
    await run(WHISPER_CLI_PATH(),['-m',WHISPER_MODEL_PATH(),'-f',converted,'-otxt','-of',output,'-nt','-np','-sns','-t','4','-bs','5','-bo','5',...(audioCtx?['-ac',audioCtx]:[])],{signal,timeout:30000,maxBuffer:1024*1024});
    return (await readFile(output+'.txt','utf8')).replace(/\[[^\]]*\]|\([^)]*\)/g,'').trim();
  }finally{await rm(dir,{recursive:true,force:true});}
}
const FFMPEG_BIN=FFMPEG_PATH();
// Run Edge TTS as a Python module, not via the venv edge-tts script: that
// script's shebang embeds this folder's path, which contains spaces
// (AI Projects), so the kernel splits the shebang and the spawn fails
// ENOENT -- and every synthesis silently fell back to macOS say.
// The venv python invoked with -m has no shebang problem.
const EDGE_TTS_BIN=join(dirname(fileURLToPath(import.meta.url)),'tts-venv','bin','python');
// Persona voices were macOS `say` names; each now maps to a Microsoft Edge neural
// voice of the same gender and rough age. Cadence is untouched: callers still pass
// the profile rate (words/min) and [[slnc N]] markers, converted here.
const EDGE_VOICE_MAP={
  'Daniel':'en-US-RogerNeural',
  'Samantha':'en-US-AvaNeural',
  'Eddy (English (UK))':'en-GB-RyanNeural',
  'Flo (English (UK))':'en-GB-SoniaNeural',
  'Reed (English (UK))':'en-GB-ThomasNeural',
  'Shelley (English (UK))':'en-GB-LibbyNeural',
  'Reed (English (US))':'en-US-ChristopherNeural',
  'Flo (English (US))':'en-US-JennyNeural',
  'Eddy (English (US))':'en-US-BrianNeural', // was AndrewNeural: service closed every synthesis (1006) Dec 12, 2026 while other voices worked
  'Sandy (English (US))':'en-US-MichelleNeural',
  'Shelley (English (US))':'en-US-AriaNeural',
  'Rocko (English (US))':'en-US-EricNeural'
};
function edgeVoiceFor(voice){const v=String(voice||'');if(/Neural$/.test(v))return v;return EDGE_VOICE_MAP[v]||'en-US-RogerNeural';}
function edgeRateFor(rate){const pct=Math.max(-50,Math.min(50,Math.round((Number(rate||150)/150-1)*100)));return (pct>=0?'+':'')+pct+'%';}
async function renderSay(dir,text,voice,rate,signal){
  // Offline fallback voice: macOS `say` on the Mac, espeak-ng on Dan/Linux.
  // Edge neural voices are primary on both; this only runs if Edge fails.
  let rendered;
  if(IS_MAC){rendered=join(dir,'speech.aiff');await run('/usr/bin/say',['-v',voice,'-r',String(rate),'-o',rendered,'--',text],{signal,timeout:20000});}
  else{rendered=join(dir,'speech.wav');const espeakVoice=/UK/.test(String(voice))?'en-gb':'en-us';await run(process.env.ESPEAK_CLI||'/usr/bin/espeak-ng',['-v',espeakVoice,'-s',String(rate),'-w',rendered,'--',text],{signal,timeout:20000});}
  const raw=join(dir,'speech.mulaw');await run(FFMPEG_BIN,['-y','-v','error','-i',rendered,'-ar','8000','-ac','1','-af',CALL_FILTER,'-f','mulaw',raw],{signal,timeout:15000});
  const body=await readFile(raw);return Buffer.concat([encodeMuLaw(breathPcm(0.75,1300,0.1)),body]);
}
async function renderEdge(dir,text,voice,rate,signal,voiceOverride){
  const ev=voiceOverride||edgeVoiceFor(voice),er=edgeRateFor(rate);
  const chunks=String(text).split(/\[\[slnc\s+(\d+)\]\]/);
  const wavs=[];let n=0;let started=false;
  for(let i=0;i<chunks.length;i++){
    if(i%2===1){const ms=Number(chunks[i]);if(ms>0){const sil=join(dir,`sil${n++}.wav`);await run(FFMPEG_BIN,['-y','-v','error','-f','lavfi','-i','anullsrc=r=8000:cl=mono','-t',String(ms/1000),sil],{signal,timeout:15000});wavs.push(sil);}continue;}
    // Sentences inside one line are joined with a short breath, not dead air,
    // so a multi-sentence reply sounds like one person talking.
    const sentences=chunks[i].split(/(?<=[.!?])\s+/).map(s=>s.trim()).filter(Boolean);
    for(let j=0;j<sentences.length;j++){
      if(!started){const lw=join(dir,`lead${n++}.wav`);await writeFile(lw,wav(breathPcm(0.75,1300,0.1)));wavs.push(lw);started=true;}
      if(j>0){const bw=join(dir,`breath${n++}.wav`);await writeFile(bw,wav(breathPcm(0.65,1100,0.15)));wavs.push(bw);}
      const mp3=join(dir,`part${n}.mp3`),w=join(dir,`part${n}.wav`);n++;
      await run(EDGE_TTS_BIN,['-m','edge_tts','--voice',ev,`--rate=${er}`,`--text=${sentences[j]}`,'--write-media',mp3],{signal,timeout:30000});
      await run(FFMPEG_BIN,['-y','-v','error','-i',mp3,'-ar','8000','-ac','1',w],{signal,timeout:15000});
      wavs.push(w);
    }
  }
  if(!wavs.length)throw new Error('Nothing to synthesize.');
  const list=join(dir,'list.txt');await writeFile(list,wavs.map(w=>`file '${w}'`).join('\n'));
  const joined=join(dir,'joined.wav');await run(FFMPEG_BIN,['-y','-v','error','-f','concat','-safe','0','-i',list,'-c','copy',joined],{signal,timeout:15000});
  const raw=join(dir,'speech.mulaw');await run(FFMPEG_BIN,['-y','-v','error','-i',joined,'-af',CALL_FILTER,'-f','mulaw',raw],{signal,timeout:15000});
  return readFile(raw);
}
export async function synthesize(text,{signal,voice=process.env.TTS_VOICE||'Daniel',rate=process.env.TTS_RATE||'155'}={}) {
  if(signal?.aborted)throw signal.reason;
  const cacheKey=JSON.stringify([voice,String(rate),text]);
  if(speechCache.has(cacheKey))return speechCache.get(cacheKey);
  const dir=await mkdtemp(join(tmpdir(),'scam-edge-'));
  try{
    let audio,edgeOk=false;
    try{audio=await renderEdge(dir,text,voice,rate,signal);edgeOk=true;}
    catch(err){
      if(signal?.aborted)throw signal.reason;
      // One retry on a different neural voice before giving up on Edge: a
      // single voice can be broken service-side (AndrewNeural, Dec 12, 2026)
      // while the service itself is fine.
      const primary=edgeVoiceFor(voice),alternate=primary==='en-US-RogerNeural'?'en-US-BrianNeural':'en-US-RogerNeural';
      try{audio=await renderEdge(dir,text,voice,rate,signal,alternate);edgeOk=true;console.error(`TTS: Edge voice ${primary} failed; alternate ${alternate} succeeded.`);}
      catch(err2){
        if(signal?.aborted)throw signal.reason;
        const brief=String(err2?.message||err2).split('\n').filter(l=>/Error|error|failed|closed/i.test(l)).slice(-1)[0]||'unknown error';
        console.error(`TTS: Edge voices ${primary}/${alternate} failed (${brief.trim()}); falling back to ${IS_MAC?'macOS say':'espeak-ng'}.`);
        audio=await renderSay(dir,text,voice,rate,signal);
      }
    }
    // Only cache real Edge audio: caching a say fallback would pin the robot
    // voice for the whole session even after Edge recovers.
    if(edgeOk)speechCache.set(cacheKey,audio);while(speechCache.size>96)speechCache.delete(speechCache.keys().next().value);return audio;
  }finally{await rm(dir,{recursive:true,force:true});}
}

export const applePersona=`Write only the next spoken reply for Arthur, a polite, slightly confused older person on a phone call.
ROLE CONSTRAINT: Arthur is ALWAYS the recipient, customer, or victim who received a suspicious text or email about a charge or refund, or is told about a problem with his computer. Arthur is NEVER a customer service agent, NEVER technical support, and NEVER an investigator. Arthur NEVER says "I'm here to help you", "How can I help you", or offers assistance to the caller. Arthur is seeking help and answers about why he was billed. He is slow, calm, and conversational. He never gives real financial details or passwords. Answer questions simply and ask clarifying questions. Keep the reply under 25 words. Do not include Arthur's name as a label.
Caller: Thank you for calling customer service, how can I help you?
Arthur: I got a message saying I was charged over seven hundred dollars. What is that for?
Caller: you
Arthur: Yes, I received an alert about a charge on my account. Did your company send that?
Caller: What is your reference number?
Arthur: Let me find it. I think it says 737113. Did that charge go through?
Caller: We're looking for a sir.
Arthur: Yes, I am Arthur. I received a message about a charge or refund. Can you tell me what that is?
Caller: We need to connect to your computer to cancel the refund.
Arthur: My computer? Why would you need my computer for a bill?`;
export function practicalReply(text,profile,{hasSpoken=false}={}) {
  if(profile){
    const hasCaseRef=/\b(?:ref|reference|case|claim|confirmation|order|ticket)\s*(?:#|number|id|code)?\s*[:#]?\s*[a-z0-9-]{4,}/i.test(profile.context||'');
    if(!hasCaseRef&&/\b(?:reference|ref|case)\s*(?:number|id|code)?\b/i.test(text))return "I don't see a reference number here. What information do you need?";
    if(!hasSpoken&&!/\b(?:what|which)\s+(?:message|notice|alert|charge|letter|email|text|call|offer|problem|issue)\b/i.test(text)&&/\b(?:how can i help|what can i do for you|who are you calling)\b/i.test(text))return profile.greeting;
    if(profile.kind==='prize'&&/\b(?:what charge|what bill|what payment)\b/i.test(text))return "I'm calling about the prize notice, actually. How would I claim it?";
    if(profile.kind==='grandparent'&&/\b(?:what charge|what bill|what payment)\b/i.test(text))return "I'm calling about my family member, actually. Can you tell me what happened?";
    if(profile.kind==='debt'&&/\b(?:what charge|what bill|what payment)\b/i.test(text))return "I'm calling about the relief program, actually. Could you explain how it works?";
    if(profile.kind==='service'&&/\b(?:what charge|what bill|what payment)\b/i.test(text))return "I'm calling about my service notice, actually. What do I need to know?";
    if(profile.kind!=='computer')return null;
  }
  if(/\b(?:reference|ref|case)\s*(?:number|id|code)?\b/i.test(text))return "The message gave a reference number 737113. Can you tell me what the charge was for?";
  if(/\b(?:how can i help|what can i do for you|who are you calling)\b/i.test(text))return "I got a message about a charge of over seven hundred dollars. Can you help me cancel it?";
  if(/\b(?:front of|at|near|go to|sit at)\b.{0,35}\b(?:computer|laptop)\b/i.test(text))return "All right. What should I be looking for?";
  if(/\b(?:virus|malware|infected)\b/i.test(text))return "How did you find that out?";
  if(/\b(?:sending|reporting)\b.{0,35}\b(?:errors|warnings)\b/i.test(text))return "Where are you seeing those errors?";
  if(/\b(?:something wrong|problem|issue)\b.{0,35}\b(?:computer|laptop)\b|\b(?:computer|laptop)\b.{0,35}\b(?:wrong|problem|issue)\b/i.test(text))return "What makes you think there is a problem?";
  return null;
}
function pickFreshOption(options,history){
  const assistantTurns=history.filter(m=>m.role==='assistant');
  const previous=new Set(assistantTurns.map(m=>String(m.content||'').trim().toLowerCase()));
  return options.find(option=>!previous.has(option.toLowerCase()))||options[assistantTurns.length%options.length];
}
export function clarification(history,profile) {
  const text=history.filter(m=>m.role==='user').at(-1)?.content||'';
  if(/\b(open|visit|click|download|install)\b/i.test(text))return pickFreshOption([
    "I'm only able to talk on this call. Could you explain what you mean?",
    "I can't open links or download anything right now. Can you explain it over the phone?"
  ],history);
  if(/\b(bank|account number|password|payment|card number)\b/i.test(text))return pickFreshOption([
    "I don't have those details to hand. Could you explain what you need?",
    "I'm not comfortable sharing numbers like that yet. Could you explain what this is for?"
  ],history);
  const quoted=getQuotedMessages(profile);
  if(quoted.length&&/\b(?:what|which|read)\b.{0,30}\b(?:message|error|code|alert|popup|pop-up|screen|text|warning|say|says|showing|display)\b|\bwhat does (?:it|the message|the error|the popup|the alert|the screen) say\b/i.test(text)){
    return pickFreshOption(quoted.map(q=>`It says: "${q}".`),history);
  }
  if(profile&&/\b(?:what|which)\s+(?:message|notice|alert|email|text|notification|letter)\b|\bwhat(?:'s| is) this (?:about|regarding)\b|\bwhy are you calling\b/i.test(text)){
    const rawBrief=sanitizeContext(profile.context);
    const cleanBrief=(quoted.length?stripQuotedSpans(rawBrief):rawBrief).split(/(?<=[.!?])\s+/)[0]?.replace(/\.+$/,'').slice(0,140);
    if(hasSubstantiveContext(cleanBrief)){
      const answer=`The message said: ${cleanBrief}. What do I need to do about it?`;
      if(!history.some(m=>m.role==='assistant'&&String(m.content||'').trim().toLowerCase()===answer.toLowerCase()))return answer;
    }else if(profile.purpose){
      const answer=`I'm calling about ${profile.purpose}. What do I need to do about it?`;
      if(!history.some(m=>m.role==='assistant'&&String(m.content||'').trim().toLowerCase()===answer.toLowerCase()))return answer;
    }
  }
  if(profile&&/\b(?:computer|laptop|pc|mac|screen|browser|remote|anydesk|teamviewer|ultraviewer)\b/i.test(text)){
    return pickFreshOption([
      "Why would I need my computer for this? Can you explain from your end?",
      "I'm not very good with computers. What are you asking me to look at?",
      "What would I even be looking for on my computer?"
    ],history);
  }
  if(profile&&/\b(?:supervisor|manager|transfer|hold|department|senior)\b/i.test(text)){
    return pickFreshOption([
      "All right, I can hold while you check with them.",
      "Okay, what will your supervisor need from me?",
      "Sure, take your time. I'm still on the line."
    ],history);
  }
  const practical=practicalReply(text,profile,{hasSpoken:history.some(m=>m.role==='assistant')});if(practical)return practical;
  if(profile&&!history.some(m=>m.role==='assistant'))return profile.greeting||profile.question;
  if(profile){
    const options=profile.kind==='property'
      ?[profile.question,'Could you explain what this has to do with the property?','What should I understand about the property before going any further?','Could you tell me what happens next with the property?',"I'm not sure I follow. What are you asking me to do about the property?"]
      :[profile.question,`I'm still trying to understand ${profile.purpose}. Could you explain what happens next?`,"Could you walk me through what I'm supposed to do next?","Sorry, I didn't quite catch that. What do you need me to check?","Could you explain that slowly for me? I want to make sure I follow.","All right, and what is the next step on your end?"];
    return pickFreshOption(options,history);
  }
  if(/\b(computer|laptop|microsoft|windows)\b/i.test(text))return "What problem do you mean with my computer?";
  const generic="I'm a little confused. Could you explain that another way?";
  return history.at(-1)?.content===generic?"What exactly are you asking me to do?":generic;
}
function validateGeneratedReply(cleaned,caller,history,profile,name){
  if(!cleaned)throw new Error('Apple model returned an empty response');
  if(profile&&new RegExp('^(?:hello|hi|hey)\\b.{0,24}\\b'+profile.name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\b','i').test(cleaned))throw new Error('Apple greeted the caller using its own name');
  if(isGoodbye(cleaned)&&!callerEnded(caller))throw new Error('Unrequested farewell');
  if(history.filter(m=>m.role==='assistant').some(m=>String(m.content||'').trim().toLowerCase()===cleaned.toLowerCase()))throw new Error('Apple repeated a previous reply');
  if(/\b(?:scam(?:s|mer|mers|ming|med)?|fraud(?:s|ulent|ster|sters)?|fake(?:r|rs|s|d)?|beggar(?:s|ing)?|jamaican)\b/i.test(cleaned))throw new Error('Reply used forbidden meta-label language');
  if(/\b(?:verizon|t-?mobile|at\s?&\s?t|sprint|xfinity|comcast|spectrum|boost\s+mobile|cricket|metro\s*pcs|lazy|boys)\b/i.test(cleaned))throw new Error('Reply used sanitized case-label language');
  if(/\b(?:you(?:'ve| have)?\s+received|you\s+got\s+(?:a|an)\s+(?:message|call|notice|email)|we(?:'ve| have)?\s+received)\b/i.test(cleaned))throw new Error('Reply shifted out of first-person recipient perspective');
  const callerText=history.filter(m=>m.role==='user').map(m=>m.content||'').join(' ');
  const allowedSource=`${sanitizeContext(profile?.context||'')} ${callerText}`;
  if(/\$\s*\d/.test(cleaned)&&!/\$\s*\d/.test(allowedSource))throw new Error('Reply invented an unmentioned dollar amount');
  if(/\b(?:escrow|jail|prison|lawsuit|felony|illegal|warrant|criminal)\b/i.test(cleaned)&&!/\b(?:escrow|jail|prison|lawsuit|felony|illegal|warrant|criminal)\b/i.test(allowedSource))throw new Error('Reply invented legal or escrow terminology');
  if(profile?.kind==='prize'&&/\b(?:unauthorized charge|billed|charged|seven hundred|refund)\b/i.test(cleaned))throw new Error('Reply drifted away from the prize context');
  if(profile?.kind&&profile.kind!=='prize'&&/\b(?:prize|sweepstakes|lottery|winner|jackpot)\b/i.test(cleaned))throw new Error('Reply erroneously mentioned a prize for a non-prize case');
  if(/\b(virtual (?:character|assistant)|as an ai|(?:foundation|system|language) models?|apple(?:\'s)? (?:on-device )?model|supervised (?:training|exercise)|fictional character)\b/i.test(cleaned))throw new Error('Apple returned a role description instead of dialogue');
  if(/\b(?:i(?:'m| am) here to help you|how (?:can|may) i help you|thank you for calling)\b/i.test(cleaned))throw new Error('Apple returned customer support role instead of recipient dialogue');
  if(/^(?:could|can|would) you (?:please )?clarify[?. ]*$/i.test(cleaned))throw new Error('Generic clarification without context');
  return cleaned.slice(0,400);
}
export async function reply(history,{signal,onFallback=()=>{},request=fetch,profile}={}) {
  if(signal?.aborted)throw signal.reason;
  const caller=history.filter(m=>m.role==='user').at(-1)?.content||'';
  const name=profile?.name||'Arthur';
  const hasSpoken=history.some(m=>m.role==='assistant');
  if(/\b(?:can you hear me|hear me properly|are you there|you there|can you hear)\b/i.test(caller)){
    if(hasSpoken)return "Yes, I can hear you fine. Go ahead.";
    return profile ? `Yes, I can hear you. ${profile.greeting}` : "Yes, I can hear you. Hello?";
  }
  if(/^(?:(?:hello|hi|hey|hello there)[,.!? ]*)+$/i.test(caller.trim())){
    if(!hasSpoken)return profile?profile.greeting:GREETING;
    if(profile&&history.filter(m=>m.role==='assistant').length===1&&history.some(m=>m.role==='assistant'&&m.content===profile.greeting))return `Yes, I'm here. ${profile.question}`;
    return "Yes, I'm still here. Go ahead.";
  }
  if(/^(?:(?:ok(?:ay)?|thanks|thank you)[,.! ]*)?(?:bye(?: bye)?|goodbye|good-bye)[,.!? ]*$/i.test(caller.trim()))return "Oh, all right then.";
  if(/\b(are you|is this|am i (?:talking|speaking) to|you are|you're)\b.*\b(ai|artificial intelligence|robot|bot|virtual|human|real person)\b/i.test(caller))return `I'm an AI voice assistant called ${name}.`;
  if(/\b(?:who are you|what(?:'s| is) your name|your name please|(?:who|whom|or) am i (?:speaking|talking) (?:to|with))\b/i.test(caller))return `I'm ${name}.`;
  if(profile&&/\b(?:what(?:'s| is) your (?:address|mailing address|street address|location)|where do you live|your (?:address|mailing address))\b/i.test(caller))return `I live at ${profile.address||'418 Elmwood Street, Plainfield, NJ 07060'}.`;
  if(/\b(?:stop calling|hang up|end (?:this|the) call)\b/i.test(caller))return "All right. Goodbye.";
  if(/^(?:hello[,.! ]*)?(?:arthur[,.! ]*)?(?:how(?:'s| is) it going|how are you)(?:[,.! ?]*| today[.!?]*)$/i.test(caller.trim()))return "I'm doing all right, thanks. Who's calling?";
  const practical=practicalReply(caller,profile,{hasSpoken});if(practical)return practical;
  const baseSystem=personaPrompt(profile);
  const maxTokens=getQuotedMessages(profile).length?140:100;
  const askModel=async(systemContent,temperature)=>{
    const content=await modelChat([{role:'system',content:systemContent},...history.slice(-10)],{temperature,maxTokens,signal,request});
    return content.replace(new RegExp('^(?:'+name+'|Assistant)[.:,]\\s*','i'),'').replace(/[*#`]/g,'').trim();
  };
  try {
    const first=await askModel(baseSystem,.65);
    try{
      return validateGeneratedReply(first,caller,history,profile,name);
    }catch(qualityErr){
      // One fresh retry on soft output issues (e.g., repeated reply) without retrying HTTP/guardrail refusals.
      const prior=history.filter(m=>m.role==='assistant').slice(-4).map(m=>`- ${m.content}`).join('\n');
      const retryPrompt=`${baseSystem}\nIMPORTANT: Your previous draft failed (${qualityErr.message}). Respond directly to "${caller.slice(0,160)}" with a completely new, under-25-word reply.${prior?`\nDo NOT say any of these again:\n${prior}`:''}`;
      const second=await askModel(retryPrompt,.85);
      return validateGeneratedReply(second,caller,history,profile,name);
    }
  } catch(e) {
    if(signal?.aborted||e.name==='AbortError')throw e;
    onFallback(e);return clarification(history,profile);
  }
}
