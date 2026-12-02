/** Device preferences never override the hub's omission default. */
export function voicePreferences(saved) {
  return {transport:saved?.transport === 'classic' ? 'classic' : 'live', interruption:saved?.interruption === 'speakers' ? 'speakers' : 'headphones'};
}
export function liveRetryDelay(count) { return count === 0 ? 500 : null; }
export function liveStatus(event) {
  if(event?.kind === 'ready') return 'listening';
  return event?.kind === 'agent_state' && ['listening','hearing','thinking','speaking'].includes(event.state) ? event.state : null;
}
export function mergeLiveSnapshot(previous, snapshot) {
  const turns=previous.map(t=>({...t}));
  for(const input of snapshot.inputs || []) {
    if(!turns.some(t=>t.liveInputId===input.id)) turns.push({liveInputId:input.id,liveInputAt:input.createdAt,userText:input.text,agentReply:'',toolCalls:[]});
  }
  const latest=snapshot.inputs?.at(-1)?.id;
  for(const t of turns){
    if(t.liveDraft&&t.liveInputId!==snapshot.draft?.turnId){t.agentReply='';t.liveDraft=false;}
    t.replyPending=t.liveInputId===latest&&!String(t.agentReply||'').trim()&&!t.replyCompleted;
  }
  if(snapshot.draft){
    const index=turns.findIndex(t=>t.liveInputId===snapshot.draft.turnId);
    if(index>=0){const raw=typeof snapshot.draft.text==='string'?snapshot.draft.text:'';const text=raw.trim()?raw:'';const complete=!!snapshot.draft.done&&!text;turns[index]={...turns[index],agentReply:text,replyPending:!complete,replyCompleted:complete,liveDraft:true};}
  }else{
    for(const t of turns)if(t.liveDraft){t.agentReply='';t.liveDraft=false;}
  }
  if(snapshot.turn) {
    const turn=snapshot.turn;
    let index=turns.findLastIndex(t=>(turn.turnId?t.liveInputId===turn.turnId:t.userText===turn.text) && (!turn.createdAt || !t.liveInputAt || t.liveInputAt<=turn.createdAt));
    if(index<0) {index=turns.length;turns.push({userText:turn.text});}
    turns[index]={...turns[index],agentReply:typeof turn.reply==='string'&&turn.reply.trim()?turn.reply:'',replyPending:false,replyCompleted:true,liveDraft:false,toolCalls:turn.toolCalls||[],timings:turn.timings,actionAvailability:snapshot.actionAvailability};
  }
  if(snapshot.pendingAction && turns.length) {
    const index=turns.findIndex(t=>t.action?.id===snapshot.pendingAction.id);
    turns[index<0?turns.length-1:index].action=snapshot.pendingAction;
  }
  return turns;
}
