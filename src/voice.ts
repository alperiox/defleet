import type {Hono} from 'hono';
import type {Store} from './store';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {correctVocabulary,VOICE_LIMITS,checkAudioLimits} from '../ui/voice-core.js';
import {HARNESSES} from '../shared/harnesses';
export interface VoiceOptions {url?:string;kind?:'openai'|'whisper-cpp'|'mlx';model?:string;requestsPerMinute?:number;fetch?:typeof fetch;now?:()=>number}
export function voiceVocabulary(store:Store){
 const terms=[...store.listAgents().flatMap(a=>[a.name,a.device]),...store.listDevices().map(d=>d.name),...store.listWorkspaces().map(w=>w.name),...store.listProjects().map(p=>p.name),...HARNESSES.flatMap(h=>[h.id,h.label,...h.aliases])];
 return [...new Set(terms.filter(Boolean))].sort().slice(0,512);
}
function localUrl(value:string){const url=new URL(value),host=url.hostname.replace(/^\[|\]$/g,'');if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error();const tailnet=host.match(/^100\.(\d+)\.(\d+)\.(\d+)$/);if(!['localhost','127.0.0.1','::1'].includes(host)&&!(tailnet&&Number(tailnet[1])>=64&&Number(tailnet[1])<=127&&Number(tailnet[2])<=255&&Number(tailnet[3])<=255))throw Error();return url;}
class VoiceFailure extends Error {constructor(message:string,readonly status:number){super(message);}}
// Decode only to a counted PCM stream: don't trust a browser duration header or container metadata.
export async function decodedSeconds(path:string){
 let p:ReturnType<typeof Bun.spawn>;try{p=Bun.spawn(['ffmpeg','-v','error','-protocol_whitelist','file,pipe','-format_whitelist','wav,ogg,matroska,webm','-i',path,'-vn','-ac','1','-ar','16000','-f','s16le','pipe:1'],{stdout:'pipe',stderr:'ignore'});}catch{throw new VoiceFailure('Audio decoding is unavailable; install ffmpeg on the hub.',503);}
 const timer=setTimeout(()=>p.kill(),15000);let bytes=0;
 try{const reader=(p.stdout as ReadableStream<Uint8Array>).getReader();for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>VOICE_LIMITS.maxSeconds*32000){p.kill();await p.exited;throw new VoiceFailure('Audio must be at most 120 seconds.',413);}}
  if(await p.exited || bytes===0)throw new VoiceFailure('Audio could not be decoded. Try a new recording.',400);
  return bytes/32000;
 }finally{clearTimeout(timer);p.kill();}
}
export function mountVoice(app:Hono,store:Store,options:VoiceOptions={}){
 const now=options.now??Date.now;let minute=0,requests=0,busy=false;
 app.get('/api/voice/vocab',c=>c.json({terms:voiceVocabulary(store),language:'en'}));
 app.post('/api/voice/transcribe',async c=>{
  const url=options.url;if(!url)return c.json({error:'Dictation is not configured. Set HUB_STT_URL to a local speech service.'},503);
  let endpoint:URL;try{endpoint=localUrl(url);}catch{return c.json({error:'HUB_STT_URL must point to loopback or a numeric tailnet address.'},503);}
  const kind=options.kind??'openai';if(!['openai','mlx','whisper-cpp'].includes(kind))return c.json({error:'HUB_STT_KIND must be openai, mlx or whisper-cpp.'},503);
  const mime=(c.req.header('content-type')??'').split(';')[0];if(!['audio/webm','audio/ogg','audio/wav','audio/x-wav'].includes(mime!))return c.json({error:'Record audio as WebM, Ogg or WAV.'},415);
  const length=Number(c.req.header('content-length')??0);if(length>VOICE_LIMITS.maxBytes)return c.json({error:'Audio must be at most 12 MiB.'},413);
  const window=Math.floor(now()/60000);if(window!==minute){minute=window;requests=0;}if(requests>=(options.requestsPerMinute??6)||busy)return c.json({error:'Dictation is busy or its six-per-minute limit was reached. Try again shortly.'},429);requests++;busy=true;
  let directory:string|undefined;
  try{
   directory=await mkdtemp(join(tmpdir(),'fleet-voice-'));const suffix=mime==='audio/ogg'?'ogg':mime?.includes('wav')?'wav':'webm',path=join(directory,'audio.'+suffix);
   const writer=Bun.file(path).writer(),reader=c.req.raw.body?.getReader();let bytes=0;
   try{if(!reader)throw new VoiceFailure('Audio is empty.',400);for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>VOICE_LIMITS.maxBytes){await reader.cancel();throw new VoiceFailure('Audio must be at most 12 MiB.',413);}writer.write(part.value);}}finally{await writer.end();reader?.releaseLock();}
   if(!bytes)throw new VoiceFailure('Audio is empty.',400);
   const seconds=await decodedSeconds(path);checkAudioLimits(bytes,seconds);
   const terms=voiceVocabulary(store),prompt='Names: '+terms.join(', ')+'.';
   const form=new FormData();form.set('file',new Blob([await Bun.file(path).arrayBuffer()],{type:mime}),`dictation.${suffix}`);form.set('language','en');form.set('response_format','json');form.set('prompt',prompt);if(kind==='mlx')form.set('initial_prompt',prompt);if(kind==='whisper-cpp')form.set('temperature','0');else form.set('model',options.model??'local-stt');
   const start=now();let response:Response;try{response=await (options.fetch??fetch)(endpoint,{method:'POST',body:form,signal:AbortSignal.any([c.req.raw.signal,AbortSignal.timeout(60000)]),redirect:'error'});}catch{throw new VoiceFailure('The local speech service is unavailable. Your draft was kept.',502);}
   if(!response.ok)throw new VoiceFailure('The local speech service could not transcribe this recording.',502);
   const data=await response.json().catch(()=>null) as {text?:unknown;endOfTurn?:{probability?:number;complete?:boolean}}|null;if(typeof data?.text!=='string'||data.text.length>16000)throw new VoiceFailure('The local speech service returned an invalid transcript.',502);
   let endOfTurn:{probability:number;complete:boolean}|undefined;
   if(c.req.header('x-voice-judge')==='1'){
    const judgeData=(data as any)?.endOfTurn;
    if(judgeData&&typeof judgeData.probability==='number'){
     const p=Number(judgeData.probability);
     endOfTurn={probability:p,complete:typeof judgeData.complete==='boolean'?judgeData.complete:p>=0.5};
    }else{
     try{
      const turnEndpoint=new URL('/v1/turn-complete',endpoint);
      const turnForm=new FormData();turnForm.set('file',new Blob([await Bun.file(path).arrayBuffer()],{type:mime}),`dictation.${suffix}`);
      const turnRes=await (options.fetch??fetch)(turnEndpoint,{method:'POST',body:turnForm,signal:AbortSignal.any([c.req.raw.signal,AbortSignal.timeout(10000)]),redirect:'error'});
      if(turnRes.ok){
       const turnData=await turnRes.json().catch(()=>null) as any;
       if(turnData&&typeof turnData.probability==='number'){
        const p=Number(turnData.probability);
        endOfTurn={probability:p,complete:typeof turnData.complete==='boolean'?turnData.complete:p>=0.5};
       }
      }
     }catch{}
    }
   }
   return c.json({...correctVocabulary(data.text.trim(),terms),language:'en',ms:Math.max(0,now()-start),...(endOfTurn?{endOfTurn}:{})});
  }catch(e){if(e instanceof VoiceFailure)return c.json({error:e.message},e.status as 400);return c.json({error:'Dictation failed. Your draft was kept.'},500);}
  finally{try{if(directory)await rm(directory,{recursive:true,force:true});}finally{busy=false;}}
 });
}
