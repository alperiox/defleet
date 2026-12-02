export interface VoiceCorrection {from:string;to:string;start:number;end:number}
export interface VoiceTranscript {text:string;originalText:string;corrections:VoiceCorrection[]}
export const VOICE_LIMITS:{maxBytes:number;maxSeconds:number};
export function checkAudioLimits(bytes:number,seconds:number):void;
export function voiceTransition(state:string,event:string):string;
export function correctVocabulary(text:string,terms?:string[]):VoiceTranscript;
