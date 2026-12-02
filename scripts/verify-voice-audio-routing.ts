// Deterministic output-path audit. No provider, worker, Cloud or paid API calls.
import {chromium} from 'playwright-core';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createApp} from '../src/app';
const out=resolve(process.argv[2]||'/tmp/DEFL-1-proof');mkdirSync(out,{recursive:true});
const speech=process.argv[3]?readFileSync(process.argv[3]).toString('base64'):null;
const sdk=`export const RoomEvent={DataReceived:'data',TrackSubscribed:'track',AudioPlaybackStatusChanged:'playback',Disconnected:'end',Reconnecting:'retry',Reconnected:'back'};export const Track={Kind:{Audio:'audio'}};
export class Room{constructor(){this.handlers={};window.audit.room=this;this.localParticipant={audioTrackPublications:new Map(),setMicrophoneEnabled:async()=>{},publishData:async()=>{}};}on(n,f){(this.handlers[n]??=[]).push(f);}emit(n,...args){for(const f of this.handlers[n]||[])f(...args);}removeAllListeners(){this.handlers={};}async disconnect(){}async connect(){setTimeout(()=>this.status({kind:'ready'}),10);}status(v){this.emit('data',new TextEncoder().encode(JSON.stringify(v)),{identity:'fixture'},0,'fleet.spike');}async startAudio(){for(const e of window.audit.attached||[]){e.muted=false;window.audit.unmute.push({volume:e.volume});}await Promise.resolve();}}
`;
const build=await Bun.build({entrypoints:[resolve('ui/voice-live.ts')],target:'browser',plugins:[{name:'sdk',setup(b){b.onResolve({filter:/^livekit-client$/},()=>({path:'sdk',namespace:'test'}));b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:sdk,loader:'js'}));}}]});if(!build.success)throw Error('build');const bundle=await build.outputs[0]!.text();
const browser=await chromium.launch({channel:'chrome',headless:true});let checks=0;const check=(name:string,ok:boolean)=>{if(!ok)throw Error(name);console.log('ok '+name);checks++;};const results=[];
try{for(const mode of ['webaudio','element'])for(const width of [390,1440]){
 const {app,store}=createApp(':memory:','preview-token');const page=await browser.newPage({viewport:{width,height:900}});
 await page.addInitScript(()=>{(window as any).audit={unmute:[],destinations:0,pcm:[],diagnostics:[]};localStorage.setItem('fleet-tour-done','1');const connect=AudioNode.prototype.connect;AudioNode.prototype.connect=function(target:any,...args:any[]){if(target instanceof AudioDestinationNode){(window as any).audit.destinations++;const tap=this.context.createMediaStreamDestination();connect.call(this,tap);(window as any).audit.tap=tap;}return connect.call(this,target,...args);} as any;});
 await page.route('https://fleet.test/**',async route=>{const req=route.request(),url=new URL(req.url());if(url.pathname==='/voice-live.js')return route.fulfill({body:bundle,contentType:'application/javascript'});if(url.pathname==='/api/events')return route.fulfill({body:': test\n\n',contentType:'text/event-stream'});const response=await app.fetch(new Request(req.url(),{method:req.method(),headers:req.headers(),body:['GET','HEAD'].includes(req.method())?undefined:req.postDataBuffer()}));return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});});
 await page.goto(`https://fleet.test/?audio=${mode}&token=preview-token#/voice`);await page.locator('#voice-transport').waitFor();check('login preserves '+mode+' selector',new URL(page.url()).searchParams.get('audio')===mode);
 // Direct controller harness uses the real rendered page for diagnostics/preview, fake transport only.
 const result=await page.evaluate(async({mode,speech})=>{
  const a=(window as any).audit;const {createLiveVoice}=await import('/voice-live.js');const context=new AudioContext();await context.resume();
  const decoder=document.createElement('audio');decoder.muted=true;document.body.append(decoder);
  const control=createLiveVoice({audioContext:context,decoderElement:decoder,onState:()=>{},onSnapshot:()=>{},onError:(e:any)=>{throw Error(e);},onCredit:()=>{},onDiagnostic:(e:any)=>a.diagnostics.push(e),api:async(path:string)=>new Response(JSON.stringify(path.endsWith('lk-status')?{available:true,registered:true,prewarmed:true}:path.endsWith('lk-token')?{sessionId:'fixture',url:'wss://fixture',token:'fixture'}:{inputs:[]}))});
  await control.start({});
  const sourceContext=new AudioContext();await sourceContext.resume();const stream=sourceContext.createMediaStreamDestination();const oscillator=speech?sourceContext.createBufferSource():sourceContext.createOscillator();if(speech){const bytes=Uint8Array.from(atob(speech),c=>c.charCodeAt(0));(oscillator as AudioBufferSourceNode).buffer=await sourceContext.decodeAudioData(bytes.buffer);}else (oscillator as OscillatorNode).frequency.value=440;const level=sourceContext.createGain();level.gain.value=speech?1:.12;oscillator.connect(level);level.connect(stream);oscillator.start();
  a.room.emit('track',{kind:'audio',mediaStreamTrack:stream.stream.getAudioTracks()[0],attach:(element:HTMLAudioElement)=>{a.attachMuted=element.muted;a.attachVolume=element.volume;(a.attached??=[]).push(element);element.srcObject=stream.stream;return element;},detach:()=>{}});
  await new Promise(r=>setTimeout(r,150));a.beforeSpeech={muted:decoder.muted,volume:decoder.volume,graphs:a.destinations};a.room.status({kind:'speech_created',speechId:'speech_12345678'});
  await new Promise(r=>setTimeout(r,150));
  const first={sdkAttached:(a.attached||[]).length,muted:decoder.muted,volume:decoder.volume,graphs:a.destinations,attachMuted:a.attachMuted,attachVolume:a.attachVolume,unmute:a.unmute.slice()};
  // WebAudio tap mirrors the destination connection. Element captureStream records its
  // decoded output track; it cannot establish Safari's physical speaker amplitude.
  const capture=mode==='webaudio'?a.tap.stream:(decoder as any).captureStream();
  const recordContext=new AudioContext();await recordContext.resume();const input=recordContext.createMediaStreamSource(capture);const processor=recordContext.createScriptProcessor(4096,1,1);const silent=recordContext.createGain();silent.gain.value=0;input.connect(processor);processor.connect(silent);const sink=recordContext.createMediaStreamDestination();silent.connect(sink);const samples:number[]=[];processor.onaudioprocess=e=>{samples.push(...e.inputBuffer.getChannelData(0));};
  await new Promise(r=>setTimeout(r,8000));processor.disconnect();input.disconnect();
  a.room.status({kind:'speech_interrupted',speechId:'speech_12345678'});const interrupted={muted:decoder.muted};a.room.status({kind:'speech_created',speechId:'speech_abcdef12'});const next={muted:decoder.muted};
  const summary={beforeSpeech:a.beforeSpeech,first,interrupted,next,diagnostics:a.diagnostics.filter((e:any)=>e.kind==='audio_output'),sampleRate:recordContext.sampleRate,samples};
  const panel=document.querySelector('#voice-sound-diagnostics');if(panel){panel.textContent=summary.diagnostics.map((d:any)=>[d.kind,d.stage,d.state,d.mode,'muted='+d.muted,'volume='+d.volume].join(' / ')).join('\n');panel.closest('details')?.setAttribute('open','');}
  control.stop();oscillator.stop();await sourceContext.close();await recordContext.close();return summary;
 },{mode,speech});
 check(mode+' silent before SDK attach',mode==='webaudio'?result.first.sdkAttached===0:result.first.attachMuted&&result.first.attachVolume===1);
 check(mode+' exactly one audible route before first speech',mode==='webaudio'?result.beforeSpeech.graphs===1&&result.beforeSpeech.muted&&result.beforeSpeech.volume===0:result.beforeSpeech.graphs===0&&!result.beforeSpeech.muted&&result.beforeSpeech.volume===1);
 check(mode+' exactly one audible route after first speech',mode==='webaudio'?result.first.graphs===1&&result.first.muted&&result.first.volume===0:result.first.graphs===0&&!result.first.muted&&result.first.volume===1);
 check(mode+' SDK unmute has zero decoder volume in WebAudio',mode==='element'||result.first.unmute.every((v:any)=>v.volume===0));
 check(mode+' interrupt and next speech gate element correctly',result.interrupted.muted&&result.next.muted===(mode==='webaudio'));
 check(mode+' per-speech diagnostics',result.diagnostics.length===3&&result.diagnostics.every((d:any)=>d.mode===mode&&['running','suspended'].includes(d.state)));
 const samples=result.samples;const rms=Math.sqrt(samples.reduce((sum:number,x:number)=>sum+x*x,0)/samples.length);check(mode+' long recording contains audio',samples.length>result.sampleRate*7&&rms>.005&&rms<.4);
 const bytes=Buffer.alloc(44+samples.length*2);bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(result.sampleRate,24);bytes.writeUInt32LE(result.sampleRate*2,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(samples.length*2,40);samples.forEach((x:number,i:number)=>bytes.writeInt16LE(Math.round(Math.max(-1,Math.min(1,x))*32767),44+i*2));writeFileSync(out+`/${mode}-${width}.wav`,bytes);
 results.push({mode,width,...result,samples:undefined,rms,seconds:samples.length/result.sampleRate});await page.screenshot({path:out+`/${mode}-${width}.png`,fullPage:true});await page.close();store.db.close();
}writeFileSync(out+'/routing-summary.json',JSON.stringify({checks,results},null,2));console.log(checks+' checks passed');}finally{await browser.close();}
