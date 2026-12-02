// ui/voice-endpoint.js
// Smart Turn aware endpointing state machine & threshold definitions.
// Pure JavaScript: unit-testable in Bun/Node and runnable in browser WebAudio contexts.

export const VOICE_THRESHOLDS = {
  // Smart Turn endpointing thresholds
  PROBABILITY_THRESHOLD: 0.5,
  PAUSE_SILENCE_MS: 400,
  HARD_FALLBACK_SILENCE_MS: 2000,
  NO_JUDGE_SILENCE_MS: 800,
  MAX_UTTERANCE_MS: 30000,
  MIN_SPEECH_MS: 300,

  // Barge-in thresholds & timing (easy tuning block)
  BARGE_IN_MIN_MIC_RMS: 0.03,
  BARGE_IN_ECHO_MULTIPLIER: 2.5,
  BARGE_IN_SUSTAINED_MS: 200,
  BARGE_IN_LEARN_DURATION_MS: 1000,
  DEFAULT_ECHO_COUPLING: 0.05,
};

export const PROBABILITY_THRESHOLD = VOICE_THRESHOLDS.PROBABILITY_THRESHOLD;
export const PAUSE_SILENCE_MS = VOICE_THRESHOLDS.PAUSE_SILENCE_MS;
export const HARD_FALLBACK_SILENCE_MS = VOICE_THRESHOLDS.HARD_FALLBACK_SILENCE_MS;
export const NO_JUDGE_SILENCE_MS = VOICE_THRESHOLDS.NO_JUDGE_SILENCE_MS;
export const MAX_UTTERANCE_MS = VOICE_THRESHOLDS.MAX_UTTERANCE_MS;
export const MIN_SPEECH_MS = VOICE_THRESHOLDS.MIN_SPEECH_MS;

export const BARGE_IN_MIN_MIC_RMS = VOICE_THRESHOLDS.BARGE_IN_MIN_MIC_RMS;
export const BARGE_IN_ECHO_MULTIPLIER = VOICE_THRESHOLDS.BARGE_IN_ECHO_MULTIPLIER;
export const BARGE_IN_SUSTAINED_MS = VOICE_THRESHOLDS.BARGE_IN_SUSTAINED_MS;
export const BARGE_IN_LEARN_DURATION_MS = VOICE_THRESHOLDS.BARGE_IN_LEARN_DURATION_MS;
export const DEFAULT_ECHO_COUPLING = VOICE_THRESHOLDS.DEFAULT_ECHO_COUPLING;

export function isFillerUtterance(text) {
  if (!text || typeof text !== 'string') return false;
  const normalized = text.trim().toLowerCase().replace(/^[^\w]+|[^\w]+$/g, '').trim();
  if (!normalized) return false;
  const fillers = new Set(['um', 'uh', 'hmm', 'er', 'ah', 'erm', 'uhm', 'umm', 'uhh', 'hmmm']);
  return fillers.has(normalized);
}

export function createEndpointStateMachine(options = {}) {
  const clock = options.clock ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const pauseSilenceMs = options.pauseSilenceMs ?? PAUSE_SILENCE_MS; // 400 ms
  const hardFallbackSilenceMs = options.hardFallbackSilenceMs ?? HARD_FALLBACK_SILENCE_MS; // 2000 ms
  const noJudgeSilenceMs = options.noJudgeSilenceMs ?? NO_JUDGE_SILENCE_MS; // 800 ms
  const maxUtteranceMs = options.maxUtteranceMs ?? MAX_UTTERANCE_MS; // 30000 ms
  const minSpeechMs = options.minSpeechMs ?? MIN_SPEECH_MS; // 300 ms
  const probabilityThreshold = options.probabilityThreshold ?? PROBABILITY_THRESHOLD; // 0.5

  let state = options.initialState || 'idle'; // 'idle' | 'listening' | 'hearing' | 'holding' | 'complete'
  let speechStartTime = null;
  let speechSustainedStartTime = null;
  let silenceStartTime = null;
  let judgeSeq = 0;
  let activeJudgeRequestId = null;
  let isJudgeInFlight = false;
  let lastTranscript = '';
  let noJudgePending = false;

  function setState(nextState) {
    if (state === nextState) return;
    const oldState = state;
    state = nextState;
    options.onStateChange?.(state, oldState);
  }

  function startListening() {
    speechStartTime = null;
    speechSustainedStartTime = null;
    silenceStartTime = null;
    activeJudgeRequestId = null;
    isJudgeInFlight = false;
    lastTranscript = '';
    noJudgePending = false;
    setState('listening');
  }

  function startHearing(explicitTimestamp = null) {
    const timestamp = explicitTimestamp !== null ? explicitTimestamp : clock();
    speechStartTime = timestamp;
    speechSustainedStartTime = timestamp;
    silenceStartTime = null;
    setState('hearing');
    options.onSpeechStart?.({ timestamp, startTime: speechStartTime });
  }

  function reset() {
    speechStartTime = null;
    speechSustainedStartTime = null;
    silenceStartTime = null;
    activeJudgeRequestId = null;
    isJudgeInFlight = false;
    lastTranscript = '';
    noJudgePending = false;
    setState('idle');
  }

  function processFrame(isSpeech, explicitTimestamp = null) {
    const timestamp = explicitTimestamp !== null ? explicitTimestamp : clock();
    if (state === 'idle' || state === 'complete') return;

    if (state === 'listening') {
      if (isSpeech) {
        if (speechSustainedStartTime === null) {
          speechSustainedStartTime = timestamp;
        } else if (timestamp - speechSustainedStartTime >= minSpeechMs) {
          speechStartTime = speechSustainedStartTime;
          silenceStartTime = null;
          setState('hearing');
          options.onSpeechStart?.({ timestamp, startTime: speechStartTime });
        }
      } else {
        if (speechSustainedStartTime !== null && timestamp - speechSustainedStartTime < minSpeechMs) {
          speechSustainedStartTime = null;
        }
      }
      return;
    }

    if (state === 'hearing') {
      if (isSpeech) {
        silenceStartTime = null;
        if (speechStartTime !== null && timestamp - speechStartTime >= maxUtteranceMs) {
          const durationMs = timestamp - speechStartTime;
          setState('complete');
          options.onTurnComplete?.({
            text: lastTranscript,
            reason: 'max_duration',
            durationMs,
            timestamp,
          });
        }
      } else {
        // Speech paused or ended
        if (silenceStartTime === null) {
          silenceStartTime = timestamp;
        } else {
          const silenceDuration = timestamp - silenceStartTime;
          // When VAD sees about 400 ms of silence after speech, trigger judge upload
          if (silenceDuration >= pauseSilenceMs) {
            setState('holding');
            const reqId = ++judgeSeq;
            activeJudgeRequestId = reqId;
            isJudgeInFlight = true;
            options.onTriggerJudge?.({
              requestId: reqId,
              durationMs: timestamp - (speechStartTime || timestamp),
              timestamp,
            });
            options.onHolding?.({
              text: lastTranscript,
              statusText: 'Waiting for you to finish',
              timestamp,
            });
          }
        }
      }
      return;
    }

    if (state === 'holding') {
      if (isSpeech) {
        // Speech resumed! In-flight discard!
        if (isJudgeInFlight) {
          activeJudgeRequestId = null; // Discard in-flight judge request
          isJudgeInFlight = false;
        }
        silenceStartTime = null;
        noJudgePending = false;
        setState('hearing');
        options.onSpeechResume?.({ timestamp, startTime: speechStartTime });
        return;
      }

      // Still silent
      const silenceDuration = timestamp - (silenceStartTime || timestamp);

      // Hard fallback: if silence reaches 2.0 s, send the turn anyway
      if (silenceDuration >= hardFallbackSilenceMs) {
        setState('complete');
        options.onTurnComplete?.({
          text: lastTranscript,
          reason: 'hard_fallback',
          durationMs: timestamp - (speechStartTime || timestamp),
          timestamp,
        });
        return;
      }

      // No-judge fallback: if endOfTurn was absent and silence reaches 800 ms, send turn
      if (noJudgePending && silenceDuration >= noJudgeSilenceMs) {
        noJudgePending = false;
        setState('complete');
        options.onTurnComplete?.({
          text: lastTranscript,
          reason: 'no_judge_silence',
          durationMs: timestamp - (speechStartTime || timestamp),
          timestamp,
        });
        return;
      }
    }
  }

  function onJudgeResult({ requestId, text, endOfTurn, explicitTimestamp = null }) {
    const timestamp = explicitTimestamp !== null ? explicitTimestamp : clock();

    // 1. In-flight discard check: if speech resumed while judge request was in flight
    if (requestId !== activeJudgeRequestId || state !== 'holding') {
      return { accepted: false, reason: 'discarded_inflight' };
    }

    isJudgeInFlight = false;
    if (typeof text === 'string') {
      lastTranscript = text;
    }

    // Always update pending bubble transcript with merged text while holding
    options.onHolding?.({
      text: lastTranscript,
      statusText: 'Waiting for you to finish',
      timestamp,
    });

    // 2. Treat tiny filler-only utterances ("Um", "uh", "hmm") as incomplete and hold
    if (isFillerUtterance(lastTranscript)) {
      return { accepted: true, complete: false, reason: 'filler_incomplete' };
    }

    // 3. Smart-turn check if endOfTurn is present
    if (endOfTurn && typeof endOfTurn === 'object' && typeof endOfTurn.probability === 'number') {
      const isComplete = endOfTurn.complete === true || endOfTurn.probability >= probabilityThreshold;
      if (isComplete) {
        setState('complete');
        options.onTurnComplete?.({
          text: lastTranscript,
          reason: 'smart_turn',
          probability: endOfTurn.probability,
          durationMs: timestamp - (speechStartTime || timestamp),
          timestamp,
        });
        return { accepted: true, complete: true, reason: 'smart_turn' };
      } else {
        // Not complete: keep holding and listening
        return { accepted: true, complete: false, reason: 'judge_incomplete' };
      }
    }

    // 4. No-judge fallback: endOfTurn is absent, fall back to plain silence rule (800 ms)
    const silenceDuration = timestamp - (silenceStartTime || timestamp);
    if (silenceDuration >= noJudgeSilenceMs) {
      setState('complete');
      options.onTurnComplete?.({
        text: lastTranscript,
        reason: 'no_judge_silence',
        durationMs: timestamp - (speechStartTime || timestamp),
        timestamp,
      });
      return { accepted: true, complete: true, reason: 'no_judge_silence' };
    } else {
      noJudgePending = true;
      return { accepted: true, complete: false, reason: 'no_judge_pending' };
    }
  }

  return {
    get state() {
      return state;
    },
    get isJudgeInFlight() {
      return isJudgeInFlight;
    },
    get lastTranscript() {
      return lastTranscript;
    },
    get speechStartTime() {
      return speechStartTime;
    },
    get silenceStartTime() {
      return silenceStartTime;
    },
    setState,
    startListening,
    startHearing,
    reset,
    processFrame,
    onJudgeResult,
  };
}
