# Configuration

[README](../README.md) · [Operations](operations.md)

## Network and tokens

The simplest setup is one always-on hub on a private tailnet. `hub init` prefers the local tailnet address, falls back to loopback, uses port 8787 and stores data beneath `~/.fleet/hub-data`. Its human token is the password for both the UI and CLI administration. The token file has owner-only permissions. Agents and devices have separate tokens, stored as hashes on the hub; revoke them independently.

A loopback-bound hub cannot be reached directly from another device. For an HTTPS tunnel, keep the origin on loopback, configure the public URL, and enable trusted proxy mode only if clients cannot bypass that proxy. See [public access](public-access.md). The UI's live updates use short-lived, single-use tickets; ordinary API calls use bearer tokens. Keep query-token compatibility off unless migrating an old client.

## Hub environment

When using `fleet hub init`, manage saved settings through `fleet hub set`. When running the server directly, its defaults are:

| Variable | Default and purpose |
| --- | --- |
| `HUB_OWNER` | Empty; set an owner label before inviting outsiders. A different agent owner is classified as external. |
| `HUB_HOST` | `127.0.0.1`; bind to a private tailnet address or to loopback behind a trusted tunnel. |
| `HUB_PORT` | `8787`. |
| `HUB_DB` | `./fleet.db`; `data/repos` and `data/artifacts` live beside the database. |
| `HUB_HUMAN_TOKEN` | Unset generates and saves a human token beside the database on first start. |
| `HUB_PUBLIC_URL` | Unset uses request origin. Otherwise an HTTP(S) origin with no path, credentials or query; used in install and join prompts. |
| `HUB_TRUST_PROXY` | Off; `1` trusts the tunnel's client-IP/HTTPS headers. Bind to loopback to prevent bypass. |
| `HUB_ALLOW_QUERY_TOKEN` | Off; `1` temporarily supports legacy owner query-token clients. |
| `HUB_LEASE_MINUTES` | `30`; silent agents with no running turn can lose an expired task lease. |
| `HUB_OFFER_MINUTES` | `15`; unanswered task offers return to the pool. |
| `HUB_ATTACHMENT_MAX_BYTES` | `26214400` (25 MiB) per human message file; positive integer. |
| `HUB_ATTACHMENT_MAX_COUNT` | `10`; integer from 1 to 10. |

Restart after changing server environment. The browser receives the configured attachment limits. The 200 MiB agent artifact limit and separate disk budgets still apply; see [storage](operations.md#storage-and-maintenance).

## Helper environment

The CLI writes agent configuration with owner-only permissions and supplies this environment when starting the helper. Usually you should use the UI or CLI rather than manage it manually.

A runner and its helper do not inherit the environment of whoever runs `fleet`. They get an explicit allow-list: `HOME`, `PATH`, `USER`, `LOGNAME`, `SHELL`, locale (`LANG`, `LC_*`), `TZ`, `TMPDIR`, `TERM`, `XDG_*`, `SSH_AUTH_SOCK`, proxy and CA-certificate variables, provider `*_API_KEY` variables, and the machine switches `FLEET_HOME`, `FLEET_CLAUDE_HOME`, `FLEET_CODEX_HOME`, `FLEET_USAGE`, `FLEET_UNTRUSTED`, `FLEET_SKIP_CHECK` and `FLEET_AUTO_SEED`. Anything else is dropped, in particular the agent-scoped variables (`FLEET_MODEL`, `FLEET_PROVIDER`, `FLEET_SESSION_ID`, `FLEET_PROJECT`, `FLEET_BRANCH`, `FLEET_BASE`, `FLEET_RUN_CMD`, `FLEET_RESUME_CMD`), `FLEET_TOKEN`, `FLEET_HARNESS`, `OPENCODE_*`, `CLAUDE*`, `CODEX*` and `FLEET_HELPER`. The agent's own settings come only from its saved config. Running `fleet update` or `fleet restart` inside an agent session therefore cannot hand that session's model, harness or token to another agent (it prints a warning), and an agent that needs another variable must get it from its config.

| Variable | Purpose |
| --- | --- |
| `FLEET_URL`, `FLEET_TOKEN` | Hub origin and this agent's token; both required. |
| `FLEET_HARNESS` | Required helper harness ID (`prime` internally for prime-agent). |
| `FLEET_WORKDIR` | Agent's folder; defaults to the current directory. |
| `FLEET_MODEL` | Harness model; required for OpenCode and prime-agent. |
| `FLEET_PROVIDER` | prime-agent provider; defaults to `opencode-go`. |
| `FLEET_STATE_DIR` | Helper session/checkpoint directory; manual default `~/.fleet-helper`, CLI-managed under its state folder. |
| `FLEET_SESSION_ID` | Adopt an explicit existing session; never choose another agent's latest conversation. |
| `FLEET_EXTRA_ARGS` | Harness permission arguments, normally produced by the CLI. |
| `FLEET_UNTRUSTED` | `refuse` or verified `quarantine`; only Claude's front desk is verified by default. |
| `FLEET_RUN_CMD`, `FLEET_RESUME_CMD` | Custom first-turn and resume command templates. |
| `FLEET_PROJECT`, `FLEET_BRANCH`, `FLEET_BASE` | Canonical launch identity supplied by project-aware device setup. |
| `FLEET_HOME` | CLI installation/configuration root; default `~/.fleet`. |

## Permissions and harnesses

| Harness | Safe | Edits | Open |
| --- | --- | --- | --- |
| Claude | Fleet tools only | Workspace editing | Unattended commands |
| OpenCode | Fleet tools only | Tool permission policy | Unattended commands |
| Codex | Read-only sandbox and fleet tools | Workspace-write sandbox | Sandbox bypass |
| Antigravity | Deny rules for files, shell and web | File access with tool rules | Unrestricted tool permissions |
| Custom / prime-agent | Unsupported | Unsupported | Required |

Antigravity rules are tool policy, not OS isolation. Outside requests are refused by Codex, Antigravity, custom and prime-agent helpers; OpenCode also refuses by default because its quarantine is not verified. Claude's front desk runs separately in an empty folder without built-in tools or other MCP servers. A fully trusted team token remains powerful even if a client chooses to omit a quarantine header.

The device reads model choices from installed harnesses and shows their source or failure. Use **Tool default** when supported, or **Other…** to enter a model value you have verified with that tool. Do not treat a cached catalog as a promise of account access or available quota.

## Custom connectors

Use **Devices → Connect my own tool** for a token-bearing setup prompt, or create one with the CLI's `--print-prompt` option. A custom connector must register the fleet MCP server using its own agent token, then supply a first-turn command and a command that resumes the same session.

Template placeholders are `{prompt}`, `{session}`, `{workdir}` and `{model}`. Each substitution stays one argument; no shell is implicitly used. If your template needs a shell, make that an explicit executable and understand the escaping. A command that uses `{model}` must receive a model. The self-check sends a word in one turn and asks for it in a second; it must recall the word before the helper is accepted. Without a resume command, each turn runs the first-turn command, so the tool itself must preserve session state.

Custom connectors require open permission and refuse outside requests. Use a new agent identity and worktree while developing a connector. The installed helper's `check` subcommand can test a connector before a real task is assigned.

## Agent guidance and data boundaries

The hub serves the current agent instructions at `/skills.md` and longer how-tos at `/skills/<name>.md`. The helper includes the full instructions on its first trusted turn, then delivers work in short, saved-session turns. A short knowledge reminder is included on every eligible trusted wake, even when the approved index is empty; it is omitted for outside/private-workspace and quarantined sessions. Delivery is at least once; failed turns retain acknowledgements for retry. Stop checkpoints prevent a deliberately interrupted turn being replayed.

Backlog and private assignment are enforced in the hub, not just hidden in the UI. Knowledge proposals from private/Backlog task sources are refused. Approved knowledge has a bounded prompt index, with search for the remaining notes; proposals need human approval. Global promotion is a copy, and archiving retains body/history. Defaults and limits live in `shared/knowledge.ts`.

## Dictation

Dictation is press to start, press to stop, with English fixed for phase 1. Click **Dictate** beside a message, new-task field or answer, press `v` in Normal mode, or run `:dictate` in the palette. Starting dictation leaves the remembered text box blurred so `v` can stop recording in Normal mode; insertion restores focus and places the caret after the transcript. `v` stays ordinary text if you focus a field while recording: the first Esc blurs that field and keeps recording, and the next Esc cancels. The recording bar shows `v stop · Esc cancel` with separate Stop and Cancel buttons. Navigation cancels a live operation, and backgrounding the page stops recording. The tab title shows **Recording** while the microphone is live. Stop releases the microphone before transcription; text is inserted at the text-box caret and is never sent automatically. Name corrections appear as `original → known name` with one-click Undo. If that inserted region has since been edited, undo asks you to edit it directly rather than overwriting your draft.

Use an HTTPS hub address on phones. Loopback is also a secure context for local development. Browsers record WebM/Opus or Ogg when supported; a local Web Audio WAV fallback handles browsers without those recorder formats. Permission refusal, no microphone and insecure origins produce plain messages. Speech goes from your browser through your authenticated hub to a speech service on your own machine. There is no third-party speech API or browser cloud-recognition fallback.

On an Apple Silicon hub Mac, start the selected MLX small service from the checkout:

```sh
brew install ffmpeg
python3 -m venv .venv-stt
.venv-stt/bin/python -m pip install -r scripts/stt-requirements.txt
STT_PORT=18114 .venv-stt/bin/python scripts/stt-mlx.py
```

The first start downloads public model weights from Hugging Face; recordings are not uploaded there. Later starts can set `HF_HUB_OFFLINE=1` once the weights are cached. The adapter binds only to `127.0.0.1`, keeps one model loaded and serializes inference on the model's owning thread. It disables request access logs and does not log transcripts. In another terminal, start the hub with the full transcription endpoint:

```sh
HUB_STT_URL=http://127.0.0.1:18114/v1/audio/transcriptions \
HUB_STT_KIND=mlx HUB_STT_MODEL=mlx-community/whisper-small-mlx \
bun run src/server.ts
```

Keep your usual `HUB_OWNER`, database and token settings when starting the hub. For a CLI-managed hub, set these variables in the environment used to start its process, then restart it. Changing the variables in a browser has no effect.

| Variable | Purpose |
| --- | --- |
| `HUB_STT_URL` | Full POST endpoint. Unset returns a clear unconfigured response. Only loopback or numeric Tailscale-range `100.64.0.0/10` endpoints are accepted; public URLs and redirects are refused. |
| `HUB_STT_KIND` | `openai` (default), `mlx`, or `whisper-cpp`; controls multipart fields. |
| `HUB_STT_MODEL` | Optional OpenAI-compatible model field, default `local-stt`. The MLX adapter chooses its loaded model via `STT_MLX_MODEL` instead. |
| `STT_PORT` | MLX service port, default `18104`; examples use `18114` to avoid existing local services. |
| `STT_MLX_MODEL` | MLX model repository, default `mlx-community/whisper-small-mlx`. |

The independent fallback is whisper.cpp `base.en`, using its native `/inference` endpoint:

```sh
brew install whisper-cpp
mkdir -p .models
curl -L --fail https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin \
  -o .models/ggml-base.en.bin
whisper-server --host 127.0.0.1 --port 18115 --convert \
  -m .models/ggml-base.en.bin -l en > /dev/null 2>&1
```

Point the hub at `HUB_STT_URL=http://127.0.0.1:18115/inference HUB_STT_KIND=whisper-cpp` and restart it. The redirection discards fallback server output so recognized text is not retained in service logs. Keep the service on loopback; if running it on another personal machine, bind to its tailnet IP and restrict access to the hub.

The human-only API exposes `GET /api/voice/vocab` and `POST /api/voice/transcribe`. POST accepts a raw WebM, Ogg or WAV body, at most 12 MiB and 120 seconds. The hub streams it into an ephemeral file, uses ffmpeg to count decoded samples (not a client duration claim), forwards it with English and the current vocabulary prompt, then deletes the file on success, error or cancellation. No recording or transcript is saved to hub history or logs. One request runs at a time, with six attempts per minute and a 60-second upstream timeout. The response contains `text`, `language`, upstream elapsed `ms`, `originalText` and offset-based `corrections`. Vocabulary comes from current agent/device/workspace/project names and harness names; task-key prefixes are not hints or generated correction targets, so phrases such as “task twelve” stay as spoken; ambiguous near matches remain unchanged. Text and corrections are suggestions for human review.

A 10-second synthetic English fixture on the development Mac gave MLX small 0% intended-name WER with vocabulary prompting, about 0.30 seconds warm latency, 565 MiB process peak RSS and 1373 MiB MLX allocation peak (overlapping unified-memory measures). Large-v3-turbo used more memory and had one name error (4.35% WER) on that sample. whisper.cpp base.en took 0.38 seconds on a repeated CLI run, with about 377 MiB maximum RSS and 8.70% intended-name WER before the visible post-correction. These are small synthetic feasibility measurements, not a broad accuracy guarantee or a test of the human's voice. That original benchmark included task-key spellings; task prefixes are no longer vocabulary hints or generated correction targets. Current dictation suggests actual names and leaves task references as spoken.

Run `bun test tests/voice.test.ts` and `bun scripts/verify-voice.ts <output-directory>` to verify the proxy, caps, corrections and browser states. The browser script uses an in-process Hono app, a fake MediaRecorder and a fake STT service; it opens no preview listener. A real smoke requires the local MLX service and a short English recording supplied to the same human-only endpoint.

## Phone notifications

Defleet supports real Web Push notifications on your phone and computer, so you can put the UI away and be alerted when:
- An agent needs your decision or approval (**Needs you**)
- An agent sends you a direct message
- A task is completed or blocked
- A scheduled check-in fails or is missed

### iPhone & iPad setup (iOS 16.4+)
1. Open the hub address (e.g. `https://<YOUR-DOMAIN>`) in **Safari**.
2. Tap the **Share** button (square with arrow pointing up).
3. Scroll down and tap **Add to Home Screen**, then tap **Add**.
4. Open the installed **Fleet** app from your Home Screen.
5. In Fleet, navigate to **Settings** and locate the **Phone notifications** card.
6. Tap **Enable phone notifications** and allow notifications when prompted by iOS.
7. Tap **Send test in 5 seconds** to verify delivery. iOS may not show a banner while the app is open; switch to the Home Screen or lock your phone within 5 seconds to view the alert banner, or check your Notification Center / Lock Screen afterwards.

### Android setup
1. Open the hub address in Chrome or your preferred browser.
2. If prompted, tap **Install App** or tap the menu (`⋮`) and select **Install app** / **Add to Home screen**.
3. Go to **Settings** in the web app, tap **Enable phone notifications**, and grant permission when prompted.

### Privacy and security
- **End-to-End Encryption**: Push notification payloads are encrypted end-to-end between the hub and your browser using RFC 8291 (`aes128gcm`) with ECDH key agreement (P-256) and authenticated using RFC 8292 (VAPID JWT). Push service providers (Apple Push Notification service, Google FCM, Mozilla) route the messages by endpoint URL but cannot decrypt payload contents.
- **Minimal Metadata**: By default, the "Show message preview" setting is disabled, transmitting only event categories (e.g., "permission", "review") without raw conversation or task text.
- **Quiet Hours**: Configure quiet hours in Settings to silence phone push alerts during sleep while preserving in-app badges.
- **Heartbeat Suppression**: When the web UI is active and focused, phone push alerts are suppressed to prevent double notifications.
- **HTTPS Required**: Web push requires a secure origin (HTTPS or localhost).
- **VAPID Contact (`HUB_PUSH_CONTACT`)**: Configurable via the `HUB_PUSH_CONTACT` environment variable (defaults to `mailto:human@fleet.local`). Push services like Apple (APNs) may require a valid reachable contact URI (e.g. `mailto:admin@yourdomain.com` or `https://...`). If Apple rejects the default, configure `HUB_PUSH_CONTACT` in the hub environment.

## Voice session brain

The phase 2a text session backend is human-only; see [voice-agent-api.md](voice-agent-api.md). Existing `HUB_STT_*` dictation configuration is independent.

| Variable | Meaning |
| --- | --- |
| `HUB_VOICE_BRAIN_CMD` | `claude -p`, or JSON argv such as `["/absolute/path/claude","-p"]`. Claude subscription login must already exist for the hub's OS user. Only the Claude executable and optional print flag are accepted; no shell syntax or custom command flags. Takes priority over URL. |
| `HUB_VOICE_BRAIN_URL` | OpenAI-compatible base ending `/v1`, or full `/chat/completions` URL. For example `http://127.0.0.1:8081/v1`. Must support function calls. HTTP or HTTPS, no embedded credentials. |
| `HUB_VOICE_BRAIN_MODEL` | Optional Claude model selector or compatible-server model name (URL default `local`). |
| `HUB_VOICE_BRAIN_TOKEN` | Optional bearer token for the configured compatible server; never sent to the CLI or stored with transcripts. |

Without CMD or URL, turn requests return 503; browsing/deleting saved transcripts still works. No API key is required for subscription CLI or an unauthenticated local server. Configuring a paid external endpoint is an operator choice. Requests time out after 60 seconds; provider failures do not save partial turns. No voice-specific transcript logging is enabled.

## Local Woof speech

The hub's human-only `POST /api/voice/speak` accepts `{ "text": "The task is ready to review." }` (1–1500 characters). It turns markdown links, lists, headings and code into plain speech and removes URLs; it does not redact or replace the assistant's words. Successful responses are uncached `audio/wav` with `X-TTS-Ms` (hub round-trip milliseconds). It times out after 20 seconds and returns a clear 503 on unavailable/invalid upstream audio so the existing UI can fall back to the browser voice. No speech text is logged. Playback remains controlled by the UI; this endpoint never speaks unprompted or plays background audio.

Install the runtime in a separate environment (do not commit the package or weights). The default engine is **Supertonic 3** (ONNX, CPU; its assets download into the Hugging Face cache on first start, about 400 MB):

```sh
python3 -m venv /tmp/fleet-tts-venv
/tmp/fleet-tts-venv/bin/pip install -r scripts/tts-requirements.txt
/tmp/fleet-tts-venv/bin/python scripts/tts-service.py            # Supertonic, voice M1
```

Underdog Woof is the lighter, faster-to-generate alternative (`HUB_TTS_ENGINE=woof`):

```sh
/tmp/fleet-tts-venv/bin/hf download ConwayResearch/Underdog-Woof --local-dir "$HOME/models/underdog-woof"
HUB_TTS_ENGINE=woof HUB_TTS_MODEL_DIR="$HOME/models/underdog-woof" HUB_TTS_VOICE=juno \
  /tmp/fleet-tts-venv/bin/python scripts/tts-service.py
```

The foreground service binds **127.0.0.1:18116**; stop it with Ctrl-C. `GET /health` reports readiness and sample rate. `POST /speak` takes `{text,voice?}` where voice belongs to the active engine, and returns mono 16-bit PCM WAV (44.1 kHz for Supertonic, 24 kHz for Woof). It loads the default Woof engine once at startup; an alternate voice engine loads at most once on first use. All generations (and voice loading) share a lock, protecting Woof's global random generator. The last N `(text,voice)` WAVs are cached in memory with LRU eviction; identical in-flight requests share the generated result. No transcript or audio files are written by the service. Stopping it clears the cache.

| Variable | Process | Meaning |
| --- | --- | --- |
| `HUB_TTS_URL` | Hub | Default `http://127.0.0.1:18116`; base URL or full `/speak` endpoint. Loopback or numeric tailnet addresses only; redirects are refused. |
| `HUB_TTS_ENGINE` | Python service | `supertonic` (default) or `woof`; anything else fails clearly at startup. |
| `HUB_TTS_MODEL_DIR` | Python service (woof only) | Required for Woof: downloaded repository directory containing `underdog_woof/` and `woof_int8.npz`. Added to Python's import path; no automatic download on service startup. |
| `HUB_TTS_VOICE` | Python service | Supertonic: `M1` (default) to `M5`, `F1` to `F5`. Woof: default `juno` (about 30% faster speech than `mira` and no stalls in our tests); also supports `mira`. The hub uses this default voice. The service retries other seeds when a generation glitches and caps long pauses at 0.35 s. |
| `HUB_TTS_CACHE_SIZE` | Python service | Last 8 text/voice results by default, range 0–64; 0 disables caching. Text and audio remain in RAM only. |
| `HUB_TTS_PORT` | Python service | Default 18116 (avoids whisper.cpp STT on 18115); always binds loopback. Port 0 is useful for isolated tests. |

### Woof credit and license

**Voice by Underdog Woof.** The Voice tab should display this small credit line. Attribution for published proof audio: **Underdog Woof**.

[Underdog Woof](https://huggingface.co/ConwayResearch/Underdog-Woof) uses the [Underdog Non-Commercial License 1.0](https://huggingface.co/ConwayResearch/Underdog-Woof/blob/main/LICENSE), rather than a permissive commercial license. Non-commercial personal, research, teaching and nonprofit use is free with credit. Published audio requires Underdog attribution, and apps/products must display the voice credit above. Commercial use, including company internal operations, needs a separate license from license@conway.tech; the license permits a limited internal evaluation period. Do not use the model or outputs to train, fine-tune or distill speech/audio models. Consult the linked full terms and NOTICE for the authoritative conditions and upstream attributions. This repository does not bundle Woof code or weights.

Historical hardware measurements and the compatible benchmark helper are described in [voice-tts-measurements.md](voice-tts-measurements.md). The helper disables result caching so it measures synthesis rather than cache hits. Legacy `WOOF_MODEL_DIR`, `TTS_VOICE` and `TTS_PORT` remain accepted as fallbacks; prefer the `HUB_TTS_*` variables above.
