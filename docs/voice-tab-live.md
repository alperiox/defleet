# Live voice in the Voice tab

The Voice tab defaults to **Live (LiveKit)** and **Headphones · voice interruption**. Both choices are remembered in this browser/device (`fleet-voice-preferences`). Select **Speakers · tap Interrupt** for half-duplex replies, or **Classic** for the existing browser pipeline. The hub continues to default to speakers if a client omits the interruption field.

Start conversation mints a human-authenticated token with the current workspace, save preference and audio setup. The tab primes WebAudio inside the Start click before network awaits (for Safari/iOS autoplay), connects through the bundled LiveKit SDK, polls registered/prewarmed readiness for up to40 seconds with “Warming up, one moment...”, then uses a shared30-second token/connect/ready deadline before it captures the mic with echo cancellation, noise suppression and automatic gain control. Live mode has no browser VAD, endpoint timer or browser TTS. The native worker determines turns and voice interruptions. Mode, setup and saving policy are fixed during the session; End conversation to change them.

Headphones are recommended. Playing through speakers while Headphones mode is selected can make echo cut off the reply; choose Speakers and tap Interrupt before speaking over a reply. The button sends only the exact current opaque speech ID and command. Both modes reuse the tested speech-ID audio gate; a new speech unmutes after interruption. A muted attached media element drives Chrome decoding, while the gated WebAudio graph is the only audible output. End, tab navigation, hidden-page and pagehide stop local tracks synchronously, detach remote elements and close output contexts.

Only audio/signaling/status/control use LiveKit. The tab polls authenticated hub HTTP for human words, assistant replies, tool cards, timings and pending approval cards. Human words appear before the reply. Input IDs suppress duplicate processing; recorded timestamps stop an old reply attaching to a newer identical utterance. Spoken approval uses only a new human input bound to the visible card's pendingActionId; tier2 never invokes the spoken matcher. Approve/Cancel use the existing human HTTP endpoints. Interrupt never approves an action. Don't save passes save:false and retains the existing action-unavailable notice.

Connection/token/dispatch/transcript failures show a clear message and **Use classic mode**. Native transport allows one reconnect attempt per transient failure, with visible Reconnecting state. After that the fallback is explicit. Setup changes are not accepted from runtime data packets. The worker may be deployed separately; matching hub/worker policy remains required.

The SDK is bundled locally at `/voice-live.js`; no CDN or OpenAI Realtime is used. The main page's connect CSP permits only the configured LiveKit signaling/HTTP origin, plus LiveKit Cloud routing origins when configured. Other CSP directives remain unchanged. An unconfigured hub provides a clear fallback rather than requiring the Live worker for Classic use.

Validation: the deterministic browser harness exercises the actual production controller with a fake SDK, real WebAudio capture tracks and fake hub responses at390/1440 in light/dark. It covers preferences, save:false, no client VAD, early user transcript, tool/card results, exact Interrupt payload, matching-card spoken approval once, wrong-card refusal, reconnect, fallback, control bounds and hidden-page cleanup. A separate real Cloud Chrome fake-mic run used Mac STT/Supertonic and the offline deterministic brain: one recognized question/reply, nonzero remote WebAudio output, no browser error, and mic/remote-element cleanup after End. No new paid model call was made (ledger24/25 from AGEN-73).

These tests do not establish physical microphone quality, real-room speaker echo, acoustic output latency, Bluetooth routing, or iOS lock-screen behavior. The human must verify those on actual hardware. Existing AGEN-73 privacy and latency measurements remain separately documented; this UI proof is not a new latency or raw-packet privacy benchmark. Nothing was deployed by this task.

## Startup failure classification

The tab keeps at most64 local, content-free diagnostic events (`__voiceTab.liveDiagnostics`): startup stage, timing, AudioContext state and a bounded failure enum. It never records exception messages, tokens, URLs, transcripts or room payloads in this buffer, and it sends none of it over LiveKit. Cloud connection, audio-start, microphone and worker-ready-timeout failures now have distinct safe messages; controlled browser cases test each stage. The original readiness deadline was20 seconds. The prewarm follow-up below replaces it with a shared30-second token/connect/ready deadline after up to40 seconds of warming-status polling.

The earlier masked startup failure cannot be forensically assigned an exact stage: its video shows Connecting at0.68 seconds and fallback at23.48 seconds, and the task worker did receive a dispatch. The Mac STT/TTS tunnel is not used during this startup sequence. A20-second readiness timeout is the leading hypothesis, not a recovered exception.

Four later controlled Cloud sessions all succeeded with the offline brain:

| Session | Token/dispatch | Cloud connect | Audio start | Worker-ready wait |
|---|---:|---:|---:|---:|
| Primed, first after task-worker startup |2.443s|2.985s|<0.001s|17.309s|
| Unprimed, same worker |1.682s|1.599s|<0.001s|4.243s|
| Primed, same worker |1.124s|1.271s|<0.001s|4.757s|
| Primed, one bounded worker-restart reproduction |1.143s|1.537s|<0.001s|3.583s|

Primed contexts were already running before token requests; audio-start took0–0.2ms. These observations favor a transient startup/readiness failure and do not reproduce an audio-priming regression. They do not prove the precise source of the original masked error or establish a connection reliability rate. The new phase codes make a future natural failure distinguishable without exposing secrets. All controlled sessions released capture, produced nonzero remote audio and made no paid model calls.

## Prewarmed worker startup

Agents1.8.11 maps WorkerOptions.prewarm_fnc to AgentServer.setup_fnc. The worker now configures that setup callback and one idle process. Native shared turn-detector ONNX initialization already runs in AgentServer before pool startup; setup also preloads the per-process detector language config and Silero VAD. A deferred inference-executor adapter is bound to the actual job after dispatch, so no job context is fabricated during prewarm. The job reuses those resources rather than loading them again.

Setup probes the existing service-authenticated context handler with a stateless prewarm request, then sends a short silent WAV through the local Whisper endpoint with the same hint formatter and both prompt fields. Returned text is discarded; no user turn/session/card is created. Actual workspace-scoped context/vocabulary must still be fetched after minting, because that immutable session policy does not exist at process prewarm time.

The pinned SDK's loopback HTTP server adds `/ready`: true only with a registered connection, live shared inference process and a fully initialized idle slot. GET /api/voice/lk-status accepts only structured registered/prewarmed readiness. An old plain-OK liveness response is not sufficient. If an operator overrides HUB_VOICE_WORKER_HEALTH_URL, it must point to `/ready`; the new default already does. The tab shows warming progress for up to40 seconds, can cancel immediately, and then enforces a shared30-second token/connect/ready budget. There is no added delay on ordinary turns.

### Mac startup measurements

Worker and fresh pinned venv ran only in an owned Mac `/tmp` directory; Chrome/fake microphone ran on the laptop, through actual LiveKit Cloud. Mac STT/TTS stayed unchanged. Each cold worker was absent before the tap and launched by the tap; warm cases confirmed a registered ready idle slot before the tap. Assets were cached. Cold measurements include SSH launch orchestration. Live mic means the actual browser getUserMedia stream returned live tracks; Active is after publication/listening. All ten cases succeeded and released capture.

| Run | Cold tap→mic | Cold tap→active | Warm tap→mic | Warm tap→active |
|---|---:|---:|---:|---:|
| 1 | 8.951s | 9.397s | 2.601s | 2.932s |
| 2 | 8.602s | 8.909s | 3.661s | 3.950s |
| 3 | 7.734s | 8.054s | 2.516s | 2.782s |
| 4 | 7.388s | 7.671s | 2.532s | 2.759s |
| 5 | 6.687s | 7.025s | 2.808s | 3.023s |

Cold tap→mic median7.734s, range6.687–8.952s; warm median2.601s, range2.516–3.661s. Median tap→Active was8.054s cold and2.932s warm. Per-run Mac/laptop uptime and traces are in the artifact. The initial fresh-venv run before tightening the start-at-tap rig took30.399s; it is retained separately, not presented as a normal warm result. Initial ten runs are also retained because their SSH/driver gap could allow prewarming before the tap.

A real speech turn with this Mac worker exercised the preloaded/bound native detector and actual Mac STT/Supertonic: one offline-brain reply,155 nonzero browser audio samples, no browser errors, and no detector binding/context/prewarm errors in the worker. No paid brain calls were made; ledger24/25 stays unchanged. These are startup/transport proofs, not physical-mic, real-room echo or acoustic-latency measurements. Production checkout and .env were not changed.

## Live feedback round 1 (AGEN-78)

An SDK `startAudio()` rejection is no longer fatal to the separate, gesture-primed WebAudio output. The mic can continue while a suspended graph offers **Tap to enable sound**. Its click starts both `AudioContext.resume()` and SDK playback synchronously; playback-status changes update the control. Decoding elements remain muted/autoplay/playsinline, including around the pinned SDK's synchronous unmute attempt. All Live failure messages carry a bounded stage/reason code. iOS setup help mentions the silent switch. These recovery paths are simulated in Chrome; real iOS Safari and physical silent-switch behavior still need the human's check.

The status row wraps, controls do not shrink, and transcript text truncates within its available width. Browser rectangle assertions cover 390, 1000 and 1440 pixels. Both transports use the same rounded-seconds timing helper, retaining optional STT server/upload details. Empty assistant messages are collapsed; a current unanswered input has a subtle Thinking placeholder. A superseding input clears the earlier partial draft. Keyed turn/card nodes remain stable while text grows.

Assistant drafts use authenticated hub HTTP only. The worker coalesces cumulative text at 125 ms intervals; the existing transcript poll runs at 250 ms while an input/draft is active and 800 ms when idle. This reuses the existing authentication, cancellation and reconnect behavior instead of introducing another stream transport. `POST /api/voice/lk-delta` accepts `{sessionId, turnId, text, done}` through the dedicated loopback service boundary. It rejects stale/done turns, caps text at 4000 characters, redacts with the final-reply helper and accepts at most 20 ordinary updates per second (completion bypasses throttling). Drafts are memory-only, expire from responses after 60 seconds, and clear when replaced, logged or deleted. They are never saved to transcript tables, including save=false. Final text replaces the same bubble. The text may lead spoken playback while TTS/audio is buffered; it is not a word-aligned karaoke transcript.

The service allow-list now contains five endpoints: context, prepare, tool, log-turn and lk-delta. It still cannot mint participant tokens, fetch human state/transcripts or approve actions. No draft text or tool content is added to LiveKit messages.

An opt-in `voice-agent/live-tab-proof.ts` runs the actual tab with an owned offline fixture, a four-sentence brain (one-second emission gaps), Mac STT/Supertonic through read-only tunnels and actual Cloud transport. It instruments both RTC SDK endpoints, rejects empty/incomplete captures and scans whole utterances, each assistant sentence, workspace/agent names and tool sentinels. Browser service workers are blocked so they cannot bypass request interception. Raw captures remain private/local; only credential-scanned summaries are shared. The fixture workspace uses a unique sentinel because the public `fleet.spike` protocol topic naturally contains the word fleet.

TTS remains a `StreamAdapter` over the local service, with explicit basic-tokenizer minimum 25 characters and 10-character context. It synthesizes separate sentences before the entire reply finishes; the tokenizer still waits for following context, so it can wait for the next emission before starting a sentence. The proof records emission, synthesis-start, PCM and browser audio timestamps. These warm-service timings can include cached synthesis and demonstrate ordering, not uncached latency or physical output latency. No real model calls are needed for this proof.

Latest four-sentence Cloud proof (times in seconds after the first model emission):

| Sentence | Model emits | TTS starts | PCM emitted |
|---|---:|---:|---:|
| 1 | 0.000 | 1.011 | 1.199 |
| 2 | 1.007 | 2.010 | 2.146 |
| 3 | 2.008 | 3.022 | 3.173 |
| 4 | 3.010 | 3.269 | 3.426 |

The browser first measured nonzero audio at 1.921 seconds, before the last sentence was generated at 3.010 seconds. Four distinct cumulative draft values were visible. This is an offline-brain ordering proof with warm services, not a paid-model or uncached synthesis latency benchmark. The closed-session raw audit scanned 103 browser entries, 66 worker entries and 1311 byte surfaces with zero conversational sentinel hits. Public status counts: ready1, agent_state4, stt1, metrics7, transcript1, speech_created1, tts_first_pcm4, logged1. Those event labels carry no conversational text; the actual transcript/drafts use hub HTTP. Initial rig failures (a non-unique fleet sentinel and service-worker-bypassed browser interception) were corrected by using a unique workspace and requiring a nonempty raw capture; no topic filtering was added.

### Shared iOS sound follow-up

Both Start conversation and Talk synchronously create/resume one shared output context, attach one reusable playsinline audio element and start a tiny silent WAV plus a silent context buffer before any await. Classic capture uses that same context, and capture cleanup preserves it for the reply. Classic hub audio reuses the original unlocked element instead of creating a new Audio after fetching. A rejected reply remains available behind Tap to enable sound; that click resumes/retries the original element. Live attaches its remote track to the same primed muted element and uses the same context for its gated output. SDK startAudio is skipped until an element is attached and never gates microphone startup.

Sound diagnostics is an in-tab expandable panel containing bounded stages, error names, context states, element play outcomes and user-agent family only. It contains no raw exceptions, URLs, credentials or conversation text. The focused Classic browser regression forces NotAllowedError on the asynchronous reply, proves one context/element is reused, then completes the reply after a sound-enable gesture. Real iPhone confirmation remains required; neither a Chrome harness nor silent-WAV priming proves iOS autoplay behavior on hardware.

The Safari PCM/WAV recording fallback also borrows the primed context and leaves it open for playback. Standalone dictation keeps its original context ownership. The Sound diagnostics summary has a 44px touch target.

Approval and cancellation results also survive polling clones: a successful human decision updates the current card/turn records by id and payload hash and is remembered for bounded stale-snapshot reconciliation. A delayed-response browser regression replaces the pending object during the request; the old code reproducibly lost the visible result, while the fixed code preserves both Approve and Cancel outcomes without replacing card nodes. This changes no approval authority or backend execution behavior.

### Hard startup waits (1612 follow-up)

A never-settling SDK connect is covered by the existing30-second Promise.race; the browser harness now proves that directly. Two waits sat outside that deadline while showing Connecting: the lazy SDK-module import and the subsequent microphone-permission request. Module loading now shows Preparing voice and fails after30seconds with `bundle_load/TimeoutError`; permission shows Allow microphone access and fails after30seconds with `microphone/microphone_timeout`. Late-created microphone publications are stopped after a permission timeout. The tests accelerate timers while asserting the requested production budget is30seconds.

A post-connect SDK NotAllowedError is explicitly non-fatal and shows Tap to enable sound even when the shared context is running. The test now attaches a remote track before forcing the rejection, proving an actual SDK attempt rather than only the no-element skip. The earlier99-second attempt cannot be assigned an exact cause from another browser's local diagnostic buffer; no matching retained buffer was supplied with the report. Background browser suspension/main-thread stalls can also postpone JavaScript timers, so the bounds are active-page timer guarantees rather than physical wall-clock guarantees while the browser is frozen.

### Empty transcript rows (1622 follow-up)

Recognized inputs are not completed assistant turns: continuation/interrupt recovery can leave an older input with no final reply. The tab formerly retained a hidden assistant row for that input, which DOM transcript extraction still found; whitespace-only replies were also truthy and could show a blank bordered bubble. Empty inactive rows are now detached from the DOM while their cached nodes remain available for a later draft. Whitespace is used only to determine emptiness; meaningful text formatting is retained. Blank completed drafts stop the Thinking placeholder, and no placeholder survives End. A merged final answer attaches once by turnId. Browser cases mint both saved and save:false sessions and cover blank, whitespace and superseded inputs.

The hub already rejects empty or whitespace-only log-turn replies for both policies. Such rejected turns do not enter transcript tables. The worker's previous truthiness check skipped exact empty strings, but could attempt whitespace before clearing pending input. Its additional guard suppresses whitespace-only assistant items before that clearing/logging step. The renderer fix can be deployed through the hub/UI alone; loading the worker guard requires a worker restart.

The owned offline Cloud reproduction uses an8.2-second synthetic loop with `Can you?`, a2.2-second pause and the workspace continuation. For each save policy it produced3 recognized inputs,2 inputs with no completed reply, one accepted nonblank log-turn and zero empty assistant DOM samples (also zero after End). The saved case stored1 row; save:false stored0. The fixture's opt-in VOICE_PROOF_LOG_TURNS records only ids, reply length/blankness, HTTP status and row count. No exact-empty or whitespace reply was posted in these runs. A normal repeated-question case was also clean for both policies. The server rejection tests cover explicit empty/whitespace requests independently.

`voice-agent/live-tab-proof.ts` accepts VOICE_PROOF_INPUTS and VOICE_PROOF_SAVE for these multi-turn cases; VOICE_PROOF_MIC points to an owned synthetic loop. They require the normal owned offline fixture, never the production worker. Conversational sentinel audits still cover both SDK endpoints; raw captures remain local.
