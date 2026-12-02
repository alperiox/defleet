import { describe, expect, it } from 'bun:test';
import { createVad, isNoiseOrHallucination, trimTrailingSilence } from '../ui/voice-vad.js';
import { decimateTo16k, resampleTo16k, encodeWavBlob } from '../ui/voice.js';
import { formatTimings, playPipelinedSpeech, splitReplyIntoSentences } from '../ui/voice-tab.js';

describe('VAD unit tests (ui/voice-vad.js)', () => {
  it('adapts noise floor during ambient silence', () => {
    const vad = createVad({ initialNoiseFloor: 0.008, minEnergyThreshold: 0.03 });
    vad.setState('listening');

    for (let t = 0; t < 1000; t += 50) {
      vad.processFrame(0.02, t);
    }
    // Noise floor should have shifted toward 0.02
    expect(vad.noiseFloor).toBeGreaterThan(0.008);
    expect(vad.noiseFloor).toBeLessThanOrEqual(0.02);
  });

  it('ignores short blips under 300 ms', () => {
    let speechStarted = false;
    let speechEnded = false;

    const vad = createVad({
      minSpeechMs: 300,
      onSpeechStart: () => {
        speechStarted = true;
      },
      onSpeechEnd: () => {
        speechEnded = true;
      },
    });
    vad.setState('listening');

    // Baseline silence
    for (let t = 0; t < 500; t += 50) {
      vad.processFrame(0.01, t);
    }

    // A loud blip for only 150 ms (t=500 to 650)
    for (let t = 500; t <= 650; t += 50) {
      vad.processFrame(0.25, t);
    }

    // Silence resumes
    for (let t = 700; t <= 2000; t += 50) {
      vad.processFrame(0.01, t);
    }

    expect(speechStarted).toBe(false);
    expect(speechEnded).toBe(false);
    expect(vad.state).toBe('listening');
  });

  it('sustained speech >= 300 ms enters hearing and 800 ms silence ends utterance', () => {
    let speechStarted = false;
    let speechEnded = false;
    let duration = 0;

    const vad = createVad({
      minSpeechMs: 300,
      silenceDurationMs: 800,
      onSpeechStart: () => {
        speechStarted = true;
      },
      onSpeechEnd: ({ durationMs }) => {
        speechEnded = true;
        duration = durationMs;
      },
    });
    vad.setState('listening');

    // Baseline silence (t=0..500)
    for (let t = 0; t < 500; t += 50) {
      vad.processFrame(0.01, t);
    }

    // User speaks from t=500 to t=2500 (2000 ms of speech)
    for (let t = 500; t <= 2500; t += 50) {
      vad.processFrame(0.3, t);
    }

    expect(speechStarted).toBe(true);
    expect(vad.state).toBe('hearing');
    expect(speechEnded).toBe(false);

    // Silence begins at t=2550
    // At t=3300 (750 ms of silence) -> not quite 800 ms yet
    for (let t = 2550; t <= 3300; t += 50) {
      vad.processFrame(0.01, t);
    }
    expect(speechEnded).toBe(false);

    // At t=3350 (800 ms of silence reached!)
    vad.processFrame(0.01, 3350);
    expect(speechEnded).toBe(true);
    expect(vad.state).toBe('thinking');
    expect(duration).toBeGreaterThanOrEqual(1900);
  });

  it('hard cap at 60 s ends utterance even with continuous speech', () => {
    let speechEnded = false;
    let reason = '';

    const vad = createVad({
      maxUtteranceMs: 60000,
      onSpeechEnd: (info: any) => {
        speechEnded = true;
        reason = info.reason;
      },
    });
    vad.setState('listening');

    // Continuous speech starting at t=0
    for (let t = 0; t < 350; t += 50) {
      vad.processFrame(0.3, t);
    }
    expect(vad.state).toBe('hearing');

    // Fast-forward to 60,000 ms
    vad.processFrame(0.3, 60050);
    expect(speechEnded).toBe(true);
    expect(reason).toBe('max_duration');
    expect(vad.state).toBe('thinking');
  });

  it('barge-in stops playback when human speaks during speaking state', () => {
    let bargeInDetected = false;
    let speechStarted = false;

    const vad = createVad({
      minBargeInEnergy: 0.08,
      onBargeIn: () => {
        bargeInDetected = true;
      },
      onSpeechStart: () => {
        speechStarted = true;
      },
    });
    vad.setState('speaking');

    // Low level / echo from speakers (0.05, below minBargeInEnergy)
    for (let t = 0; t < 500; t += 50) {
      vad.processFrame(0.05, t);
    }
    expect(bargeInDetected).toBe(false);

    // Human speaks loudly over speakers (0.35) for >= 300 ms
    for (let t = 500; t <= 850; t += 50) {
      vad.processFrame(0.35, t);
    }
    expect(bargeInDetected).toBe(true);
    expect(speechStarted).toBe(true);
    expect(vad.state).toBe('hearing');
  });
});

describe('isNoiseOrHallucination filter', () => {
  it('filters empty or whitespace text', () => {
    expect(isNoiseOrHallucination('')).toBe(true);
    expect(isNoiseOrHallucination('   ')).toBe(true);
    expect(isNoiseOrHallucination(null as any)).toBe(true);
  });

  it('filters common whisper noise and hallucination phrases', () => {
    expect(isNoiseOrHallucination('you')).toBe(true);
    expect(isNoiseOrHallucination('You.')).toBe(true);
    expect(isNoiseOrHallucination('thank you')).toBe(true);
    expect(isNoiseOrHallucination('Thank you.')).toBe(true);
    expect(isNoiseOrHallucination('Thank you very much.')).toBe(true);
    expect(isNoiseOrHallucination('Thanks.')).toBe(true);
    expect(isNoiseOrHallucination('Bye.')).toBe(true);
    expect(isNoiseOrHallucination('[BLANK_AUDIO]')).toBe(true);
    expect(isNoiseOrHallucination('(music)')).toBe(true);
    expect(isNoiseOrHallucination('...')).toBe(true);
  });

  it('preserves genuine user commands and queries', () => {
    expect(isNoiseOrHallucination('What tasks are open in fleet?')).toBe(false);
    expect(isNoiseOrHallucination('Yes')).toBe(false);
    expect(isNoiseOrHallucination('Hello assistant')).toBe(false);
    expect(isNoiseOrHallucination('List open tasks')).toBe(false);
    expect(isNoiseOrHallucination('Show devices')).toBe(false);
    expect(isNoiseOrHallucination('1 2 3')).toBe(false);
  });
});

describe('trimTrailingSilence (ui/voice-vad.js)', () => {
  it('reports trailingSilenceMs in onSpeechEnd callback', () => {
    let trailingSilence = 0;
    const vad = createVad({
      minSpeechMs: 300,
      silenceDurationMs: 800,
      onSpeechEnd: ({ trailingSilenceMs }: any) => {
        trailingSilence = trailingSilenceMs;
      },
    });
    vad.setState('listening');
    // Speech for 500ms
    for (let t = 0; t <= 500; t += 50) vad.processFrame(0.3, t);
    // Silence for 800ms
    for (let t = 550; t <= 1350; t += 50) vad.processFrame(0.01, t);
    expect(trailingSilence).toBeGreaterThanOrEqual(800);
  });

  it('trims trailing silence exceeding 300 ms when trailingSilenceMs is provided', () => {
    const rate = 48000;
    // 2s audio = 1.2s speech + 0.8s silence = 96,000 samples
    const totalSamples = 96000;
    const samples = new Float32Array(totalSamples);
    // Speech part has energy
    for (let i = 0; i < 48000 * 1.2; i++) samples[i] = 0.2;
    // Trailing silence 800 ms (last 38,400 samples) has 0
    const trimmed = trimTrailingSilence(samples, rate, 800, 300);
    // Excess silence is 800 - 300 = 500ms = 24,000 samples. Trimmed should be 96,000 - 24,000 = 72,000 samples.
    expect(trimmed.length).toBe(72000);
  });

  it('does not trim when trailing silence is under or equal to 300 ms', () => {
    const rate = 48000;
    const samples = new Float32Array(48000);
    const trimmed = trimTrailingSilence(samples, rate, 250, 300);
    expect(trimmed.length).toBe(48000);
  });

  it('scans backwards to trim excess silence when trailingSilenceMs is null', () => {
    const rate = 16000;
    // 1s speech (16000 samples) + 800ms silence (12800 samples) = 28800 samples
    const samples = new Float32Array(28800);
    for (let i = 0; i < 16000; i++) samples[i] = 0.2;
    // Trailing silence is 800ms. With backwards scan, trims excess above 300ms (500ms = 8000 samples).
    const trimmed = trimTrailingSilence(samples, rate, null, 300);
    // Should keep ~16000 speech + 4800 silence = ~20800 samples
    expect(trimmed.length).toBeLessThan(28800);
    expect(trimmed.length).toBeGreaterThanOrEqual(20000);
    expect(trimmed.length).toBeLessThanOrEqual(22000);
  });
});

describe('resampleTo16k and decimateTo16k (ui/voice.js)', () => {
  it('decimateTo16k downsamples 48kHz audio by exactly 3x', () => {
    const input = new Float32Array(48000);
    for (let i = 0; i < input.length; i++) input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000);
    const out = decimateTo16k(input, 48000);
    expect(out.length).toBe(16000);
  });

  it('decimateTo16k passes 16kHz audio as-is', () => {
    const input = new Float32Array(16000);
    input[10] = 0.5;
    const out = decimateTo16k(input, 16000);
    expect(out).toBe(input);
  });

  it('resampleTo16k flattens chunked arrays and resamples to 16kHz', async () => {
    const chunk1 = new Float32Array(24000);
    const chunk2 = new Float32Array(24000);
    const res = await resampleTo16k([chunk1, chunk2], 48000);
    expect(res.length).toBe(16000);
  });

  it('encodeWavBlob produces 16kHz WAV header and 2x byte size', () => {
    const samples = new Float32Array(16000); // 1s at 16k
    const blob = encodeWavBlob(samples, 16000);
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(44 + 32000); // 44-byte header + 32000 bytes PCM16
  });
});

describe('formatTimings (ui/voice-tab.js)', () => {
  it('formats total STT time along with server time and upload KB', () => {
    const text = formatTimings({
      listenMs: 1400,
      sttMs: 1420,
      sttServerMs: 230,
      uploadBytes: 98304, // 96 KB
      thinkMs: 350,
      ttsMs: 180,
    });
    expect(text).toContain('listen 1.4 s');
    expect(text).toContain('stt 1.4 s (server 0.2 s, 96 KB)');
    expect(text).toContain('think 0.3 s');
    expect(text).toContain('speak 0.2 s');
  });

  it('uses rounded seconds consistently without optional STT details', () => {
    const text = formatTimings({
      listenMs: 1200,
      sttMs: 800,
      thinkMs: 400,
    });
    expect(text).toBe('listen 1.2 s · stt 0.8 s · think 0.4 s');
  });

  it('handles null timings gracefully', () => {
    expect(formatTimings(null)).toBe('');
    expect(formatTimings({})).toBe('');
  });

  it('includes ttsFirstMs in speak timing when present', () => {
    const text = formatTimings({
      listenMs: 1000,
      sttMs: 500,
      thinkMs: 200,
      ttsFirstMs: 350,
      ttsMs: 1200,
    });
    expect(text).toBe('listen 1.0 s · stt 0.5 s · think 0.2 s · speak 1.2 s (first 0.3 s)');
  });

  it('shows in-progress speak timing with ttsFirstMs before playback finishes', () => {
    const text = formatTimings({
      listenMs: 1000,
      sttMs: 500,
      thinkMs: 200,
      ttsFirstMs: 350,
    });
    expect(text).toBe('listen 1.0 s · stt 0.5 s · think 0.2 s · speak … (first 0.3 s)');
  });
});

describe('splitReplyIntoSentences (ui/voice-tab.js)', () => {
  it('splits regular sentences by punctuation', () => {
    const text = 'Here is the first sentence. Here is the second sentence! And here is the third sentence?';
    const chunks = splitReplyIntoSentences(text);
    expect(chunks).toEqual([
      'Here is the first sentence.',
      'Here is the second sentence!',
      'And here is the third sentence?',
    ]);
  });

  it('does not split on decimals like 3.5 or 44.1', () => {
    const text = 'The audio rate is 44.1 kHz. Supertonic 3 generates replies in 3.5 seconds with 99.9% uptime.';
    const chunks = splitReplyIntoSentences(text);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe('The audio rate is 44.1 kHz.');
    expect(chunks[1]).toBe('Supertonic 3 generates replies in 3.5 seconds with 99.9% uptime.');
  });

  it('does not split on abbreviations such as e.g., i.e., Dr., approx., U.S.', () => {
    const text = 'Check e.g. the server logs, i.e. /tmp/err.log. Dr. Watson arrived at the U.S. dept. approx. 5 min. ago.';
    const chunks = splitReplyIntoSentences(text);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe('Check e.g. the server logs, i.e. /tmp/err.log.');
    expect(chunks[1]).toBe('Dr. Watson arrived at the U.S. dept. approx. 5 min. ago.');
  });

  it('merges short fragments under 25 characters into the next sentence', () => {
    const text = 'Sure! We can definitely help you configure the voice tab now.';
    const chunks = splitReplyIntoSentences(text);
    // "Sure!" is 5 chars (< 25), so it should merge into the next sentence
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBe('Sure! We can definitely help you configure the voice tab now.');
  });

  it('merges a trailing short fragment into the previous sentence', () => {
    const text = 'We can definitely help you configure the voice tab now. Got it!';
    const chunks = splitReplyIntoSentences(text);
    // "Got it!" is 7 chars (< 25), so it merges backward
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBe('We can definitely help you configure the voice tab now. Got it!');
  });

  it('keeps short text as a single chunk if there are no other sentences', () => {
    expect(splitReplyIntoSentences('Okay.')).toEqual(['Okay.']);
    expect(splitReplyIntoSentences('Yes, sir!')).toEqual(['Yes, sir!']);
  });

  it('caps chunks at 1500 characters', () => {
    const longWord = 'word '.repeat(350); // ~1750 chars
    const chunks = splitReplyIntoSentences(longWord);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(1500);
    }
  });

  it('handles empty or non-string input gracefully', () => {
    expect(splitReplyIntoSentences('')).toEqual([]);
    expect(splitReplyIntoSentences(null as any)).toEqual([]);
    expect(splitReplyIntoSentences(undefined as any)).toEqual([]);
  });
});

describe('playPipelinedSpeech (ui/voice-tab.js)', () => {
  function createMockAudioContext() {
    let mockTime = 1.0;
    const sources: any[] = [];
    const gainNodes: any[] = [];

    const mockCtx = {
      state: 'running',
      sampleRate: 44100,
      get currentTime() {
        return mockTime;
      },
      set currentTime(val: number) {
        mockTime = val;
      },
      resume: async () => {},
      close: async () => {},
      destination: {},
      createGain: () => {
        const gain = {
          gain: {
            value: 1,
            setValueAtTime: (val: number, time: number) => {
              gain.events.push({ type: 'set', val, time });
            },
            linearRampToValueAtTime: (val: number, time: number) => {
              gain.events.push({ type: 'ramp', val, time });
            },
          },
          events: [] as any[],
          connect: (target: any) => {
            gain.target = target;
          },
          target: null as any,
        };
        gainNodes.push(gain);
        return gain;
      },
      createBufferSource: () => {
        const src = {
          buffer: null as any,
          startAt: null as number | null,
          stopAt: null as number | null,
          stopped: false,
          start: (at: number) => {
            src.startAt = at;
          },
          stop: (at?: number) => {
            src.stopAt = at ?? mockTime;
            src.stopped = true;
          },
          disconnect: () => {},
          connect: (target: any) => {
            src.target = target;
          },
          target: null as any,
          onended: null as any,
        };
        sources.push(src);
        return src;
      },
      decodeAudioData: (buffer: ArrayBuffer, success: any) => {
        const audioBuf = {
          duration: 1.5, // 1.5s per chunk
          sampleRate: 44100,
          numberOfChannels: 1,
        };
        success(audioBuf);
        return Promise.resolve(audioBuf);
      },
    };

    return { mockCtx, sources, gainNodes };
  }

  it('pipelines fetching with at most 2 requests in flight and schedules chunks gaplessly in order', async () => {
    const { mockCtx, sources } = createMockAudioContext();
    (globalThis as any).window = {
      AudioContext: function () {
        return mockCtx;
      },
    };

    const fetchRequests: { text: string; inFlight: number }[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const fakeApi = async (url: string, opts: any) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const body = JSON.parse(opts.body);
      fetchRequests.push({ text: body.text, inFlight });

      // Small async delay
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;

      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(44),
      } as any;
    };

    let firstAudioMs: number | null = null;
    let doneMs: number | null = null;

    const player = playPipelinedSpeech({
      api: fakeApi,
      text: 'First sentence has sufficient length. Second sentence has plenty of characters. Third sentence concludes the entire response.',
      run: 1,
      isCurrentRun: () => true,
      onFirstAudio: (firstMs) => {
        firstAudioMs = firstMs;
      },
      onDone: (totalMs) => {
        doneMs = totalMs;
      },
    });

    // Wait for all 3 chunks to fetch and schedule
    await new Promise((r) => setTimeout(r, 200));

    // Chunk 0 must have been requested first
    expect(fetchRequests.length).toBe(3);
    expect(fetchRequests[0].text).toBe('First sentence has sufficient length.');
    expect(fetchRequests[1].text).toBe('Second sentence has plenty of characters.');
    expect(fetchRequests[2].text).toBe('Third sentence concludes the entire response.');

    // Concurrency must never exceed 2
    expect(maxInFlight).toBeLessThanOrEqual(2);

    // Audio scheduling: 3 sources created and scheduled
    expect(sources.length).toBe(3);
    // Gapless: source 1 starts exactly where source 0 ends
    expect(sources[0].startAt).toBeDefined();
    expect(sources[1].startAt).toBeCloseTo(sources[0].startAt! + 1.5, 3);
    // Gapless: source 2 starts exactly where source 1 ends
    expect(sources[2].startAt).toBeCloseTo(sources[1].startAt! + 1.5, 3);

    // First audio reported
    expect(firstAudioMs).not.toBeNull();
    expect(firstAudioMs).toBeGreaterThan(0);

    // Complete playback
    player.stop();
  });

  it('aborts in-flight fetches and stops scheduled audio immediately on barge-in / stop()', async () => {
    const { mockCtx, sources } = createMockAudioContext();
    (globalThis as any).window = {
      AudioContext: function () {
        return mockCtx;
      },
    };

    let signalAborted = false;
    const fakeApi = async (url: string, opts: any) => {
      const signal = opts.signal as AbortSignal;
      signal.addEventListener('abort', () => {
        signalAborted = true;
      });
      // Simulate long fetch
      await new Promise((r) => setTimeout(r, 500));
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(44),
      } as any;
    };

    const player = playPipelinedSpeech({
      api: fakeApi,
      text: 'First sentence is going to be interrupted. Second sentence will not even get fetched.',
      run: 1,
      isCurrentRun: () => true,
    });

    // Stop immediately (barge-in)
    await new Promise((r) => setTimeout(r, 20));
    player.stop();

    expect(signalAborted).toBe(true);
    for (const src of sources) {
      expect(src.stopped).toBe(true);
    }
  });

  it('falls back to speechSynthesis when /api/voice/speak fails', async () => {
    const { mockCtx } = createMockAudioContext();
    const spokenUtterances: string[] = [];
    (globalThis as any).window = {
      AudioContext: function () {
        return mockCtx;
      },
      speechSynthesis: {
        getVoices: () => [{ lang: 'en-US' }],
        speak: (u: any) => {
          spokenUtterances.push(u.text);
          setTimeout(() => u.onend && u.onend(), 10);
        },
        cancel: () => {},
      },
      SpeechSynthesisUtterance: function (text: string) {
        (this as any).text = text;
      },
    };

    const failingApi = async () => {
      return {
        ok: false,
        status: 500,
      } as any;
    };

    let doneCalled = false;
    playPipelinedSpeech({
      api: failingApi,
      text: 'First sentence fails on server. Second sentence must be spoken by fallback.',
      run: 1,
      isCurrentRun: () => true,
      onDone: () => {
        doneCalled = true;
      },
    });

    await new Promise((r) => setTimeout(r, 100));

    expect(spokenUtterances.length).toBe(1);
    expect(spokenUtterances[0]).toContain('First sentence fails on server.');
    expect(spokenUtterances[0]).toContain('Second sentence must be spoken by fallback.');
    expect(doneCalled).toBe(true);
  });
});

describe('Whisper subtitle hallucinations on silence', () => {
  it('rejects the "thanks for watching / subscribe" boilerplate and loops of it', () => {
    const loop = "So, that's it for today. Thanks for watching. If you enjoyed this video, please subscribe and like. Thanks for watching. If you enjoyed this video, please subscribe and like. Thanks for watching.";
    expect(isNoiseOrHallucination(loop)).toBe(true);
    expect(isNoiseOrHallucination('Thanks for watching!')).toBe(true);
    expect(isNoiseOrHallucination('Please like and subscribe.')).toBe(true);
  });
  it('rejects a sentence repeated in a loop but keeps real speech', () => {
    expect(isNoiseOrHallucination('Go to the next one. Go to the next one. Go to the next one.')).toBe(true);
    expect(isNoiseOrHallucination('What tasks are open in the fleet workspace right now?')).toBe(false);
    expect(isNoiseOrHallucination('Tell codex-1 to say hello. Then tell opencode to check the logs.')).toBe(false);
    expect(isNoiseOrHallucination('Can you watch the deploy and subscribe me to the alerts?')).toBe(false);
  });
});

describe('Reliable barge-in echo coupling and threshold tracking', () => {
  it('learns echo coupling during first 1s of playback when user is silent and triggers when mic exceeds 0.03 floor and 2.5x echo for 200 ms', () => {
    let bargeInInfo: any = null;
    let diagEvents: any[] = [];

    const vad = createVad({
      onBargeIn: (info) => {
        bargeInInfo = info;
      },
      onBargeInDiagnostic: (d) => {
        diagEvents.push(d);
      },
    });

    vad.setState('speaking');

    // Assistant is playing audio (playbackRms = 0.20).
    // During first 1s, user is silent (mic RMS = 0.01).
    for (let t = 0; t <= 1000; t += 50) {
      vad.processFrame(0.01, t, 0.20);
    }
    expect(bargeInInfo).toBe(null);
    expect(vad.state).toBe('speaking');

    // Echo coupling should have learned from mic (0.01) / playback (0.20) = 0.05
    expect(vad.echoCoupling).toBeLessThanOrEqual(0.06);
    expect(vad.echoCoupling).toBeGreaterThanOrEqual(0.04);

    // Expected echo ~ 0.20 * 0.05 = 0.01
    // Threshold = max(0.03, 0.01 * 2.5) = 0.03 (absolute floor)
    expect(vad.threshold).toBeCloseTo(0.03, 2);

    // Assistant continues playing at t=1050..1950 with ambient noise (0.015) -> still no barge in!
    for (let t = 1050; t < 2000; t += 50) {
      vad.processFrame(0.015, t, 0.20);
    }
    expect(bargeInInfo).toBe(null);

    // At t=2000, user starts speaking over assistant clip: mic RMS = 0.12 (well above 0.03)
    // 150 ms of speech (t=2000..2150) -> under 200 ms sustained threshold, no trigger yet
    for (let t = 2000; t <= 2150; t += 50) {
      vad.processFrame(0.12, t, 0.20);
    }
    expect(bargeInInfo).toBe(null);

    // Reaching 200 ms of sustained speech at t=2200!
    vad.processFrame(0.12, 2200, 0.20);
    expect(bargeInInfo).not.toBe(null);
    expect(vad.state).toBe('hearing');
    expect(bargeInInfo.expectedEcho).toBeLessThan(0.03);
    expect(bargeInInfo.threshold).toBeCloseTo(0.03, 2);
  });

  it('does not trigger barge-in when playback is loud and mic only has echo below 2.5x expected echo', () => {
    let bargeInInfo: any = null;
    const vad = createVad({
      onBargeIn: (info) => {
        bargeInInfo = info;
      },
    });
    vad.setState('speaking');

    // Very loud assistant playback (playbackRms = 0.50), echo leak in mic is 0.025
    for (let t = 0; t <= 3000; t += 50) {
      vad.processFrame(0.025, t, 0.50);
    }
    // Expected echo is ~0.025, threshold is max(0.03, 0.025 * 2.5) = 0.0625.
    // Mic RMS 0.025 is far below 0.0625 threshold -> never triggers!
    expect(bargeInInfo).toBe(null);
    expect(vad.state).toBe('speaking');
  });
});
