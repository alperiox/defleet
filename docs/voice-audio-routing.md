# Live output routing investigation (DEFL-1)

The default remains WebAudio. For the hardware A/B test, open the Voice tab with
`?audio=webaudio#/voice` or `?audio=element#/voice` and start a new conversation.
The selector survives token-login URL cleanup. Other values use WebAudio.
The Sound diagnostics panel reports `audio_output`, renderer, element `muted`,
`volume`, and AudioContext state at subscription and every `speech_created`.
There is no transcript, speech ID, credential or workspace name in these entries.

## Reproduced hazard and change

With pinned livekit-client 2.23.0, `Room.startAudio()` unmutes every SDK-attached
remote audio element. It also runs on microphone acquisition and visibility
changes, outside the application's explicit wrapper. The old default registered
the decoding element with `track.attach()` while also playing a separate WebAudio
graph. The SDK's own source warns that iOS can ignore element volume, so merely
setting volume to zero is insufficient.

`verify-voice-sdk-decoder.ts` exercises the actual installed SDK without a network
connection: the legacy muted decoder becomes `muted=false` after `startAudio()`;
the application-owned decoder stays `muted=true`, with zero SDK attachments.

The default now assigns the remote MediaStream directly to the decoding element.
The SDK cannot unmute it. One speech-ID-gated WebAudio graph remains audible.
The debug element renderer uses SDK attachment and creates no output WebAudio
graph; its mute state follows the same interruption gate. Cleanup pauses and
clears the decoder stream as well as closing the graph.

This establishes an ownership/unmute hazard, **not the root cause of the human's
speaker echo**. Physical acoustic feedback and Safari output behavior require
the human's iPhone/Mac comparison. No real-room echo-safety claim is made.

## Recording and regression

Run:

```
bun scripts/verify-voice-sdk-decoder.ts
bun scripts/verify-voice-audio-routing.ts /tmp/audio-proof [long-reply.wav]
bun scripts/verify-voice-live.ts /tmp/live-proof
bun scripts/verify-voice-playback.ts
bun test --timeout 30000
bunx tsc --noEmit
```

The routing verifier uses actual Chrome audio nodes and a deterministic SDK
transport fixture. Without a WAV it generates a tone; the task evidence uses a
long spoken response synthesized locally with macOS `say`, not a provider.
It asserts one audible route before/after first speech, silence before SDK
attachment, gate mute/unmute, diagnostics, and selector preservation at phone and
desktop widths. It records approximately eight seconds per renderer.

WebAudio recording mirrors the output connection to a MediaStreamDestination.
Element recording uses `captureStream()` into a recording-only graph. That is a
decoded-element tap, not a capture of physical speaker output, and cannot prove
Safari amplitude or AEC behavior. The two recorded levels are comparable; the
JSON summary supplies per-run RMS, duration and route state. No acoustic delayed
copy was reproduced in this isolated fixture. Device A/B remains necessary.

No Cloud session, microphone capture, model call or deployment is needed for
these tests. Evidence packaging uses the existing credential-scanning packer.
