export function matchVoiceActionDecision(
  utterance: unknown,
  pendingCardVisible?: boolean,
): "approve" | "cancel" | null;
export function voiceActionTitle(card: any): string;
export function voiceActionResult(card: any, response: any): string;
export function voiceApprovalBody(card: any, isSpoken?: boolean): {sessionId:string;payloadHash:string;via?:string}|null;
