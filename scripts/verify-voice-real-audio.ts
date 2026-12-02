// bun scripts/verify-voice-real-audio.ts [output-directory]
// Verification for AGEN-72: Smart-turn endpointing, patient pause merging, and reliable barge-in with real Chromium audio stream capture.
import { createRequire } from "node:module";
import { mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/voice-preview");
mkdirSync(output, { recursive: true });

const checks: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

// -------------------------------------------------------------
// Audio Synthesis Helpers
// -------------------------------------------------------------

function ensureBaselineAudioFile(): string {
  const synthPath = "/tmp/voice-test-real-audio.wav";
  if (existsSync(synthPath)) return synthPath;
  try {
    spawnSync("say", ["-o", "/tmp/voice-say.aiff", "What tasks are open in the fleet workspace right now?"]);
    spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "0.5", "/tmp/voice-sil05.wav"]);
    spawnSync("ffmpeg", ["-y", "-i", "/tmp/voice-say.aiff", "-ar", "48000", "-ac", "1", "/tmp/voice-say.wav"]);
    spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "1.0", "/tmp/voice-sil1.wav"]);
    spawnSync("ffmpeg", ["-y", "-i", "/tmp/voice-sil05.wav", "-i", "/tmp/voice-say.wav", "-i", "/tmp/voice-sil1.wav", "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]", "-map", "[out]", synthPath]);
    if (existsSync(synthPath)) return synthPath;
  } catch {}
  return "/tmp/rt/in.wav";
}

function ensurePauseMergeAudioFile(): string {
  const out = "/tmp/voice-pause-merge.wav";
  if (existsSync(out)) return out;
  spawnSync("say", ["-o", "/tmp/p1.aiff", "Can you check up on"]);
  spawnSync("ffmpeg", ["-y", "-i", "/tmp/p1.aiff", "-ar", "48000", "-ac", "1", "/tmp/p1.wav"]);
  spawnSync("say", ["-o", "/tmp/p2.aiff", "the workspace named fleet"]);
  spawnSync("ffmpeg", ["-y", "-i", "/tmp/p2.aiff", "-ar", "48000", "-ac", "1", "/tmp/p2.wav"]);
  spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "1.0", "/tmp/lead.wav"]);
  // Mid-sentence pause of 1.2s: strictly greater than the old 0.8s silence rule!
  spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "1.2", "/tmp/pause.wav"]);
  spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "2.0", "/tmp/trail.wav"]);
  spawnSync("ffmpeg", ["-y", "-i", "/tmp/lead.wav", "-i", "/tmp/p1.wav", "-i", "/tmp/pause.wav", "-i", "/tmp/p2.wav", "-i", "/tmp/trail.wav",
    "-filter_complex", "[0:a][1:a][2:a][3:a][4:a]concat=n=5:v=0:a=1[out]", "-map", "[out]", out]);
  return out;
}

function ensureBargeInTriggerAudioFile(): string {
  const out = "/tmp/voice-barge-in-trigger.wav";
  if (existsSync(out)) return out;
  spawnSync("say", ["-o", "/tmp/bi_speech.aiff", "Wait stop right there and listen to me"]);
  spawnSync("ffmpeg", ["-y", "-i", "/tmp/bi_speech.aiff", "-ar", "48000", "-ac", "1", "/tmp/bi_speech.wav"]);
  spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "2.0", "/tmp/bi_sil2.wav"]);
  spawnSync("ffmpeg", ["-y", "-i", "/tmp/bi_sil2.wav", "-i", "/tmp/bi_speech.wav", "-i", "/tmp/bi_sil2.wav",
    "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]", "-map", "[out]", out]);
  return out;
}

function ensureBargeInSilenceAudioFile(): string {
  const out = "/tmp/voice-barge-in-silence.wav";
  if (existsSync(out)) return out;
  spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "6.0", out]);
  return out;
}

function ensureAssistantClip(num: number, text: string): Buffer {
  const path = `/tmp/assistant-clip-${num}.wav`;
  if (!existsSync(path)) {
    spawnSync("say", ["-o", `/tmp/c${num}.aiff`, text]);
    spawnSync("ffmpeg", ["-y", "-i", `/tmp/c${num}.aiff`, "-ar", "44100", "-ac", "1", path]);
  }
  return Buffer.from(spawnSync("cat", [path]).stdout);
}

const baselineWav = ensureBaselineAudioFile();
const pauseMergeWav = ensurePauseMergeAudioFile();
const bargeInTriggerWav = ensureBargeInTriggerAudioFile();
const bargeInSilenceWav = ensureBargeInSilenceAudioFile();

const clip1Buffer = ensureAssistantClip(1, "Here is a short reply from the assistant.");
const clip2Buffer = ensureAssistantClip(2, "This is a medium length spoken answer with several words describing the status of your tasks.");
const clip3Buffer = ensureAssistantClip(3, "First sentence of the reply. The second sentence continues explaining the details of the agent fleet. Third sentence finishes.");

// -------------------------------------------------------------
// Test 1: Baseline Real Audio Stream Capture & Verification
// -------------------------------------------------------------
console.log("\n=== Test 1: Baseline Real Audio Stream Capture ===");

const browser1 = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${baselineWav}`,
  ],
});

try {
  const { app, hub, store } = createApp(":memory:", "preview-token", { hubOwner: "owner" });
  store.addAgent({ name: "codex-1", owner: "owner", device: "Mac", skills: [] });
  hub.humanCreateTask({ project: "agent-fleet", title: "Real audio voice test" });

  const context = await browser1.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ["microphone"],
  });

  const capturedUploads: { buffer: Buffer; contentType: string }[] = [];

  await context.route("**/*", async (route: any) => {
    const req = route.request();
    const url = new URL(req.url());

    if (url.pathname === "/api/events") {
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
    }
    if (url.pathname === "/api/voice/sessions" && req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [] }) });
    }
    if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
      capturedUploads.push({
        buffer: req.postDataBuffer() ?? Buffer.alloc(0),
        contentType: req.headers()["content-type"] || "",
      });
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ text: "What tasks are open in fleet?", endOfTurn: { probability: 0.95, complete: true } }),
      });
    }
    if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sessionId: "sess-real-audio",
          reply: "There are two open tasks in the fleet workspace.",
          toolCalls: [],
          timings: { thinkMs: 80 },
        }),
      });
    }

    const res = await app.fetch(
      new Request(req.url(), {
        method: req.method(),
        headers: req.headers(),
        body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer(),
      }),
    );
    await route.fulfill({
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: Buffer.from(await res.arrayBuffer()),
    });
  });

  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem("fleet-tour-done", "1");
    localStorage.setItem("fleet-human-token", "preview-token");
    localStorage.setItem("token", "preview-token");
    localStorage.setItem("fleet-voice-preferences", JSON.stringify({ transport: "classic", interruption: "headphones" }));
    const sy: any = window.speechSynthesis;
    (window as any).__spoken = [];
    if (sy) {
      sy.speak = (u: any) => {
        (window as any).__spoken.push(u.text);
        setTimeout(() => u.onend && u.onend(new Event("end")), 600);
      };
    }
  });

  await page.goto("https://fleet.test/?token=preview-token#/voice");
  await page.locator("#voice-actions-row").waitFor();
  await page.locator("#voice-conversation-btn").click();

  await page.waitForFunction(
    () => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you",
    null,
    { timeout: 25000 },
  );
  check("Real-audio: Speech onset detected via real audio stream (Listening -> Hearing you)", true);

  await page.waitForFunction(
    () => {
      const s = document.getElementById("voice-state-label")?.textContent?.trim();
      return s === "Speaking" || s === "Listening" || (window as any).__spoken?.length > 0;
    },
    null,
    { timeout: 25000 },
  );

  check("Real-audio: Hands-free completed at least 1 turn", capturedUploads.length >= 1, `uploads=${capturedUploads.length}`);

  for (let i = 0; i < capturedUploads.length; i++) {
    const up = capturedUploads[i];
    check(`Real-audio: Upload ${i} Content-Type is audio/wav`, up.contentType.includes("audio/wav"), up.contentType);

    const tempFile = resolve(output, `real-upload-${i}.wav`);
    writeFileSync(tempFile, up.buffer);

    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=sample_rate,channels:format=duration,format_name", "-of", "json", tempFile]);
    const probeExit = probe.status === 0;
    let duration = 0;
    let format = "";
    let sampleRate = 0;
    let channels = 0;
    if (probeExit) {
      try {
        const info = JSON.parse(probe.stdout.toString());
        duration = Number(info.format?.duration || 0);
        format = String(info.format?.format_name || "");
        sampleRate = Number(info.streams?.[0]?.sample_rate || 0);
        channels = Number(info.streams?.[0]?.channels || 0);
      } catch {}
    }
    const decodesOk = probeExit && format.includes("wav") && duration >= 1.0 && duration <= 15.0;
    const durationReasonable = duration >= 1.0 && duration <= 15.0;
    check(`Real-audio: Upload ${i} decodes with ffprobe (duration 1..15s)`, decodesOk, `exit=${probe.status}, format=${format}, duration=${duration.toFixed(2)}s`);
    check(`Real-audio: Upload ${i} is 16 kHz mono PCM16`, sampleRate === 16000 && channels === 1, `sampleRate=${sampleRate}, channels=${channels}`);
    check(`Real-audio: Upload ${i} speech clip duration reasonable`, durationReasonable, `duration=${duration.toFixed(2)}s`);

    const detect = spawnSync("ffmpeg", ["-i", tempFile, "-af", "volumedetect", "-f", "null", "/dev/null"]);
    const stderr = detect.stderr.toString();
    const match = stderr.match(/mean_volume:\s*([\d.-]+)\s*dB/);
    const meanVolume = match ? Number(match[1]) : -999;
    check(`Real-audio: Upload ${i} contains speech (mean_volume > -50 dB)`, meanVolume > -50, `mean_volume=${meanVolume} dB`);
  }

  await page.close();
  store.db.close();
  rmSync(hub.dataDir, { recursive: true, force: true });
} finally {
  await browser1.close();
}

// -------------------------------------------------------------
// Test 2: Smart-Turn Endpointing: Mid-Sentence Pause Merged into One Turn
// -------------------------------------------------------------
console.log("\n=== Test 2: Smart-Turn Endpointing & Pause Merging (pause > 0.8s) ===");

const browser2 = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${pauseMergeWav}`,
  ],
});

try {
  const { app, hub, store } = createApp(":memory:", "preview-token", { hubOwner: "owner" });
  store.addAgent({ name: "codex-1", owner: "owner", device: "Mac", skills: [] });

  const context = await browser2.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ["microphone"],
  });

  let judgeRequestCount = 0;
  const turnDispatches: any[] = [];
  let holdingStateSeen = false;
  let holdingTranscriptSeen = false;

  await context.route("**/*", async (route: any) => {
    const req = route.request();
    const url = new URL(req.url());

    if (url.pathname === "/api/events") {
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
    }
    if (url.pathname === "/api/voice/sessions" && req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [] }) });
    }
    if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
      judgeRequestCount++;

      if (judgeRequestCount === 1) {
        // First 400ms pause: incomplete turn
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            text: "Can you check up on",
            endOfTurn: { probability: 0.15, complete: false },
          }),
        });
      } else {
        // Second 400ms pause: turn complete with merged text
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            text: "Can you check up on the workspace named fleet",
            endOfTurn: { probability: 0.95, complete: true },
          }),
        });
      }
    }
    if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
      const data = JSON.parse(req.postData() || "{}");
      turnDispatches.push(data);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sessionId: "sess-pause-merge",
          reply: "The fleet workspace has two tasks in progress.",
          toolCalls: [],
          timings: { thinkMs: 120 },
        }),
      });
    }

    const res = await app.fetch(
      new Request(req.url(), {
        method: req.method(),
        headers: req.headers(),
        body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer(),
      }),
    );
    await route.fulfill({
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: Buffer.from(await res.arrayBuffer()),
    });
  });

  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem("fleet-tour-done", "1");
    localStorage.setItem("fleet-human-token", "preview-token");
    localStorage.setItem("token", "preview-token");
    localStorage.setItem("fleet-voice-preferences", JSON.stringify({ transport: "classic", interruption: "headphones" }));
  });

  await page.goto("https://fleet.test/?token=preview-token#/voice");
  await page.locator("#voice-actions-row").waitFor();
  await page.locator("#voice-conversation-btn").click();
  await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

  // 1. First half of speech: "Can you check up on"
  await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
  await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
  await new Promise((r) => setTimeout(r, 450));
  // Pause begins: energy drops to ambient
  await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));

  // Verify transition to holding state on incomplete turn (after 400ms pause)
  await page.waitForFunction(
    () => {
      const label = document.getElementById("voice-state-label")?.textContent?.trim();
      const statusEl = document.querySelector(".voice-pending-group .voice-turn-status")?.textContent?.trim();
      const textEl = document.querySelector(".voice-pending-group .voice-user-bubble")?.textContent?.trim();
      if (label === "Waiting for you to finish" || statusEl === "Waiting for you to finish") {
        return textEl && textEl.includes("Can you check up on");
      }
      return false;
    },
    null,
    { timeout: 15000 },
  );
  holdingStateSeen = true;
  holdingTranscriptSeen = true;

  check("Smart-turn: Transitioned to 'Waiting for you to finish' holding state on incomplete turn", holdingStateSeen);
  check("Smart-turn: Pending transcript bubble displays partial text during holding", holdingTranscriptSeen);

  // Take holding screenshot
  await page.screenshot({ path: resolve(output, "voice-endpoint-holding-desktop-light.png") });

  // Mid-sentence pause: wait 800ms more (total pause = 1200ms, strictly > 800ms old silence rule!)
  await new Promise((r) => setTimeout(r, 800));

  // 2. Speech resumes into SAME utterance: "the workspace named fleet"
  await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
  await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
  await new Promise((r) => setTimeout(r, 450));
  // Speech finishes, pause begins
  await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));

  // Wait for turn completion after speech resumes
  await page.waitForFunction(
    () => {
      const turns = document.querySelectorAll(".voice-turn-group:not(.voice-pending-group)");
      return turns.length >= 1;
    },
    null,
    { timeout: 15000 },
  );

  check("Smart-turn: Exactly ONE turn dispatched to model across 1.2s pause", turnDispatches.length === 1, `turnCount=${turnDispatches.length}`);
  check(
    "Smart-turn: Dispatched turn contains both speech halves merged",
    turnDispatches[0]?.text?.includes("Can you check up on") && turnDispatches[0]?.text?.includes("the workspace named fleet"),
    `dispatchedText="${turnDispatches[0]?.text}"`,
  );

  await page.close();
  store.db.close();
  rmSync(hub.dataDir, { recursive: true, force: true });
} finally {
  await browser2.close();
}

// -------------------------------------------------------------
// Test 3: Reliable Barge-In Trigger & Diagnostics Toggle
// -------------------------------------------------------------
console.log("\n=== Test 3: Reliable Barge-In Trigger & Diagnostics ===");

const browser3 = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${bargeInTriggerWav}`,
  ],
});

try {
  const { app, hub, store } = createApp(":memory:", "preview-token", { hubOwner: "owner" });
  store.addAgent({ name: "codex-1", owner: "owner", device: "Mac", skills: [] });

  const context = await browser3.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ["microphone"],
  });

  await context.route("**/*", async (route: any) => {
    const req = route.request();
    const url = new URL(req.url());

    if (url.pathname === "/api/events") {
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
    }
    if (url.pathname === "/api/voice/sessions" && req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [] }) });
    }
    if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ text: "Tell me about the fleet", endOfTurn: { probability: 0.95, complete: true } }),
      });
    }
    if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sessionId: "sess-barge-in-trigger",
          reply: "This is a long reply designed to test reliable barge-in while playback is actively occurring.",
          toolCalls: [],
        }),
      });
    }
    if (url.pathname === "/api/voice/speak" && req.method() === "POST") {
      return route.fulfill({
        status: 200,
        contentType: "audio/wav",
        body: clip3Buffer,
      });
    }

    const res = await app.fetch(
      new Request(req.url(), {
        method: req.method(),
        headers: req.headers(),
        body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer(),
      }),
    );
    await route.fulfill({
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: Buffer.from(await res.arrayBuffer()),
    });
  });

  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem("fleet-tour-done", "1");
    localStorage.setItem("fleet-human-token", "preview-token");
    localStorage.setItem("token", "preview-token");
    localStorage.setItem("fleet-voice-preferences", JSON.stringify({ transport: "classic", interruption: "headphones" }));
  });

  await page.goto("https://fleet.test/?token=preview-token#/voice");
  await page.locator("#voice-actions-row").waitFor();

  // Turn on diagnostics toggle
  const diagToggle = page.locator("#voice-diag-toggle");
  await diagToggle.check();
  check("UI: Diagnostics toggle checked in live options", await diagToggle.isChecked());

  await page.locator("#voice-conversation-btn").click();
  await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

  // Trigger quick prompt so assistant starts playback while mic is still in 0s..2s silence
  await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
  await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
  await new Promise((r) => setTimeout(r, 450));
  await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));

  // Wait until Speaking state begins
  await page.waitForFunction(
    () => document.getElementById("voice-state-label")?.textContent?.trim() === "Speaking",
    null,
    { timeout: 15000 },
  );

  // Verify visible diagnostics line while speaking
  const diagLine = page.locator("#voice-barge-in-diagnostics");
  await diagLine.waitFor({ state: "visible", timeout: 5000 });
  const diagText = await diagLine.innerText();
  check(
    "UI: Diagnostics line visible during speaking: Mic, Echo, Thresh",
    diagText.includes("Mic:") && diagText.includes("Echo:") && diagText.includes("Thresh:"),
    `diagText="${diagText}"`,
  );

  // Verify manual Interrupt button visible
  const interruptBtn = page.locator("#voice-interrupt-btn");
  check("UI: Manual Interrupt button visible during speaking", await interruptBtn.isVisible());

  // Capture speaking screenshot with diagnostics and Interrupt button
  await page.screenshot({ path: resolve(output, "voice-endpoint-speaking-diag-phone-light.png") });

  // Wait for speech to trigger barge-in: transitions from Speaking back to Hearing you
  const speechStartTime = Date.now();
  await page.waitForFunction(
    () => {
      const label = document.getElementById("voice-state-label")?.textContent?.trim();
      return label === "Hearing you";
    },
    null,
    { timeout: 15000 },
  );
  const bargeInElapsedMs = Date.now() - speechStartTime;

  check(
    "Barge-in: User speech triggered barge-in (Speaking -> Hearing you)",
    true,
    `detected within window (~${bargeInElapsedMs}ms)`,
  );

  await page.close();
  store.db.close();
  rmSync(hub.dataDir, { recursive: true, force: true });
} finally {
  await browser3.close();
}

// -------------------------------------------------------------
// Test 4: Reliable Barge-In Non-Trigger (3 Different Clips)
// -------------------------------------------------------------
console.log("\n=== Test 4: Reliable Barge-In Non-Trigger Across 3 Clips ===");

const browser4 = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${bargeInSilenceWav}`,
  ],
});

try {
  const clips = [
    { num: 1, name: "Short clip", buffer: clip1Buffer },
    { num: 2, name: "Medium clip", buffer: clip2Buffer },
    { num: 3, name: "Multi-sentence clip", buffer: clip3Buffer },
  ];

  for (const c of clips) {
    const { app, hub, store } = createApp(":memory:", "preview-token", { hubOwner: "owner" });
    store.addAgent({ name: "codex-1", owner: "owner", device: "Mac", skills: [] });

    const context = await browser4.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["microphone"],
    });

    await context.route("**/*", async (route: any) => {
      const req = route.request();
      const url = new URL(req.url());

      if (url.pathname === "/api/events") {
        return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
      }
      if (url.pathname === "/api/voice/sessions" && req.method() === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [] }) });
      }
      if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ text: "Tell me about clip " + c.num, endOfTurn: { probability: 0.95, complete: true } }),
        });
      }
      if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            sessionId: "sess-clip-" + c.num,
            reply: "Assistant reply text for clip " + c.num,
            toolCalls: [],
          }),
        });
      }
      if (url.pathname === "/api/voice/speak" && req.method() === "POST") {
        return route.fulfill({
          status: 200,
          contentType: "audio/wav",
          body: c.buffer,
        });
      }

      const res = await app.fetch(
        new Request(req.url(), {
          method: req.method(),
          headers: req.headers(),
          body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer(),
        }),
      );
      await route.fulfill({
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: Buffer.from(await res.arrayBuffer()),
      });
    });

    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem("fleet-tour-done", "1");
      localStorage.setItem("fleet-human-token", "preview-token");
      localStorage.setItem("token", "preview-token");
      localStorage.setItem("fleet-voice-preferences", JSON.stringify({ transport: "classic", interruption: "headphones" }));
    });

    await page.goto("https://fleet.test/?token=preview-token#/voice");
    await page.locator("#voice-actions-row").waitFor();
    await page.locator("#voice-conversation-btn").click();
    await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

    // Simulate speech onset to trigger turn
    await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
    await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
    await new Promise((r) => setTimeout(r, 450));
    await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));

    // Wait until Speaking state begins
    await page.waitForFunction(
      () => document.getElementById("voice-state-label")?.textContent?.trim() === "Speaking",
      null,
      { timeout: 15000 },
    );

    // Assert playback completes without false barge-in trigger (Speaking -> Listening)
    await page.waitForFunction(
      () => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening",
      null,
      { timeout: 15000 },
    );

    check(`Barge-in Non-trigger: ${c.name} finished completely without false trigger`, true);

    await page.close();
    store.db.close();
    rmSync(hub.dataDir, { recursive: true, force: true });
  }
} finally {
  await browser4.close();
}

// Explicit test suite note requirement:
console.log("\n--------------------------------------------------------------------------------");
console.log("NOTE: You cannot test real speakers/echo with synthetic capture: say so explicitly");
console.log("and keep the thresholds in one named constants block (ui/voice-endpoint.js) for easy tuning.");
console.log("--------------------------------------------------------------------------------\n");

// -------------------------------------------------------------
// Test 5: Visual Previews Across Themes & Viewports
// -------------------------------------------------------------
console.log("=== Test 5: Capturing Visual Previews (390px & 1440px in Light & Dark) ===");

const browser5 = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${bargeInSilenceWav}`,
  ],
});

try {
  const configs = [
    { theme: "light", width: 1440, height: 900, device: "desktop" },
    { theme: "dark", width: 1440, height: 900, device: "desktop" },
    { theme: "light", width: 390, height: 844, device: "phone" },
    { theme: "dark", width: 390, height: 844, device: "phone" },
  ];

  for (const cfg of configs) {
    const { app, hub, store } = createApp(":memory:", "preview-token", { hubOwner: "owner" });
    store.addAgent({ name: "codex-1", owner: "owner", device: "Mac", skills: [] });

    const context = await browser5.newContext({
      viewport: { width: cfg.width, height: cfg.height },
      permissions: ["microphone"],
    });

    let judgeCount = 0;

    await context.route("**/*", async (route: any) => {
      const req = route.request();
      const url = new URL(req.url());

      if (url.pathname === "/api/events") {
        return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
      }
      if (url.pathname === "/api/voice/sessions" && req.method() === "GET") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: [] }) });
      }
      if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
        judgeCount++;
        if (judgeCount === 1) {
          // Incomplete for holding screenshot
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ text: "Checking status of the workspace", endOfTurn: { probability: 0.1, complete: false } }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ text: "Checking status of the workspace", endOfTurn: { probability: 0.95, complete: true } }),
        });
      }
      if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            sessionId: "sess-preview",
            reply: "All agents are idle and no errors are present.",
            toolCalls: [],
          }),
        });
      }
      if (url.pathname === "/api/voice/speak" && req.method() === "POST") {
        return route.fulfill({
          status: 200,
          contentType: "audio/wav",
          body: clip2Buffer,
        });
      }

      const res = await app.fetch(
        new Request(req.url(), {
          method: req.method(),
          headers: req.headers(),
          body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer(),
        }),
      );
      await route.fulfill({
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: Buffer.from(await res.arrayBuffer()),
      });
    });

    const page = await context.newPage();
    await page.addInitScript(({ theme }: { theme: string }) => {
      localStorage.setItem("fleet-tour-done", "1");
      localStorage.setItem("fleet-human-token", "preview-token");
      localStorage.setItem("token", "preview-token");
      localStorage.setItem("fleet-theme", theme);
      localStorage.setItem("fleet-voice-preferences", JSON.stringify({ transport: "classic", interruption: "headphones" }));
    }, { theme: cfg.theme });

    await page.goto("https://fleet.test/?token=preview-token#/voice");
    await page.locator("#voice-actions-row").waitFor();

    // Enable diagnostics
    await page.locator("#voice-diag-toggle").check();

    // Start conversation
    await page.locator("#voice-conversation-btn").click();
    await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

    // 1. Trigger holding state
    await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
    await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
    await new Promise((r) => setTimeout(r, 450));
    await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));

    await page.waitForFunction(
      () => document.getElementById("voice-state-label")?.textContent?.trim() === "Waiting for you to finish",
      null,
      { timeout: 10000 },
    );
    const shotHolding = resolve(output, `voice-preview-${cfg.device}-${cfg.theme}-holding.png`);
    await page.screenshot({ path: shotHolding });
    check(`Preview captured: ${cfg.device} ${cfg.theme} holding`, existsSync(shotHolding), shotHolding);

    // 2. Trigger completion to Speaking state
    await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
    await new Promise((r) => setTimeout(r, 450));
    await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));

    // Wait for speaking state
    await page.waitForFunction(
      () => document.getElementById("voice-state-label")?.textContent?.trim() === "Speaking",
      null,
      { timeout: 15000 },
    );

    // Ensure diagnostics text is present
    await page.waitForFunction(
      () => {
        const text = document.getElementById("voice-barge-in-diagnostics")?.textContent || "";
        return text.includes("Mic:") && text.includes("Echo:") && text.includes("Thresh:");
      },
      null,
      { timeout: 5000 },
    );

    const shotSpeaking = resolve(output, `voice-preview-${cfg.device}-${cfg.theme}-speaking.png`);
    await page.screenshot({ path: shotSpeaking });
    check(`Preview captured: ${cfg.device} ${cfg.theme} speaking`, existsSync(shotSpeaking), shotSpeaking);

    await page.close();
    store.db.close();
    rmSync(hub.dataDir, { recursive: true, force: true });
  }
} finally {
  await browser5.close();
}

let failed = 0;
for (const c of checks) {
  if (!c.ok) failed++;
}
console.log(`\n========================================`);
console.log(`${checks.length} checks, ${failed} failed. Uploads in ${output}`);
console.log(`========================================\n`);

process.exit(failed ? 1 : 0);
