import {test,expect,afterEach} from 'bun:test';
import {createApp} from '../src/app';
import {correctVocabulary,voiceTransition,VOICE_LIMITS,checkAudioLimits} from '../ui/voice-core.js';
import {tmpdir} from 'node:os';
import {rmSync,readdirSync} from 'node:fs';
const fixtures:ReturnType<typeof createApp>[]=[];
afterEach(()=>{for(const f of fixtures.splice(0)){f.store.db.close();rmSync(f.hub.dataDir,{recursive:true,force:true});}});
const vocab=['claude-1','codex-1','opencode','fleet'];
function wav(seconds=0.1){const bytes=Math.round(seconds*16000)*2,b=Buffer.alloc(44+bytes);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(bytes,40);return b;}
function setup(voice:any={}){const f=createApp(':memory:','human',{hubOwner:'owner',voice});fixtures.push(f);const call=(path:string,body?:BodyInit,token='human',mime='audio/wav')=>f.app.request('/api/voice/'+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':mime},body});return {...f,call};}
test('voice corrections use known names, spoken numbers and offsets, leaving unrelated prose intact',()=>{const raw='Ask claude one, code x one, and open code about agen twelve.';const r=correctVocabulary(raw,vocab);expect(r.text).toBe('Ask claude-1, codex-1, and opencode about agen twelve.');expect(r.corrections).toHaveLength(3);for(const c of r.corrections)expect(raw.slice(c.start,c.end)).toBe(c.from);expect(correctVocabulary('Please open the code and ask an unknown worker.',vocab).text).toBe('Please open the code and ask an unknown worker.');expect(correctVocabulary('clawed one', ['claude-1','cloud-1']).corrections).toHaveLength(0);expect(correctVocabulary('task twelve, agent twelve, as gen12 and task forty two', [...vocab,'AGEN']).text).toBe('task twelve, agent twelve, as gen12 and task forty two');expect(correctVocabulary('code x one',[]).text).toBe('code x one');});
test('dictation state only transcribes after Stop and Escape cancels any active operation',()=>{expect(voiceTransition('idle','start')).toBe('starting');expect(voiceTransition('starting','ready')).toBe('recording');expect(voiceTransition('recording','stop')).toBe('transcribing');expect(voiceTransition('transcribing','done')).toBe('inserted');for(const state of ['starting','recording','transcribing','inserted','error'])expect(voiceTransition(state,'cancel')).toBe('idle');expect(voiceTransition('idle','stop')).toBe('idle');expect(voiceTransition('recording','error')).toBe('error');});
test('size and duration caps enforce exact boundaries and disallow invalid or empty audio',()=>{expect(()=>checkAudioLimits(VOICE_LIMITS.maxBytes,120)).not.toThrow();for(const [size,duration] of [[0,1],[1,0],[1,121],[VOICE_LIMITS.maxBytes+1,1],[1,NaN]])expect(()=>checkAudioLimits(size,duration)).toThrow();});
test('voice API is human-only, gives useful unconfigured refusal, and gathers names without task prefixes',async()=>{const f=setup();f.store.addAgent({name:'codex-1',owner:'owner',device:'Mac',skills:[]});f.hub.humanCreateTask({project:'agent-fleet',title:'Example'});expect((await f.call('vocab',undefined,'bad')).status).toBe(401);expect((await f.call('transcribe',wav(),'bad')).status).toBe(401);const v:any=await (await f.call('vocab')).json();expect(v.terms).toContain('codex-1');expect(v.terms).toContain('Mac');expect(v.terms).toContain('agent-fleet');expect(v.terms).not.toContain('AGEN');expect(v.terms).toContain('opencode');const r=await f.call('transcribe',wav());expect(r.status).toBe(503);expect((await r.json() as any).error).toContain('HUB_STT_URL');});
test('hub forwards English and vocabulary, returns corrections, deletes temporary audio and logs no transcript',async()=>{let form:FormData|undefined;const f=setup({url:'http://127.0.0.1:18104/v1/audio/transcriptions',kind:'mlx',fetch:async(_url:any,init:any)=>{form=init.body;return Response.json({text:'Ask code x one about agen twelve.',language:'en'});}});f.store.addAgent({name:'codex-1',owner:'owner',device:'Mac',skills:[]});f.hub.humanCreateTask({project:'agent-fleet',title:'Example'});const before=f.store.touchesFor().length;const temporary=readdirSync(tmpdir()).filter(n=>n.startsWith('fleet-voice-'));const r=await f.call('transcribe',wav());expect(r.status).toBe(200);const data:any=await r.json();expect(data.text).toBe('Ask codex-1 about agen twelve.');expect(data.language).toBe('en');expect(data.corrections).toHaveLength(1);expect(form?.get('language')).toBe('en');expect(String(form?.get('prompt'))).toContain('codex-1');expect(String(form?.get('prompt'))).not.toContain('AGEN');expect(String(form?.get('prompt'))).not.toContain('task prefixes');expect(form?.get('file')).toBeInstanceOf(Blob);expect(f.store.touchesFor().length).toBe(before);expect(readdirSync(tmpdir()).filter(n=>n.startsWith('fleet-voice-'))).toEqual(temporary);expect(readdirSync(f.hub.dataDir).filter(n=>n.startsWith('voice-'))).toEqual([]);});
test('rejects malformed audio, content type, duration, public STT URL, upstream failure and rate abuse',async()=>{let calls=0;const mock=async()=>{calls++;return Response.json({text:'hello'});};const f=setup({url:'http://127.0.0.1:18104/v1/audio/transcriptions',fetch:mock,requestsPerMinute:2});expect((await f.call('transcribe',wav(),'human','application/json')).status).toBe(415);expect((await f.call('transcribe',new Uint8Array([1,2,3]))).status).toBe(400);expect((await f.call('transcribe',wav(121))).status).toBe(413);expect(calls).toBe(0);const g=setup({url:'https://public.example/transcribe',fetch:mock});expect((await g.call('transcribe',wav())).status).toBe(503);const h=setup({url:'http://127.0.0.1:18104/v1/audio/transcriptions',fetch:mock,requestsPerMinute:2});expect((await h.call('transcribe',wav())).status).toBe(200);expect((await h.call('transcribe',wav())).status).toBe(200);expect((await h.call('transcribe',wav())).status).toBe(429);const e=setup({url:'http://127.0.0.1:18104/v1/audio/transcriptions',fetch:async()=>new Response('private transcript',{status:500})});const r=await e.call('transcribe',wav());expect(r.status).toBe(502);expect(JSON.stringify(await r.json())).not.toContain('private transcript');expect(readdirSync(e.hub.dataDir).filter(n=>n.startsWith('voice-'))).toEqual([]);});

test('streaming uploads enforce the byte cap without trusting content-length',async()=>{let calls=0;const f=setup({url:'http://127.0.0.1:18114/v1/audio/transcriptions',fetch:async()=>{calls++;return Response.json({text:'no'});}});const chunks=new ReadableStream({start(controller){for(let i=0;i<13;i++)controller.enqueue(new Uint8Array(1024*1024));controller.close();}});const r=await f.call('transcribe',chunks);expect(r.status).toBe(413);expect(calls).toBe(0);});

test('only one transcription runs at once and upstream cancellation clears temporary files',async()=>{let entered!:()=>void;const started=new Promise<void>(r=>entered=r);const f=setup({url:'http://127.0.0.1:18114/v1/audio/transcriptions',fetch:async(_url:any,init:any)=>{entered();await new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError'))));return Response.json({text:'unused'});}});const controller=new AbortController(),before=readdirSync(tmpdir()).filter(n=>n.startsWith('fleet-voice-'));const pending=f.app.request('/api/voice/transcribe',{method:'POST',headers:{authorization:'Bearer human','content-type':'audio/wav'},body:wav(),signal:controller.signal});await started;expect((await f.call('transcribe',wav())).status).toBe(429);controller.abort();await pending;expect(readdirSync(tmpdir()).filter(n=>n.startsWith('fleet-voice-'))).toEqual(before);});

test('real local fake STT server receives the multipart contract for every supported backend kind',async()=>{for(const kind of ['openai','mlx','whisper-cpp']){let received:FormData|undefined;const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:async req=>{received=await req.formData();return Response.json({text:'Ask code x one.'});}});try{const f=setup({url:`http://127.0.0.1:${server.port}/transcribe`,kind,model:'fixture-model'});f.store.addAgent({name:'codex-1',owner:'owner',device:'Mac',skills:[]});const r=await f.call('transcribe',wav());expect(r.status).toBe(200);expect((await r.json() as any).text).toBe('Ask codex-1.');expect(received?.get('language')).toBe('en');expect(received?.get('file')).toBeInstanceOf(Blob);expect(received?.get('response_format')).toBe('json');if(kind==='whisper-cpp')expect(received?.get('model')).toBeNull();else expect(received?.get('model')).toBe('fixture-model');}finally{server.stop(true);}}});


test('audio decoding refuses playlists rather than loading referenced network or local recordings',async()=>{let calls=0;const f=setup({url:'http://127.0.0.1:18114/v1/audio/transcriptions',fetch:async()=>{calls++;return Response.json({text:'unused'});}});const response=await f.call('transcribe','#EXTM3U\nhttp://127.0.0.1:1/never-fetch.wav\n');expect(response.status).toBe(400);expect(calls).toBe(0);});

test('X-Voice-Judge header returns endOfTurn from STT response or calls turn-complete endpoint',async()=>{
  // 1. STT mock already provides endOfTurn
  const f=setup({
    url:'http://127.0.0.1:18104/v1/audio/transcriptions',
    fetch:async(_url:any,init:any)=>{
      return Response.json({text:'Hello world',endOfTurn:{probability:0.85,complete:true}});
    }
  });
  const res1=await f.app.request('/api/voice/transcribe',{
    method:'POST',
    headers:{authorization:'Bearer human','content-type':'audio/wav','x-voice-judge':'1'},
    body:wav()
  });
  expect(res1.status).toBe(200);
  const data1:any=await res1.json();
  expect(data1.text).toBe('Hello world');
  expect(data1.endOfTurn).toBeDefined();
  expect(data1.endOfTurn.probability).toBe(0.85);
  expect(data1.endOfTurn.complete).toBe(true);

  // 2. Without X-Voice-Judge header, endOfTurn is omitted
  const res2=await f.app.request('/api/voice/transcribe',{
    method:'POST',
    headers:{authorization:'Bearer human','content-type':'audio/wav'},
    body:wav()
  });
  expect(res2.status).toBe(200);
  const data2:any=await res2.json();
  expect(data2.endOfTurn).toBeUndefined();

  // 3. STT mock does not have endOfTurn, but /v1/turn-complete provides it
  const g=setup({
    url:'http://127.0.0.1:18104/v1/audio/transcriptions',
    fetch:async(url:any)=>{
      const u=new URL(url);
      if(u.pathname.endsWith('/turn-complete')){
        return Response.json({probability:0.25,complete:false,ms:12});
      }
      return Response.json({text:'Can you check'});
    }
  });
  const res3=await g.app.request('/api/voice/transcribe',{
    method:'POST',
    headers:{authorization:'Bearer human','content-type':'audio/wav','x-voice-judge':'1'},
    body:wav()
  });
  expect(res3.status).toBe(200);
  const data3:any=await res3.json();
  expect(data3.text).toBe('Can you check');
  expect(data3.endOfTurn).toBeDefined();
  expect(data3.endOfTurn.probability).toBe(0.25);
  expect(data3.endOfTurn.complete).toBe(false);
});
