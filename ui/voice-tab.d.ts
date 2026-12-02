export function formatTimings(t: {
  listenMs?: number | null;
  sttMs?: number | null;
  sttServerMs?: number | null;
  uploadBytes?: number | null;
  thinkMs?: number | null;
  ttsMs?: number | null;
  speakMs?: number | null;
  ttsFirstMs?: number | null;
} | null | undefined): string;

export function splitReplyIntoSentences(text: string): string[];

export function getPlaybackAudioContext(): any;

export function decodeAudioBuffer(audioCtx: any, arrayBuffer: ArrayBuffer): Promise<any>;

export function playPipelinedSpeech(opts: {
  api: (url: string, opts?: any, quiet?: boolean) => Promise<Response>;
  text: string;
  run: number;
  isCurrentRun: () => boolean;
  onFirstAudio?: (firstMs: number) => void;
  onDone?: (totalMs: number) => void;
}): {
  stop: () => void;
  inFlightCount?: number;
};

export function stripVoiceProvenance(str: string): string;

export function createVoiceTab(opts?: any): any;
