# LiveKit Cloud voice worker

The worker uses LiveKit Cloud for microphone/TTS audio and signaling. Conversational text, registry tools, transcripts and approval cards use authenticated hub HTTP. The hub omission default is **speakers**, with half-duplex playback and an explicit Interrupt button. The production Voice tab explicitly chooses **Headphones** by default, remembered per device; Speakers remains available. The implementation and offline acceptance proofs are ready for review; the final five-run Mac-service real-model latency table is complete (median browser audio4.770 s; details below). Nothing is deployed by this task.

The browser contract is [voice-livekit-interruption.md](voice-livekit-interruption.md). The production Voice tab uses the controller described in [voice-tab-live.md](voice-tab-live.md); `ui/voice-lk.html` is the isolated research harness.

## Session and action boundaries

Human POST `/api/voice/lk-token` selects `workspaceId`, `save`, and `interruption: "speakers" | "headphones"` (default speakers). The hub retains that immutable policy and a random bound human participant identity; room/dispatch metadata carries only an opaque session ID. The worker gets policy, scoped vocabulary, instructions and registry tool definitions from private `/api/voice/context`. It rejects missing mode/identity, so hub and worker must be deployed at matching revisions. Client packets cannot change mode or approval policy.

The worker prepares each genuine input through `/api/voice/prepare`, then calls `/api/voice/tool` with its session/input IDs. The server resolves workspace/save policy, runs the registry, and publishes drafts atomically with the matching `/api/voice/log-turn`. The exact server readback replaces model paraphrases. Saving-off sessions have no proposals and a plain `saving_required` explanation. Stale/deleted inputs fail closed; an input that saw an existing card cannot silently supersede it.

Human GET `/api/voice/lk-transcript/:id` returns the latest turn, pending card, action availability and bounded input IDs. Spoken approval uses only actual human STT, once per input, and only when its captured `pendingActionId` matches the displayed card. All approve/cancel requests remain human-authenticated hub HTTP; the service token cannot approve. An Interrupt packet never approves or executes an action.

## Interruption and recognition

Speakers disables native interruption on every speech handle. All microphone frames still reach native VAD and the local STT interface; the recognizer selects only frames received outside playback or after a valid manual Interrupt. A bounded in-memory provenance map preserves the genuine suffix even when VAD merges it with preceding echo. Native VAD-positive eligible audio is required, preventing comfort noise from making Whisper repeat its vocabulary prompt. Unknown provenance fails closed. Production policy writes no microphone audio to disk.

The content-free reliable `fleet.voice.control` packet contains exactly `{command: "interrupt", speechId}`. The worker validates the bound sender, exact live speech ID, shape and size before `session.interrupt(force=True)`. Recognition eligibility opens immediately. The shared `/voice-lk-audio-gate.js` reducer mutes only that interrupted speech and unmutes for a new speech ID; stale events cannot mute the next answer. The tab should enable Interrupt while speech is active and explain that speakers users tap it before talking over a reply.

Headphones uses native Silero interruption (0.25 s, `min_words=0`), with `VOICE_LK_INTERRUPT_GUARD_S=0.4` initial interruption-only grace. The SDK's input-discarding warmup is disabled and `discard_audio_if_uninterruptible=False`. `VOICE_REFERENCE_ECHO` stays OFF; the optional prototype is not needed for either mode and was not pursued further.

Normal endpointing is 0.6 s. A supported per-turn update selects 1.6 s for short utterances/continuation cues, with a six-second maximum. Preemptive generation is disabled. A two-second continuation policy merges late second halves; in speakers mode it can cancel only a pending reply before audio has started. Once speakers playback begins, voice cannot cancel it.

The worker sends a short bounded vocabulary through both Whisper prompt fields. `scripts/stt-mlx.py` also rejects list-like prompt echoes: four or more words whose normalized text is contained in the prompt, or with an 80% contiguous word match. Short genuine phrases such as “han test” and real workspace sentences remain valid. This source guard was tested with a fake transcriber. Live Mac services were not restarted: remaining end-to-end proofs used a task-only loopback proxy applying the exact helper after unchanged Mac inference.

## TTS, availability and failures

`LocalServiceTTS` calls `HUB_TTS_URL` (default loopback port 18116), prepares each sentence through the hub, validates mono PCM16 WAV and resamples to 48 kHz. Supertonic is the default; Woof remains compatible. Sentences are emitted as soon as synthesized. Cancellation aborts the HTTP coroutine and stops SDK-source frames; an external service may finish inference already in progress.

Human `/api/voice/lk-status` checks the configured loopback `/ready` endpoint with a 1.5s timeout, accepting only structured registered+prewarmed readiness. The worker prewarms models/services and keeps an idle job process; the tab polls warming for40s then uses a shared30s token/connect/ready budget. See [voice-tab-live.md](voice-tab-live.md) for Mac measurements. The UI should show readiness/connection failures and offer the classic fallback, with no silent mid-card switch. Client, provider and Agents connection retries are zero: a synthetic429 regression verifies exactly one request. Brain failure speaks “I couldn't reach the voice brain. Please try again later.” Cancellation remains cancellation.

## Cloud privacy

Pinned Agents 1.8.11 starts with `record=False`, `session_host=False`, and text input/output disabled. `record=False` alone does not disable RemoteSession. That separate transport can expose conversation history, instructions/tools, session state/usage and remote control methods; it is disabled at the source.

Only whitelisted status/metric values, opaque speech/session/request IDs and the opaque Interrupt command cross room data channels. The SDK separately advertises the operational dispatch name through participant attributes `lk.agent.name` and `lk.agent_name`; use a generic dispatch label rather than a person/workspace/fleet-agent name. Shared proof copies omit only those two configured values, with original length/hash recorded in the redaction manifest. Original private captures were audited before this packaging redaction. Audio necessarily transits Cloud. Actual utterances, replies, tool names/arguments/results and fixture workspace/agent names are searched across decoded browser/worker data, signaling, metadata, attributes, track names, pointer payloads and base64 surfaces. The audit rejects unexpected data topics/tracks, streams/RPC, RemoteSession and incomplete captures; new captures include browser disconnect traffic and the completed worker capture.

[Session recording options](https://docs.livekit.io/reference/agents/session-recording-options/) and [Agent insights](https://docs.livekit.io/testing/observability/insights/) describe conversation/audio/trace storage. The operator safeguard is project **Settings → Observability settings → Agent observability OFF**. This task has not inspected or changed that dashboard setting. No Egress or external log drain is configured, and OpenTelemetry export is disabled. Endpoint packet evidence does not audit provider-internal retention of room identities or operational metadata.

The withdrawn archive 167fb312-8a7d-40e5-a78b-67bef696bd2c was deleted by the owner (row/file removed, download 404, integrity checked). Its nine synthetic room tokens had expiration times 07:07:15 and07:08:13 GMT+3 on 2026-11-09 and were not expired when disclosed. The owner independently scanned replacement ac02a0c3-78d7-4bf3-b40e-caeee51090e1 clean. No admin deletion remains. Closed control, action and late-continuation Cloud audits scan 4,209 byte surfaces (308 browser and 232 worker entries); all are clean. Exactly one opaque Interrupt command and one native speech-interrupted status appear in the control capture. No unexpected data topic, data track, stream or RPC is present.

New evidence uses `voice-agent/evidence_pack.py`: JWT/Bearer/key patterns, decoded base64, filenames and every supplied LiveKit/OpenAI value are checked before an atomic 0600 archive is created. Missing comparison keys, symlinks and nested archives are refused; matched values are never printed.

## Measurements

All following mode proofs use real Cloud media, Mac STT/TTS via read-only SSH tunnels, and a deterministic offline LLM. They are not model-latency measurements. Per-run uptime and raw captures are task artifacts.

| Source echo amplitude | Speakers, AGC/NS/AEC on: self-interruptions | False prepared inputs | Headphones, all processing off, 0.4 s guard | Headphones, all processing off, 1.0 s guard |
| --- | ---: | ---: | ---: | ---: |
| 1% | 0/5 | 0/5 | 5/5 | 5/5 |
| 3% | 0/5 | 0/5 | 5/5 | 5/5 |
| 5% | 0/5 | 0/5 | 5/5 | 5/5 |
| 10% | 0/5 | 0/5 | 5/5 | 5/5 |
| 20% | 0/5 | 0/5 | 5/5 | 5/5 |

The calibrated variant asserts all three browser processing settings false. At 1%, measured mic peak0.004523 agrees with source WAV peak0.004517. Highest tested no-self-interruption level is **none** for both headphones guards. The earlier AGC-on headphones sweep also self-interrupted50/50; AGC amplified it but was not the only cause. No acoustic echo-safety claim follows from raw-file injection.

Five additional 20% speakers trials with both recognition defenses had no interruptions, prepared follow-ups or prompt echoes. The proof proxy processed 65 real STT responses and observed no prompt echo after the VAD fix; the fake-transcriber tests separately prove that the source guard rejects one if it occurs. Manual Interrupt retained the complete following two-clause question. Direct browser graph zero-RMS polls were observed 14 ms and 19 ms after clicks in confirmation trials. This measures software playout, not physical speaker latency. The post-playback case retained both clauses with a 208 ms observed gap after the last agent signal. Headphones native interruption in the previous offline comparison was approximately0.5 s; browser silence was not consistently under0.6 s.

| Speakers input with prior assistant context | Pause | Answers | Audio before complete utterance ended |
| --- | ---: | ---: | ---: |
| Can you? … on the workspace named han-test. | 1.0 s | 1 | 0 |
| What tasks are open … in the fleet workspace? | 1.2 s | 1 | 0 |
| Can you? … on the workspace named han-test. | 2.2 s | 1 | 0 |

Both han-test transcriptions retained the name. No configured BlackHole/Soundflower/Loopback/VB-Cable device was available, so a realistic browser-output→mic AEC loopback was not measured. No physical mic was activated. Real-room behavior remains for the human's hardware try-out; headphones are recommended for voice interruption.

### Funded Mac-service Cloud latency (2026-11-09)

Five distinct short questions, Speakers default, laptop worker/Chrome, actual Mac STT18114 and Supertonic TTS18116 through read-only loopback SSH tunnels, personal gpt-4.1-mini, retries zero. Five successful requests advanced the ledger from19 to24/25; no credit errors or further requests. General questions avoid tool-round-trip calls; this is a short-answer pipeline benchmark, not tool-heavy manager latency. No worker-on-Mac comparison was run.

All values below are seconds. EOS→STT and EOS→PCM/browser are cumulative from the known synthetic WAV speech end relative to mic enable. LLM TTFT is SDK request→first-token; TTS is first sentence service duration. These stage durations should not be added directly to cumulative columns. Worker/browser share the laptop clock; browser audio means the first nonzero signal in its software graph, not physical speaker output.

| Run | EOS→STT | STT request | LLM TTFT | First TTS sentence | EOS→PCM | EOS→browser |
|---|---:|---:|---:|---:|---:|---:|
| run-1 | 1.520 | 0.507 | 1.598 | 0.754 | 4.111 | 4.829 |
| run-2 | 1.911 | 0.773 | 1.443 | 0.717 | 4.344 | 5.077 |
| run-3 | 1.516 | 0.247 | 0.887 | 0.477 | 2.995 | 3.654 |
| run-4 | 1.493 | 0.404 | 1.418 | 1.018 | 4.085 | 4.770 |
| run-5 | 1.549 | 0.366 | 1.458 | 0.655 | 3.753 | 4.390 |
| Median | 1.520 | 0.404 | 1.443 | 0.717 | 4.085 | 4.770 |
| Range | 1.493–1.911 | 0.247–0.773 | 0.887–1.598 | 0.477–1.018 | 2.995–4.344 | 3.654–5.077 |

Per-run laptop / Mac load averages (1/5/15 min):

- run-1: 9:40  up 49 days,  8:27, 8 users, load averages: 11.87 7.37 5.70; Mac 9:40  up 36 days, 20:27, 1 user, load averages: 3.98 3.69 3.82.
- run-2: 9:40  up 49 days,  8:28, 8 users, load averages: 10.33 7.32 5.73; Mac 9:40  up 36 days, 20:28, 1 user, load averages: 3.14 3.52 3.76.
- run-3: 9:40  up 49 days,  8:28, 8 users, load averages: 10.78 7.65 5.88; Mac 9:40  up 36 days, 20:28, 1 user, load averages: 2.69 3.38 3.70.
- run-4: 9:41  up 49 days,  8:28, 8 users, load averages: 9.17 7.48 5.86; Mac 9:41  up 36 days, 20:28, 1 user, load averages: 2.60 3.33 3.68.
- run-5: 9:41  up 49 days,  8:29, 8 users, load averages: 11.65 8.14 6.13; Mac 9:41  up 36 days, 20:29, 1 user, load averages: 2.54 3.26 3.64.

Four answers were correct. Run4 is a retained functional failure: Whisper transcribed “north” as “nor”; the model answered “The opposite of nor is or.” It was not retried or excluded from latency statistics. Distinct replies avoid repeated-text cache hits; no live TTS cache setting was changed. Request duration includes network/tunnel overhead.

Browser median4.770 s (3.654–5.077) is similar to the earlier unmatched local4.6 s and classic-tab4–5 s references; no speed improvement is established. The much slower earlier laptop-local/cache-off experiment remains a separate loaded outlier, not the new Cloud result. Initial local preflight failed before any provider request because child fixtures exited with their launching shell; detached task-only process groups corrected it. All five measured runs then succeeded without retries.

For context, the earlier loaded laptop-local/cache-off experiment had STT1.9–10.6 s, first-sentence TTS1.8–6.1 s, median first PCM7.698 s and browser audio8.407 s. It predates the privacy fix and is retained as an outlier experiment, not a LiveKit transport benchmark. The earlier local baseline was about4.6 s and hand-built-tab estimate4–5 s, with unmatched workloads; no speed improvement is established.

## Deployment recipe

Install the pinned Python environment with `uv sync --directory voice-agent` and download detector/VAD assets before offline operation. Keep STT/TTS on loopback. Put `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, a separate random service token and approved model credentials in a private 0600 worker env file. Hub and worker share the dedicated service token; the worker never receives the human token. Token minting stays on the hub. Endpoints and keys come from env, with no hard-coded Cloud host.

Run `scripts/start-voice-worker.sh /private/path/worker.env`. Match `LIVEKIT_AGENT_NAME` on hub/worker when isolating deployments; configure loopback health through `VOICE_WORKER_HEALTH_PORT` and `HUB_VOICE_WORKER_HEALTH_URL`. The launcher disables telemetry/asset downloads and normal readiness enforces a load threshold; proofs explicitly relaxed it on the test laptop. Stop the exact owned worker before restarting. Install the updated STT script together with its `stt_prompt_guard.py` sibling. Production deployment and dashboard changes are separate operator actions; this task changes neither live services nor their env files.

Validation:842 Bun tests (0 failed,4557 assertions),37 pinned Python worker/STT/security regressions, TypeScript and all33 standard verifiers passed. The classic upload-ratio verifier first failed during concurrent rig load and passed all9 checks when rerun alone; both traces are retained.
