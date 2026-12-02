import { describe, expect, it } from 'bun:test';
import {
  createEndpointStateMachine,
  isFillerUtterance,
  VOICE_THRESHOLDS,
  PROBABILITY_THRESHOLD,
  PAUSE_SILENCE_MS,
  HARD_FALLBACK_SILENCE_MS,
  NO_JUDGE_SILENCE_MS,
  MAX_UTTERANCE_MS,
  BARGE_IN_MIN_MIC_RMS,
  BARGE_IN_ECHO_MULTIPLIER,
  BARGE_IN_SUSTAINED_MS,
  BARGE_IN_LEARN_DURATION_MS,
} from '../ui/voice-endpoint.js';

describe('Voice Endpointing State Machine (ui/voice-endpoint.js)', () => {
  it('exports named threshold constants for easy tuning', () => {
    expect(PROBABILITY_THRESHOLD).toBe(0.5);
    expect(PAUSE_SILENCE_MS).toBe(400);
    expect(HARD_FALLBACK_SILENCE_MS).toBe(2000);
    expect(NO_JUDGE_SILENCE_MS).toBe(800);
    expect(MAX_UTTERANCE_MS).toBe(30000);
    expect(BARGE_IN_MIN_MIC_RMS).toBe(0.03);
    expect(BARGE_IN_ECHO_MULTIPLIER).toBe(2.5);
    expect(BARGE_IN_SUSTAINED_MS).toBe(200);
    expect(BARGE_IN_LEARN_DURATION_MS).toBe(1000);
    expect(VOICE_THRESHOLDS.PROBABILITY_THRESHOLD).toBe(0.5);
  });

  it('correctly identifies filler-only utterances', () => {
    expect(isFillerUtterance('Um')).toBe(true);
    expect(isFillerUtterance('um...')).toBe(true);
    expect(isFillerUtterance('uh')).toBe(true);
    expect(isFillerUtterance('hmm')).toBe(true);
    expect(isFillerUtterance('er')).toBe(true);
    expect(isFillerUtterance('ah')).toBe(true);
    expect(isFillerUtterance('Can you check the workspace?')).toBe(false);
    expect(isFillerUtterance('Um, can you check?')).toBe(false);
  });

  it('pure state-machine with injectable clock: sustained speech starts hearing and 400ms silence triggers judge', () => {
    let now = 1000;
    const clock = () => now;
    let judgeRequested = false;
    let judgeReqId: any = null;
    let speechStarted = false;

    const sm = createEndpointStateMachine({
      clock,
      onSpeechStart: () => {
        speechStarted = true;
      },
      onTriggerJudge: ({ requestId }) => {
        judgeRequested = true;
        judgeReqId = requestId;
      },
    });

    sm.startListening();
    expect(sm.state).toBe('listening');

    // Speech under 300 ms blip filter
    sm.processFrame(true, now);
    now += 100;
    sm.processFrame(true, now);
    expect(speechStarted).toBe(false);
    expect(sm.state).toBe('listening');

    // Sustained >= 300 ms
    now += 200;
    sm.processFrame(true, now);
    expect(speechStarted).toBe(true);
    expect(sm.state).toBe('hearing');

    // Continued speech
    now += 500;
    sm.processFrame(true, now);
    expect(sm.state).toBe('hearing');

    // Silence begins at now=1800
    now += 50;
    sm.processFrame(false, now); // now=1850 (50ms silence)
    expect(sm.state).toBe('hearing');
    expect(judgeRequested).toBe(false);

    // Advance to 350ms silence (now=2150)
    now += 300;
    sm.processFrame(false, now);
    expect(judgeRequested).toBe(false);

    // Advance to 400ms silence (now=2250)
    now += 100;
    sm.processFrame(false, now);
    expect(judgeRequested).toBe(true);
    expect(judgeReqId).toBe(1);
    expect(sm.state).toBe('holding');
    expect(sm.isJudgeInFlight).toBe(true);
  });

  it('pause-then-continue merging: judge returns incomplete, user resumes, re-judged at next 400ms pause, completes turn', () => {
    let now = 1000;
    const clock = () => now;
    const judgeRequests: any[] = [];
    let completedTurn: any = null;
    let holdingUpdates: any[] = [];

    const sm = createEndpointStateMachine({
      clock,
      onTriggerJudge: (info) => judgeRequests.push(info),
      onHolding: (info) => holdingUpdates.push(info),
      onTurnComplete: (info) => {
        completedTurn = info;
      },
    });

    sm.startListening();

    // 1. User speaks Part 1 ("Can you check up on the")
    for (let t = 0; t <= 1200; t += 50) {
      now = 1000 + t;
      sm.processFrame(true, now);
    }
    expect(sm.state).toBe('hearing');

    // 2. User pauses (silence begins at t=1250)
    now = 1000 + 1250;
    sm.processFrame(false, now);

    // At 400ms silence (t=1650), judge is triggered
    now = 1000 + 1650;
    sm.processFrame(false, now);
    expect(sm.state).toBe('holding');
    expect(judgeRequests.length).toBe(1);
    expect(judgeRequests[0].requestId).toBe(1);

    // 3. Judge responds with incomplete
    now += 50;
    const r1 = sm.onJudgeResult({
      requestId: 1,
      text: 'Can you check up on the',
      endOfTurn: { probability: 0.15, complete: false },
      explicitTimestamp: now,
    });
    expect(r1.accepted).toBe(true);
    expect(r1.complete).toBe(false);
    expect(sm.state).toBe('holding');
    expect(completedTurn).toBe(null);
    expect(holdingUpdates.at(-1)?.text).toBe('Can you check up on the');

    // 4. User resumes speaking ("workspace named han-test.")
    now += 100;
    sm.processFrame(true, now);
    expect(sm.state).toBe('hearing');

    // User speaks Part 2 for 1000 ms
    for (let t = 0; t <= 1000; t += 50) {
      now += 50;
      sm.processFrame(true, now);
    }
    expect(sm.state).toBe('hearing');

    // 5. Silence begins again
    now += 50;
    sm.processFrame(false, now);

    // At 400ms silence, judge is triggered again (request 2)
    now += 400;
    sm.processFrame(false, now);
    expect(sm.state).toBe('holding');
    expect(judgeRequests.length).toBe(2);
    expect(judgeRequests[1].requestId).toBe(2);

    // 6. Judge responds with complete
    now += 50;
    const r2 = sm.onJudgeResult({
      requestId: 2,
      text: 'Can you check up on the workspace named han-test.',
      endOfTurn: { probability: 0.92, complete: true },
      explicitTimestamp: now,
    });
    expect(r2.accepted).toBe(true);
    expect(r2.complete).toBe(true);
    expect(sm.state).toBe('complete');
    expect(completedTurn).not.toBe(null);
    expect(completedTurn.text).toBe('Can you check up on the workspace named han-test.');
    expect(completedTurn.reason).toBe('smart_turn');
  });

  it('in-flight discard: speech resumes while judge request is in flight, discarding its result', () => {
    let now = 1000;
    const clock = () => now;
    let completedTurn: any = null;

    const sm = createEndpointStateMachine({
      clock,
      onTurnComplete: (info) => {
        completedTurn = info;
      },
    });

    sm.startListening();

    // User speaks
    for (let t = 0; t <= 500; t += 50) {
      now = 1000 + t;
      sm.processFrame(true, now);
    }

    // User pauses for 400 ms -> holding & judge request 1 in flight
    now += 50;
    sm.processFrame(false, now);
    now += 400;
    sm.processFrame(false, now);
    expect(sm.state).toBe('holding');
    expect(sm.isJudgeInFlight).toBe(true);

    // User resumes speech before judge returns!
    now += 50;
    sm.processFrame(true, now);
    expect(sm.state).toBe('hearing');
    expect(sm.isJudgeInFlight).toBe(false);

    // Now judge request 1 finishes late and returns complete: true
    const res = sm.onJudgeResult({
      requestId: 1,
      text: 'Partial text',
      endOfTurn: { probability: 0.95, complete: true },
      explicitTimestamp: now,
    });

    // Must be discarded!
    expect(res.accepted).toBe(false);
    expect(res.reason).toBe('discarded_inflight');
    expect(completedTurn).toBe(null);
    expect(sm.state).toBe('hearing');
  });

  it('hard fallback: if silence reaches 2.0 s, sends the turn anyway', () => {
    let now = 1000;
    const clock = () => now;
    let completedTurn: any = null;

    const sm = createEndpointStateMachine({
      clock,
      hardFallbackSilenceMs: 2000,
      onTurnComplete: (info) => {
        completedTurn = info;
      },
    });

    sm.startListening();

    // User speaks
    for (let t = 0; t <= 500; t += 50) {
      now = 1000 + t;
      sm.processFrame(true, now);
    }

    // Silence begins at now=1550
    const silenceStart = now + 50;
    now = silenceStart;
    sm.processFrame(false, now);

    // At 400 ms (now = silenceStart + 400), judge triggers
    now = silenceStart + 400;
    sm.processFrame(false, now);
    expect(sm.state).toBe('holding');

    // Judge returns incomplete
    sm.onJudgeResult({
      requestId: 1,
      text: 'Can you check',
      endOfTurn: { probability: 0.2, complete: false },
      explicitTimestamp: now,
    });
    expect(sm.state).toBe('holding');

    // Silence continues... reaches 1900 ms (not 2000 ms yet)
    now = silenceStart + 1900;
    sm.processFrame(false, now);
    expect(sm.state).toBe('holding');
    expect(completedTurn).toBe(null);

    // Silence reaches 2000 ms!
    now = silenceStart + 2000;
    sm.processFrame(false, now);
    expect(sm.state).toBe('complete');
    expect(completedTurn).not.toBe(null);
    expect(completedTurn.reason).toBe('hard_fallback');
    expect(completedTurn.text).toBe('Can you check');
  });

  it('no-judge fallback: endOfTurn is absent, falls back to plain silence rule (800 ms)', () => {
    let now = 1000;
    const clock = () => now;
    let completedTurn: any = null;

    const sm = createEndpointStateMachine({
      clock,
      noJudgeSilenceMs: 800,
      onTurnComplete: (info) => {
        completedTurn = info;
      },
    });

    sm.startListening();

    // User speaks
    for (let t = 0; t <= 500; t += 50) {
      now = 1000 + t;
      sm.processFrame(true, now);
    }

    const silenceStart = now + 50;
    now = silenceStart;
    sm.processFrame(false, now);

    // At 400 ms silence, judge request triggers
    now = silenceStart + 400;
    sm.processFrame(false, now);
    expect(sm.state).toBe('holding');

    // Judge returns without endOfTurn at 450 ms
    now = silenceStart + 450;
    const res = sm.onJudgeResult({
      requestId: 1,
      text: 'No judge plain audio text',
      endOfTurn: undefined,
      explicitTimestamp: now,
    });
    expect(res.accepted).toBe(true);
    expect(res.reason).toBe('no_judge_pending');
    expect(sm.state).toBe('holding');

    // Silence continues to 750 ms
    now = silenceStart + 750;
    sm.processFrame(false, now);
    expect(sm.state).toBe('holding');
    expect(completedTurn).toBe(null);

    // Silence reaches 800 ms!
    now = silenceStart + 800;
    sm.processFrame(false, now);
    expect(sm.state).toBe('complete');
    expect(completedTurn).not.toBe(null);
    expect(completedTurn.reason).toBe('no_judge_silence');
    expect(completedTurn.text).toBe('No judge plain audio text');
  });

  it('treats tiny filler-only utterances as incomplete and holds even with high judge probability', () => {
    let now = 1000;
    const clock = () => now;
    let completedTurn: any = null;

    const sm = createEndpointStateMachine({
      clock,
      onTurnComplete: (info) => {
        completedTurn = info;
      },
    });

    sm.startListening();

    // User says "Um"
    for (let t = 0; t <= 400; t += 50) {
      now = 1000 + t;
      sm.processFrame(true, now);
    }

    // 400 ms silence
    now += 50;
    sm.processFrame(false, now);
    now += 400;
    sm.processFrame(false, now);
    expect(sm.state).toBe('holding');

    // Judge says complete: true with probability 0.8
    const res = sm.onJudgeResult({
      requestId: 1,
      text: 'Um',
      endOfTurn: { probability: 0.8, complete: true },
      explicitTimestamp: now,
    });

    // Should be treated as incomplete and held!
    expect(res.accepted).toBe(true);
    expect(res.complete).toBe(false);
    expect(res.reason).toBe('filler_incomplete');
    expect(sm.state).toBe('holding');
    expect(completedTurn).toBe(null);
  });

  it('hard cap at 30 s ends utterance even with continuous speech', () => {
    let now = 1000;
    const clock = () => now;
    let completedTurn: any = null;

    const sm = createEndpointStateMachine({
      clock,
      maxUtteranceMs: 30000,
      onTurnComplete: (info) => {
        completedTurn = info;
      },
    });

    sm.startListening();

    // Continuous speech starting at t=1000
    for (let t = 0; t <= 350; t += 50) {
      now = 1000 + t;
      sm.processFrame(true, now);
    }
    expect(sm.state).toBe('hearing');

    // Fast-forward 30,000 ms of continuous speech
    now = 1000 + 30050;
    sm.processFrame(true, now);
    expect(sm.state).toBe('complete');
    expect(completedTurn).not.toBe(null);
    expect(completedTurn.reason).toBe('max_duration');
  });

  it('startHearing transitions immediately to hearing and sets speechStartTime', () => {
    let now = 2000;
    const clock = () => now;
    let speechStartedInfo: any = null;

    const sm = createEndpointStateMachine({
      clock,
      onSpeechStart: (info) => {
        speechStartedInfo = info;
      },
    });

    sm.startListening();
    expect(sm.state).toBe('listening');

    sm.startHearing(now);
    expect(sm.state).toBe('hearing');
    expect(sm.speechStartTime).toBe(2000);
    expect(speechStartedInfo).toEqual({ timestamp: 2000, startTime: 2000 });
  });
});
