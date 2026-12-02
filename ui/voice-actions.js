/** Human STT input only. Call only while the corresponding pending card is visible. */
export function matchVoiceActionDecision(
  utterance,
  pendingCardVisible = false,
) {
  if (!pendingCardVisible || typeof utterance !== "string") return null;
  // Speech-to-text puts commas and full stops inside short answers ("Yes, send it."): compare words only.
  const text = utterance
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .trim();
  if (
    [
      "approve",
      "yes",
      "yeah",
      "yep",
      "sure",
      "ok",
      "okay",
      "yes please",
      "yes send it",
      "yes do it",
      "yes go ahead",
      "yes confirm",
      "send it",
      "send it please",
      "please send it",
      "do it",
      "go ahead",
      "confirm",
    ].includes(text)
  )
    return "approve";
  if (
    [
      "cancel",
      "no",
      "nope",
      "no thanks",
      "no thank you",
      "don't",
      "don't send it",
      "do not send it",
      "no don't",
      "stop",
      "never mind",
    ].includes(text)
  )
    return "cancel";
  return null;
}

const ACTION_LABELS = {
  send_message: 'Send message', send_room_message: 'Post to room', create_task: 'Create task',
  assign_task: 'Assign task', release_task: 'Release task', request_outcome: 'Request outcome',
  ask_owner: 'Ask owner', answer_request: 'Answer request', decide_request: 'Decide request',
  stop_agent: 'Stop agent', create_schedule: 'Create schedule', delete_schedule: 'Delete schedule',
  pause_schedule: 'Pause schedule', resume_schedule: 'Resume schedule', decide_knowledge: 'Decide knowledge',
  launch_agent: 'Launch agent', set_preview_required: 'Set preview required',
};
export function voiceActionTitle(card) {
  if (card.kind === 'message') return `Send to ${card.target || card.agent || 'agent'}`;
  if (card.kind === 'task') return `New task in ${card.project || card.target || 'project'}`;
  return Object.hasOwn(ACTION_LABELS, card.action) ? ACTION_LABELS[card.action] : card.action || 'Action';
}
export function voiceApprovalBody(card, isSpoken = false) {
  if (card.requiresButton && isSpoken) return null;
  return {sessionId:card.sessionId, payloadHash:card.payloadHash, ...(card.requiresButton ? {via:'button'} : {})};
}
export function voiceActionResult(card, response) {
  const result = response.result || {};
  const action = card.action || (card.kind === 'message' ? 'send_message' : card.kind === 'task' ? 'create_task' : '');
  const key = result.taskKey ? ` ${result.taskKey}` : '';
  switch (action) {
    case 'send_message': case 'send_room_message': return 'Sent';
    case 'create_task': return `Created${key}`;
    case 'assign_task': case 'release_task': case 'set_preview_required': return `Done${key}`;
    case 'request_outcome': case 'ask_owner': return 'Asked';
    case 'answer_request': return 'Answered';
    case 'decide_request': return card.args?.approve === false ? 'Declined' : 'Approved';
    case 'decide_knowledge': return card.args?.decision === 'reject' ? 'Rejected' : 'Approved';
    case 'stop_agent': return result.stopped === false ? `Stop requested: ${result.reason || 'not performed'}` : 'Stop requested';
    case 'launch_agent': return 'Launch queued';
    case 'create_schedule': return 'Scheduled';
    case 'delete_schedule': return 'Deleted';
    case 'pause_schedule': return 'Paused';
    case 'resume_schedule': return 'Resumed';
    default: return 'Done';
  }
}
