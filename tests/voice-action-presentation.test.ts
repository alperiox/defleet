import {test,expect} from 'bun:test';
import {voiceActionTitle,voiceActionResult,voiceApprovalBody} from '../ui/voice-actions.js';
test('manager action labels and results describe the actual outcome',()=>{
 const cases=[['send_message','Send message','Sent'],['send_room_message','Post to room','Sent'],['create_task','Create task','Created AGEN-1'],['assign_task','Assign task','Done AGEN-1'],['release_task','Release task','Done AGEN-1'],['set_preview_required','Set preview required','Done AGEN-1'],['request_outcome','Request outcome','Asked'],['ask_owner','Ask owner','Asked'],['answer_request','Answer request','Answered'],['decide_request','Decide request','Approved'],['stop_agent','Stop agent','Stop requested'],['launch_agent','Launch agent','Launch queued'],['create_schedule','Create schedule','Scheduled'],['delete_schedule','Delete schedule','Deleted'],['pause_schedule','Pause schedule','Paused'],['resume_schedule','Resume schedule','Resumed'],['decide_knowledge','Decide knowledge','Approved']];
 for(const [action,title,result] of cases){const card={kind:'action',action,args:{approve:true}};expect(voiceActionTitle(card)).toBe(title);expect(voiceActionResult(card,{result:{taskKey:'AGEN-1'}})).toBe(result)}
 expect(voiceActionResult({action:'stop_agent'},{result:{stopped:false,reason:'agent offline'}})).toBe('Stop requested: agent offline');
 expect(voiceActionResult({action:'decide_request',args:{approve:false}},{result:{}})).toBe('Declined');
 expect(voiceActionResult({action:'decide_knowledge',args:{decision:'reject'}},{result:{}})).toBe('Rejected');
 expect(voiceActionTitle({kind:'action',action:'future_action'})).toBe('future_action');
 expect(voiceActionTitle({kind:'action',action:'constructor'})).toBe('constructor');
 expect(voiceActionResult({action:'future_action'},{result:{}})).toBe('Done');
});
test('tier2 is button-only and tier1 preserves exact legacy body',()=>{
 const card={sessionId:'s',payloadHash:'h',requiresButton:true};expect(voiceApprovalBody(card,true)).toBeNull();expect(voiceApprovalBody(card,false)).toEqual({sessionId:'s',payloadHash:'h',via:'button'});expect(voiceApprovalBody({...card,requiresButton:false},false)).toEqual({sessionId:'s',payloadHash:'h'});
});
