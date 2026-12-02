// bun scripts/verify-voice-transcription-feedback.ts [output-directory]
// Verification for AGEN-66 Part A: Immediate transcription feedback, placeholder bubbles,
// "didn't catch that" noise notice, failure retry button, and scrolled phone state line.
import { createRequire } from "node:module";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/voice-feedback");
mkdirSync(output, { recursive: true });

function createWavBytes(durationSeconds = 0.5, sampleRate = 16000) {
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

const wavAudioBuffer = createWavBytes(0.5, 16000);

const browser = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  args: ["--autoplay-policy=no-user-gesture-required"],
});

const checks: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

try {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1440, 390] as const) {
      const height = width === 390 ? 844 : 960;
      console.log(`\n=== Running Transcription Feedback Verification: ${theme} @ ${width}px ===`);

      let nextTranscribeText = "What tasks are open in fleet?";
      let holdTurnPromise: Promise<void> | null = null;
      let releaseTurnResolve: (() => void) | null = null;
      let turnShouldFail = false;
      let turnCount = 0;

      const { app, hub, store } = createApp(":memory:", "preview-token", {
        hubOwner: "owner",
        voice: {
          url: "http://127.0.0.1:18114/v1/audio/transcriptions",
          kind: "mlx",
          fetch: async () => Response.json({ text: nextTranscribeText }),
        },
      });

      store.addAgent({ name: "codex-1", owner: "owner", device: "Mac", skills: [] });
      store.addAgent({ name: "claude-1", owner: "owner", device: "Mac", skills: [] });
      hub.humanCreateTask({ project: "agent-fleet", title: "AGEN-66 test fixture" });

      const page = await browser.newPage({
        viewport: { width, height },
        colorScheme: theme,
        reducedMotion: "reduce",
      });

      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      await page.addInitScript(() => {
        localStorage.setItem("fleet-tour-done", "1");
        localStorage.setItem("fleet-voice-preferences", JSON.stringify({transport:"classic",interruption:"headphones"}));
        const fixture: any = { tracks: [], starts: 0, stops: 0 };
        (window as any).voiceFixture = fixture;

        class FakeSpeechSynthesisUtterance {
          text: string;
          lang = "en-US";
          voice: any = null;
          onstart: any = null;
          onend: any = null;
          onerror: any = null;
          constructor(text: string) {
            this.text = text;
          }
        }
        (window as any).SpeechSynthesisUtterance = FakeSpeechSynthesisUtterance;

        const synthFixture: any = {
          spokenTexts: [],
          activeUtterance: null,
          cancelledCount: 0,
        };
        (window as any).synthFixture = synthFixture;

        const fakeSynth = {
          speaking: false,
          pending: false,
          paused: false,
          getVoices() {
            return [{ name: "English (US)", lang: "en-US" }];
          },
          speak(utt: any) {
            fakeSynth.speaking = true;
            synthFixture.spokenTexts.push(utt.text);
            synthFixture.activeUtterance = utt;
            utt.onstart?.();
            const autoEndTimeout = setTimeout(() => {
              if (fakeSynth.speaking && synthFixture.activeUtterance === utt) {
                fakeSynth.speaking = false;
                synthFixture.activeUtterance = null;
                utt.onend?.();
              }
            }, 60);
            (utt as any)._timeout = autoEndTimeout;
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
      });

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
            body: JSON.stringify({ text: nextTranscribeText }),
          });
        }

        if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
          turnCount++;
          if (holdTurnPromise) {
            await holdTurnPromise;
          }

          if (turnShouldFail) {
            return route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "Brain service is temporarily overloaded." }),
            });
          }

          const body = JSON.parse(req.postData() || "{}");
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              reply: `Response to: ${body.text}`,
              toolCalls: [],
              timings: { listenMs: 1200, sttMs: 250, thinkMs: 350 },
            }),
          });
        }

        if (url.pathname === "/api/voice/speak" && req.method() === "POST") {
          return route.fulfill({
            status: 200,
            contentType: "audio/wav",
            body: wavAudioBuffer,
          });
        }

        if (url.pathname.startsWith("/api/voice/sessions")) {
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
        // Test 1: Hands-free mode with delayed fake /api/voice/turn
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 1: Hands-free delayed turn & immediate user bubble`);

        // Create hold promise to delay /api/voice/turn
        holdTurnPromise = new Promise<void>((res) => {
          releaseTurnResolve = res;
        });
        nextTranscribeText = "What tasks are open in fleet?";
        turnShouldFail = false;

        // Enter hands-free mode
        await page.locator("#voice-conversation-btn").click();
        await page.locator("#voice-state-row:not([hidden])").waitFor();
        await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

        // Human speaks
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");

        // Speech ends -> triggers transcribe -> sets placeholder "…" and then sending bubble
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Wait for user bubble with sending status to appear while turn is still held!
        await page.locator(".voice-user-bubble.sending").waitFor({ timeout: 5000 });
        const sendingBubbleText = await page.locator(".voice-user-bubble.sending").innerText();
        const turnStatusText = await page.locator(".voice-turn-status").innerText();
        const agentBubbleCountWhileSending = await page.locator(".voice-agent-bubble").count();

        check(
          `${theme}-${width}: User bubble appears immediately upon transcription before turn resolves`,
          sendingBubbleText === "What tasks are open in fleet?",
          `text="${sendingBubbleText}"`,
        );
        check(
          `${theme}-${width}: User bubble displays status "heard you, thinking…"`,
          turnStatusText.includes("heard you, thinking…"),
          `status="${turnStatusText}"`,
        );
        check(
          `${theme}-${width}: Agent reply is NOT present yet while turn is sending`,
          agentBubbleCountWhileSending === 0,
        );

        // Check persistent transcript in state line
        const stateLineTranscript = await page.locator("#voice-last-transcript").innerText();
        check(
          `${theme}-${width}: Last transcript visible in state line`,
          stateLineTranscript.includes("What tasks are open in fleet?"),
          `got "${stateLineTranscript}"`,
        );

        // Capture screenshot of immediate sending bubble
        await page.screenshot({
          path: `${output}/voice-feedback-handsfree-sending-${theme}-${width}.png`,
          fullPage: false,
        });

        // Now release the held turn
        releaseTurnResolve!();
        holdTurnPromise = null;
        releaseTurnResolve = null;

        // Turn resolves: agent bubble appears, user bubble loses sending class
        await page.locator(".voice-agent-bubble").waitFor({ timeout: 5000 });
        const agentReplyText = await page.locator(".voice-agent-bubble").innerText();
        const sendingCountAfter = await page.locator(".voice-user-bubble.sending").count();
        const totalUserBubbles = await page.locator(".voice-user-bubble").count();

        check(
          `${theme}-${width}: Turn resolves with agent reply`,
          agentReplyText.includes("Response to: What tasks are open in fleet?"),
          `reply="${agentReplyText}"`,
        );
        check(
          `${theme}-${width}: User bubble is no longer marked sending`,
          sendingCountAfter === 0,
        );
        check(
          `${theme}-${width}: Exactly 1 user bubble rendered (no duplicates)`,
          totalUserBubbles === 1,
          `count=${totalUserBubbles}`,
        );

        // Capture screenshot of resolved conversation
        await page.screenshot({
          path: `${output}/voice-feedback-handsfree-resolved-${theme}-${width}.png`,
          fullPage: false,
        });

        // End hands-free conversation
        await page.locator("#voice-end-btn").click();
        await page.locator("#voice-actions-row:not([hidden])").waitFor();

        // -------------------------------------------------------------
        // Test 2: Tap-to-talk (PTT) with delayed turn
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 2: Tap-to-talk delayed turn & immediate user bubble`);

        holdTurnPromise = new Promise<void>((res) => {
          releaseTurnResolve = res;
        });
        nextTranscribeText = "Schedule a daily review at 9am";
        turnShouldFail = false;

        // Start PTT recording
        await page.locator("#voice-mic-btn").click();
        await page.locator("#voice-mic-btn.listening").waitFor();

        // Stop PTT recording
        await page.locator("#voice-mic-btn").click();

        // User bubble should appear immediately in sending state before turn resolves
        await page.locator(".voice-user-bubble.sending").waitFor({ timeout: 5000 });
        const pttSendingText = await page.locator(".voice-user-bubble.sending").innerText();
        const pttAgentCountWhileSending = await page.locator(".voice-agent-bubble").count();

        check(
          `${theme}-${width}: PTT user bubble appears immediately before turn resolves`,
          pttSendingText === "Schedule a daily review at 9am",
          `text="${pttSendingText}"`,
        );
        check(
          `${theme}-${width}: PTT agent reply not yet appended while sending`,
          pttAgentCountWhileSending === 1, // 1 from earlier test, 0 new
        );

        await page.screenshot({
          path: `${output}/voice-feedback-ptt-sending-${theme}-${width}.png`,
          fullPage: false,
        });

        // Release delayed turn
        releaseTurnResolve!();
        holdTurnPromise = null;
        releaseTurnResolve = null;

        await page.waitForFunction(() => document.querySelectorAll(".voice-agent-bubble").length === 2);
        check(`${theme}-${width}: PTT turn completes without duplicate bubbles`, true);

        // -------------------------------------------------------------
        // Test 3: Noise / hallucination rejection ("didn't catch that")
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 3: Noise/hallucination shows "didn't catch that"`);

        nextTranscribeText = "thank you."; // known hallucination
        const turnsBeforeNoise = turnCount;

        // Start conversation mode
        await page.locator("#voice-conversation-btn").click();
        await page.locator("#voice-state-row:not([hidden])").waitFor();
        await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

        // Speak noise
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Noise notice should appear
        await page.locator(".voice-noise-notice").waitFor({ timeout: 5000 });
        const noiseText = await page.locator(".voice-noise-notice").innerText();

        check(
          `${theme}-${width}: Filtered noise displays "didn't catch that" notice`,
          noiseText.includes("didn't catch that"),
          `got "${noiseText}"`,
        );
        check(
          `${theme}-${width}: /api/voice/turn is NOT called for noise`,
          turnCount === turnsBeforeNoise,
          `turns=${turnCount}`,
        );

        await page.screenshot({
          path: `${output}/voice-feedback-noise-${theme}-${width}.png`,
          fullPage: false,
        });

        // End conversation
        await page.locator("#voice-end-btn").click();
        await page.locator("#voice-actions-row:not([hidden])").waitFor();

        // -------------------------------------------------------------
        // Test 4: Turn failure & Retry button
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 4: Turn failure preserves user bubble with Retry button`);

        nextTranscribeText = "Deploy canary to production";
        turnShouldFail = true;

        // Enter hands-free mode
        await page.locator("#voice-conversation-btn").click();
        await page.locator("#voice-state-row:not([hidden])").waitFor();
        await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

        // Speak
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Turn will fail with 500
        await page.locator(".voice-turn-error").waitFor({ timeout: 5000 });
        const failedBubble = await page.locator(".voice-user-bubble").last().innerText();
        const errorText = await page.locator(".voice-turn-error-text").innerText();
        const retryBtnVisible = await page.locator(".voice-retry-btn").isVisible();

        check(
          `${theme}-${width}: User bubble is preserved upon turn failure`,
          failedBubble === "Deploy canary to production",
          `text="${failedBubble}"`,
        );
        check(
          `${theme}-${width}: Error message is displayed below user bubble`,
          errorText.includes("Brain service is temporarily overloaded.") || errorText.includes("failed"),
          `error="${errorText}"`,
        );
        check(
          `${theme}-${width}: Retry button is visible`,
          retryBtnVisible,
        );

        await page.screenshot({
          path: `${output}/voice-feedback-retry-${theme}-${width}.png`,
          fullPage: false,
        });

        // Now test Retry button
        turnShouldFail = false;
        await page.locator(".voice-retry-btn").click();

        // Should resend and succeed
        await page.waitForFunction(() => {
          const agents = document.querySelectorAll(".voice-agent-bubble");
          const last = agents[agents.length - 1];
          return last?.textContent?.includes("Response to: Deploy canary to production");
        }, { timeout: 5000 });

        const retryGone = (await page.locator(".voice-retry-btn").count()) === 0;
        check(`${theme}-${width}: Retry succeeds and clears error/retry UI`, retryGone);

        // -------------------------------------------------------------
        // Test 5: Scrolled phone state line persistence
        // -------------------------------------------------------------
        if (width === 390) {
          console.log(`[${theme}-${width}] Test 5: Scrolled chat on phone retains last transcript in state line`);

          // Scroll chat up
          await page.evaluate(() => {
            const chat = document.getElementById("voice-chat");
            if (chat) chat.scrollTop = 0;
          });

          const stateLineTranscriptPhone = await page.locator("#voice-last-transcript").innerText();
          const stateLineVisible = await page.locator("#voice-last-transcript").isVisible();

          check(
            `${theme}-${width}: Scrolled phone keeps last transcript visible in state line`,
            stateLineVisible && stateLineTranscriptPhone.includes("Deploy canary to production"),
            `visible=${stateLineVisible}, text="${stateLineTranscriptPhone}"`,
          );

          await page.screenshot({
            path: `${output}/voice-feedback-scrolled-phone-${theme}.png`,
            fullPage: false,
          });
        }

        // Clean exit
        await page.locator("#voice-end-btn").click();
        check(`${theme}-${width}: No uncaught page errors`, pageErrors.length === 0, pageErrors.join("; "));
      } finally {
        if (releaseTurnResolve) releaseTurnResolve();
        await page.close();
        store.db.close();
        rmSync(hub.dataDir, { recursive: true, force: true });
      }
    }
  }
} finally {
  await browser.close();
}

const failedChecks = checks.filter((c) => !c.ok);
console.log(`\n=== Verification Complete: ${checks.length - failedChecks.length}/${checks.length} checks passed ===`);
if (failedChecks.length > 0) {
  console.error("Failed checks:");
  for (const f of failedChecks) console.error(`  - ${f.name} (${f.detail ?? ""})`);
  process.exit(1);
} else {
  console.log("All checks passed successfully!");
}
