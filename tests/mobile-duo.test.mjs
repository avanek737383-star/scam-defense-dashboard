// Dec 12, 2026 (Andrew): mobile call buttons cut off on the right, status /
// number pill / wake pill centering, Duo 1/2 monitor toggle beside the Live
// transcript, Edge AndrewNeural outage, Whisper beam search for IVR digits.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const read=p=>readFile(new URL('../'+p,import.meta.url),'utf8');

test('mobile call buttons cannot overflow their grid columns',async()=>{
  const css=await read('public/style.css');
  assert.match(css,/\.call-main-buttons\{grid-template-columns:minmax\(0,1fr\) minmax\(0,1fr\)\}/);
  assert.match(css,/\.call-main-buttons>button\{min-width:0;width:100%;white-space:normal/);
});

test('mobile status, number pill, and wake pill are centered; wake pill is larger',async()=>{
  const css=await read('public/style.css');
  assert.match(css,/\.live-status #call-status\{text-align:center\}/);
  assert.match(css,/\.active-target-pill\{justify-content:center;text-align:center;margin-inline:auto\}/);
  assert.match(css,/#wake-lock-pill\{font-size:15px[^}]*min-height:44px/);
  assert.match(css,/\.pill-awake\{background:#dcecc9/); // readable in light mode
});

test('Duo 1/2 toggle sits right of Live transcript and switches the monitor',async()=>{
  const html=await read('public/index.html'),js=await read('public/app.js');
  assert.match(html,/Live transcript[\s\S]*id="duo-line-toggle"[\s\S]*data-duo-line="1"[\s\S]*data-duo-line="2"/);
  assert.match(js,/function monitorDuoLine\(line\)/);
  assert.match(js,/duoLineNumbers/);
  // Clicking 1/2 inside <summary> must not collapse the transcript panel.
  assert.match(js,/duo-line-btn'\)\.forEach\(btn=>btn\.addEventListener\('click',e=>\{e\.preventDefault\(\);e\.stopPropagation\(\);monitorDuoLine/);
});

test('Duo toggle stays visible through queue batches and ended partners; audio tail drains',async()=>{
  const js=await read('public/app.js'),server=await read('server.mjs'),audio=await read('audio.mjs');
  // Toggle presence is tied to the Duo run, not a live partner instant.
  assert.match(js,/duoInMotion=hasPartner\|\|Boolean\(active&&callViews\.get\(active\)\?\.duo\)\|\|Boolean\(repeatQueue\.duo&&repeatQueue\.remaining>0\)/);
  assert.match(js,/btn\.disabled=!hasPartner/);
  // Queue-launched pairs are discovered on the queue event, not the 15s poll.
  assert.match(js,/if\(d\.type==='queue'\)\{[\s\S]*?void refresh\(\);/);
  assert.match(js,/if\(d\.duoPartnerId&&!endedCallIds\.has\(d\.duoPartnerId\)\)/);
  // Ended/switch no longer truncates the scheduled monitor tail.
  assert.match(js,/clearAudio\('caller'\);/);
  assert.match(js,/disconnect\(\{keepAiTail:true\}\)/);
  assert.doesNotMatch(js,/t>now\+3/);
  // Full-mailbox: variants, late-segment queue cancel, launch-time recheck.
  assert.match(audio,/export function isFullMailboxText/);
  assert.match(server,/hasFullMailboxText\(joinedTranscriptText\(c\)\)\)\{cancelServerQueue\('Remote mailbox is full'\);purgeFullMailboxCase/); // purge even single call
  assert.match(server,/Recheck at launch time/);
});

test('Edge TTS: AndrewNeural remapped, alternate-voice retry, say fallback not cached',async()=>{
  const audio=await read('audio.mjs');
  assert.doesNotMatch(audio,/'Eddy \(English \(US\)\)':'en-US-AndrewNeural'/);
  assert.match(audio,/alternate=primary==='en-US-RogerNeural'/);
  assert.match(audio,/if\(edgeOk\)speechCache\.set/);
});

test('Whisper uses beam search so IVR digits transcribe as digits',async()=>{
  const audio=await read('audio.mjs');
  assert.match(audio,/'-bs','5','-bo','5'/);
});
