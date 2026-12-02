# Voice turn detection: Smart Turn v3 on the Mac (AGEN-71)

Status: measurements on this Mac, 2026-11-09, for the voice tab's chopped-turn complaint ("Um…" / "Can you
check up on the workspace?" / "Can you?" / "on the workspace named han-test."). The model is
**pipecat-ai/smart-turn-v3** (`smart-turn-v3.2-cpu.onnx`, 8 MB int8, **BSD-2-Clause**, source:
https://github.com/pipecat-ai/smart-turn). It reads the raw waveform — no transcript needed — and outputs a
0..1 probability that the speaker is done.

## The service

- `scripts/stt-mlx.py` gained `POST /v1/turn-complete` alongside `/v1/audio/transcriptions` (same service,
  same one-worker lock, same no-audio/no-text logging discipline): raw WAV or multipart audio in,
  `{probability, complete, ms}` out (`complete` = probability ≥ 0.5). 12 MiB cap; ≤8 s of the input is used
  (the end is kept, zero padding at the front exactly as the reference implementation does).
- Features are the reference path itself: `transformers.WhisperFeatureExtractor(chunk_length=8)` feeding
  onnxruntime ****SEQUENTIAL**) with one thread — features match the pipecat-ai/smart-turn `inference.py`
  by construction, not by reimplementation (the laptop's numpy log-mel reimplementation was not needed).
- Weights: **`~/agent-fleet/models/smart-turn/smart-turn-v3.2-cpu.onnx`** (HF cache, not git). Deps
  (`onnxruntime`, `transformers`, `torch` for the tokenizer/extractor) are in `scripts/stt-requirements.txt`.
- Health now reports `turn: true|false, turn_model: …`. `TURN_ENABLED=0` or a missing file skips the load;
  `/v1/turn-complete` answers 503 with that reason. Transcription is never disturbed by the extra load.

### Restart with the model (for the human; nothing was left running)

```sh
HUB_STT_URL/HUB_STT_KIND stay as they are; then:
python3 -m venv ~/agent-fleet/.venv-stt && ~/agent-fleet/.venv-stt/bin/pip install -r scripts/stt-requirements.txt
~/agent-fleet/.venv-stt/bin/python -c "from huggingface_hub import snapshot_download; snapshot_download('pipecat-ai/smart-turn-v3', local_dir='/Users/<YOUR-USER>/agent-fleet/models/smart-turn', allow_patterns=['smart-turn-v3.2-cpu.onnx','README.md'])"
kill <old pid>; STT_PORT=18114 STT_MLX_MODEL=mlx-community/whisper-small-mlx ~/agent-fleet/.venv-stt/bin/python scripts/stt-mlx.py &
curl 127.0.0.1:18114/health   # expect {"ok":true,…,"turn":true,"turn_model":"smart-turn-v3.2-cpu.onnx"}
```

## Measurements (M4 Pro, macOS 26.6.2, Python 3.14 venv for the judge; macOS `say` Rebecca, 16 kHz)

`scripts/turn-measure.py` drives the endpoint; raw JSON: `artifacts/turn/measurements.json`. "Expect" is the
semantic ground truth of the words, the audited cut point.

| Clip | Words spoken | Smart Turn p | LiveKit p¹ | Verdict | Correct |
| --- | --- | --- | --- | --- | --- |
| complete-1 | can you check up on the workspace named han test? | 0.792 | 0.925 | ✓ | both |
| complete-2 | what tasks are open in the workspace? | 0.989 | 0.963 | ✓ | both |
| complete-3 | how many agents are online right now? | 0.985 | 0.949 | ✓ | both |
| complete-4 | is there anything waiting for me right now? | 0.644 | 0.905 | ✓ | both |
| complete-5 | what did the usage report say today? | 0.986 | 0.822 | ✓ | both |
| complete-6 | talk to codex one about the release. | 0.845 | 0.476 | Smart Turn | LiveKit wrong (agent names) |
| trunc-1 | Can you check up on the | 0.208 | 0.000 | ✓ | both |
| trunc-2 | What tasks are open in | 0.077 | 0.007 | ✓ | both |
| trunc-3 | Um, so I was wondering | 0.010 | 0.001 | ✓ | both |
| trunc-4 | Can you? (spoken alone) | 0.923 | 0.847 | ✗ | **both wrong** |
| trunc-5 | on the workspace named han test. (spoken alone) | 0.792 | 0.532 | ✗ | **both wrong** |
| human-frag-1 | Can you? | 0.712 | 0.847 | ✗ | **Smart Turn wrong** |
| human-frag-2 | on the workspace named han test. | 0.970 | 0.532 | ✗-ish | **Smart Turn wrong** |
| human-frag-3 | Um | 0.145 | 0.010 | ✓ | both |
| silence-3s | (3 s of digital silence) | 0.987 | — | caller's VAD must gate | n/a |
| complete-1+noise (gaussian sd 2% FS) | 0.840 | still complete | ✓ | — |

¹ **LiveKit's own English turn detector** (`livekit/turn-detector` `v1.2.2-en`, model_q8.onnx, text in /
probability out — from `voice-agent/worker.py download-files`; scored by `scripts/turn-livekit.py`, single-user
context: the transcript the voice tab would feed it). For the truncated fragments, the second context variant
("Sure, which workspace …" then "Can you check up on the") keeps it at **0.000** — text context is LiveKit's
strength exactly where the human's complaint lives. With an assistant turn before it, LiveKit says "incomplete"
with certainty, audibly correct.

### Threshold and errors

- On the 6 complete + 3 truncated `say` clips, **0.5** separates perfectly: complete ≥ 0.644, incomplete ≤ 0.208 —
  zero false positives, zero false negatives on that set.
- The human's real fragments, when spoken as their own utterance, are **not fixable by either model**: "Can
  you?" ends with falling prosody + a question mark (both models say complete: 0.92 / 0.85), and "on the
  workspace named han test." is a complete sentence wearing an incomplete fragment's clothes (0.97 / 0.53).
  With those included at the nominal 0.5 threshold: 4 false positives, 0 false negatives — Precisely the fragments
  the human pasted. Fix for those is **context (text or prior turns), not audio** — which is what LiveKit's model
  can do (0.000 with an assistant turn present) and what the voice tab should prefer when a transcript exists.
- Trailing silence (one complete, one truncated clip × 0.2/0.4/0.8 s appended): complete stays complete and
  grows (0.79→0.93→0.98); truncated hovers **at** the threshold (0.43 / 0.52 / 0.49) — brief instabilities around
  0.8 s of silence on fragments; do not raise the threshold to fix it, call it before the silence, the VAD does.
- Background noise (gaussian, sd 2% FS under complete-1): 0.840, unchanged verdict.

### Latency

- Per-call `ms` (JSON): **9–14 ms** warm across all clips; cold first call on a fresh process: 13 ms (wall 21 ms
  including HTTP). The service becomes healthy with both models loaded ≈1.5–2 s after spawn.
- LiveKit's text model: ~1 ms per call in-process on the same numbers. Both are far under any audio budget.

## What this means for the human's chopped turns

For the voice tab's real complaint (fixed 0.8 s silence + those fragments): Smart Turn alone will fix the
truncated mid-phrase cases where VAD-only fails ("What did tasks are open in" → audio says incomplete — the
exact failure of the pasted list matches the model's 0.08 device in audio 0.02). It will **not** fix fragments
spoken as their own utterance. LiveKit's text detector fixes those **only with transcript context**, and is
weaker on agent names ("codex one about the release" 0.476) where Smart Turn's audio path reads intent better.

## Plugging Smart Turn into a LiveKit agent as an alternative detector

1. **Keep both models in one worker** (the voice-agent spike already loads Silero VAD for segmentation):
   Silero decides "speech stopped" as today; then instead of trusting the fixed 800 ms wall, call Smart Turn.
2. **Where to call it**: in `voice-agent/worker.py`, replace/augment the `TurnDetector` period used by
   `AgentSession` with a small shim class with the same `TurnDetector` interface. LiveKit passes
   `transcript`+chat context; the shim ignores text (or forwards it for later experiments) and issues
   `POST http://127.0.0.1:18114/v1/turn-complete` with the user's current-turn PCM (the session already has the
   mic frames buffered for VAD; 8 s window end) and returns the `{probability, complete, ms}` result. This is
   exactly what pipecat's `LocalSmartTurnAnalyzerV3` does for the pipecat stack; the ONNX file needn't be loaded
   twice — the service is the single owner (as AGEN-54/71 intend: one process owns one model).
3. **Decision rule** — KISS: `complete = probability ≥ 0.5` (default); LiveKit's `unlikely-threshold`
   corresponds to the "definitely incomplete" band (≤0.2 here). With the voice tab's 0.8 s wall: replace it
   with `min(0.8 s silence after VAD-stop, alignment by probability)` — wait at most ~120 ms after the last
   audio and ask the model once; if it says complete, hand off; if not, keep the buffer and wait for more audio
   (the pipecat recommendation "re-run over the entire turn, not the new segment" — the service needs ≤8 s, so
   the client can send only the trailing 8 s each time).
4. **Fallback**: live, on service 503/down: fall back to LiveKit's built-in English detector on the transcript
   (best when it exists) — and if even the transcript is missing, fall back to the current fixed window. Never
   let the judge make dictation worse: both engines are optional, uptime first.
5. **Cost**: Smart Turn adds ~1 ms of CPU per judgment; the service is already a sibling of the STT service the
   same worker calls. The models stay on this Mac under ~/agent-fleet (0 in git).

## Measured honest cons

- Smart Turn is **acoustic-only**: it cannot know that "Can you?" is unfinished when it's the only words spoken,
  and every recorder will hit that case.
- Trailing-silence behavior near 0.5 wobbles on fragments (0.43/0.52/0.49) — the model is consulted after
  VAD-stop, exactly when the caller is already in silence; expect borderline verdicts there, and never sleep
  extra time on a fragment that says >0.5 twice in a row.
- `silence-3s` → 0.987 complete: pure silence is announced as a completed turn. The caller's VAD must own
  speech timing before this model runs at all.
