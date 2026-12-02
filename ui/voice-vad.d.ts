export interface VadOptions {
  minEnergyThreshold?: number;
  speechMultiplier?: number;
  bargeInMultiplier?: number;
  minBargeInEnergy?: number;
  minBargeInSpeechMs?: number;
  getPlaybackRms?: () => number;
  minSpeechMs?: number;
  silenceDurationMs?: number;
  maxUtteranceMs?: number;
  initialState?: string;
  initialNoiseFloor?: number;
  onStateChange?: (state: string, oldState: string) => void;
  onSpeechStart?: (info: { startTime: number }) => void;
  onSpeechEnd?: (info: { durationMs: number; trailingSilenceMs?: number; reason: string }) => void;
  onBargeIn?: (info: { energyLevel: number; timestampMs: number }) => void;
  onBargeInDiagnostic?: (info: { micRms: number; expectedEcho: number; threshold: number }) => void;
  onEnergy?: (energy: number, isSpeech: boolean, threshold: number) => void;
}

export interface VadInstance {
  readonly state: string;
  readonly noiseFloor: number;
  readonly echoCoupling: number;
  readonly threshold: number;
  setState(state: string): void;
  reset(): void;
  processFrame(energyLevel: number, timestampMs: number, playbackRms?: number): void;
}

export function isNoiseOrHallucination(text: unknown): boolean;
export function createVad(options?: VadOptions): VadInstance;
export function trimTrailingSilence(
  samples: Float32Array | Float32Array[],
  sampleRate: number,
  trailingSilenceMs?: number | null,
  maxTrailingSilenceMs?: number,
): Float32Array;
