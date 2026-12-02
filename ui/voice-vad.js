// Voice Activity Detection (VAD) and speech filtering module
// Pure JavaScript: unit-testable in Node/Bun and runnable in browser WebAudio contexts.

import {
  VOICE_THRESHOLDS,
  BARGE_IN_MIN_MIC_RMS,
  BARGE_IN_ECHO_MULTIPLIER,
  BARGE_IN_SUSTAINED_MS,
  BARGE_IN_LEARN_DURATION_MS,
  DEFAULT_ECHO_COUPLING,
} from './voice-endpoint.js';

export {
  VOICE_THRESHOLDS,
  BARGE_IN_MIN_MIC_RMS,
  BARGE_IN_ECHO_MULTIPLIER,
  BARGE_IN_SUSTAINED_MS,
  BARGE_IN_LEARN_DURATION_MS,
  DEFAULT_ECHO_COUPLING,
};

export function isNoiseOrHallucination(text) {
  if (!text || typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  const normalized = trimmed.toLowerCase().replace(/^[^\w]+|[^\w]+$/g, '').trim();
  if (!normalized) return true;
  const noisePhrases = new Set([
    'you',
    'thank you',
    'thank you very much',
    'thanks',
    'bye',
    'bye bye',
    'goodbye',
    'blank audio',
    'music',
    'silence',
    'laughter',
    'applause',
    'cough',
    'sigh',
    'throat clearing',
  ]);
  if (noisePhrases.has(normalized)) return true;
  // Whisper's subtitle boilerplate on silence or room noise ("thanks for watching, please like and subscribe").
  if (/\b(thanks? for watching|thank you for watching|like and subscribe|please subscribe|subscribe to (my|the|our) channel|see you in the next (video|one)|subtitles? by|amara\.org)\b/.test(normalized)) return true;
  // The same sentence repeated over and over is a decoding loop, not speech.
  const sentences = trimmed.toLowerCase().split(/[.!?]+/).map((x) => x.replace(/[^\w\s']/g, '').trim()).filter(Boolean);
  if (sentences.length >= 3 && new Set(sentences).size <= Math.ceil(sentences.length / 2)) return true;
  if (/^(\[.*?\]|\(.*?\))$/.test(trimmed)) return true;
  if (!/[a-zA-Z0-9]/.test(trimmed)) return true;
  return false;
}

export function createVad(options = {}) {
  const minEnergyThreshold = options.minEnergyThreshold ?? 0.02;
  const speechMultiplier = options.speechMultiplier ?? 1.8;
  const bargeInMultiplier = options.bargeInMultiplier ?? BARGE_IN_ECHO_MULTIPLIER;
  const minBargeInEnergy = options.minBargeInEnergy ?? BARGE_IN_MIN_MIC_RMS;
  const bargeInSpeechMs = options.minBargeInSpeechMs ?? BARGE_IN_SUSTAINED_MS;
  const learnDurationMs = options.learnDurationMs ?? BARGE_IN_LEARN_DURATION_MS;

  const minSpeechMs = options.minSpeechMs ?? 300;
  const silenceDurationMs = options.silenceDurationMs ?? 800; // ~700-900 ms of silence ends the turn
  const maxUtteranceMs = options.maxUtteranceMs ?? 60000; // hard cap 60 s per utterance

  let state = options.initialState || 'idle'; // 'idle' | 'listening' | 'hearing' | 'thinking' | 'speaking'
  let noiseFloor = options.initialNoiseFloor ?? 0.015;
  let echoCoupling = options.initialEchoCoupling ?? DEFAULT_ECHO_COUPLING;
  let playbackStartTime = null;
  let speechStartTime = null;
  let silenceStartTime = null;
  let lastExpectedEcho = 0;
  let lastThreshold = 0;

  function setState(newState) {
    if (state === newState) return;
    const old = state;
    state = newState;
    if (newState === 'listening') {
      speechStartTime = null;
      silenceStartTime = null;
      playbackStartTime = null;
    } else if (newState === 'speaking') {
      speechStartTime = null;
      silenceStartTime = null;
      playbackStartTime = null;
    }
    options.onStateChange?.(state, old);
  }

  function reset() {
    speechStartTime = null;
    silenceStartTime = null;
    playbackStartTime = null;
  }

  function processFrame(energyLevel, timestampMs, playbackRms = null) {
    if (state === 'idle') return;

    // 1. Determine thresholds
    const isAssistantSpeaking = state === 'speaking';
    let currentThreshold;
    let expectedEcho = 0;
    let currentPlaybackLevel = 0;

    if (isAssistantSpeaking) {
      if (playbackStartTime === null) playbackStartTime = timestampMs;
      currentPlaybackLevel = typeof playbackRms === 'number' ? playbackRms : (options.getPlaybackRms?.() ?? 0);

      // Learn echo coupling during first ~1 s of playback when user is assumed silent
      if (timestampMs - playbackStartTime <= learnDurationMs && currentPlaybackLevel > 0.02) {
        const instantCoupling = energyLevel / currentPlaybackLevel;
        echoCoupling = Math.max(0.01, Math.min(1.0, echoCoupling * 0.8 + instantCoupling * 0.2));
      }

      expectedEcho = currentPlaybackLevel * echoCoupling;
      lastExpectedEcho = expectedEcho;

      if (currentPlaybackLevel > 0 || typeof options.getPlaybackRms === 'function') {
        currentThreshold = Math.max(minBargeInEnergy, expectedEcho * bargeInMultiplier);
      } else {
        currentThreshold = Math.max(minBargeInEnergy, noiseFloor * bargeInMultiplier);
      }
      lastThreshold = currentThreshold;

      options.onBargeInDiagnostic?.({
        micRms: energyLevel,
        playbackRms: currentPlaybackLevel,
        expectedEcho,
        threshold: currentThreshold,
        echoCoupling,
      });
    } else {
      currentThreshold = Math.max(minEnergyThreshold, noiseFloor * speechMultiplier);
      lastThreshold = currentThreshold;
    }

    const isSpeech = energyLevel >= currentThreshold;

    // 2. Adaptive noise floor update (only when listening and below speech threshold)
    if (state === 'listening' && !isSpeech && speechStartTime === null) {
      const alpha = 0.05;
      noiseFloor = noiseFloor * (1 - alpha) + energyLevel * alpha;
      if (noiseFloor < 0.005) noiseFloor = 0.005;
      if (noiseFloor > 0.2) noiseFloor = 0.2;
    }

    options.onEnergy?.(energyLevel, isSpeech, currentThreshold);

    // 3. State machine handling
    if (state === 'listening' || state === 'speaking') {
      const requiredSpeechMs = isAssistantSpeaking ? bargeInSpeechMs : minSpeechMs;
      if (isSpeech) {
        if (speechStartTime === null) {
          speechStartTime = timestampMs;
        } else if (timestampMs - speechStartTime >= requiredSpeechMs) {
          // Sustained speech detected beyond blip filter
          if (isAssistantSpeaking) {
            options.onBargeIn?.({
              energyLevel,
              timestampMs,
              expectedEcho,
              threshold: currentThreshold,
              echoCoupling,
            });
          }
          setState('hearing');
          silenceStartTime = null;
          options.onSpeechStart?.({ startTime: speechStartTime });
        }
      } else {
        // Energy dropped below threshold before reaching required speech ms
        if (speechStartTime !== null && timestampMs - speechStartTime < requiredSpeechMs) {
          speechStartTime = null; // Ignore blip
        }
      }
    } else if (state === 'hearing') {
      if (isSpeech) {
        silenceStartTime = null;
        // Check 60 s hard cap
        if (speechStartTime !== null && timestampMs - speechStartTime >= maxUtteranceMs) {
          const durationMs = timestampMs - speechStartTime;
          const trailingSilenceMs = silenceStartTime !== null ? (timestampMs - silenceStartTime) : 0;
          setState('thinking');
          options.onSpeechEnd?.({ durationMs, trailingSilenceMs, reason: 'max_duration' });
        }
      } else {
        // Speech paused or ended
        if (silenceStartTime === null) {
          silenceStartTime = timestampMs;
        } else if (timestampMs - silenceStartTime >= silenceDurationMs) {
          // Sustained silence reaches threshold: turn ended!
          const durationMs = (silenceStartTime || timestampMs) - (speechStartTime || timestampMs);
          const trailingSilenceMs = timestampMs - silenceStartTime;
          setState('thinking');
          options.onSpeechEnd?.({ durationMs, trailingSilenceMs, reason: 'silence' });
        }
      }
    }
  }

  return {
    get state() {
      return state;
    },
    get noiseFloor() {
      return noiseFloor;
    },
    get echoCoupling() {
      return echoCoupling;
    },
    get expectedEcho() {
      return lastExpectedEcho;
    },
    get threshold() {
      return lastThreshold;
    },
    setState,
    reset,
    processFrame,
  };
}

export function trimTrailingSilence(samples, sampleRate, trailingSilenceMs = null, maxTrailingSilenceMs = 300) {
  if (!samples || !samples.length) return samples;

  let flat;
  if (Array.isArray(samples)) {
    let total = 0;
    for (let i = 0; i < samples.length; i++) total += samples[i].length;
    flat = new Float32Array(total);
    let offset = 0;
    for (let i = 0; i < samples.length; i++) {
      flat.set(samples[i], offset);
      offset += samples[i].length;
    }
  } else {
    flat = samples;
  }

  const minKeepSamples = Math.round(sampleRate * 0.3); // keep at least 300ms total
  if (flat.length <= minKeepSamples) return flat;

  // 1. If trailingSilenceMs is known from VAD
  if (typeof trailingSilenceMs === 'number') {
    if (trailingSilenceMs <= maxTrailingSilenceMs) return flat;
    const excessMs = trailingSilenceMs - maxTrailingSilenceMs;
    const dropSamples = Math.round((excessMs / 1000) * sampleRate);
    const safeDrop = Math.min(dropSamples, flat.length - minKeepSamples);
    if (safeDrop > 0) {
      return flat.subarray(0, flat.length - safeDrop);
    }
    return flat;
  }

  // 2. If trailingSilenceMs is not known, scan backwards for low-energy tail
  const windowSamples = Math.max(1, Math.round(sampleRate * 0.01)); // 10ms window
  const maxSilentWindows = Math.round(maxTrailingSilenceMs / 10); // 30 windows = 300ms
  let silentWindowsFromTail = 0;
  const numWindows = Math.floor(flat.length / windowSamples);

  for (let w = numWindows - 1; w >= 0; w--) {
    let sum = 0;
    const startIdx = w * windowSamples;
    for (let i = 0; i < windowSamples; i++) {
      const s = flat[startIdx + i];
      sum += s * s;
    }
    const rms = Math.sqrt(sum / windowSamples);
    if (rms < 0.018) {
      silentWindowsFromTail++;
    } else {
      break;
    }
  }

  if (silentWindowsFromTail > maxSilentWindows) {
    const excessWindows = silentWindowsFromTail - maxSilentWindows;
    const dropSamples = excessWindows * windowSamples;
    const safeDrop = Math.min(dropSamples, flat.length - minKeepSamples);
    if (safeDrop > 0) {
      return flat.subarray(0, flat.length - safeDrop);
    }
  }

  return flat;
}
