import {expect,test} from 'bun:test';
import {voicePreferences,liveRetryDelay,liveStatus,mergeLiveSnapshot} from '../ui/voice-live-state.js';
test('device defaults Live and Headphones; remembers explicit Classic/Speakers',()=>{
 expect(voicePreferences(null)).toEqual({transport:'live',interruption:'headphones'});
 expect(voicePreferences({transport:'classic',interruption:'speakers'})).toEqual({transport:'classic',interruption:'speakers'});
 expect(voicePreferences({transport:'unknown',interruption:'invalid'})).toEqual({transport:'live',interruption:'headphones'});
});
test('single transient reconnect and only allowed worker states',()=>{
 expect(liveRetryDelay(0)).toBe(500);expect(liveRetryDelay(1)).toBeNull();
 expect(liveStatus({kind:'ready'})).toBe('listening');expect(liveStatus({kind:'agent_state',state:'thinking'})).toBe('thinking');expect(liveStatus({kind:'agent_state',state:'hearing'})).toBe('hearing');expect(liveStatus({kind:'agent_state',state:'injected'})).toBeNull();
});
test('HTTP inputs are deduplicated and latest reply updates its user turn',()=>{
 const a={inputs:[{id:'u1',text:'Hello',pendingActionId:null}],turn:null};
 let turns=mergeLiveSnapshot([],a);expect(turns).toHaveLength(1);expect(turns[0].userText).toBe('Hello');
 turns=mergeLiveSnapshot(turns,{...a,turn:{text:'Hello',reply:'Hi',toolCalls:[],timings:{sttMs:10}}});
 turns=mergeLiveSnapshot(turns,{...a,turn:{text:'Hello',reply:'Hi',toolCalls:[]}});expect(turns).toHaveLength(1);expect(turns[0].agentReply).toBe('Hi');
});

test('an older reply cannot attach to a later identical utterance',()=>{
 const turns=mergeLiveSnapshot([],{inputs:[{id:'old',text:'yes',createdAt:10},{id:'new',text:'yes',createdAt:30}],turn:{text:'yes',reply:'Earlier answer',createdAt:20}});
 expect(turns[0].agentReply).toBe('Earlier answer');expect(turns[1].agentReply).toBe('');
});

test('streamed HTTP draft grows on the same input and final replaces it',()=>{
 const inputs=[{id:'u1',text:'Hello',createdAt:10}];
 let turns=mergeLiveSnapshot([],{inputs,draft:{turnId:'u1',text:'First',done:false}});
 expect(turns[0].agentReply).toBe('First');expect(turns[0].replyPending).toBe(true);
 turns=mergeLiveSnapshot(turns,{inputs,draft:{turnId:'u1',text:'First sentence.',done:true}});
 expect(turns).toHaveLength(1);expect(turns[0].agentReply).toBe('First sentence.');
 turns=mergeLiveSnapshot(turns,{inputs,turn:{turnId:'u1',text:'Hello',reply:'Final sentence.',createdAt:20}});
 expect(turns).toHaveLength(1);expect(turns[0].agentReply).toBe('Final sentence.');expect(turns[0].replyPending).toBe(false);
});
test('superseded empty reply is collapsed while the current turn has a thinking placeholder',()=>{
 const turns=mergeLiveSnapshot([],{inputs:[{id:'u1',text:'Okay',createdAt:10},{id:'u2',text:'Okay How are you?',createdAt:20}],draft:{turnId:'u2',text:'',done:false}});
 expect(turns[0].replyPending).toBe(false);expect(turns[1].replyPending).toBe(true);
});

test('a continuation clears the superseded partial draft',()=>{
 const old=mergeLiveSnapshot([],{inputs:[{id:'old',text:'Okay'}],draft:{turnId:'old',text:'Partial response',done:false}});
 const next=mergeLiveSnapshot(old,{inputs:[{id:'old',text:'Okay'},{id:'new',text:'Okay how are you?'}],draft:{turnId:'new',text:'New response',done:false}});
 expect(next[0].agentReply).toBe('');expect(next[0].replyPending).toBe(false);expect(next[1].agentReply).toBe('New response');
});

test('blank completed drafts stop thinking and a merged answer attaches once by turn id',()=>{
 const inputs=[{id:'fragment',text:'What tasks are open',createdAt:1},{id:'merged',text:'What tasks are open in fleet?',createdAt:2}];
 let turns=mergeLiveSnapshot([],{inputs,draft:{turnId:'merged',text:'   ',done:true}});
 expect(turns.every(t=>!t.replyPending)).toBe(true);
 turns=mergeLiveSnapshot(turns,{inputs,draft:null});expect(turns.every(t=>!t.replyPending)).toBe(true);
 turns=mergeLiveSnapshot(turns,{inputs,turn:{turnId:'merged',text:inputs[1].text,reply:'Two open tasks.',createdAt:3}});
 expect(turns.filter(t=>t.agentReply==='Two open tasks.')).toHaveLength(1);
 expect(turns[0].agentReply).toBe('');
});
