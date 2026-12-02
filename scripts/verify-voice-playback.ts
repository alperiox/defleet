// Classic PTT regression: a blocked asynchronous reply must retry on the original unlocked element.
import {chromium} from 'playwright-core';
import {createApp} from '../src/app';
import {mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const out=resolve(process.argv[2]||'/tmp/AGEN-78-classic-sound');mkdirSync(out,{recursive:true});
const {app,hub,store}=createApp(':memory:','sound-fixture');
const browser=await chromium.launch({channel:'chrome',headless:true});const page=await browser.newPage({serviceWorkers:'block',viewport:{width:390,height:844}});let checks=0;const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
const check=(name:string,ok:boolean)=>{if(!ok)throw Error(name);checks++;console.log('ok '+name);};
await page.addInitScript(()=>{
 localStorage.setItem('fleet-tour-done','1');localStorage.setItem('fleet-voice-preferences',JSON.stringify({transport:'classic',interruption:'headphones'}));
 const fixture=(window as any).soundFixture={contexts:0,plays:[] as any[],allow:false};
 const Native=AudioContext;const generator=new Native();const stream=generator.createMediaStreamDestination().stream;
 (window as any).AudioContext=class extends Native{constructor(...args:any[]){super(...args);fixture.contexts++;}};
 Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>stream.clone()}});
 class Recorder{static isTypeSupported(){return true;}state='inactive';mimeType='audio/webm';ondataavailable:any;onstop:any;start(){this.state='recording';}stop(){this.state='inactive';this.ondataavailable?.({data:new Blob(['recorded fixture'],{type:this.mimeType})});this.onstop?.();}}
 (window as any).MediaRecorder=Recorder;
 HTMLMediaElement.prototype.play=function(){fixture.plays.push({element:this,src:this.src,activation:navigator.userActivation.isActive});if(this.src.startsWith('blob:')&&!fixture.allow)return Promise.reject(new DOMException('DO NOT DISPLAY PRIVATE ERROR','NotAllowedError'));if(this.src.startsWith('blob:'))setTimeout(()=>this.dispatchEvent(new Event('ended')),30);return Promise.resolve();};HTMLMediaElement.prototype.pause=function(){};
});
await page.route('https://sound.test/**',async route=>{
 const req=route.request(),url=new URL(req.url());
 if(url.pathname==='/api/events')return route.fulfill({status:200,contentType:'text/event-stream',body:': fixture\n\n'});
 if(url.pathname==='/api/voice/transcribe')return route.fulfill({status:200,json:{text:'Hello there',ms:10}});
 if(url.pathname==='/api/voice/turn')return route.fulfill({status:200,json:{sessionId:'sound-session',reply:'Here is the spoken answer.',toolCalls:[],timings:{thinkMs:10}}});
 if(url.pathname==='/api/voice/speak')return route.fulfill({status:200,contentType:'audio/wav',body:Buffer.from('synthetic fixture; play is stubbed')});
 const response=await app.fetch(new Request(req.url(),{method:req.method(),headers:req.headers(),body:['GET','HEAD'].includes(req.method())?undefined:req.postDataBuffer()}));return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
});
try{
 await page.goto('https://sound.test/?token=sound-fixture#/voice');await page.locator('#voice-mic-btn').click();await page.waitForFunction(()=>(window as any).__voiceTab.state==='listening');
 check('one output context primed in Talk click',await page.evaluate(()=>(window as any).soundFixture.contexts===1&&(window as any).soundFixture.plays[0].activation));
 await page.locator('#voice-mic-btn').click();await page.locator('#voice-enable-sound:not([hidden])').waitFor();
 check('blocked Classic reply is not silently discarded',await page.evaluate(()=>(window as any).__voiceTab.state==='speaking'));
 check('Classic reply reuses the gesture-unlocked element',await page.evaluate(()=>{const p=(window as any).soundFixture.plays;return p.filter(x=>x.src.startsWith('blob:')).every(x=>x.element===p[0].element);}));
 await page.locator('.voice-sound-details summary').click();
 check('human-readable code, no private error',await page.locator('#voice-sound-diagnostics').innerText().then(s=>s.includes('classic_play / NotAllowedError')&&!s.includes('PRIVATE')));
 await page.screenshot({path:out+'/classic-blocked-phone.png'});
 await page.evaluate(()=>(window as any).soundFixture.allow=true);await page.locator('#voice-enable-sound').click();await page.waitForFunction(()=>(window as any).__voiceTab.state==='idle');
 check('retry in a gesture completes the original reply',await page.locator('#voice-enable-sound').isHidden());
 check('no extra output element or context created for retry',await page.evaluate(()=>{const f=(window as any).soundFixture;return f.contexts===1&&new Set(f.plays.map(x=>x.element)).size===1;}));
 check('no uncaught errors',errors.length===0);writeFileSync(out+'/results.json',JSON.stringify({checks,errors,realIOS:false,paidCalls:0},null,2));
}finally{await page.close();await browser.close();store.db.close();rmSync(hub.dataDir,{recursive:true,force:true});}
