import {isInsertTarget} from './keys.js';
import {VOICE_LIMITS,voiceTransition} from './voice-core.js';
const eligible='[data-dictate],#compose,#nt-title,#nt-desc,#nt-acc';
export function decimateTo16k(input, fromRate) {
  if (fromRate === 16000 || !input || !input.length) return input;
  const ratio = fromRate / 16000;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLength);
  const filterTaps = 31;
  const halfTaps = Math.floor(filterTaps / 2);
  const cutoff = 0.5 / ratio;
  const weights = new Float32Array(filterTaps);
  let weightSum = 0;
  for (let i = 0; i < filterTaps; i++) {
    const x = i - halfTaps;
    const windowVal = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (filterTaps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (filterTaps - 1));
    const sinc = x === 0 ? 2 * Math.PI * cutoff : Math.sin(2 * Math.PI * cutoff * x) / x;
    weights[i] = sinc * windowVal;
    weightSum += weights[i];
  }
  for (let i = 0; i < filterTaps; i++) weights[i] /= weightSum;
  for (let i = 0; i < outLength; i++) {
    const center = Math.round(i * ratio);
    let sum = 0;
    for (let j = 0; j < filterTaps; j++) {
      const idx = center + (j - halfTaps);
      if (idx >= 0 && idx < input.length) {
        sum += input[idx] * weights[j];
      }
    }
    out[i] = sum;
  }
  return out;
}

export async function resampleTo16k(samples, fromRate) {
  if (!samples || !samples.length) return new Float32Array(0);
  let flat;
  if (Array.isArray(samples)) {
    let total = 0;
    for (let i = 0; i < samples.length; i++) total += samples[i].length;
    flat = new Float32Array(total);
    let offset = 0;
    for (let i = 0; i < samples.length; i++) {
      flat.set(samples[i], offset);
      offset += samples[i].length;
    }
  } else {
    flat = samples;
  }
  if (fromRate === 16000) return flat;
  const OfflineCtx = typeof window !== 'undefined' && (window.OfflineAudioContext || window.webkitOfflineAudioContext);
  if (OfflineCtx) {
    try {
      const targetLength = Math.max(1, Math.round(flat.length * 16000 / fromRate));
      const offline = new OfflineCtx(1, targetLength, 16000);
      const buffer = offline.createBuffer(1, flat.length, fromRate);
      buffer.getChannelData(0).set(flat);
      const source = offline.createBufferSource();
      source.buffer = buffer;
      source.connect(offline.destination);
      source.start(0);
      const rendered = await offline.startRendering();
      return rendered.getChannelData(0);
    } catch {}
  }
  return decimateTo16k(flat, fromRate);
}

export function encodeWavBlob(samples, sampleRate = 16000) {
  const isArr = Array.isArray(samples);
  let count = 0;
  if (isArr) {
    for (let i = 0; i < samples.length; i++) count += samples[i].length;
  } else if (samples && samples.length) {
    count = samples.length;
  }
  if (!count) return new Blob([], { type: 'audio/wav' });
  const bytes = new ArrayBuffer(44 + count * 2),
    v = new DataView(bytes),
    write = (offset, text) => [...text].forEach((c, i) => v.setUint8(offset + i, c.charCodeAt(0)));
  write(0, 'RIFF');
  v.setUint32(4, 36 + count * 2, true);
  write(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  write(36, 'data');
  v.setUint32(40, count * 2, true);
  let offset = 44;
  if (isArr) {
    for (const block of samples)
      for (const n of block) {
        const s = Math.max(-1, Math.min(1, n));
        v.setInt16(offset, s < 0 ? s * 32768 : s * 32767, true);
        offset += 2;
      }
  } else {
    for (let i = 0; i < count; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(offset, s < 0 ? s * 32768 : s * 32767, true);
      offset += 2;
    }
  }
  return new Blob([bytes], { type: 'audio/wav' });
}
export function wavRecorder(stream,sharedContext){
 const Audio=window.AudioContext||window.webkitAudioContext;if(!Audio)throw Error('unsupported');
 const ctx=sharedContext||new Audio(),source=ctx.createMediaStreamSource(stream),processor=ctx.createScriptProcessor(4096,1,1),mute=ctx.createGain();mute.gain.value=0;
 const samples=[];const recorder={state:'inactive',mimeType:'audio/wav',ondataavailable:null,onstop:null,onerror:null,start(){this.state='recording';void ctx.resume().catch(()=>{});source.connect(processor);processor.connect(mute);mute.connect(ctx.destination);},stop(){if(this.state!=='recording')return;this.state='inactive';processor.disconnect();source.disconnect();mute.disconnect();const blob=encodeWavBlob(samples,ctx.sampleRate);if(!sharedContext)void ctx.close();this.ondataavailable?.({data:blob});queueMicrotask(()=>this.onstop?.());}};
 processor.onaudioprocess=e=>{if(recorder.state!=='recording')return;const block=e.inputBuffer.getChannelData(0).slice();samples.push(block);};return recorder;
}
export function createDictation({api}){
 let state='idle',target,lastTarget,caret,recorder,stream,audio,analyser,animation,timer,start=0,chunks=[],size=0,epoch=0,controller,message='',transaction;
 const mounted=new Map();
 const panel=document.createElement('section');panel.id='voice-status';panel.className='voice-status';panel.setAttribute('aria-label','Dictation');panel.hidden=true;
 const label=document.createElement('strong'),detail=document.createElement('p'),meter=document.createElement('meter'),stop=document.createElement('button'),cancelButton=document.createElement('button'),changes=document.createElement('div');
 label.setAttribute('role','status');label.setAttribute('aria-live','polite');detail.className='sm';meter.min=0;meter.max=1;meter.value=0;meter.setAttribute('aria-label','Microphone level');stop.textContent='Stop recording';cancelButton.textContent='Cancel';for(const button of [stop,cancelButton]){button.type='button';button.className='ghost';}
 const actions=document.createElement('div');actions.className='voice-actions';actions.append(stop,cancelButton);panel.append(label,detail,meter,actions,changes);document.body.append(panel);
 function render(){
  panel.hidden=state==='idle';panel.dataset.state=state;
  const seconds=Math.min(120,Math.floor((performance.now()-start)/1000));
  label.textContent=({starting:'Waiting for microphone permission…',recording:'Recording · '+Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0'),transcribing:'Transcribing locally…',inserted:'Dictation inserted · not sent',error:'Dictation unavailable'})[state]||'';
  detail.textContent=message||(state==='recording'?(isInsertTarget(document.activeElement)?'English · Esc to Normal, then v stop · Esc cancel':'English · v stop · Esc cancel'):state==='transcribing'?'Your draft is kept. Audio is deleted after transcription.':state==='inserted'?'Review the text and suggested name corrections before sending.':'');
  meter.hidden=state!=='recording';stop.hidden=state!=='recording';cancelButton.textContent=['inserted','error'].includes(state)?'Close':'Cancel';
  for(const [field,{button}] of mounted){const rec=state==='recording'&&field===target;button.disabled=field.disabled||(['starting','recording','transcribing'].includes(state)&&field!==target);const lbl=button.querySelector('.btn-label');if(lbl)lbl.textContent=rec?'Stop':'Dictate';else button.textContent=rec?'Stop':'Dictate';button.setAttribute('aria-label',rec?'Stop dictation':'Start dictation');button.setAttribute('aria-pressed',String(rec));}
  document.body.dataset.voiceRecording=String(state==='recording');document.title=document.title.replace(/^● Recording · /,'');if(state==='recording')document.title='● Recording · '+document.title;
 }
 const transition=event=>{state=voiceTransition(state,event);render();};
 function release(){clearInterval(timer);cancelAnimationFrame(animation);stream?.getTracks().forEach(t=>t.stop());stream=undefined;if(audio){void audio.close().catch(()=>{});audio=undefined;}analyser=undefined;}
 function cancel(){epoch++;controller?.abort();controller=undefined;if(recorder){recorder.onstop=null;if(recorder.state==='recording')recorder.stop();recorder=undefined;}release();chunks=[];size=0;message='';transaction=undefined;caret=undefined;changes.replaceChildren();transition('cancel');}
 function fail(text){cancel();message=text;transition('error');}
 function captureLevel(){if(!analyser)return;const samples=new Uint8Array(analyser.fftSize);analyser.getByteTimeDomainData(samples);meter.value=Math.min(1,Math.sqrt(samples.reduce((sum,n)=>sum+((n-128)/128)**2,0)/samples.length)*4);animation=requestAnimationFrame(captureLevel);}
 function redrawCorrections(){
  changes.replaceChildren();if(!transaction?.corrections.length)return;
  const title=document.createElement('p');title.className='sm';title.textContent='Suggested name corrections · undo any change';changes.append(title);
  transaction.corrections.forEach((c,index)=>{const button=document.createElement('button');button.type='button';button.className='voice-correction';button.disabled=transaction.undone.has(index);button.textContent=c.from+' → '+c.to+(button.disabled?' · undone':' · Undo');button.addEventListener('click',()=>{
   const t=transaction;if(!t||!t.field.isConnected)return;
   if(t.field.value.slice(t.start,t.start+t.inserted.length)!==t.inserted){message='This part of the draft changed. Undo it directly in the text box.';render();return;}
   t.undone.add(index);let next=t.originalText;for(let i=t.corrections.length-1;i>=0;i--){const correction=t.corrections[i];if(!t.undone.has(i))next=next.slice(0,correction.start)+correction.to+next.slice(correction.end);}
   t.field.setRangeText(next,t.start,t.start+t.inserted.length,'end');t.inserted=next;t.field.dispatchEvent(new Event('input',{bubbles:true}));redrawCorrections();
  });changes.append(button);});
 }
 async function transcribe(run){
  if(run!==epoch)return;const blob=new Blob(chunks,{type:recorder?.mimeType||chunks[0]?.type||'audio/webm'});chunks=[];release();recorder=undefined;
  if(!blob.size)return fail('No audio was recorded. Try again.');
  controller=new AbortController();
  try{
   const response=await api('/api/voice/transcribe',{method:'POST',headers:{'content-type':blob.type||'audio/webm'},body:blob,signal:controller.signal},true);const data=await response.json();if(run!==epoch)return;if(!response.ok)return fail(data.error||'The local speech service could not transcribe this recording.');
   if(!target?.isConnected||!target.getClientRects().length)return fail('The text box was closed. Dictation was not inserted.');
   const text=String(data.text||'');if(!text.trim())return fail('No speech was recognized. Try again.');
   const at=Math.min(caret?.start??target.value.length,target.value.length),end=Math.min(caret?.end??at,target.value.length);
   target.setRangeText(text,at,end,'end');target.dispatchEvent(new Event('input',{bubbles:true}));target.focus({preventScroll:true});
   transaction={field:target,start:at,inserted:text,originalText:data.originalText??text,corrections:data.corrections??[],undone:new Set()};message='';transition('done');redrawCorrections();
  }catch(e){if(run===epoch&&e.name!=='AbortError')fail('The local speech service could not be reached. Your draft was kept.');}
 }
 function stopRecording(){if(state!=='recording')return;transition('stop');clearInterval(timer);recorder.stop();release();}
 async function toggle(field){
  if(state==='recording'){stopRecording();return;}if(['starting','transcribing'].includes(state))return;
  const visible=f=>f?.isConnected&&f.getClientRects().length&&!f.disabled;
  field=visible(field)?field:visible(lastTarget)?lastTarget:[...mounted.keys()].find(visible);
  if(!field?.isConnected||!field.getClientRects().length)return fail('Choose a message or task text box first.');
  if(!window.isSecureContext)return fail('Dictation needs HTTPS (or localhost). Open the secure hub address.');
  if(!navigator.mediaDevices?.getUserMedia)return fail('This browser has no microphone recording support.');
  cancel();target=field;lastTarget=field;caret={start:field.selectionStart??field.value.length,end:field.selectionEnd??field.value.length};if(isInsertTarget(document.activeElement))document.activeElement.blur();const run=++epoch;transition('start');
  try{
   const acquired=await navigator.mediaDevices.getUserMedia({audio:true});if(run!==epoch){acquired.getTracks().forEach(t=>t.stop());return;}stream=acquired;
   const type=window.MediaRecorder&&['audio/webm;codecs=opus','audio/ogg;codecs=opus','audio/webm'].find(m=>MediaRecorder.isTypeSupported(m));
   recorder=type?new MediaRecorder(stream,{mimeType:type}):wavRecorder(stream);
   recorder.ondataavailable=event=>{if(run!==epoch||!event.data.size)return;size+=event.data.size;if(size>VOICE_LIMITS.maxBytes)return fail('Recording reached the 12 MiB limit. Try a shorter message.');chunks.push(event.data);};
   recorder.onerror=()=>{if(run===epoch)fail('The microphone recording failed. Your draft was kept.');};recorder.onstop=()=>void transcribe(run);
   try{const Audio=window.AudioContext||window.webkitAudioContext;audio=new Audio();void audio.resume();analyser=audio.createAnalyser();audio.createMediaStreamSource(stream).connect(analyser);captureLevel();}catch{/* Meter can be unavailable without preventing recording. */}
   recorder.start(250);start=performance.now();if(isInsertTarget(document.activeElement))document.activeElement.blur();transition('ready');timer=setInterval(()=>{if(performance.now()-start>=VOICE_LIMITS.maxSeconds*1000-500)stopRecording();else render();},200);
  }catch(e){if(run!==epoch)return;fail(e.name==='NotAllowedError'?'Microphone permission was denied. Allow it in your browser and try again.':e.name==='NotFoundError'?'No microphone was found. Connect one and try again.':e.name==='NotReadableError'?'The microphone is busy. Close the other recording and try again.':'This browser could not start audio recording. Try another browser.');}
 }
 function attach(){
  for(const [field] of mounted)if(!field.isConnected)mounted.delete(field);
  if(target&&!target.isConnected&&['starting','recording','transcribing'].includes(state)){cancel();return;}
  for(const field of document.querySelectorAll(eligible)){
   if(mounted.has(field))continue;const wrapper=document.createElement('div');wrapper.className='dictation-field'+(field.classList.contains('wide')?' wide':'')+(field.classList.contains('title')?' title':'');field.before(wrapper);wrapper.append(field);
   const button=document.createElement('button');button.type='button';button.className='ghost dictate-button';button.innerHTML='<span class="btn-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square"><rect x="9" y="2" width="6" height="12" rx="3"></rect><path d="M5 10v2a7 7 0 0 0 14 0v-2"></path><line x1="12" y1="19" x2="12" y2="22"></line><line x1="8" y1="22" x2="16" y2="22"></line></svg></span><span class="btn-label">Dictate</span>';button.setAttribute('aria-label','Start dictation');button.setAttribute('aria-pressed','false');wrapper.append(button);button.addEventListener('click',()=>void toggle(field));field.addEventListener('focus',()=>{lastTarget=field;if(state==='recording')render();});field.addEventListener('input',event=>{if(event.isTrusted&&field===target&&['starting','recording','transcribing'].includes(state))caret={start:field.selectionStart??field.value.length,end:field.selectionEnd??field.value.length};});mounted.set(field,{button,wrapper});
  }
 }
 stop.addEventListener('click',stopRecording);cancelButton.addEventListener('click',cancel);document.addEventListener('keydown',e=>{if(e.key==='Escape'&&['starting','recording','transcribing'].includes(state)){e.preventDefault();e.stopImmediatePropagation();if(state==='recording'&&isInsertTarget(document.activeElement)){document.activeElement.blur();render();}else cancel();}},true);
 window.addEventListener('hashchange',()=>{if(state!=='idle')cancel();});document.addEventListener('visibilitychange',()=>{if(document.hidden&&['starting','recording'].includes(state))cancel();});window.addEventListener('pagehide',cancel);
 const observer=new MutationObserver(attach);observer.observe(document.body,{childList:true,subtree:true});attach();
 return {toggle,cancel,get state(){return state;}};
}
