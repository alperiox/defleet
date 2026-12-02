// Deterministic browser harness: real controller, fake SDK transport, authenticated hub HTTP.
import {chromium} from 'playwright-core';
import {mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {createApp} from '../src/app';
import {closeBrowserQuietly,closePageQuietly,stageGuard} from './voice-preflight';
const out=resolve(process.argv[2]||'/tmp/AGEN-74-preview');mkdirSync(out,{recursive:true});
const stage=stageGuard('verify-voice-live');
const fakeSdk=`export const RoomEvent={DataReceived:'data',TrackSubscribed:'track',Reconnecting:'reconnecting',Reconnected:'reconnected',Disconnected:'disconnected',AudioPlaybackStatusChanged:'audio-playback'};export const Track={Kind:{Audio:'audio'}};
export class Room {
 constructor(options){this.handlers={};this.options=options;this.localParticipant={audioTrackPublications:new Map(),setMicrophoneEnabled:async()=>{if(window.liveFixture.failStage==='microphone_hang')await new Promise(resolve=>window.liveFixture.releaseMic=resolve);if(window.liveFixture.failStage==='microphone')throw new DOMException('fixture','NotAllowedError');const stream=await navigator.mediaDevices.getUserMedia({audio:true});for(const track of stream.getTracks())this.localParticipant.audioTrackPublications.set(track.id,{track});},publishData:async(bytes,options)=>window.liveFixture.commands.push({body:JSON.parse(new TextDecoder().decode(bytes)),options})};window.liveFixture.room=this;}
 on(name,fn){(this.handlers[name]??=[]).push(fn);return this;} emit(name,...args){for(const fn of this.handlers[name]||[])fn(...args);} removeAllListeners(){this.handlers={};}
 async connect(){if(window.liveFixture.failStage==='connect_hang')return new Promise(()=>{});if(window.liveFixture.failStage==='cloud_connect')throw Error('fixture');if(window.liveFixture.failStage!=='worker_ready')setTimeout(()=>this.status({kind:'ready'}),10);} async startAudio(){document.querySelectorAll('audio[hidden]').forEach(el=>el.muted=false);window.liveFixture.audioStarts=(window.liveFixture.audioStarts||0)+1;if(window.liveFixture.failStage==='audio_start')throw new DOMException('fixture','NotAllowedError');} async disconnect(){window.liveFixture.disconnects++;}
 status(value){this.emit('data',new TextEncoder().encode(JSON.stringify(value)),{identity:'worker'},0,'fleet.spike');}
}`;
const build=await Bun.build({entrypoints:[resolve('ui/voice-live.ts')],target:'browser',plugins:[{name:'fixture-sdk',setup(b){b.onResolve({filter:/^livekit-client$/},()=>({path:'fixture-sdk',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:fakeSdk,loader:'js'}));}}]});
if(!build.success)throw Error('Fixture controller bundle failed');const bundle=await build.outputs[0]!.text();
const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-gpu']});let checks=0;
const check=(name:string,ok:boolean)=>{if(!ok)throw Error(name);checks++;console.log('ok '+name);};
try{for(const theme of ['light','dark'] as const)for(const width of [390,1000,1440]){stage(`${theme}-${width}`);
 const {app,hub,store}=createApp(':memory:','preview-token');store.addAgent({name:'codex-1',owner:'fixture',device:'Mac',skills:[]});
 let bundleHang=false,finishBundle:()=>Promise<void>=async()=>{};let warmResponses=0,tokenCallCount=0;let tokenFail=true,tokenBody:any=null,snapshot:any={inputs:[],turn:null,actionAvailability:{available:true}},approval:any[]=[],cancellations:any[]=[];
 const page=await browser.newPage({viewport:{width,height:width===390?844:960},colorScheme:theme});const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>{localStorage.setItem('fleet-tour-done','1');(window as any).liveFixture={commands:[],tracks:[],disconnects:0};const timeout=window.setTimeout.bind(window);(window as any).setTimeout=(handler,delay,...args)=>{const f=(window as any).liveFixture;const stage=(window as any).__voiceTab?.liveDiagnostics.at(-1)?.stage;if(f.fastStage&&stage===f.fastStage&&delay>1000){(f.requestedDeadlines??=[]).push({stage,delay});return timeout(handler,250,...args);}return timeout(handler,f.fastReadyTimeout&&delay>1000&&stage==='worker_ready'?30:delay,...args);};Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{const context=new AudioContext();const stream=context.createMediaStreamDestination().stream;(window as any).liveFixture.tracks.push(...stream.getTracks());return stream;}},configurable:true});});
 await page.route('https://fleet.test/**',async route=>{
  const request=route.request(),url=new URL(request.url());
  if(url.pathname==='/api/events')return route.fulfill({status:200,contentType:'text/event-stream',body:': fixture\n\n'});
  if(url.pathname==='/voice-live.js'&&bundleHang)return new Promise<void>(resolve=>{finishBundle=()=>route.abort().then(resolve);});
  if(url.pathname==='/voice-live.js')return route.fulfill({status:200,contentType:'application/javascript',body:bundle});
  if(url.pathname==='/api/voice/lk-status'){const ready=warmResponses--<=0;return route.fulfill({status:200,json:{available:ready,registered:ready,prewarmed:ready,state:ready?'ready':'warming'}});}
  if(url.pathname==='/api/voice/lk-token'){tokenCallCount++;tokenBody=JSON.parse(request.postData()||'{}');return route.fulfill({status:tokenFail?503:200,json:tokenFail?{error:'Live worker offline'}:{sessionId:'live-session',url:'wss://fixture.invalid',token:'synthetic-token'}});}
  if(url.pathname==='/api/voice/lk-transcript/live-session')return route.fulfill({status:200,json:snapshot});
  if(url.pathname.endsWith('/cancel')){cancellations.push(JSON.parse(request.postData()||'{}'));await new Promise(resolve=>setTimeout(resolve,650));snapshot={...snapshot,pendingAction:null};return route.fulfill({status:200,json:{ok:true}});}
  if(url.pathname.endsWith('/approve')){approval.push(JSON.parse(request.postData()||'{}'));await new Promise(resolve=>setTimeout(resolve,650));snapshot={...snapshot,pendingAction:null};return route.fulfill({status:200,json:{result:{taskKey:'AGEN-9'}}});}
  const response=await app.fetch(new Request(request.url(),{method:request.method(),headers:request.headers(),body:['GET','HEAD'].includes(request.method())?undefined:request.postDataBuffer()}));return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
 });
 try{
  if(width===390)await page.addInitScript(()=>Object.defineProperty(navigator,'userAgent',{value:'iPhone Safari fixture',configurable:true}));
  await page.goto('https://fleet.test/?token=preview-token#/voice');await page.locator('#voice-transport').waitFor();
  if(width===390)check('iOS silent-switch hint',await page.getByText(/If you hear nothing, check the silent switch/).count()===1);
  check(`${theme}-${width} defaults Live/Headphones`,await page.locator('#voice-transport').inputValue()==='live'&&await page.locator('#voice-audio-setup').inputValue()==='headphones');
  warmResponses=2;const beforeWarmingToken=tokenCallCount;
  await page.locator('#voice-conversation-btn').click();
  await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Warming up, one moment...');
  check('warming waits without minting a token',tokenCallCount===beforeWarmingToken);
  await page.waitForFunction(()=>(window as any).__voiceTab.liveDiagnostics.some(e=>e.stage==='element_play'&&e.reason==='ok'));check('gesture silent element playback resolves under hub CSP',true);
  await page.screenshot({path:out+`/warming-${theme}-${width}.png`});
  await page.locator('#voice-classic-fallback:not([hidden])').waitFor();
  check('clear token failure',await page.locator('#voice-status-text').textContent()==='Live worker offline (code: token_request/token_refused)');
  await page.locator('#voice-classic-fallback').click();check('one-tap classic fallback',await page.locator('#voice-transport').inputValue()==='classic');
  await page.reload();await page.locator('#voice-transport').waitFor();check('Classic remembered',await page.locator('#voice-transport').inputValue()==='classic');
  await page.locator('#voice-transport').selectOption('live');await page.locator('#voice-audio-setup').selectOption('speakers');await page.reload();await page.locator('#voice-audio-setup').waitFor();check('Speakers remembered',await page.locator('#voice-audio-setup').inputValue()==='speakers');
  await page.locator('#voice-dont-save').check();tokenFail=false;await page.locator('#voice-conversation-btn').click();await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Listening');
  check('minted save=false plus chosen policy',tokenBody.save===false&&tokenBody.interruption==='speakers');check('Live uses no browser VAD',await page.evaluate(()=>!(window as any).__voiceTab.vadReady));
  snapshot={inputs:[{id:'unsaved-1',text:'Send a message'}],turn:{text:'Send a message',reply:"I can't send things while this session isn't being saved; turn off Don't save and ask again.",toolCalls:[]},actionAvailability:{available:false,code:'saving_required',message:"Turn off Don't save and ask again."}};
  await page.locator('.voice-action-availability-notice').waitFor();check('unsaved refusal shown without a card',await page.locator('.voice-action-card').count()===0);
  await page.locator('#voice-end-btn').click();await page.locator('#voice-dont-save').uncheck();snapshot={inputs:[],turn:null,actionAvailability:{available:true}};
  await page.locator('#voice-conversation-btn').click();await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Listening');
  check('saved session policy for approval fixture',tokenBody.save===true);
  check('new Live session clears prior transcript/retry state',await page.evaluate(()=>(window as any).__voiceTab.lastTranscript===''&&!(window as any).__voiceTab.pendingTurn));
  await page.evaluate(()=>{(window as any).liveFixture.room.status({kind:'agent_state',state:'hearing'});});await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Hearing you');
  for(const saved of [true,false]){
    await page.locator('#voice-end-btn').click();await page.locator('#voice-dont-save').setChecked(!saved);snapshot={inputs:[],turn:null};await page.locator('#voice-conversation-btn').click();await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Listening');check(`empty fixture minted save=${saved}`,tokenBody.save===saved);
    for(const reply of ['', '   ']){
      snapshot={inputs:[{id:'fragment',text:'What tasks are open in the workspace named fleet?',createdAt:1},{id:'merged',text:'What tasks are open in the workspace named fleet, including the newest?',createdAt:2}],turn:{turnId:'fragment',text:'What tasks are open in the workspace named fleet?',reply,createdAt:3,toolCalls:[]},draft:{turnId:'merged',text:'',done:true},actionAvailability:{available:saved}};
      await page.getByText('What tasks are open in the workspace named fleet, including the newest?',{exact:true}).waitFor();
      await page.waitForTimeout(300);
      check(`saved=${saved} blank or superseded assistant rows are absent`,await page.locator('.voice-agent-msg').count()===0);
    }
    snapshot={...snapshot,draft:null,turn:{turnId:'merged',text:snapshot.inputs[1].text,reply:'The two open tasks are ready.',createdAt:4,toolCalls:[]}};
    await page.getByText('The two open tasks are ready.',{exact:true}).waitFor();
    check(`saved=${saved} merged answer appears once`,await page.locator('.voice-agent-msg').count()===1);
    await page.getByText('The two open tasks are ready.',{exact:true}).evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));await page.screenshot({path:out+`/merged-${saved}-${theme}-${width}.png`});
  }
  await page.locator('#voice-end-btn').click();await page.locator('#voice-dont-save').uncheck();snapshot={inputs:[],turn:null};await page.locator('#voice-conversation-btn').click();await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Listening');
  snapshot={inputs:[{id:'u1',text:'Assign this task to codex-1'}],turn:null};await page.getByText('Assign this task to codex-1',{exact:true}).waitFor();check('HTTP user text before reply',true);
  check('pending reply has a thinking placeholder, no empty visible assistant bubble',await page.locator('.voice-thinking-placeholder').textContent()==='Thinking…');
  snapshot={...snapshot,draft:{turnId:'u1',text:'Review',done:false}};
  await page.getByText('Review',{exact:true}).waitFor();
  const draftNode=await page.locator('.voice-agent-bubble').last().elementHandle();
  snapshot={...snapshot,draft:{turnId:'u1',text:'Review this exact assignment.',done:true}};
  await page.getByText('Review this exact assignment.',{exact:true}).waitFor();
  check('HTTP draft grows without replacing its bubble',await draftNode!.evaluate(el=>el===document.querySelector('.voice-agent-bubble')));
  snapshot={...snapshot,draft:null,turn:{text:'Assign this task to codex-1',reply:'Review this exact assignment.',toolCalls:[{name:'list_tasks',result:{count:1}}],timings:{sttMs:200,thinkMs:400}},pendingAction:{id:'action1',kind:'action',action:'assign_task',sessionId:'live-session',workspaceId:'other',workspaceName:'acme',summary:'Assign AGEN-9 to codex-1 in workspace acme.',payloadHash:'approval-hash',expiresAt:Date.now()+600000,status:'pending'}};
  await page.locator('[data-action-id="action1"]').waitFor();check('HTTP reply/tool/card render',await page.locator('.voice-tool-card').count()===1&&await page.locator('.voice-action-target').textContent()==='Assign task');
  await page.evaluate(()=>{const room=(window as any).liveFixture.room;room.status({kind:'speech_created',speechId:'speech_12345678'});room.status({kind:'agent_state',state:'speaking'});});
  await page.locator('#voice-live-interrupt:not([disabled])').waitFor();await page.locator('#voice-live-interrupt').click();
  const command=await page.evaluate(()=>(window as any).liveFixture.commands[0]);check('exact content-free Interrupt',JSON.stringify(command.body)===JSON.stringify({command:'interrupt',speechId:'speech_12345678'})&&command.options.topic==='fleet.voice.control');
  await page.locator('[data-action-id="action1"] .voice-action-approve-btn').click();await page.getByText('Done AGEN-9',{exact:true}).waitFor({timeout:3000});check('human approval body',JSON.stringify(approval[0])===JSON.stringify({sessionId:'live-session',payloadHash:'approval-hash'}));
  await page.locator('[data-action-id="action1"]').evaluate(el=>el.scrollIntoView({block:'nearest'}));await page.screenshot({path:out+`/live-${theme}-${width}.png`});
  check('no horizontal overflow or clipped controls',await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth && ['#voice-live-interrupt','#voice-end-btn','.voice-chat-col'].every(selector=>{const el=document.querySelector(selector)!;const r=el.getBoundingClientRect();const panel=el.closest('.voice-chat-col')?.getBoundingClientRect()||r;return r.left>=panel.left&&r.right<=panel.right&&r.left>=0&&r.right<=innerWidth&&el.scrollWidth<=el.clientWidth;})));
  snapshot={inputs:[{id:'u1',text:'Assign this task to codex-1'}],turn:snapshot.turn,pendingAction:{id:'action2',kind:'action',action:'assign_task',sessionId:'live-session',workspaceId:'default',workspaceName:'fleet',summary:'Assign AGEN-9 to codex-1.',payloadHash:'second-hash',expiresAt:Date.now()+600000,status:'pending'}};
  await page.locator('[data-action-id="action2"]').waitFor();
  snapshot.inputs.push({id:'u2',text:'yes',pendingActionId:'wrong-card'});
  await page.waitForTimeout(450);check('wrong-card spoken yes cannot approve',approval.length===1);
  snapshot.inputs.push({id:'u3',text:'yes',pendingActionId:'action2'});
  await page.waitForFunction(()=>document.querySelector('[data-action-id="action2"] .voice-action-server-msg')?.textContent==='Done AGEN-9');
  await page.waitForTimeout(450);check('HTTP human yes approves matching card once',approval.length===2&&approval[1].payloadHash==='second-hash');
  snapshot={...snapshot,inputs:[...snapshot.inputs,{id:'cancel-input',text:'Please cancel this draft'}],pendingAction:{id:'action-cancel',kind:'action',action:'assign_task',sessionId:'live-session',workspaceId:'default',workspaceName:'fleet',summary:'Cancel this assignment.',payloadHash:'cancel-hash',expiresAt:Date.now()+600000,status:'pending'}};
  await page.locator('[data-action-id="action-cancel"] .voice-action-cancel-btn').click();
  await page.getByText('Action cancelled.',{exact:true}).waitFor({timeout:3000});
  check('delayed Cancel survives intervening snapshot clones',cancellations.length===1);
  await page.evaluate(()=>{const room=(window as any).liveFixture.room;room.emit('reconnecting');});await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Reconnecting…');
  await page.evaluate(()=>(window as any).liveFixture.room.emit('reconnected'));await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Listening');check('transient reconnect shown',true);
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{value:true,configurable:true});document.dispatchEvent(new Event('visibilitychange'));});
  check('hidden page immediately releases mic',await page.evaluate(()=>(window as any).liveFixture.tracks.every(t=>t.readyState==='ended')&&(window as any).liveFixture.disconnects>0));
  if(theme==='light'&&width===390){
    await page.evaluate(()=>Object.defineProperty(document,'hidden',{value:false,configurable:true}));snapshot={inputs:[],turn:null};
    await page.evaluate(()=>{(window as any).liveFixture.failStage='audio_start';});
    await page.locator('#voice-conversation-btn').click();await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Listening');
    check('SDK playback skipped before any remote element attaches',await page.evaluate(()=>(window as any).liveFixture.audioStarts===undefined));
    await page.evaluate(()=>{const fixture=(window as any).liveFixture;fixture.room.emit('track',{kind:'audio',mediaStreamTrack:fixture.tracks.at(-1),attach(element){return element;},detach(el){el.srcObject=null;}});});
    await page.locator('#voice-enable-sound:not([hidden])').waitFor();
    check('post-connect SDK rejection is nonfatal with running graph',await page.locator('#voice-classic-fallback').isHidden()&&await page.locator('#voice-state-label').textContent()==='Listening');
    check('actual NotAllowedError retained without private exception text',await page.evaluate(()=>(window as any).__voiceTab.liveDiagnostics.some(e=>e.kind==='audio_playback_blocked'&&e.reason==='NotAllowedError'&&e.state==='running')));
    await page.evaluate(()=>(window as any).liveFixture.failStage=undefined);await page.locator('#voice-enable-sound').click();await page.locator('#voice-enable-sound[hidden]').waitFor({state:'attached'});
    await page.locator('#voice-end-btn').click();
    await page.evaluate(()=>{const Native=window.AudioContext;(window as any).liveFixture.NativeAudioContext=Native;(window as any).AudioContext=class extends Native{get state(){return (window as any).liveFixture.audioSuspended?'suspended':super.state;}resume(){if((window as any).liveFixture.audioSuspended)return Promise.reject(new DOMException('fixture','NotAllowedError'));return super.resume();}};(window as any).liveFixture.audioSuspended=true;});
    await page.locator('#voice-conversation-btn').click();await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Listening');
    await page.evaluate(()=>{const fixture=(window as any).liveFixture;fixture.room.emit('track',{kind:'audio',mediaStreamTrack:fixture.tracks.at(-1),attach(element){return element||document.createElement('audio');},detach(el){el.srcObject=null;}});});
    await page.locator('#voice-enable-sound:not([hidden])').waitFor();
    check('suspended graph offers sound gesture without stopping mic',await page.evaluate(()=>(window as any).liveFixture.tracks.some(t=>t.readyState==='live')));
    await page.locator('.voice-sound-details summary').click();await page.screenshot({path:out+'/enable-sound-390.png'});check('visible sound diagnostics exclude private errors',!(await page.locator('#voice-sound-diagnostics').innerText()).includes('fixture'));await page.locator('.voice-sound-details summary').click();
    await page.evaluate(()=>{(window as any).liveFixture.audioSuspended=false;(window as any).liveFixture.failStage=undefined;});
    await page.locator('#voice-enable-sound').click();await page.locator('#voice-enable-sound[hidden]').waitFor({state:'attached'});
    check('sound gesture recovers suspended graph',true);check('decoder remains muted autoplay playsinline after SDK unmute attempt',await page.locator('audio[hidden]').evaluate(el=>(el as HTMLMediaElement).muted&&(el as HTMLMediaElement).autoplay&&el.hasAttribute('playsinline')));await page.locator('#voice-end-btn').click();
    await page.evaluate(()=>{(window as any).AudioContext=(window as any).liveFixture.NativeAudioContext;});
    for(const stage of ['cloud_connect','microphone','worker_ready']){
      await page.evaluate(stage=>{(window as any).liveFixture.failStage=stage;(window as any).liveFixture.fastReadyTimeout=stage==='worker_ready';},stage);
      await page.locator('#voice-conversation-btn').click();await page.locator('#voice-classic-fallback:not([hidden])').waitFor();
      const failure=await page.evaluate(()=>(window as any).__voiceTab.liveDiagnostics.find(e=>e.kind==='failure'));
      check(`safe failure identifies ${stage}`,failure?.stage===stage);
      check(`readable failure code ${stage}`,(await page.locator('#voice-status-text').textContent())?.includes('(code: '+stage+'/')===true);
      check(`safe ${stage} reason enum`,failure?.reason===(stage==='worker_ready'?'worker_ready_timeout':stage==='cloud_connect'?'startup_failed':'NotAllowedError'));
      check(`no raw error fields for ${stage}`,JSON.stringify(Object.keys(failure).sort())===JSON.stringify(['at','family','kind','reason','stage','state']));
      await page.screenshot({path:out+`/failure-${stage}-390.png`});
    }
  }
  if(theme==='light'&&width===390){
    for(const [failStage,stage,reason] of [['connect_hang','cloud_connect','connect_ready_timeout'],['microphone_hang','microphone','microphone_timeout']]){
      await page.evaluate(({failStage,stage})=>{const f=(window as any).liveFixture;f.failStage=failStage;f.fastStage=stage;f.fastReadyTimeout=false;f.requestedDeadlines=[];}, {failStage,stage});
      await page.locator('#voice-conversation-btn').click();await page.locator('#voice-classic-fallback:not([hidden])').waitFor();
      check(`never-settling ${stage} ends with a readable deadline`,(await page.locator('#voice-status-text').innerText()).includes('(code: '+stage+'/'+reason+')'));
      check(`${stage} watchdog requests30s`,await page.evaluate(stage=>(window as any).liveFixture.requestedDeadlines.some(e=>e.stage===stage&&e.delay>29000&&e.delay<=30000),stage));
      if(failStage==='microphone_hang'){
        await page.evaluate(()=>(window as any).liveFixture.releaseMic());await page.waitForTimeout(50);
        check('late microphone resolution releases newly created capture',await page.evaluate(()=>(window as any).liveFixture.tracks.every(t=>t.readyState==='ended')));
      }
    }
    await page.evaluate(()=>(window as any).liveFixture.fastStage=undefined);
    warmResponses=Infinity;
    await page.evaluate(()=>{(window as any).liveFixture.failStage=undefined;(window as any).liveFixture.fastReadyTimeout=false;const clock=performance.now.bind(performance);(window as any).liveFixture.clockShift=0;Object.defineProperty(performance,'now',{configurable:true,value:()=>clock()+(window as any).liveFixture.clockShift});});
    const countBefore=tokenCallCount;
    await page.locator('#voice-conversation-btn').click();await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Warming up, one moment...');
    await page.evaluate(()=>(window as any).liveFixture.clockShift=40001);
    await page.locator('#voice-classic-fallback:not([hidden])').waitFor();
    check('warming capped at40s before token mint',tokenCallCount===countBefore && await page.evaluate(()=>(window as any).__voiceTab.liveDiagnostics.some(e=>e.reason==='worker_warmup_timeout')));
    await page.evaluate(()=>(window as any).liveFixture.clockShift=0);
    await page.locator('#voice-conversation-btn').click();await page.waitForFunction(()=>document.querySelector('#voice-state-label')?.textContent==='Warming up, one moment...');
    await page.locator('#voice-end-btn').click();await page.waitForTimeout(550);
    check('End cancels warming without minting or capturing',tokenCallCount===countBefore && await page.evaluate(()=>(window as any).__voiceTab.mode==='idle'&&(window as any).liveFixture.tracks.every(t=>t.readyState==='ended')));
  }
  if(theme==='light'&&width===390){
    bundleHang=true;await page.reload();await page.locator('#voice-transport').waitFor();await page.evaluate(()=>(window as any).liveFixture.fastStage='bundle_load');const before=tokenCallCount;
    await page.locator('#voice-conversation-btn').click();await page.locator('#voice-classic-fallback:not([hidden])').waitFor();
    check('never-settling bundle import has a readable30s bound',(await page.locator('#voice-status-text').innerText()).includes('(code: bundle_load/TimeoutError)')&&tokenCallCount===before);
    check('bundle watchdog requests30s',await page.evaluate(()=>(window as any).liveFixture.requestedDeadlines.some(e=>e.stage==='bundle_load'&&e.delay===30000)));
    await page.screenshot({path:out+'/bundle-timeout-390.png'});await finishBundle();bundleHang=false;
  }
  check('no uncaught browser errors',errors.length===0);
 }finally{await closePageQuietly(page);store.db.close();rmSync(hub.dataDir,{recursive:true,force:true});}
}}finally{await closeBrowserQuietly(browser);}
writeFileSync(out+'/results.json',JSON.stringify({checks,passed:checks,transport:'fake SDK, actual production controller and hub UI',paidCalls:0},null,2));console.log(`${checks}/${checks} passed`);
// A finished run must exit even if a Playwright child handle lingers on this machine.
process.exit(0);
