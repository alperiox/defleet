import {Room,RoomEvent,Track} from 'livekit-client';
import {initialSpeechAudioGate,reduceSpeechAudioGate,speechAudioMuted,interruptSpeechCommand} from './voice-lk-audio-gate.js';
import {liveRetryDelay,liveStatus} from './voice-live-state.js';

/** Media only over LiveKit. All conversational content comes through authenticated hub HTTP. */
export function createLiveVoice({api,onState,onSnapshot,onError,onCredit,onSession,audioContext,decoderElement,onDiagnostic,onSoundBlocked}:any) {
  let room:Room|null=null, stopped=false, pollTimer:any, readyTimer:any, pollController:AbortController|null=null;
  let resolveReady:()=>void=()=>{};
  let stage='idle',readyTimedOut=false,startupTimedOut=false;
  let startupAbort:AbortController|null=null,warmingTimer:any,wakeWarming:()=>void=()=>{};
  function diagnostic(kind:string,values:Record<string,string>={}){onDiagnostic?.({kind,stage,at:performance.now(),...values});}
  function step(value:string){stage=value;diagnostic('stage');}
  let pollingActive=false,sdkPlaybackBlocked=false;
  let gate=initialSpeechAudioGate(), speaking=false, sessionId='', ready=false;
  const audioMode=new URLSearchParams(location.search).get('audio')==='element'?'element':'webaudio';
  const outputs=new Set<{context:AudioContext;gain:GainNode|null;element:HTMLMediaElement;track:any}>();
  function applyGate(){for(const output of outputs){const muted=speechAudioMuted(gate);if(output.gain)output.gain.gain.setValueAtTime(muted?0:1,output.context.currentTime);output.element.muted=audioMode==='webaudio'||muted;output.element.volume=audioMode==='webaudio'?0:1;}}
  function outputDiagnostics(){if(!outputs.size)diagnostic('audio_output',{mode:audioMode,muted:'absent',volume:'absent',state:audioContext?.state||'absent'});for(const output of outputs)diagnostic('audio_output',{mode:audioMode,muted:String(output.element.muted),volume:String(output.element.volume),state:output.context.state});}
  function stop(){
    if(stopped)return;stopped=true;startupAbort?.abort();clearTimeout(warmingTimer);wakeWarming();resolveReady();if(audioContext)void audioContext.close().catch(()=>{});clearTimeout(pollTimer);clearTimeout(readyTimer);pollController?.abort();
    for(const output of outputs){if(audioMode==='element')output.track.detach(output.element);output.element.pause();output.element.srcObject=null;output.element.remove();void output.context.close().catch(()=>{});}outputs.clear();
    const old=room;room=null;
    // Stop capture synchronously, before any disconnect promises or UI work.
    for(const publication of old?.localParticipant.audioTrackPublications.values() || [])publication.track?.stop();
    if(old){old.removeAllListeners();void old.disconnect().catch(()=>{});}
  }
  function fail(message:string,reason='connection_lost'){if(stopped)return;diagnostic('failure',{reason});const code=stage+'/'+reason;stop();onError(message+' (code: '+code+')');}
  function restoreOutputRouting(){applyGate();}
  async function startSdkAudio(){
    // Restore element-mode interruption gating after SDK playback activation.
    // The default decoder is not SDK-attached and cannot be unmuted by it.
    if(!outputs.size)return;
    const attempt=room?.startAudio();restoreOutputRouting();
    try{await attempt;sdkPlaybackBlocked=false;}catch(error){sdkPlaybackBlocked=true;throw error;}finally{restoreOutputRouting();soundState();}
  }
  function soundState(){restoreOutputRouting();if(!stopped)onSoundBlocked?.(sdkPlaybackBlocked||audioContext?.state!=='running');}
  function enableSound(){
    // Both calls begin synchronously inside the human's click, before any await.
    const resume=audioContext?.resume();const playback=startSdkAudio();
    void Promise.allSettled([resume,playback]).then(soundState);
  }
  async function bounded<T>(promise:Promise<T>,deadline:number):Promise<T>{
    let timer:any;
    try{return await Promise.race([promise,new Promise<T>((_,reject)=>{timer=setTimeout(()=>{startupTimedOut=true;readyTimedOut=stage==='worker_ready';reject(Error('startup_timeout'));},Math.max(1,deadline-performance.now()));})]);}
    finally{clearTimeout(timer);}
  }
  async function waitForWorker(){
    step('worker_warmup');const deadline=performance.now()+40000;
    while(!stopped){
      if(performance.now()>=deadline){fail('The Live worker is still warming up. Try again or use Classic mode.','worker_warmup_timeout');return false;}
      startupAbort=new AbortController();const abort=setTimeout(()=>startupAbort?.abort(),Math.min(3000,deadline-performance.now()));
      try{
        const response=await api('/api/voice/lk-status',{signal:startupAbort.signal});const status=await response.json();
        if(response.ok&&status.available===true&&status.registered===true&&status.prewarmed===true)return true;
      }catch{if(stopped)return false;}
      finally{clearTimeout(abort);}
      if(stopped)return false;
      onState('warming',false);
      await new Promise<void>(resolve=>{wakeWarming=resolve;warmingTimer=setTimeout(resolve,500);});
    }
    return false;
  }
  async function poll(){
    if(stopped||!sessionId)return;
    let deadline:any;
    try{
      pollController=new AbortController();
      deadline=setTimeout(()=>pollController?.abort(),10000);
      const response=await api('/api/voice/lk-transcript/'+encodeURIComponent(sessionId),{signal:pollController.signal});
      const snapshot=await response.json();if(!response.ok)throw Error(snapshot.error||'Transcript unavailable');
      pollingActive=!!snapshot.draft||!!snapshot.inputs?.length&&snapshot.turn?.turnId!==snapshot.inputs.at(-1).id;
      if(!stopped)await onSnapshot(snapshot);
    }catch(error){if(!stopped)fail('Live transcript connection was lost. Try again or use Classic mode.');}
    finally{clearTimeout(deadline);if(!stopped)pollTimer=setTimeout(poll,pollingActive?250:800);}
  }
  return {
    stop,enableSound,
    async interrupt(){
      const command=interruptSpeechCommand(gate);
      if(!room||!speaking||!command||stopped)return;
      gate=reduceSpeechAudioGate(gate,{kind:'interrupt_requested',speechId:command.speechId});applyGate();onState('listening',false);
      try{await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(command)),{reliable:true,topic:'fleet.voice.control'});}
      catch{fail('The Interrupt command could not be sent. Use End conversation.');}
    },
    async start(policy:any){
      try{
        diagnostic('audio_context',{state:audioContext?.state||'absent'});onState('warming',false);
        if(!await waitForWorker()||stopped)return;
        const deadline=performance.now()+30000;startupAbort=new AbortController();
        step('token_request');onState('connecting',false);
        const response=await bounded<Response>(api('/api/voice/lk-token',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(policy),signal:startupAbort.signal},true),deadline);
        const data=await bounded<any>(response.json().catch(()=>({})),deadline);if(!response.ok){fail(data.error||'Live voice is unavailable on this hub. Use Classic mode.','token_refused');return;}
        if(stopped)return;
        sessionId=data.sessionId;onSession?.(sessionId);
        const readyPromise=new Promise<void>(resolve=>{resolveReady=resolve;});
        step('cloud_connect');
        room=new Room({adaptiveStream:false,dynacast:false,reconnectPolicy:{nextRetryDelayInMs:context=>liveRetryDelay(context.retryCount)}});
        room.on(RoomEvent.DataReceived,(payload,participant,_kind,topic)=>{
          if(stopped||topic!=='fleet.spike'||!participant)return;
          let value:any;try{value=JSON.parse(new TextDecoder().decode(payload));}catch{return;}
          const status=liveStatus(value);
          if(value.kind==='ready'){diagnostic('worker_ready_received');ready=true;clearTimeout(readyTimer);resolveReady();}
          if(status){speaking=status==='speaking';onState(status,speaking&&!!interruptSpeechCommand(gate));}
          gate=reduceSpeechAudioGate(gate,value);applyGate();if(value.kind==='speech_created')outputDiagnostics();
          if(value.kind==='speech_created'||value.kind==='speech_interrupted')onState(speaking?'speaking':'listening',speaking&&!!interruptSpeechCommand(gate));
          if(value.kind==='tts_first_pcm'&&['woof','supertonic'].includes(value.engine))onCredit(value.engine);
        });
        room.on(RoomEvent.TrackSubscribed,(track)=>{
          if(stopped||track.kind!==Track.Kind.Audio)return;
          // Chrome needs a media element consuming the stream to drive decoding.
          // In default mode it stays silent; only the gated WebAudio graph is audible.
          // Configure silence BEFORE SDK attach(), which may start playback synchronously.
          const target=decoderElement||document.createElement('audio');target.muted=true;target.volume=audioMode==='webaudio'?0:1;
          // The default decoder is application-owned: do not register it in
          // track.attachedElements. SDK startAudio() otherwise unmutes it behind
          // our gate (including on mic acquisition/visibility changes), and iOS
          // ignores element.volume. Element A/B mode deliberately uses SDK attach.
          const element=audioMode==='element'?track.attach(target):target;
          if(audioMode==='webaudio')element.srcObject=new MediaStream([track.mediaStreamTrack]);
          element.muted=true;element.autoplay=true;element.setAttribute('playsinline','');element.hidden=true;document.body.append(element);
          const context:AudioContext=audioContext||new AudioContext();
          let gain:GainNode|null=null;
          if(audioMode==='webaudio'){const source=context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));gain=context.createGain();source.connect(gain);gain.connect(context.destination);}
          outputs.add({context,gain,element,track});applyGate();outputDiagnostics();
          void context.resume().catch(()=>{}).finally(soundState);
          void element.play().then(()=>diagnostic('element_play',{reason:'ok',state:context.state}),error=>diagnostic('element_play',{reason:error?.name==='NotAllowedError'?'NotAllowedError':'Error',state:context.state}));
          void startSdkAudio().catch(error=>diagnostic('audio_playback_blocked',{reason:error?.name==='NotAllowedError'?'NotAllowedError':'Error',state:audioContext?.state||'unknown'}));
        });
        room.on(RoomEvent.AudioPlaybackStatusChanged,()=>{sdkPlaybackBlocked=room?.canPlaybackAudio===false;soundState();});
        if(audioContext)audioContext.addEventListener('statechange',soundState);
        room.on(RoomEvent.Reconnecting,()=>onState('reconnecting',false));
        room.on(RoomEvent.Reconnected,()=>{if(!stopped)onState('listening',false);});
        room.on(RoomEvent.Disconnected,()=>fail('Live connection ended. Try again or use Classic mode.'));
        await bounded(room.connect(data.url,data.token,{peerConnectionTimeout:30000,websocketTimeout:30000}),deadline);
        if(stopped)return;
        const connectedRoom=room;
        step('audio_start');
        // The muted SDK element only drives decoding. Audible output is the primed graph.
        void startSdkAudio().catch(error=>diagnostic('audio_playback_blocked',{reason:error?.name==='NotAllowedError'?'NotAllowedError':'Error',state:audioContext?.state||'unknown'}));
        soundState();
        step('worker_ready');
        if(!ready)await bounded(readyPromise,deadline);
        if(stopped)return;
        step('microphone');onState('microphone',false);
        const microphone=connectedRoom.localParticipant.setMicrophoneEnabled(true,{echoCancellation:true,noiseSuppression:true,autoGainControl:true});
        const releaseLateCapture=()=>{if(stopped){for(const p of connectedRoom.localParticipant.audioTrackPublications.values())p.track?.stop();void connectedRoom.disconnect().catch(()=>{});}};
        void microphone.then(releaseLateCapture,releaseLateCapture);
        await bounded(microphone,performance.now()+30000);
        if(stopped){for(const p of connectedRoom.localParticipant.audioTrackPublications.values())p.track?.stop();void connectedRoom.disconnect();return;}
        step('active');onState('listening',false);
        void poll();
      }catch(error){
        if(!stopped){
          const name=error instanceof Error ? error.name : '';
          const reason=startupTimedOut&&stage==='microphone'?'microphone_timeout':readyTimedOut?'worker_ready_timeout':startupTimedOut?'connect_ready_timeout':['NotAllowedError','NotFoundError','NotReadableError','TimeoutError'].includes(name)?name:'startup_failed';
          const message=readyTimedOut?'The Live worker did not become ready. Try again or use Classic mode.':stage==='audio_start'?'Audio playback could not start. Tap Start conversation again or use Classic mode.':stage==='microphone'?'Microphone could not start. Check browser permission or use Classic mode.':'LiveKit Cloud could not connect. Try again or use Classic mode.';
          fail(message,reason);
        }
      }
    },
  };
}
