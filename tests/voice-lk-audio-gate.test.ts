import {test,expect} from 'bun:test';
import {initialSpeechAudioGate,reduceSpeechAudioGate,speechAudioMuted} from '../ui/voice-lk-audio-gate.js';
test('interruption mutes only the current speech, and a new speech releases the gate',()=>{
 const first='speech_012345abcdef',second='speech_fedcba543210';
 let gate=reduceSpeechAudioGate(initialSpeechAudioGate(),{kind:'speech_created',speechId:first});
 expect(speechAudioMuted(gate)).toBe(false);
 gate=reduceSpeechAudioGate(gate,{kind:'speech_interrupted',speechId:first});expect(speechAudioMuted(gate)).toBe(true);
 gate=reduceSpeechAudioGate(gate,{kind:'speech_created',speechId:first});expect(speechAudioMuted(gate)).toBe(true);
 gate=reduceSpeechAudioGate(gate,{kind:'speech_created',speechId:second});expect(speechAudioMuted(gate)).toBe(false);
 const active=gate;gate=reduceSpeechAudioGate(gate,{kind:'speech_interrupted',speechId:first});expect(gate).toBe(active);expect(speechAudioMuted(gate)).toBe(false);
});
test('unknown/malformed events cannot change the audio gate',()=>{
 const gate=initialSpeechAudioGate();
 for(const event of [null,undefined,{}, {kind:'speech_created',speechId:'private name'},{kind:'yes',speechId:'speech_012345abcdef'}])expect(reduceSpeechAudioGate(gate,event)).toBe(gate);
});

test("manual Interrupt uses only current opaque ID and mutes that speech, never a later ID",async()=>{
 const {interruptSpeechCommand}=await import("../ui/voice-lk-audio-gate.js");
 let state=initialSpeechAudioGate();expect(interruptSpeechCommand(state)).toBeNull();
 state=reduceSpeechAudioGate(state,{kind:"speech_created",speechId:"speech_012345abcdef"});
 expect(interruptSpeechCommand(state)).toEqual({command:"interrupt",speechId:"speech_012345abcdef"});
 state=reduceSpeechAudioGate(state,{kind:"interrupt_requested",speechId:"speech_012345abcdef"});
 expect(speechAudioMuted(state)).toBe(true);expect(interruptSpeechCommand(state)).toBeNull();
 state=reduceSpeechAudioGate(state,{kind:"speech_created",speechId:"speech_abcdef012345"});
 expect(speechAudioMuted(state)).toBe(false);
});
