export interface SpeechAudioGate {currentSpeechId:string;blockedSpeechId:string}
export function initialSpeechAudioGate():SpeechAudioGate;
export function reduceSpeechAudioGate(state:SpeechAudioGate,event:{kind?:unknown;speechId?:unknown}|null|undefined):SpeechAudioGate;
export function speechAudioMuted(state:SpeechAudioGate):boolean;

export function interruptSpeechCommand(state:SpeechAudioGate):{command:"interrupt";speechId:string}|null;
