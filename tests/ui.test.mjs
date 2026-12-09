// Optional browser regression suite. PLAYWRIGHT_MODULE points to index.mjs.
// BROWSER_ENGINE can be chromium or webkit; BROWSER_EXECUTABLE is optional.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {encodeMuLaw} from '../audio.mjs';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const browserModule=process.env.PLAYWRIGHT_MODULE,engine=process.env.BROWSER_ENGINE||'chromium';

test(`${engine}: circular mobile swipes, save selection, undo, zoom, connected state and hangup/redial`,{skip:!browserModule},async()=>{
  const pw=await import(pathToFileURL(resolve(browserModule)).href);
  const cases=Array.from({length:4},(_,i)=>({id:`case-${i}`,phone:`+1555010000${i}`,label:i===0?'Long case '+('Label'.repeat(18)):`Case ${i}`,reason:i===0?'https://example.test/'+('long-link-'.repeat(45)):'Synthetic case context'}));
  const state={cases,trash:[{...cases[0],id:'trash-1'}],events:[],calls:[],ai:{loaded:true},twilioConfigured:true,stopped:false};
  let calledCase=null,callCount=0,delayNextSaveMs=0;
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    const data=body?JSON.parse(body):{},path=req.url;
    res.setHeader('content-type','application/json');
    const send=data=>res.end(JSON.stringify(data));
    if(path==='/api/state')return send(state);
    if(path==='/api/cases'&&req.method==='POST'){
      const item={...data,id:'new-case'};state.cases.unshift(item);return send(item);
    }
    if(path.startsWith('/api/cases/')&&req.method==='DELETE'){
      const id=path.split('/')[3],item=state.cases.find(c=>c.id===id);state.cases=state.cases.filter(c=>c.id!==id);state.trash.unshift(item);return send({ok:true});
    }
    if(path.startsWith('/api/cases/')&&req.method==='PATCH'){if(delayNextSaveMs){const delay=delayNextSaveMs;delayNextSaveMs=0;await wait(delay);}const item=state.cases.find(c=>c.id===path.split('/')[3]);Object.assign(item,data);return send(item);}
    if(path.endsWith('/restore')){
      const id=path.split('/')[3],item=state.trash.find(c=>c.id===id);state.trash=state.trash.filter(c=>c.id!==id);state.cases.unshift(item);return send({ok:true});
    }
    if(path==='/api/calls'){
      calledCase=data.caseId;callCount++;state.calls=[{id:`mock-call-${callCount}`,caseId:data.caseId,phone:state.cases.find(item=>item.id===data.caseId)?.phone,status:'in-progress',mode:'audio-connecting',revision:0,profile:{name:'Dorothy',voice:'Grandma (English (US))'},ended:false}];return send({id:state.calls[0].id});
    }
    if(path==='/api/hangup'){state.calls=[];return send({ok:true});}
    if(path.startsWith('/api/'))return send({ok:true});
    const file=path==='/'?'index.html':path.slice(1);
    if(!['index.html','app.js','style.css'].includes(file)){res.statusCode=404;return res.end();}
    res.setHeader('content-type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html');
    res.end(await readFile(new URL('../public/'+file,import.meta.url)));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let browser;
  try{
    browser=await pw[engine].launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
    const context=await browser.newContext({...pw.devices['iPhone 13'],deviceScaleFactor:1});
    const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(()=>{window.WebSocket=class {constructor(){window.testSocket=this;window.socketCount=(window.socketCount||0)+1;}close(){}};});
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(()=>document.querySelectorAll('.wagon-card:not([data-clone])').length===4);
    await wait(300);
    const selected=()=>page.locator('.wagon-card.active:not([data-clone])');
    const noOverflow=async()=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&scrollX===0),true);
    await noOverflow();
    assert.equal(await page.locator('.wagon-panel').isVisible(),true);
    assert.equal(await page.locator('#case-log').isVisible(),false);
    assert.equal(await page.locator('#recycle-bin').isVisible(),false);
    assert.equal(await page.locator('#recent-activity').isVisible(),false);
    assert.equal(await page.locator('#wagon-prev,#wagon-next,#wagon-counter,#end-call,.dtmf-btn,#setup-form,#resume-operations').count(),0);
    assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('.wagon-card:not([data-clone])')].map(c=>c.dataset.id)),state.cases.map(c=>c.id));
    const stop=await page.locator('#stop').boundingBox();assert.ok(stop.height>=52&&stop.x>=0&&stop.x+stop.width<=390);
    await page.locator('#wagon-track').scrollIntoViewIfNeeded();
    let cdp;
    if(engine==='chromium')cdp=await context.newCDPSession(page);
    async function swipe(direction,expected){
      if(cdp){
        const rect=await page.locator('#wagon-track').boundingBox(),y=rect.y+100,start=direction>0?300:80;
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:start,y}]});
        for(let step=1;step<=10;step++){
          await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start-direction*step*20,y}]});
          await wait(25);
        }
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      }else{
        // WebKit's browser protocol exposes no touch-drag API. Exercise its native
        // scroll/snap/scrollend path, including both sentinel transitions.
        await page.locator('#wagon-track').evaluate((track,d)=>{
          const cards=track.querySelectorAll('.wagon-card'),step=cards[1].offsetLeft-cards[0].offsetLeft;
          track.scrollBy({left:d*step,behavior:'smooth'});
        },direction);
      }
      await page.waitForFunction(id=>document.querySelector('.wagon-card.active:not([data-clone])')?.dataset.id===id,expected);
      await wait(300);
      assert.equal(await selected().getAttribute('data-id'),expected);await noOverflow();
    }
    // Multiple full loops in both directions; every gesture crosses to one neighbor.
    for(let i=0;i<8;i++)await swipe(-1,`case-${(3-i%4+4)%4}`);
    for(let i=0;i<8;i++)await swipe(1,`case-${(i+1)%4}`);
    assert.equal(calledCase,null,'Swiping cannot place a call');
    await page.locator('#case-form input[name="label"]').fill('A case still being entered');
    const before=await page.evaluate(()=>({y:scrollY,x:document.querySelector('#wagon-track').scrollLeft,scale:visualViewport.scale}));
    assert.equal(await page.locator('#case-form input[name="label"]').evaluate(el=>Number.parseFloat(getComputedStyle(el).fontSize)>=16),true);
    await page.evaluate(()=>{window.originalCard=document.querySelector('.wagon-card');return refresh();});
    assert.equal(await page.evaluate(()=>window.originalCard===document.querySelector('.wagon-card')),true);
    assert.equal(await page.locator('#case-form input[name="label"]').inputValue(),'A case still being entered');
    await wait(15500);
    assert.ok(Math.abs((await page.evaluate(()=>scrollY))-before.y)<=1);
    assert.equal(await page.evaluate(()=>visualViewport.scale),before.scale);
    await noOverflow();
    await page.locator('#case-form textarea').fill('PCH prize notice says I won. Ask how to claim it.');
    await page.locator('#phone-input').fill('5555550112');
    await page.locator('#case-form input[type="checkbox"]').check();
    await page.locator('#save-case').click();
    await page.waitForFunction(()=>document.querySelector('.wagon-card.active:not([data-clone])')?.dataset.id==='new-case'&&scrollY<2);
    assert.equal(await page.locator('#phone-input').inputValue(),'');
    assert.equal(await page.locator('#case-form input[name="label"]').inputValue(),'');
    await selected().locator('.case-del').click();
    await page.waitForFunction(()=>!savedCases.some(c=>c.id==='new-case'));
    assert.equal(await page.locator('#undo-remove').isVisible(),true);
    await page.locator('#undo-remove').click();
    await page.waitForFunction(()=>savedCases[0]?.id==='new-case');
    assert.equal(await selected().getAttribute('data-id'),'new-case');
    assert.equal(await page.locator('#undo-remove').isVisible(),false);
    await page.locator('.wagon-card[data-id="case-0"]:not([data-clone]) .case-edit').click();
    assert.equal(await page.locator('#case-form-title').textContent(),'Edit case context');
    await page.locator('#case-form textarea').fill('https://example.test/prize');
    assert.notEqual(await page.locator('#case-form textarea').evaluate(el=>el.validationMessage),'');
    await page.locator('#case-form textarea').fill('A prize notice says I won. Ask how to claim it and why there is a fee.');
    delayNextSaveMs=500;
    await page.locator('#save-case').click();
    if(engine==='chromium')await page.mouse.wheel(0,-120);
    else await page.keyboard.press('ArrowUp');
    await page.waitForFunction(()=>document.querySelector('#case-form-title').textContent==='Add a case');
    await wait(300);
    assert.ok(await page.evaluate(()=>scrollY>50),'A late save response cannot override user navigation with a top jump');
    assert.ok(state.cases.find(c=>c.id==='case-0').reason.includes('prize'));
    for(const width of [320,390,768,980]){await page.setViewportSize({width,height:844});await noOverflow();}
    const out=process.env.UI_QA_DIR;
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>{document.activeElement.blur();scrollTo(0,0);});
    if(out){await mkdir(out,{recursive:true});await page.screenshot({path:resolve(out,engine+'-mobile.png')});}
    await page.setViewportSize({width:1280,height:900});
    assert.equal(await page.locator('.wagon-panel').isVisible(),false);
    assert.equal(await page.locator('#case-log').isVisible(),true);
    assert.equal(await page.locator('#recycle-bin').isVisible(),true);
    assert.equal(await page.locator('#recent-activity').isVisible(),false);
    await noOverflow();
    assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('#cases .case-call')].map(c=>c.dataset.id)),state.cases.map(c=>c.id));
    await page.locator('h1').click();await page.keyboard.press('ArrowRight');await page.keyboard.press('1');
    assert.equal(calledCase,null,'Desktop cannot call an invisible carousel selection');
    await page.locator('#enable-audio').click();
    await page.waitForFunction(()=>audioContext?.state==='running');
    await page.locator('#cases .case-call').first().click();
    await page.waitForFunction(()=>active==='mock-call-1');assert.equal(calledCase,'new-case');
    state.cases.unshift({id:'during-call',phone:'+15555550107',label:'Added during call',reason:'Synthetic test context'});
    await page.evaluate(()=>refresh({selectCaseId:'case-1'}));
    assert.equal(await selected().getAttribute('data-id'),'new-case','Saving a case during a call must retain the active-call case in the carousel');
    assert.doesNotMatch(await page.locator('#session-pill').textContent(),/^connecting$/i);
    assert.match(await page.locator('#call-status').textContent(),/Connected/);
    await page.evaluate(()=>testSocket.onmessage({data:JSON.stringify({type:'status',status:'Speaking',callStatus:'in-progress',activity:'Speaking',revision:10,profile:{name:'Dorothy',voice:'Grandma (English (US))'}})}));
    state.calls[0].status='ringing';state.calls[0].revision=2;
    await page.evaluate(()=>refresh());assert.match(await page.locator('#call-status').textContent(),/Connected.*Speaking/);
    state.calls[0].status='in-progress';state.calls[0].revision=11;
    await page.evaluate(()=>testSocket.onclose());await page.waitForFunction(()=>window.socketCount===2);
    await page.evaluate(()=>testSocket.onmessage({data:JSON.stringify({type:'snapshot',mode:'ai',status:'in-progress',revision:12,profile:{name:'Dorothy',voice:'Grandma (English (US))'},transcript:[{role:'ai',text:'Restored transcript after reconnect'}]})}));
    assert.match(await page.locator('#transcript').textContent(),/Dorothy: Restored transcript/);
    assert.equal(await page.locator('#transcript-panel').evaluate(el=>el.previousElementSibling?.classList.contains('audio-controls')),true);
    await page.evaluate(()=>testSocket.onmessage({data:JSON.stringify({type:'transcript',role:'caller',kind:'voicemail',text:'A complete voicemail prompt appears as soon as recognition finishes.',durationMs:12000,caseId:'new-case',revision:13})}));
    assert.match(await page.locator('#transcript').textContent(),/A complete voicemail prompt appears as soon as recognition finishes/);
    assert.equal(await page.locator('#transcript .typing-cursor').count(),0,'Caller transcripts must not fake real-time typing while delayed recognition completes');
    // Verify decoded call audio reaches the actual Web Audio graph, rather than
    // only checking a transcript or a mocked playback function.
    await wait(300);
    const pcm=Int16Array.from({length:8000},(_,i)=>Math.sin(2*Math.PI*500*i/8000)*9000),payload=encodeMuLaw(pcm).toString('base64');
    await page.evaluate(payload=>testSocket.onmessage({data:JSON.stringify({type:'audio',track:'ai',payload})}),payload);
    let peak=0;
    for(let i=0;i<8;i++){await wait(70);peak=Math.max(peak,await page.evaluate(()=>{const data=new Float32Array(monitorAnalyser.fftSize);monitorAnalyser.getFloatTimeDomainData(data);return Math.max(...data.map(Math.abs));}));}
    assert.ok(peak>.01,'Call audio must reach the live monitor output graph');
    assert.equal(await page.locator('#audio-health').count(),0,'The redundant audio status line stays removed (Andrew, Dec 8, 2026)');

    await page.locator('#enable-audio').click();
    assert.equal(await page.locator('#enable-audio').textContent(),'Sound off');
    assert.equal(await page.locator('#enable-audio').getAttribute('aria-checked'),'false');
    assert.equal(await page.evaluate(()=>active),'mock-call-1','Sound off cannot end the remote conversation');
    assert.equal(await page.evaluate(()=>localStorage.getItem('scam-monitor-sound')),'off');
    assert.equal(await page.locator('#test-sound').isDisabled(),true);
    await page.locator('#enable-audio').click();
    assert.equal(await page.locator('#enable-audio').textContent(),'Sound on');
    assert.equal(await page.evaluate(()=>localStorage.getItem('scam-monitor-sound')),'on');
    await page.locator('#test-sound').click();
    await page.evaluate(()=>{window.tonePlayed=false;hangupTone=async()=>{window.tonePlayed=true;};});
    await page.locator('#stop').click();await page.waitForFunction(()=>tonePlayed&&active===null);
    assert.equal(state.stopped,false);
    await page.locator('#enable-audio').click();
    assert.equal(await page.locator('#enable-audio').textContent(),'Sound off');
    await page.locator('#cases .case-call').first().click();await page.waitForFunction(()=>active==='mock-call-2');
    assert.equal(await page.evaluate(()=>audioEnabled),false,'The next call must preserve Sound off');
    await page.reload();
    await page.waitForFunction(()=>active==='mock-call-2');
    assert.equal(await page.locator('#enable-audio').textContent(),'Sound off');
    assert.equal(await page.evaluate(()=>audioContext),null,'Reload cannot silently activate a muted monitor');
    assert.equal(callCount,2,'The next call needs no Resume step');
    if(out)await page.screenshot({path:resolve(out,engine+'-desktop.png'),fullPage:true});
    assert.deepEqual(errors,[]);await context.close();
  }catch(e){console.error('UI check failed before browser cleanup:',e);throw e;}finally{if(browser)await browser.close();await new Promise(r=>server.close(r));}
});
