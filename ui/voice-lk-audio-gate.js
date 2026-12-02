// Native speech IDs identify queued audio; conversational text never controls this gate.
export function initialSpeechAudioGate() { return {currentSpeechId:"",blockedSpeechId:""}; }
export function reduceSpeechAudioGate(state,event) {
  if(!event || typeof event.speechId!=="string" || !/^speech_[0-9a-f]{8,40}$/.test(event.speechId)) return state;
  if(event.kind==="speech_created") return {...state,currentSpeechId:event.speechId};
  if((event.kind==="speech_interrupted" || event.kind==="interrupt_requested") && event.speechId===state.currentSpeechId) return {...state,blockedSpeechId:event.speechId};
  return state;
}
export function speechAudioMuted(state) {return state.currentSpeechId!=="" && state.currentSpeechId===state.blockedSpeechId;}

// Only the current opaque speech ID can be interrupted. No transcript, mode or tool content.
export function interruptSpeechCommand(state) {
  return /^speech_[0-9a-f]{8,40}$/.test(state.currentSpeechId) && !speechAudioMuted(state)
    ? {command:"interrupt",speechId:state.currentSpeechId} : null;
}
