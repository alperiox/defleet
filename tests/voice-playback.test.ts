import {test,expect} from 'bun:test';
import {createVoicePlayback} from '../ui/voice-playback.js';
test('gesture synchronously primes one context/element and reuses the unlocked element',async()=>{
 const calls:string[]=[];let contexts=0,elements=0;const attrs:any={};
 class Context {state='running';sampleRate=48000;destination={};constructor(){contexts++;}resume(){calls.push('resume');return Promise.resolve();}createBuffer(){return{};}createBufferSource(){return{connect(){},start(){calls.push('silent-buffer');}};}close(){return Promise.resolve();}}
 const element:any={setAttribute(k:string,v:string){attrs[k]=v;},play(){calls.push('play');return Promise.resolve();},pause(){},remove(){}};
 const playback=createVoicePlayback({Context,createElement:()=>{elements++;return element;},url:{createObjectURL:()=> 'blob:fixture',revokeObjectURL(){}} as any});
 expect(calls).toEqual(['resume','silent-buffer','play']);expect(attrs.playsinline).toBe('');
 expect(playback.source(new Blob(['one']))).toBe(element);expect(playback.source(new Blob(['two']))).toBe(element);expect(contexts).toBe(1);expect(elements).toBe(1);playback.close();
});
test('blocked priming reports only a bounded code and can be retried inside another gesture',async()=>{
 const diagnostics:any[]=[];let blocked=true;
 class Context {state='suspended';sampleRate=48000;destination={};resume(){return blocked?Promise.reject(new DOMException('private message','NotAllowedError')):Promise.resolve();}createBuffer(){return{};}createBufferSource(){return{connect(){},start(){}};}close(){return Promise.resolve();}}
 const element:any={setAttribute(){},play(){return blocked?Promise.reject(new DOMException('private message','NotAllowedError')):Promise.resolve();},pause(){},remove(){}};
 const p=createVoicePlayback({Context,createElement:()=>element,onDiagnostic:e=>diagnostics.push(e)});await Promise.resolve();await Promise.resolve();expect(JSON.stringify(diagnostics)).not.toContain('private');expect(diagnostics.some(e=>e.stage==='element_play'&&e.reason==='NotAllowedError')).toBe(true);blocked=false;await p.unlock();expect(diagnostics.at(-1).reason).toBe('ok');p.close();
});

test('WAV fallback borrows the gesture context and leaves it open for reply playback',async()=>{
 const {wavRecorder}=await import('../ui/voice.js');let closes=0,constructed=0;let captured:Blob|undefined;
 const node=()=>({connect(){},disconnect(){}});const processor:any={...node(),onaudioprocess:null};
 const context:any={sampleRate:16000,destination:{},createMediaStreamSource:()=>node(),createScriptProcessor:()=>processor,createGain:()=>({...node(),gain:{value:1}}),resume:()=>Promise.resolve(),close:()=>{closes++;return Promise.resolve();}};
 const previous=(globalThis as any).window;(globalThis as any).window={AudioContext:class{constructor(){constructed++;throw Error('must reuse context');}}};
 try{const recorder=wavRecorder({} as MediaStream,context);recorder.ondataavailable=(event:any)=>captured=event.data;recorder.start();processor.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array([.1,.2])}});recorder.stop();expect(constructed).toBe(0);expect(closes).toBe(0);expect(captured!.size).toBeGreaterThan(44);}finally{(globalThis as any).window=previous;}
});
