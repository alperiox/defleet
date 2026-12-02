export interface VoiceThresholds {
  PROBABILITY_THRESHOLD: number;
  PAUSE_SILENCE_MS: number;
  HARD_FALLBACK_SILENCE_MS: number;
  NO_JUDGE_SILENCE_MS: number;
  MAX_UTTERANCE_MS: number;
  MIN_SPEECH_MS: number;
  BARGE_IN_MIN_MIC_RMS: number;
  BARGE_IN_ECHO_MULTIPLIER: number;
  BARGE_IN_SUSTAINED_MS: number;
  BARGE_IN_LEARN_DURATION_MS: number;
  DEFAULT_ECHO_COUPLING: number;
}

export declare const VOICE_THRESHOLDS: VoiceThresholds;
export declare const PROBABILITY_THRESHOLD: number;
export declare const PAUSE_SILENCE_MS: number;
export declare const HARD_FALLBACK_SILENCE_MS: number;
export declare const NO_JUDGE_SILENCE_MS: number;
export declare const MAX_UTTERANCE_MS: number;
export declare const MIN_SPEECH_MS: number;
export declare const BARGE_IN_MIN_MIC_RMS: number;
export declare const BARGE_IN_ECHO_MULTIPLIER: number;
export declare const BARGE_IN_SUSTAINED_MS: number;
export declare const BARGE_IN_LEARN_DURATION_MS: number;
export declare const DEFAULT_ECHO_COUPLING: number;

export function isFillerUtterance(text: unknown): boolean;

export interface EndpointOptions {
  clock?: () => number;
  pauseSilenceMs?: number;
  hardFallbackSilenceMs?: number;
  noJudgeSilenceMs?: number;
  maxUtteranceMs?: number;
  minSpeechMs?: number;
  probabilityThreshold?: number;
  initialState?: string;
  onSpeechStart?: (info?: { timestamp: number; startTime: number }) => void;
  onSpeechResume?: (info?: { timestamp: number; startTime: number }) => void;
  onTriggerJudge?: (info: { requestId: number; durationMs: number; timestamp?: number }) => void;
  onHolding?: (info: { text: string; statusText?: string; timestamp?: number }) => void;
  onTurnComplete?: (info: { text: string; reason: string; durationMs: number; timestamp?: number; probability?: number }) => void;
}

export interface JudgeResultReturn {
  accepted: boolean;
  complete?: boolean;
  reason?: string;
}

export interface EndpointStateMachine {
  readonly state: string;
  readonly isHolding: boolean;
  readonly isJudgeInFlight: boolean;
  readonly activeJudgeRequestId: number | null;
  readonly lastTranscript: string;
  readonly speechStartTime: number | null;
  readonly silenceStartTime: number | null;
  setState(nextState: string): void;
  startListening(): void;
  startHearing(timestamp?: number): void;
  reset(): void;
  processFrame(isSpeech: boolean, timestamp?: number): void;
  onJudgeResult(result: {
    requestId: number;
    text?: string;
    endOfTurn?: { probability: number; complete: boolean };
    explicitTimestamp?: number;
  }): JudgeResultReturn;
}

export function createEndpointStateMachine(options?: EndpointOptions): EndpointStateMachine;
