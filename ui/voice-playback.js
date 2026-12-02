// One gesture-unlocked output pair per conversation, shared by Live and Classic.
const SILENCE='data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';
export function createVoicePlayback({Context=globalThis.AudioContext||globalThis.webkitAudioContext,createElement=()=>{const element=document.createElement('audio');document.body.append(element);return element;},onDiagnostic=()=>{},url=URL}={}){
  const context=new Context(),element=createElement();let objectUrl=null;
  element.muted=true;element.autoplay=true;element.setAttribute('playsinline','');element.hidden=true;
  let sourceNode=null;
  let playbackAnalyser=null;
  if(typeof context.createAnalyser==='function'){
    try{
      playbackAnalyser=context.createAnalyser();
      playbackAnalyser.fftSize=512;
      if(typeof context.createMediaElementSource==='function'){
        sourceNode=context.createMediaElementSource(element);
        sourceNode.connect(playbackAnalyser);
        if(context.destination)playbackAnalyser.connect(context.destination);
      }
    }catch{}
  }
  function getPlaybackRms(){
    if(!playbackAnalyser||typeof playbackAnalyser.getByteTimeDomainData!=='function')return 0;
    const buf=new Uint8Array(playbackAnalyser.fftSize);
    playbackAnalyser.getByteTimeDomainData(buf);
    let sum=0;
    for(let i=0;i<buf.length;i++){
      const v=(buf[i]-128)/128;
      sum+=v*v;
    }
    return Math.sqrt(sum/buf.length);
  }
  const report=(stage,error)=>onDiagnostic({kind:'sound',stage,state:['running','suspended','closed','interrupted'].includes(context.state)?context.state:'unknown',reason:error?(['NotAllowedError','NotSupportedError','AbortError'].includes(error.name)?error.name:'Error'):'ok'});
  function unlock(){
    // All activation-sensitive work starts before returning to the event loop.
    const resume=context.resume();
    try{const source=context.createBufferSource();source.buffer=context.createBuffer(1,1,context.sampleRate);source.connect(context.destination);source.start();}catch{}
    const play=element.play();
    void Promise.resolve(resume).then(()=>report('context_resume'),e=>report('context_resume',e));
    void Promise.resolve(play).then(()=>report('element_play'),e=>report('element_play',e));
    return Promise.allSettled([resume,play]);
  }
  element.src=SILENCE;
  unlock();
  return {context,element,unlock,playbackAnalyser,getPlaybackRms,
    source(blob){element.pause();if(objectUrl)url.revokeObjectURL(objectUrl);objectUrl=url.createObjectURL(blob);element.src=objectUrl;element.muted=false;return element;},
    close(){element.pause();element.remove();if(objectUrl)url.revokeObjectURL(objectUrl);objectUrl=null;void context.close().catch(()=>{});}
  };
}
