// bun scripts/verify-voice-approval-cards.ts [output-directory]
// Verification for AGEN-66 Part B: Approval cards for proposed actions, countdown to expiry,
// Approve / Cancel buttons (44px targets, theme tokens), spoken approval, and near-miss utterance to model.
import { createRequire } from "node:module";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
import { closeBrowserQuietly, closePageQuietly, stageGuard, withTimeout } from "./voice-preflight";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/voice-actions");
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
  args: ["--autoplay-policy=no-user-gesture-required", "--disable-gpu"],
});

const checks: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const stage = stageGuard("verify-voice-approval-cards");
try {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1440, 390] as const) {
      const height = width === 390 ? 844 : 960;
      stage(`${theme}-${width}`);
      console.log(`\n=== Running Voice Actions Verification: ${theme} @ ${width}px ===`);

      let nextTranscribeText = "tell claude-laptop to host the visual explainer through ngrok";
      let turnCallCount = 0;
      let lastTurnText = "";
      let approvedActions: any[] = [];
      let cancelledActions: any[] = [];
      let pendingActionToReturn: any = null;
      let approvalResult: any = {messageId: "msg-approved-456"};
      let actionAvailabilityToReturn: any = { available: true };

      const { app, hub, store } = createApp(":memory:", "preview-token", {
        hubOwner: "owner",
        voice: {
          url: "http://127.0.0.1:18114/v1/audio/transcriptions",
          kind: "mlx",
          fetch: async () => Response.json({ text: nextTranscribeText }),
        },
      });

      store.addAgent({ name: "claude-laptop", owner: "owner", device: "Mac", skills: [] });
      hub.humanCreateTask({ project: "agent-fleet", title: "AGEN-66 Part B test fixture" });

      const page = await browser.newPage({
        viewport: { width, height },
        colorScheme: theme,
        hasTouch: true,
        reducedMotion: "reduce",
      });

      const pageErrors: string[] = [];
      page.on("pageerror", (e) => {
        console.error("PAGE ERROR:", e);
        pageErrors.push(e.message);
      });
      page.on("console", (msg) => console.log("PAGE CONSOLE:", msg.text()));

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

        if (url.pathname === "/voice-tab.js") {
          const source=await Bun.file(resolve('ui/voice-tab.js')).text();
          return route.fulfill({status:200,contentType:'application/javascript',body:source.replace('    get convState() {','    stressState(value) { mode="conversation"; convState=value; render(); },\n    get convState() {')});
        }

        if (url.pathname === "/voice-actions.js") {
          return route.fulfill({
            status: 200,
            contentType: "application/javascript",
            body: await Bun.file(resolve("ui/voice-actions.js")).text(),
          });
        }

        if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ text: nextTranscribeText }),
          });
        }

        if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
          turnCallCount++;
          const body = JSON.parse(req.postData() || "{}");
          lastTurnText = body.text;
          const sessionId = body.sessionId || "sess-voice-actions-1";

          const turnResp: any = {
            sessionId,
            reply: pendingActionToReturn
              ? `I have prepared that message for you: ${pendingActionToReturn.summary || pendingActionToReturn.text || "the requested task"} Shall I send it?`
              : actionAvailabilityToReturn?.available === false
              ? actionAvailabilityToReturn.message
              : `I have prepared that action for you. Shall I send it?`,
            toolCalls: [],
            actionAvailability: actionAvailabilityToReturn,
            timings: { listenMs: 1200, sttMs: 250, thinkMs: 350 },
          };

          if (pendingActionToReturn) {
            turnResp.pendingAction = pendingActionToReturn;
          }

          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(turnResp),
          });
        }

        if (url.pathname.startsWith("/api/voice/actions/") && url.pathname.endsWith("/approve")) {
          const body = JSON.parse(req.postData() || "{}");
          const actionId = url.pathname.split("/")[4];
          approvedActions.push({ actionId, body });
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              action: { id: actionId, status: "executed" },
              result: approvalResult,
            }),
          });
        }

        if (url.pathname.startsWith("/api/voice/actions/") && url.pathname.endsWith("/cancel")) {
          const body = JSON.parse(req.postData() || "{}");
          const actionId = url.pathname.split("/")[4];
          cancelledActions.push({ actionId, body });
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              action: { id: actionId, status: "cancelled" },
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
        if (res.status >= 400) {
          console.log("SERVER 4xx/5xx:", res.status, req.method(), req.url());
        }
        await route.fulfill({
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: Buffer.from(await res.arrayBuffer()),
        });
      });

      try {
        await page.goto("https://fleet.test/?token=preview-token#/voice");
        await page.locator("#voice-actions-row").waitFor();

        if (!process.env.VOICE_CARD_STRESS_ONLY) {
        // -------------------------------------------------------------
        // Test 1: Proposal turn renders Approval Card (message kind)
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 1: Approval Card rendering & 44px buttons`);

        pendingActionToReturn = {
          id: "act-msg-001",
          sessionId: "sess-voice-actions-1",
          workspaceId: "default",
          kind: "message",
          target: "claude-laptop",
          agent: "claude-laptop",
          text: "Please host the visual explainer through ngrok and share the URL.\n\n[Sent by you via voice]",
          payloadHash: "hash-msg-001-abcdef",
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000, // 10 minutes
          status: "pending",
        };
        nextTranscribeText = "tell claude-laptop to host the visual explainer through ngrok";

        // Click "Start conversation"
        await page.locator("#voice-conversation-btn").click();
        await page.locator("#voice-state-row:not([hidden])").waitFor();
        await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

        // Speak utterance proposing action
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Wait for card to appear
        await page.locator(".voice-action-card").waitFor({ timeout: 5000 });
        const cardTargetText = await page.locator(".voice-action-target").innerText();
        const cardPayloadText = await page.locator(".voice-action-text").innerText();
        const countdownText = await page.locator(".voice-action-countdown").innerText();

        check(
          `${theme}-${width}: Card shows target "Send to claude-laptop"`,
          cardTargetText === "Send to claude-laptop",
          `got "${cardTargetText}"`,
        );
        check(
          `${theme}-${width}: Card shows exact message text`,
          cardPayloadText.includes("Please host the visual explainer through ngrok"),
          `got "${cardPayloadText}"`,
        );
        check(
          `${theme}-${width}: Card body strips [Sent by you via voice]`,
          !cardPayloadText.includes("[Sent by you via voice]"),
          `text="${cardPayloadText}"`,
        );

        const synthSpokenTexts: string[] = await page.evaluate(
          () => (window as any).synthFixture?.spokenTexts || [],
        );
        const hasProvenanceSpoken = synthSpokenTexts.some((t) => t.includes("[Sent by you via voice]"));
        check(
          `${theme}-${width}: Assistant spoken text strips [Sent by you via voice]`,
          !hasProvenanceSpoken,
          `spokenCount=${synthSpokenTexts.length}`,
        );
        check(
          `${theme}-${width}: Card shows live countdown to expiry`,
          countdownText.startsWith("Expires in 9:") || countdownText.startsWith("Expires in 10:"),
          `got "${countdownText}"`,
        );

        // Check 44px button touch targets
        const approveBtn = page.locator(".voice-action-approve-btn");
        const cancelBtn = page.locator(".voice-action-cancel-btn");
        // Under load the card can still be painting when the boxes are read; wait for both buttons, then measure.
        await approveBtn.waitFor({ state: "visible", timeout: 5000 });
        await cancelBtn.waitFor({ state: "visible", timeout: 5000 });
        const approveBox = await approveBtn.boundingBox();
        const cancelBox = await cancelBtn.boundingBox();

        check(
          `${theme}-${width}: Approve button target >= 44px`,
          !!approveBox && approveBox.height >= 44 && approveBox.width >= 44,
          `w=${approveBox?.width}, h=${approveBox?.height}`,
        );
        check(
          `${theme}-${width}: Cancel button target >= 44px`,
          !!cancelBox && cancelBox.height >= 44 && cancelBox.width >= 44,
          `w=${cancelBox?.width}, h=${cancelBox?.height}`,
        );

        await page.screenshot({
          path: `${output}/voice-action-card-pending-${theme}-${width}.png`,
          fullPage: false,
        });

        // -------------------------------------------------------------
        // Test 2: Approve Button Click
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 2: Approve button updates card to Sent`);

        await approveBtn.click();
        await page.locator('.voice-action-status-badge[data-status="sent"]').waitFor({ timeout: 5000 });
        const statusBadgeText = await page.locator(".voice-action-status-badge").innerText();
        const serverMsgText = await page.locator(".voice-action-server-msg").innerText();
        const approveButtonsRemaining = await page.locator(".voice-action-approve-btn").count();

        check(
          `${theme}-${width}: Card status badge updates to SENT`,
          statusBadgeText === "SENT",
          `got "${statusBadgeText}"`,
        );
        check(
          `${theme}-${width}: Card displays server confirmation message`,
          serverMsgText === "Sent",
          `got "${serverMsgText}"`,
        );
        check(
          `${theme}-${width}: Action buttons removed upon approval`,
          approveButtonsRemaining === 0,
        );
        check(
          `${theme}-${width}: POST /api/voice/actions/:id/approve called with payloadHash`,
          approvedActions.length === 1 && approvedActions[0].body.payloadHash === "hash-msg-001-abcdef",
          `calls=${approvedActions.length}`,
        );

        await page.screenshot({
          path: `${output}/voice-action-card-sent-${theme}-${width}.png`,
          fullPage: false,
        });

        // -------------------------------------------------------------
        // Test 3: Cancel Button Click (task kind)
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 3: Cancel button updates card to Cancelled`);

        pendingActionToReturn = {
          id: "act-task-002",
          sessionId: "sess-voice-actions-1",
          workspaceId: "default",
          kind: "task",
          target: "agent-fleet",
          project: "agent-fleet",
          title: "Verify CSS layout on phone viewports",
          description: "Check 44px touch targets across light and dark themes",
          acceptance: "Zero overflow and all verifiers pass",
          assignee: "claude-laptop",
          payloadHash: "hash-task-002-fedcba",
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000,
          status: "pending",
        };
        nextTranscribeText = "create a task in agent-fleet for phone layout verification";

        // Speak to propose task
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Wait for second card to appear
        const taskCard = page.locator('.voice-action-card[data-action-id="act-task-002"]');
        await taskCard.waitFor({ timeout: 5000 });
        const taskTargetText = await taskCard.locator(".voice-action-target").innerText();
        const taskTitleText = await taskCard.locator(".voice-action-task-title").innerText();

        check(
          `${theme}-${width}: Task card shows target "New task in agent-fleet"`,
          taskTargetText === "New task in agent-fleet",
          `got "${taskTargetText}"`,
        );
        check(
          `${theme}-${width}: Task card displays task title`,
          taskTitleText.includes("Verify CSS layout on phone viewports"),
          `got "${taskTitleText}"`,
        );

        // Click Cancel button on the new card
        await taskCard.locator(".voice-action-cancel-btn").click();
        await taskCard.locator('.voice-action-status-badge[data-status="cancelled"]').waitFor({ timeout: 5000 });
        const cancelBadgeText = await taskCard.locator(".voice-action-status-badge").innerText();

        check(
          `${theme}-${width}: Cancelled card status badge is CANCELLED`,
          cancelBadgeText === "CANCELLED",
          `got "${cancelBadgeText}"`,
        );
        check(
          `${theme}-${width}: POST /api/voice/actions/:id/cancel called with payloadHash`,
          cancelledActions.length === 1 && cancelledActions[0].body.payloadHash === "hash-task-002-fedcba",
          `calls=${cancelledActions.length}`,
        );

        await page.screenshot({
          path: `${output}/voice-action-card-cancelled-${theme}-${width}.png`,
          fullPage: false,
        });

        // -------------------------------------------------------------
        // Test 4: Expiry Countdown reaching zero
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 4: Card expiry updates card to Expired`);

        pendingActionToReturn = {
          id: "act-exp-003",
          sessionId: "sess-voice-actions-1",
          workspaceId: "default",
          kind: "message",
          target: "claude-laptop",
          agent: "claude-laptop",
          text: "Quick ping before expiry.\n\n[Sent by you via voice]",
          payloadHash: "hash-exp-003-123456",
          createdAt: Date.now(),
          expiresAt: Date.now() + 1000, // expires in 1 second!
          status: "pending",
        };
        nextTranscribeText = "ping claude-laptop quickly";

        // Speak
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        const expCard = page.locator('.voice-action-card[data-action-id="act-exp-003"]');
        await expCard.waitFor({ timeout: 5000 });

        // Wait for expiry to trigger
        await expCard.locator('.voice-action-status-badge[data-status="expired"]').waitFor({ timeout: 5000 });
        const expBadgeText = await expCard.locator(".voice-action-status-badge").innerText();

        check(
          `${theme}-${width}: Expired card status badge is EXPIRED`,
          expBadgeText === "EXPIRED",
          `got "${expBadgeText}"`,
        );

        await page.screenshot({
          path: `${output}/voice-action-card-expired-${theme}-${width}.png`,
          fullPage: false,
        });

        // -------------------------------------------------------------
        // Test 5: Spoken Approval ("yes" / "approve")
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 5: Spoken approval executes action without calling model`);

        pendingActionToReturn = {
          id: "act-spoken-004",
          sessionId: "sess-voice-actions-1",
          workspaceId: "default",
          kind: "message",
          target: "claude-laptop",
          agent: "claude-laptop",
          text: "Please reboot the test staging runner.\n\n[Sent by you via voice]",
          payloadHash: "hash-spoken-004-987654",
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000,
          status: "pending",
        };
        nextTranscribeText = "ask claude-laptop to reboot test runner";

        // Propose card
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        const spokenCard = page.locator('.voice-action-card[data-action-id="act-spoken-004"]');
        await spokenCard.waitFor({ timeout: 5000 });

        // Wait until assistant finishes speaking read-back and returns to Listening
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");

        // Now human speaks "yes" to approve
        nextTranscribeText = "yes";
        const turnsBeforeSpokenApproval = turnCallCount;
        const approvedCountBefore = approvedActions.length;

        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Spoken approval should trigger approve API directly!
        await spokenCard.locator('.voice-action-status-badge[data-status="sent"]').waitFor({ timeout: 5000 });

        check(
          `${theme}-${width}: Spoken "yes" approves action and updates card to SENT`,
          approvedActions.length === approvedCountBefore + 1 && approvedActions[approvedActions.length - 1].actionId === "act-spoken-004",
          `approvedCount=${approvedActions.length}`,
        );
        check(
          `${theme}-${width}: Spoken approval does NOT send "yes" to model turn`,
          turnCallCount === turnsBeforeSpokenApproval,
          `turns=${turnCallCount}`,
        );

        await page.screenshot({
          path: `${output}/voice-action-spoken-approval-${theme}-${width}.png`,
          fullPage: false,
        });

        // -------------------------------------------------------------
        // Test 6: Near-miss Utterance Goes to Model
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 6: Near-miss utterance is sent to model turn`);

        pendingActionToReturn = {
          id: "act-near-005",
          sessionId: "sess-voice-actions-1",
          workspaceId: "default",
          kind: "message",
          target: "claude-laptop",
          agent: "claude-laptop",
          text: "Initial message to claude.\n\n[Sent by you via voice]",
          payloadHash: "hash-near-005-112233",
          createdAt: Date.now(),
          expiresAt: Date.now() + 600000,
          status: "pending",
        };
        nextTranscribeText = "propose message to claude";

        // Propose card
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        const nearCard = page.locator('.voice-action-card[data-action-id="act-near-005"]');
        await nearCard.waitFor({ timeout: 5000 });
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");

        // Now human says near-miss: "yes but change the message to meet at noon"
        nextTranscribeText = "yes but change the message to meet at noon";
        const turnsBeforeNearMiss = turnCallCount;
        const approvedCountBeforeNearMiss = approvedActions.length;
        pendingActionToReturn = null; // model responds with regular reply

        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        // Should call model turn because near-miss is not a plain approval!
        await page.waitForFunction(() => (window as any).__voiceTab.turns.length >= 6, { timeout: 5000 });

        check(
          `${theme}-${width}: Near-miss utterance calls /api/voice/turn`,
          turnCallCount === turnsBeforeNearMiss + 1,
          `turns=${turnCallCount}`,
        );
        check(
          `${theme}-${width}: Model turn receives exact near-miss text`,
          lastTurnText === "yes but change the message to meet at noon",
          `text="${lastTurnText}"`,
        );
        check(
          `${theme}-${width}: Near-miss does NOT call approve API`,
          approvedActions.length === approvedCountBeforeNearMiss,
          `approvedCount=${approvedActions.length}`,
        );

        // -------------------------------------------------------------
        // Test 7: Unsaved session action refusal notice
        // -------------------------------------------------------------
        console.log(`[${theme}-${width}] Test 7: Unsaved session action refusal notice`);
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");
        nextTranscribeText = "send claude a message";
        pendingActionToReturn = null;
        actionAvailabilityToReturn = {
          available: false,
          code: "saving_required",
          message: "I can't send things while this session isn't being saved; turn off Don't save and ask again.",
        };

        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));

        await page.locator(".voice-action-availability-notice").waitFor({ timeout: 5000 });
        const noticeText = await page.locator(".voice-action-availability-notice").last().innerText();

        check(
          `${theme}-${width}: Action refusal notice shown under reply`,
          noticeText.includes("turn off Don't save"),
          `got "${noticeText}"`,
        );

        await page.screenshot({
          path: `${output}/voice-action-availability-${theme}-${width}.png`,
          fullPage: false,
        });

        // Manager registry cards: the frozen summary, never reconstructed args.
        actionAvailabilityToReturn = {available:true};
        const summary = 'Stop claude-laptop in workspace acme.\nExact <b>plain text</b> readback.\n' + 'Long detail '.repeat(45);
        pendingActionToReturn = {id:'manager-tier2',sessionId:'sess-voice-actions-1',workspaceId:'other',workspaceName:'acme',kind:'action',action:'stop_agent',args:{agent:'DO NOT RENDER ARGS'},summary,requiresButton:true,tier:2,warning:'This action needs a button decision.',payloadHash:'tier2-hash',expiresAt:Date.now()+600000,status:'pending'};
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");
        nextTranscribeText = 'prepare a stop request';
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));
        const tier2 = page.locator('[data-action-id="manager-tier2"]');
        await tier2.waitFor();
        check(`${theme}-${width}: Exact frozen multiline summary and no HTML`, await tier2.locator('.voice-action-text').textContent() === summary && await tier2.locator('b').count() === 0);
        check(`${theme}-${width}: Cross-workspace named prominently`, await tier2.locator('.voice-action-workspace').textContent() === 'Workspace: acme' && await tier2.locator('.same-workspace').count() === 0);
        check(`${theme}-${width}: Tier2 warning visible`, await tier2.locator('.voice-action-warning').isVisible());
        await page.locator('[data-action-id="manager-tier2"]').waitFor({state:'attached'});
        await page.locator('[data-action-id="manager-tier2"]').scrollIntoViewIfNeeded();
        check(`${theme}-${width}: No phone overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.screenshot({path:`${output}/manager-long-summary-${theme}-${width}.png`});
        await page.evaluate(() => { const tab=(window as any).__voiceTab; tab.pendingAction.summary='Stop claude-laptop in workspace acme.\nAsk: Please report the current status.';tab.dontSave=tab.dontSave; });
        await page.locator('[data-action-id="manager-tier2"]').waitFor({state:'attached'});
        await page.locator('[data-action-id="manager-tier2"]').scrollIntoViewIfNeeded();
        await page.screenshot({path:`${output}/manager-card-${theme}-${width}.png`});
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");
        nextTranscribeText='yes'; pendingActionToReturn=null;
        const beforeTier2=approvedActions.length, beforeTier2Turn=turnCallCount;
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");
        check(`${theme}-${width}: Tier2 spoken yes is a model turn, no approval`, approvedActions.length===beforeTier2 && turnCallCount===beforeTier2Turn+1 && lastTurnText==='yes');
        approvalResult={stopped:false,reason:'agent offline'};
        await tier2.locator('.voice-action-approve-btn').click();
        await tier2.locator('.voice-action-server-msg').waitFor();
        check(`${theme}-${width}: Tier2 button sends exact via body`, JSON.stringify(approvedActions.at(-1).body)===JSON.stringify({sessionId:'sess-voice-actions-1',payloadHash:'tier2-hash',via:'button'}));
        check(`${theme}-${width}: Stop not performed reports reason`, await tier2.locator('.voice-action-server-msg').textContent()==='Stop requested: agent offline');
        await page.locator("#voice-end-btn").click();
        const managerCases = [
          ['send_message','Send message','Sent',{}],['send_room_message','Post to room','Sent',{}],
          ['create_task','Create task','Created AGEN-1',{}],['assign_task','Assign task','Done AGEN-1',{}],['release_task','Release task','Done AGEN-1',{}],
          ['set_preview_required','Set preview required','Done AGEN-1',{}],['request_outcome','Request outcome','Asked',{}],['ask_owner','Ask owner','Asked',{}],
          ['answer_request','Answer request','Answered',{}],['decide_request','Decide request','Approved',{approve:true}],['decide_request','Decide request','Declined',{approve:false}],
          ['stop_agent','Stop agent','Stop requested',{}],['launch_agent','Launch agent','Launch queued',{}],['create_schedule','Create schedule','Scheduled',{}],
          ['pause_schedule','Pause schedule','Paused',{}],['resume_schedule','Resume schedule','Resumed',{}],['delete_schedule','Delete schedule','Deleted',{}],
          ['decide_knowledge','Decide knowledge','Approved',{decision:'approve'}],['decide_knowledge','Decide knowledge','Rejected',{decision:'reject'}],['future_action','future_action','Done',{}],
        ];
        for (const [index, item] of managerCases.entries()) {
          const [action,title,result,args]=item;
          const id='matrix-'+index;
          await page.evaluate(({id,action,args})=>{ const tab=(window as any).__voiceTab;tab.turns.push({userText:'Review this action',agentReply:'Please review.',action:{id,kind:'action',action,args,summary:'Exact line one\nExact line two [Sent by you via voice]',workspaceId:'default',workspaceName:'fleet',status:'pending',sessionId:'s',payloadHash:'h',expiresAt:Date.now()+600000}});tab.dontSave=tab.dontSave; },{id,action,args});
          await page.evaluate(()=>(window as any).__voiceTab.stressState('listening'));
          const card=page.locator(`[data-action-id="${id}"]`);
          check(`${theme}-${width}: ${action} label`,await card.locator('.voice-action-target').textContent()===title);
          check(`${theme}-${width}: ${action} same-workspace suffix`,await card.locator('.same-workspace').count()===1);
          approvalResult={taskKey:'AGEN-1'};
          await card.locator('.voice-action-approve-btn').click();
          await card.locator('.voice-action-server-msg').waitFor();
          check(`${theme}-${width}: ${action} result`,await card.locator('.voice-action-server-msg').textContent()===result);
          check(`${theme}-${width}: Tier1 exact body`,JSON.stringify(approvedActions.at(-1).body)===JSON.stringify({sessionId:'s',payloadHash:'h'}));
        }


        // AGEN-69: the target line names the target workspace when it differs from the one the tab sends.
        const wsCases: [string, any, string, string][] = [
          ['ws-msg-cross', {kind:'message',target:'claude-laptop',text:'Please check the workspace.',workspaceId:'other',workspaceName:'han-test'}, 'Send to claude-laptop · han-test', 'cross'],
          ['ws-task-cross', {kind:'task',project:'agent-fleet',title:'Do it',workspaceId:'other',workspaceName:'han-test'}, 'New task in agent-fleet · han-test', 'cross'],
          ['ws-msg-same', {kind:'message',target:'claude-laptop',text:'Please check the workspace.',workspaceId:'default',workspaceName:'fleet'}, 'Send to claude-laptop', 'same'],
          ['ws-task-same', {kind:'task',project:'agent-fleet',title:'Do it',workspaceId:'default',workspaceName:'fleet'}, 'New task in agent-fleet', 'same'],
        ];
        for (const [id, base, title, mode] of wsCases) {
          await page.evaluate(({id,base})=>{const tab=(window as any).__voiceTab;tab.turns.push({userText:'Send it',agentReply:'Please review.',action:{id,...base,status:'pending',sessionId:'s-ws',payloadHash:'h-'+id,expiresAt:Date.now()+600000}});},{id,base});
          await page.evaluate(()=>(window as any).__voiceTab.stressState('listening'));
          const card = page.locator(`[data-action-id="${id}"]`);
          await card.scrollIntoViewIfNeeded();
          check(`${theme}-${width}: ${id} target line`, (await card.locator('.voice-action-target').textContent()) === title, await card.locator('.voice-action-target').textContent() ?? '');
          if (mode === 'cross') check(`${theme}-${width}: ${id} no duplicate workspace line`, await card.locator('.voice-action-workspace').count() === 0);
          else check(`${theme}-${width}: ${id} same-workspace card unchanged (muted suffix)`, await card.locator('.same-workspace').count() === 1);
          check(`${theme}-${width}: ${id} no phone overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          if (id === 'ws-msg-cross' || id === 'ws-task-cross') await page.screenshot({path:`${output}/workspace-card-${id}-${theme}-${width}.png`});
          const before = approvedActions.length;
          await card.locator('.voice-action-approve-btn').click();
          await card.locator('.voice-action-server-msg').waitFor();
          check(`${theme}-${width}: ${id} approve payload unchanged`, approvedActions.length === before + 1 && JSON.stringify(approvedActions.at(-1).body) === JSON.stringify({sessionId:'s-ws',payloadHash:'h-'+id}));
        }
        }
        // Keep real element handles alive through 20 state changes between pointer down/up.
        for(const [index,interaction] of ['mouse-approve','mouse-cancel','touch-approve','touch-cancel'].entries()){
          const id=`stress-${interaction}`;
          await page.evaluate(({id})=>{const tab=(window as any).__voiceTab;tab.turns.push({userText:'Review this action',agentReply:'Please review.',action:{id,kind:'action',action:'assign_task',summary:'Assign AGEN-1 to codex-1.',sessionId:'stress-session',payloadHash:id,workspaceId:'default',status:'pending',expiresAt:Date.now()+600000}});tab.dontSave=tab.dontSave;},{id});
          await page.evaluate(()=>(window as any).__voiceTab.stressState('listening'));
          const card=page.locator(`[data-action-id="${id}"]`);
          await card.waitFor({state:'attached'});
          const selector=interaction.endsWith('approve')?'.voice-action-approve-btn':'.voice-action-cancel-btn';
          const button=await card.locator(selector).elementHandle();
          await button!.scrollIntoViewIfNeeded();
          const refs=await page.evaluateHandle(({id,selector})=>{const card=document.querySelector(`[data-action-id="${id}"]`)!;return {card,button:card.querySelector(selector),group:card.closest('.voice-turn-group')};},{id,selector});
          const box=await button!.boundingBox();if(!box)throw Error('Stress button missing');const point={x:box.x+box.width/2,y:box.y+box.height/2};
          const beforeApprove=approvedActions.length,beforeCancel=cancelledActions.length;
          const touch=interaction.startsWith('touch');const cdp=touch?await page.context().newCDPSession(page):null;
          if(touch)await cdp!.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});else{await page.mouse.move(point.x,point.y);await page.mouse.down();}
          await page.evaluate(()=>{const tab=(window as any).__voiceTab;for(let i=0;i<20;i++)tab.stressState(['listening','hearing','thinking','speaking'][i%4]);});
          check(`${theme}-${width}: ${interaction} stable nodes during20 state changes`,await refs.evaluate((ref:any)=>ref.card===document.querySelector(`[data-action-id="${ref.card.dataset.actionId}"]`)&&ref.card.isConnected&&ref.button.isConnected&&ref.group===ref.card.closest('.voice-turn-group')));
          if(touch)await cdp!.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});else await page.mouse.up();
          await card.locator('.voice-action-status-badge').waitFor();
          check(`${theme}-${width}: ${interaction} delivered exactly once`,approvedActions.length===beforeApprove+(interaction.endsWith('approve')?1:0)&&cancelledActions.length===beforeCancel+(interaction.endsWith('cancel')?1:0));
          await page.evaluate(()=>{const tab=(window as any).__voiceTab;for(let i=0;i<20;i++)tab.stressState(['listening','hearing','thinking','speaking'][i%4]);});
          check(`${theme}-${width}: ${interaction} decided card identity stable`,await refs.evaluate((ref:any)=>ref.card===document.querySelector(`[data-action-id="${ref.card.dataset.actionId}"]`)&&ref.card.isConnected&&ref.group===ref.card.closest('.voice-turn-group')));
          await cdp?.detach();await refs.dispose();await button?.dispose();
        }
        // stopAll waits for playback/TTS drains; on a machine where the audio stack stalls it never
        // settles and there is no Playwright timeout on evaluate. Bound it and keep going: the
        // remaining check is about page errors, not about a clean audio drain.
        try {
          await withTimeout(page.evaluate(()=>(window as any).__voiceTab.stopAll()), 5000, "stopAll");
        } catch (e) {
          console.error(`teardown ${theme}-${width}: ${(e as Error).message}`);
        }

        // Clean exit
        check(`${theme}-${width}: No uncaught page errors`, pageErrors.length === 0, pageErrors.join("; "));
      } finally {
        await closePageQuietly(page);
        store.db.close();
        rmSync(hub.dataDir, { recursive: true, force: true });
      }
    }
  }
} finally {
  await closeBrowserQuietly(browser);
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
// Playwright can leave a media handle open after teardown; exit explicitly so a finished run never waits for stageGuard.
process.exit(0);
