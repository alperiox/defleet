# LiveKit session interruption contract

The human chooses an audio setup before connecting. POST `/api/voice/lk-token` accepts `interruption: "speakers" | "headphones"`, defaults to `speakers`, and rejects other values. The response echoes the chosen mode. The hub stores it with the session policy; the worker reads it only from private `/api/voice/context`. A client packet cannot change the policy during a session. Changing the setup requires disconnecting and minting a new session. Deploy matching hub and worker revisions; the worker rejects missing minted mode/identity instead of silently accepting an old hub policy.

Speakers is half duplex: every agent speech handle disallows native voice interruption. Microphone frames still reach both native VAD and the local STT adapter. A bounded, in-memory source-frame eligibility map lets the adapter recognize only audio received outside agent playback or after a valid manual Interrupt. A user suffix immediately after playback is retained even when VAD combines it with preceding echo. Eligible recognition also requires native VAD-positive samples (the existing50ms speech threshold), preventing a masked echo’s silence tail from making Whisper repeat its vocabulary prompt. All source frames still reach both native VAD streams. This narrow inference observer is pinned to Agents1.8.11. Unmapped speaker audio fails closed instead of becoming a human command. No microphone audio is written to disk by this policy. Headphones passes recognition audio through unchanged and uses native VAD interruption, 0.25 seconds minimum and no STT word requirement.

`VOICE_LK_INTERRUPT_GUARD_S` names the initial interruption-only grace in headphones mode; default 0.4 seconds, range 0–1. It never prevents microphone forwarding. `VOICE_REFERENCE_ECHO` remains OFF by default; the reference prototype is not required for either mode and has not passed all acceptance checks.

Show an **Interrupt** button in both modes, enabled while `agent_state` is `speaking` and a current speech ID exists. Show **Headphones recommended for voice interruption** and a diagnostics line naming the selected mode. Tell speakers users to tap Interrupt before talking over a reply. Speakers uses the button; headphones also permits voice interruption. The production Voice tab defaults to Live (LiveKit) and Headphones, remembered per browser/device; Speakers is an explicit choice. The hub still defaults to speakers when a client omits the field. See [voice-tab-live.md](voice-tab-live.md).

The shared `/voice-lk-audio-gate.js` module exports:

- `initialSpeechAudioGate()`
- `reduceSpeechAudioGate(state, event)`
- `speechAudioMuted(state)`
- `interruptSpeechCommand(state)`, returning `{command: "interrupt", speechId}` or `null`

On a click, obtain that command, apply local `{kind: "interrupt_requested", speechId}` to mute only that queued speech, and publish the command as UTF-8 JSON, reliable, on `fleet.voice.control`. The payload contains **exactly** `command` and the current opaque `speechId`. No transcript, mode, workspace, action, tool or approval fields are permitted. The human participant token permits data publishing for this control path. The worker accepts it only from the exact participant identity bound in minted policy, only for its live current speech, and only with the exact shape and a 256-byte maximum. It calls `session.interrupt(force=True)` and immediately opens recognition eligibility for the human's following words. This command never approves or executes a voice action.

The existing native `speech_created` and `speech_interrupted` status events carry only opaque `speechId`. Stale interruptions cannot mute the next speech. A duplicate creation for the interrupted ID remains muted; a new speech ID unmutes. The research client demonstrates the protocol. All data channels remain included in the raw sentinel audit, including this new topic in both directions.

Mode/control Cloud proofs and the funded five-run Mac-service table are complete in [voice-livekit-cloud.md](voice-livekit-cloud.md). AGEN-74 also verified real Cloud audio through the production tab with the deterministic offline brain; physical microphones, speaker echo and phone locking still require human hardware testing.
