// A full local phone-media → server → real browser WebSocket → Web Audio check.
// All carrier REST requests are intercepted by mock-fetch.mjs; no phone is dialed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import crypto from 'node:crypto';
import {WebSocket} from 'ws';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const engine=process.env.BROWSER_ENGINE||'chromium',browserModule=process.env.PLAYWRIGHT_MODULE;
test(`${engine}: real monitor WebSocket delivers synthesized speech to browser audio output`,{skip:!browserModule},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'scam-monitor-')),account='AC'+'a'.repeat(32),token='b'.repeat(32),publicBase='https://example.test';
 await writeFile(join(dir,'state.json'),JSON.stringify({cases:[{id:'synthetic',phone:'+15555550112',label:'Synthetic prize case',reason:'A PCH prize notice says I won. Ask how to claim it.'}],trash:[],events:[],stopped:false}));
 const child=spawn(process.execPath,['--import',resolve('tests/mock-fetch.mjs'),'server.mjs'],{env:{...process.env,PORT:'19887',WEBHOOK_PORT:'19888',DATA_DIR:dir,TWILIO_ACCOUNT_SID:account,TWILIO_AUTH_TOKEN:token,TWILIO_PHONE_NUMBER:'+15555550104',WEBHOOK_PUBLIC_BASE_URL:publicBase},stdio:['ignore','pipe','pipe']});
 let logs='',browser,carrier;child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
 try{
  let ready=false;for(let i=0;i<60;i++){try{if((await fetch('http://127.0.0.1:19887/')).ok){ready=true;break;}}catch{}await wait(100);}assert.ok(ready,logs);
  const pw=await import(pathToFileURL(resolve(browserModule)).href);
  browser=await pw[engine].launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
  const context=await browser.newContext({...pw.devices['iPhone 13'],deviceScaleFactor:1}),page=await context.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:19887/');
  await page.locator('#enable-audio').click();
  await page.locator('.wagon-card:not([data-clone]) .wagon-call-btn').click();
  await page.waitForFunction(()=>active!==null,{},{timeout:30000});
  const id=await page.evaluate(()=>active),params={AccountSid:account,CallSid:'CA'+'1'.repeat(32)},path='/twilio/voice/outbound?id='+id;
  const signature=(path,params={})=>crypto.createHmac('sha1',token).update(Object.keys(params).sort().reduce((s,k)=>s+k+params[k],publicBase+path)).digest('base64');
  const xml=await(await fetch('http://127.0.0.1:19888'+path,{method:'POST',headers:{'x-twilio-signature':signature(path,params)},body:new URLSearchParams(params)})).text();
  const nonce=xml.match(/name="nonce" value="([^"]+)"/)[1];
  carrier=new WebSocket('ws://127.0.0.1:19888/twilio/media',{headers:{'x-twilio-signature':signature('/twilio/media')}});
  await new Promise((r,j)=>{carrier.once('open',r);carrier.once('error',j);});
  carrier.send(JSON.stringify({event:'start',start:{accountSid:account,callSid:params.CallSid,streamSid:'MZmonitor',customParameters:{id,nonce},mediaFormat:{encoding:'audio/x-mulaw',sampleRate:8000,channels:1}}}));
  await page.waitForFunction(()=>lastAudioAt>0&&lastScheduledAt>0,{},{timeout:15000});
  let peak=0;
  for(let i=0;i<15;i++){await wait(80);peak=Math.max(peak,await page.evaluate(()=>{const samples=new Float32Array(monitorAnalyser.fftSize);monitorAnalyser.getFloatTimeDomainData(samples);return Math.max(...samples.map(Math.abs));}));}
  assert.ok(peak>.005,'Real WebSocket speech must produce a non-silent Web Audio signal');
  assert.match(await page.locator('#call-status').textContent(),/Connected/);
  assert.match(await page.locator('#transcript').textContent(),/prize/);
  assert.equal(await page.locator('#audio-health').count(),0,'The redundant audio status line stays removed (Andrew, Dec 8, 2026)');
  assert.deepEqual(errors,[]);
  await page.locator('#stop').click();await page.waitForFunction(()=>active===null);
  await context.close();
 }finally{
  carrier?.close();if(browser)await browser.close();child.kill('SIGTERM');
  await Promise.race([new Promise(r=>child.once('exit',r)),wait(3000)]);if(child.exitCode===null)child.kill('SIGKILL');await rm(dir,{recursive:true,force:true});
 }
});
