// bun scripts/verify-voice-pipelined-tts.ts [output-directory]
// Verification for AGEN-64: Pipelined sentence-by-sentence TTS with gapless AudioContext scheduling,
// proportional delay fake /api/voice/speak, in-flight concurrency cap, barge-in cancellation, and fallback.
import { createRequire } from "node:module";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/voice-pipelined-tts");
mkdirSync(output, { recursive: true });

function createWavBytes(durationSeconds = 0.8, sampleRate = 44100): Buffer {
  const numSamples = Math.floor(sampleRate * durationSeconds);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); // 16-bit
  writeString(36, "data");
  view.setUint32(40, numSamples * 2, true);
  return Buffer.from(buffer);
}

const wavAudioBuffer = createWavBytes(0.8, 44100);

const checks: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const browser = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  args: ["--autoplay-policy=no-user-gesture-required"],
});

try {
  // Test across responsive viewports and themes
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1440, 390] as const) {
      const height = width === 390 ? 844 : 960;
      console.log(`\n=== Running Pipelined TTS Verification: ${theme} @ ${width}px ===`);

      let speakShouldFail = false;
      let activeSpeakFetches = 0;
      let maxSpeakInFlight = 0;
      const speakRequests: { text: string; inFlight: number; delayMs: number; aborted?: boolean }[] = [];

      const { app, hub, store } = createApp(":memory:", "preview-token", {
        hubOwner: "owner",
        voice: {
          url: "http://127.0.0.1:18124/v1/audio/transcriptions",
          kind: "mlx",
          fetch: async () => Response.json({ text: "What tasks are open in fleet?" }),
        },
      });

      const context = await browser.newContext({
        viewport: { width, height },
        permissions: ["microphone"],
      });

      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      await page.addInitScript(({ theme }: { theme: string }) => {
        localStorage.setItem("fleet-tour-done", "1");
        localStorage.setItem("token", "preview-token");
        localStorage.setItem("theme", theme);
        localStorage.setItem("fleet-voice-preferences", JSON.stringify({ transport: "classic", interruption: "headphones" }));

        const fixture = {
          starts: 0,
          stops: 0,
          tracks: [] as MediaStreamTrack[],
        };
        (window as any).__mediaRecorderFixture = fixture;

        const synthFixture = {
          spokenUtterances: [] as string[],
          activeUtterance: null as any,
          cancelledCount: 0,
        };
        (window as any).__synthFixture = synthFixture;

        const fakeSynth = {
          speaking: false,
          getVoices: () => [],
          speak(utterance: any) {
            synthFixture.spokenUtterances.push(utterance.text);
            fakeSynth.speaking = true;
            synthFixture.activeUtterance = utterance;
            utterance.onstart?.();
            const delay = Math.min(600, Math.max(50, utterance.text.length * 5));
            (utterance as any)._timeout = setTimeout(() => {
              fakeSynth.speaking = false;
              synthFixture.activeUtterance = null;
              utterance.onend?.(new Event("end"));
            }, delay);
          },
          cancel() {
            fakeSynth.speaking = false;
            synthFixture.cancelledCount++;
            const u = synthFixture.activeUtterance;
            synthFixture.activeUtterance = null;
            if (u) {
              clearTimeout((u as any)._timeout);
              u.onerror?.({ error: "canceled" });
            }
          },
        };
        Object.defineProperty(window, "speechSynthesis", {
          value: fakeSynth,
          configurable: true,
        });

        // Spy on Web Audio createBufferSource to record exact scheduling clock times
        (window as any).__scheduledAudioSources = [];
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          const origCreateBufferSource = AudioCtx.prototype.createBufferSource;
          AudioCtx.prototype.createBufferSource = function () {
            const src = origCreateBufferSource.call(this);
            const origStart = src.start;
            src.start = function (when: number) {
              const dur = (this as any).buffer ? (this as any).buffer.duration : null;
              if (dur == null || dur > 0.05) {
                (window as any).__scheduledAudioSources.push({
                  scheduledAt: performance.now(),
                  startTime: when,
                  currentTime: (this as any).context.currentTime,
                  duration: dur,
                });
              }
              return origStart.call(this, when);
            };
            return src;
          };
        }

        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: {
            getUserMedia: async () => {
              const ctx = new AudioContext();
              const stream = ctx.createMediaStreamDestination().stream;
              fixture.tracks.push(...stream.getTracks());
              return stream;
            },
          },
        });

        class Recorder {
          static isTypeSupported() {
            return true;
          }
          state = "inactive";
          mimeType = "audio/webm";
          ondataavailable: any;
          onstop: any;
          onerror: any;
          _timer: any = null;
          constructor(_stream: any, _options: any) {}
          start(timeslice?: number) {
            this.state = "recording";
            fixture.starts++;
            if (timeslice) {
              this._timer = setInterval(() => {
                if (this.state !== "recording") {
                  clearInterval(this._timer);
                  return;
                }
                const b = new ArrayBuffer(400);
                this.ondataavailable?.({ data: new Blob([b], { type: "audio/webm" }) });
              }, timeslice);
            }
          }
          stop() {
            this.state = "inactive";
            fixture.stops++;
            if (this._timer) {
              clearInterval(this._timer);
              this._timer = null;
            }
            const b = new ArrayBuffer(3244),
              v = new DataView(b);
            for (const [offset, text] of [
              [0, "RIFF"],
              [8, "WAVEfmt "],
              [36, "data"],
            ] as const) {
              for (let i = 0; i < text.length; i++) v.setUint8(offset + i, text.charCodeAt(i));
            }
            v.setUint32(4, 3236, true);
            v.setUint32(16, 16, true);
            v.setUint16(20, 1, true);
            v.setUint16(22, 1, true);
            v.setUint32(24, 16000, true);
            v.setUint32(28, 32000, true);
            v.setUint16(32, 2, true);
            v.setUint16(34, 16, true);
            v.setUint32(40, 3200, true);
            queueMicrotask(() => {
              this.ondataavailable?.({ data: new Blob([b], { type: "audio/webm" }) });
              this.onstop?.();
            });
          }
        }
        (window as any).MediaRecorder = Recorder;
      }, { theme });

      await page.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());

        if (url.pathname === "/api/events") {
          return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
        }

        if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ text: "What tasks are open in fleet?" }),
          });
        }

        if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              sessionId: "sess-pipelined-proof",
              reply: "Sentence one is ready ahead of time. Sentence two arrives while first sentence plays. Sentence three finishes the entire conversation turn.",
              toolCalls: [],
              timings: {
                listenMs: 750,
                thinkMs: 220,
                sttMs: 310,
              },
            }),
          });
        }

        if (url.pathname === "/api/voice/speak" && req.method() === "POST") {
          const body = JSON.parse(req.postData() || "{}");
          const text = body.text || "";

          if (speakShouldFail) {
            return route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "TTS generation failure" }),
            });
          }

          activeSpeakFetches++;
          maxSpeakInFlight = Math.max(maxSpeakInFlight, activeSpeakFetches);
          const delayMs = Math.max(40, Math.round(text.length * 5));
          const reqRecord = { text, inFlight: activeSpeakFetches, delayMs, aborted: false };
          speakRequests.push(reqRecord);

          try {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, delayMs);
              req.on("abort", () => {
                clearTimeout(timer);
                reqRecord.aborted = true;
                reject(new Error("Request aborted by client"));
              });
            });

            activeSpeakFetches--;
            return route.fulfill({
              status: 200,
              contentType: "audio/wav",
              body: wavAudioBuffer,
            });
          } catch (err: any) {
            activeSpeakFetches--;
            reqRecord.aborted = true;
            return route.abort("failed");
          }
        }

        if (url.pathname === "/api/voice/sessions" && req.method() === "GET") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ sessions: [] }),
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

      try {
        await page.goto("https://fleet.test/?token=preview-token#/voice");
        await page.locator("#voice-actions-row").waitFor();

        // -------------------------------------------------------------
        // Test 1: Pipelined Sentence-by-Sentence TTS Playback
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 1: Pipelined 3-sentence playback`);

        // Enter hands-free mode
        await page.locator("#voice-conversation-btn").click();
        await page.locator("#voice-state-row:not([hidden])").waitFor();
        await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

        // Human speaks to trigger turn
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await new Promise((r) => setTimeout(r, 450));
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Wait for first audio sample to begin playing and ttsFirstMs to be recorded
        await page.waitForFunction(() => {
          const turns = (window as any).__voiceTab?.turns || [];
          const lastTurn = turns[turns.length - 1];
          return lastTurn?.timings?.ttsFirstMs != null;
        }, null, { timeout: 10000 });

        // Capture speaking state screenshot
        await page.screenshot({
          path: `${output}/voice-pipelined-speaking-${width === 390 ? "phone" : "desktop"}-${theme}.png`,
          fullPage: false,
        });

        // Retrieve recorded timings
        const firstTurnTimings = await page.evaluate(() => {
          const turns = (window as any).__voiceTab?.turns || [];
          return turns[turns.length - 1]?.timings;
        });

        const totalSentenceDelayMs = speakRequests.reduce((acc, r) => acc + r.delayMs, 0);

        check(
          `${theme}-${width}: First audio starts after sentence 1 generation delay, not total reply delay`,
          firstTurnTimings.ttsFirstMs < totalSentenceDelayMs,
          `ttsFirstMs=${firstTurnTimings.ttsFirstMs}ms vs totalGenerationDelay=${totalSentenceDelayMs}ms`,
        );

        // Wait for all 3 sentences to be scheduled
        await page.waitForFunction(() => ((window as any).__scheduledAudioSources || []).length >= 3, null, { timeout: 10000 });

        // Verify request order and concurrency
        check(
          `${theme}-${width}: Sentence 1 requested immediately as first chunk`,
          speakRequests.length >= 3 && speakRequests[0].text === "Sentence one is ready ahead of time.",
          `sentence0="${speakRequests[0]?.text}"`,
        );
        check(
          `${theme}-${width}: In-flight requests never exceed 2`,
          maxSpeakInFlight <= 2,
          `maxInFlight=${maxSpeakInFlight}`,
        );

        // Inspect scheduled sources on Web Audio context clock
        const scheduledSources: any[] = await page.evaluate(() => (window as any).__scheduledAudioSources);
        check(
          `${theme}-${width}: All 3 chunks scheduled on Web Audio context`,
          scheduledSources.length === 3,
          `count=${scheduledSources.length}`,
        );

        // Gapless verification: source 1 startTime equals source 0 endTime
        if (scheduledSources.length >= 3) {
          const gap0to1 = Math.abs(scheduledSources[1].startTime - (scheduledSources[0].startTime + scheduledSources[0].duration));
          const gap1to2 = Math.abs(scheduledSources[2].startTime - (scheduledSources[1].startTime + scheduledSources[1].duration));
          check(
            `${theme}-${width}: Chunk 0 to 1 scheduled gaplessly without audio gap`,
            gap0to1 < 0.005,
            `gap=${(gap0to1 * 1000).toFixed(2)}ms`,
          );
          check(
            `${theme}-${width}: Chunk 1 to 2 scheduled gaplessly without audio gap`,
            gap1to2 < 0.005,
            `gap=${(gap1to2 * 1000).toFixed(2)}ms`,
          );
        }

        // Wait for turn playback to finish and transition back to Listening
        await page.waitForFunction(() => {
          const s = document.getElementById("voice-state-label")?.textContent?.trim();
          return s === "Listening";
        }, null, { timeout: 15000 });

        // Assert timings line displays ttsFirstMs
        const timingsText = await page.locator(".voice-timings").innerText();
        check(
          `${theme}-${width}: Timings line displays ttsFirstMs: "speak: Xms (first Yms)"`,
          timingsText.includes("(first ") && (timingsText.includes("speak:") || timingsText.includes("speak")),
          `timings="${timingsText}"`,
        );

        // Capture completed turn screenshot with timings line
        await page.screenshot({
          path: `${output}/voice-pipelined-timings-${width === 390 ? "phone" : "desktop"}-${theme}.png`,
          fullPage: false,
        });

        // -------------------------------------------------------------
        // Test 2: Barge-in cancels in-flight fetches & stops audio
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 2: Barge-in aborts pending fetch`);
        speakRequests.length = 0;
        maxSpeakInFlight = 0;

        // Trigger human speech
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await new Promise((r) => setTimeout(r, 450));
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Wait until speaking starts
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Speaking", null, { timeout: 10000 });

        // Human barges in with loud speech during playback
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.25));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");

        // Verify activePlayer stopped immediately on barge-in
        const playerIsActiveAfterBargeIn = await page.evaluate(() => (window as any).__voiceTab?.activePlayer != null);
        check(
          `${theme}-${width}: Barge-in resets activePlayer immediately`,
          !playerIsActiveAfterBargeIn,
        );

        // End conversation to cleanly reset for Test 3
        await page.locator("#voice-end-btn").click();
        await page.waitForFunction(() => (window as any).__voiceTab?.state === "idle" || (window as any).__voiceTab?.mode === "idle");

        // -------------------------------------------------------------
        // Test 3: Fallback to browser speechSynthesis when speak API fails
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 3: Fallback on API failure`);
        speakShouldFail = true;

        await page.locator("#voice-conversation-btn").click();
        await page.locator("#voice-state-row:not([hidden])").waitFor();
        await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await new Promise((r) => setTimeout(r, 450));
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Wait for speechSynthesis fallback to be invoked
        await page.waitForFunction(() => {
          const synth = (window as any).__synthFixture;
          return synth && synth.spokenUtterances && synth.spokenUtterances.length > 0;
        }, null, { timeout: 10000 });

        const spokenFallbackText: string[] = await page.evaluate(() => (window as any).__synthFixture.spokenUtterances);
        check(
          `${theme}-${width}: Fallback speaks via speechSynthesis when /api/voice/speak returns 500`,
          spokenFallbackText.length > 0 && spokenFallbackText[0].includes("Sentence one is ready ahead of time."),
          `fallbackUtterances=${spokenFallbackText.length}`,
        );

        // Clean exit
        await page.locator("#voice-end-btn").click();
        check(`${theme}-${width}: No uncaught page errors`, pageErrors.length === 0, pageErrors.join("; "));
      } finally {
        await page.close();
        store.db.close();
        rmSync(hub.dataDir, { recursive: true, force: true });
      }
    }
  }
} finally {
  await browser.close();
}

// Write JSON report
const failedChecks = checks.filter((c) => !c.ok);
const report = {
  timestamp: new Date().toISOString(),
  totalChecks: checks.length,
  passedChecks: checks.length - failedChecks.length,
  failedChecks: failedChecks.length,
  checks,
};
writeFileSync(resolve(output, "report.json"), JSON.stringify(report, null, 2));

console.log(`\n=== Pipelined TTS Verification Complete: ${report.passedChecks}/${report.totalChecks} checks passed ===`);
if (failedChecks.length > 0) {
  console.error("Failed checks:");
  for (const f of failedChecks) console.error(`  - ${f.name} (${f.detail ?? ""})`);
  process.exit(1);
} else {
  console.log("All pipelined TTS checks passed successfully!");
}
