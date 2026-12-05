import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const modulePath=process.env.PLAYWRIGHT_MODULE;
test('case memory collapses compactly, scrolls on mobile and stays open during updates',{skip:!modulePath},async()=>{
 const pw=await import(pathToFileURL(resolve(modulePath)).href);
 const cases=[{id:'first',label:'Property case',phone:'+15550100001',reason:'A property purchase offer.',masterSummary:{text:'Caller claimed a fee. '+('An unresolved claim. '.repeat(100))}},{id:'second',label:'Another case',phone:'+15550100002',reason:'An unrelated notice.'}];
 let placed=0;
 const server=http.createServer(async(req,res)=>{
  if(req.url==='/api/state'){res.setHeader('content-type','application/json');return res.end(JSON.stringify({cases,trash:[],events:[],calls:[],ai:{loaded:true},twilioConfigured:true,stopped:false}));}
  if(req.url==='/api/calls')placed++;
  if(req.url.startsWith('/api/')){res.setHeader('content-type','application/json');return res.end('{}');}
  const file=req.url==='/'?'index.html':req.url.slice(1);
  if(!['index.html','app.js','style.css','phone-format.js'].includes(file)){res.statusCode=404;return res.end();}
  res.setHeader('content-type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html');res.end(await readFile(new URL('../public/'+file,import.meta.url)));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 let browser;
 try{
  browser=await pw.chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE});
  const page=await browser.newPage({viewport:{width:375,height:667},isMobile:true,hasTouch:true});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const card=page.locator('#wagon-track .wagon-card[data-id="first"]:not([data-clone])'),memory=card.locator('.case-memory');
  await memory.waitFor();await card.scrollIntoViewIfNeeded();
  assert.equal(await memory.evaluate(el=>el.open),false);
  const initialHeight=(await card.boundingBox()).height;
  await memory.locator('summary').click();
  assert.match(await memory.textContent(),/Caller claimed a fee/);
  assert.equal(await memory.locator('.case-memory-body').evaluate(el=>el.clientHeight<=180&&el.scrollHeight>el.clientHeight),true);
  cases[0].masterSummary.text+=' Updated.';await page.evaluate(()=>refresh());
  assert.equal(await memory.evaluate(el=>el.open),true);
  assert.match(await memory.textContent(),/Updated/);
  await page.screenshot({path:'/tmp/scam-case-memory-mobile-expanded.png'});
  await memory.locator('summary').click();
  await page.waitForFunction(()=>[...document.querySelectorAll('.case-memory')].every(el=>!el.open));
  assert.ok((await card.boundingBox()).height<=initialHeight+2,'Closing must shrink the card, including hidden carousel copies');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:'/tmp/scam-case-memory-mobile-collapsed.png'});
  await page.evaluate(()=>setWagonIndex(1));
  const other=page.locator('#wagon-track .wagon-card[data-id="second"]:not([data-clone]) .case-memory');
  await other.locator('summary').click();assert.match(await other.textContent(),/No case memory yet/);
  await other.locator('summary').click();
  await page.setViewportSize({width:1280,height:900});await page.evaluate(()=>setWagonIndex(0));
  await memory.locator('summary').click();assert.equal(await memory.evaluate(el=>el.open),true);
  assert.equal(placed,0);assert.deepEqual(errors,[]);
 }finally{await browser?.close();await new Promise(r=>server.close(r));}
});
