// bun scripts/verify-voice-agent.ts [output-directory]
// Verification for Voice tab UI (mic, live chat transcript, tool cards, timings, transcripts persistence, visibilitychange stop, themes & responsive layouts).
import { createRequire } from "node:module";
import { mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createApp } from "../src/app";
import { closeBrowserQuietly, closePageQuietly } from "./voice-preflight";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/voice-agent");
mkdirSync(output, { recursive: true });

function createWavBytes(durationSeconds = 1, sampleRate = 16000) {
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

function ensureRealAudioFile(): string {
  const candidate = "/tmp/rt/in.wav";
  if (existsSync(candidate)) return candidate;
  const synthPath = "/tmp/voice-test-real-audio.wav";
  if (existsSync(synthPath)) return synthPath;
  try {
    spawnSync("say", ["-o", "/tmp/voice-say.aiff", "What tasks are open in the fleet workspace right now?"]);
    spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "2", "/tmp/voice-sil2.wav"]);
    spawnSync("ffmpeg", ["-y", "-i", "/tmp/voice-say.aiff", "-ar", "48000", "-ac", "1", "/tmp/voice-say.wav"]);
    spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "4", "/tmp/voice-sil4.wav"]);
    spawnSync("ffmpeg", ["-y", "-i", "/tmp/voice-sil2.wav", "-i", "/tmp/voice-say.wav", "-i", "/tmp/voice-sil4.wav", "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]", "-map", "[out]", synthPath]);
    if (existsSync(synthPath)) return synthPath;
  } catch {}
  return candidate;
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

try {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1440, 390] as const) {
      const height = width === 390 ? 844 : 960;
      console.log(`\n--- Running verification for ${theme} at ${width}px ---`);

      const { app, hub, store } = createApp(":memory:", "preview-token", {
        hubOwner: "owner",
        voice: {
          url: "http://127.0.0.1:18114/v1/audio/transcriptions",
          kind: "mlx",
          fetch: async () => Response.json({ text: "What tasks are open in fleet?" }),
        },
      });

      store.addAgent({ name: "codex-1", owner: "owner", device: "Mac", skills: [] });
      store.addAgent({ name: "claude-1", owner: "owner", device: "Mac", skills: [] });
      hub.humanCreateTask({ project: "agent-fleet", title: "Voice agent UI" });

      // In-memory fake database for voice sessions
      let savedSessions = [
        {
          id: "sess-prev-1",
          title: "Fleet status overview",
          firstWords: "Give me a briefing on open tasks",
          createdAt: Date.now() - 3600000,
          turnCount: 1,
          turns: [
            {
              id: "turn-1",
              userText: "Give me a briefing on open tasks",
              agentReply: "You have 3 open tasks in project agent-fleet.",
              toolCalls: [
                {
                  name: "list_tasks",
                  args: { project: "agent-fleet" },
                  result: "AGEN-53, AGEN-54, AGEN-55",
                },
              ],
              timings: { listenMs: 1200, thinkMs: 400, ttsMs: 250 },
              createdAt: Date.now() - 3600000,
            },
          ],
        },
        {
          id: "sess-prev-2",
          title: "Architecture review",
          firstWords: "How does voice session routing work?",
          createdAt: Date.now() - 7200000,
          turnCount: 2,
          turns: [
            {
              id: "turn-prev-2a",
              userText: "How does voice session routing work?",
              agentReply: "Voice turns are posted to /api/voice/turn.",
              createdAt: Date.now() - 7200000,
            },
            {
              id: "turn-prev-2b",
              userText: "Where are audio files stored?",
              agentReply: "Voice sessions store metadata and transcripts in sqlite.",
              createdAt: Date.now() - 7190000,
            },
          ],
        },
      ];

      let lastTurnSaveOption: boolean | null = null;
      let lastTurnWorkspaceId: string | null = null;
      let lastTurnSttMs: number | null = null;
      let turnCallCount = 0;
      let hubTtsEnabled = false;
      let forceHallucinationTranscribe = false;

      const page = await browser.newPage({
        viewport: { width, height },
        colorScheme: theme,
        reducedMotion: "reduce",
      });

      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      // Mock MediaRecorder, getUserMedia, and speechSynthesis in browser page context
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
            }, (window as any).synthHoldMs ?? 60);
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

      // Route intercepts for app + fake voice backend
      await page.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());

        if (url.pathname === "/api/events") {
          return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
        }

        if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
          if (forceHallucinationTranscribe) {
            forceHallucinationTranscribe = false;
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ text: "thank you." }),
            });
          }
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ text: "What tasks are open in fleet?", ms: 180 }),
          });
        }

        // Mock backend for AGEN-53 (Voice turn & sessions)
        if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
          turnCallCount++;
          const body = JSON.parse(req.postData() || "{}");
          lastTurnSaveOption = body.save;
          lastTurnWorkspaceId = body.workspaceId;
          lastTurnSttMs = body.sttMs;
          const sessionId = body.sessionId || `sess-${Date.now()}`;
          const newTurn = {
            id: `turn-${Date.now()}`,
            userText: body.text,
            agentReply: "There are 3 open tasks in agent-fleet: AGEN-53, AGEN-54, and AGEN-55.",
            toolCalls: [
              {
                name: "list_tasks",
                args: { project: "agent-fleet" },
                result: "AGEN-53, AGEN-54, AGEN-55",
              },
            ],
            timings: {
              listenMs: 1400,
              thinkMs: 380,
              ttsMs: 190,
            },
            createdAt: Date.now(),
          };

          if (body.save !== false) {
            let session = savedSessions.find((s) => s.id === sessionId);
            if (!session) {
              session = {
                id: sessionId,
                title: body.text.slice(0, 30),
                firstWords: body.text,
                createdAt: Date.now(),
                turnCount: 0,
                turns: [],
              };
              savedSessions.unshift(session);
            }
            session.turnCount++;
            session.turns.push(newTurn);
          }

          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              sessionId,
              reply: newTurn.agentReply,
              toolCalls: newTurn.toolCalls,
              timings: newTurn.timings,
            }),
          });
        }

        if (url.pathname === "/api/voice/sessions" && req.method() === "GET") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              sessions: savedSessions.map((s) => ({
                id: s.id,
                title: s.title,
                firstWords: s.firstWords,
                createdAt: s.createdAt,
                turnCount: s.turnCount,
              })),
            }),
          });
        }

        if (url.pathname.startsWith("/api/voice/sessions/") && req.method() === "GET") {
          const id = decodeURIComponent(url.pathname.replace("/api/voice/sessions/", ""));
          const session = savedSessions.find((s) => s.id === id);
          if (!session) return route.fulfill({ status: 404, body: JSON.stringify({ error: "Not found" }) });
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ session }),
          });
        }

        if (url.pathname.startsWith("/api/voice/sessions/") && req.method() === "DELETE") {
          const id = decodeURIComponent(url.pathname.replace("/api/voice/sessions/", ""));
          savedSessions = savedSessions.filter((s) => s.id !== id);
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
        }

        if (url.pathname === "/api/voice/sessions" && req.method() === "DELETE") {
          const count = savedSessions.length;
          savedSessions = [];
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, deleted: count }) });
        }

        // Mock backend for AGEN-54 (TTS optional audio endpoint)
        if (url.pathname === "/api/voice/speak" && req.method() === "POST") {
          if (!hubTtsEnabled) {
            return route.fulfill({
              status: 501,
              contentType: "application/json",
              body: JSON.stringify({ error: "No hub TTS configured" }),
            });
          }
          return route.fulfill({
            status: 200,
            contentType: "audio/wav",
            body: wavAudioBuffer,
          });
        }

        // Default app fetch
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
        // 1. Navigate to Voice tab
        await page.goto("https://fleet.test/?token=preview-token#/voice");
        await page.locator("#v-voice:not([hidden])").waitFor();
        await page.locator("#voice-mic-btn").waitFor();

        check(`${theme}-${width}: Voice tab loads without hidden attribute`, await page.locator("#v-voice").isVisible());

        // Verify sideways scroll
        const scrollOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        check(`${theme}-${width}: No sideways scroll`, scrollOverflow <= 1, `${scrollOverflow}px`);

        // Check touch targets >= 44px
        const micBox = await page.locator("#voice-mic-btn").boundingBox();
        check(`${theme}-${width}: Mic button height >= 56px`, !!micBox && micBox.height >= 56, `height=${micBox?.height}px`);
        const newBtnBox = await page.locator("#voice-new-btn").boundingBox();
        check(`${theme}-${width}: New session button >= 44px`, !!newBtnBox && newBtnBox.height >= 44, `height=${newBtnBox?.height}px`);
        const dontSaveBox = await page.locator(".voice-dont-save-label").boundingBox();
        check(`${theme}-${width}: Save toggle touch target >= 44px`, !!dontSaveBox && dontSaveBox.height >= 44, `height=${dontSaveBox?.height}px`);

        // Check toggle text isn't clipped (scrollWidth <= clientWidth)
        const toggleCheck = await page.locator(".voice-dont-save-label").evaluate((el) => {
          const span = el.querySelector(".voice-dont-save-text") || el.querySelector("span");
          const spanClipped = span ? span.scrollWidth > span.clientWidth : false;
          const labelClipped = el.scrollWidth > el.clientWidth;
          return {
            clipped: spanClipped || labelClipped,
            labelScrollWidth: el.scrollWidth,
            labelClientWidth: el.clientWidth,
            spanScrollWidth: span ? span.scrollWidth : 0,
            spanClientWidth: span ? span.clientWidth : 0,
            text: span ? span.innerText : "",
          };
        });
        check(
          `${theme}-${width}: Don't save toggle text isn't clipped (scrollWidth <= clientWidth)`,
          !toggleCheck.clipped,
          `text="${toggleCheck.text}", label: ${toggleCheck.labelScrollWidth}<=${toggleCheck.labelClientWidth}, span: ${toggleCheck.spanScrollWidth}<=${toggleCheck.spanClientWidth}`,
        );

        // Check empty-state text is fully inside its card without cutoff and sits strictly above mic panel
        const emptyStateMetrics = await page.locator("#voice-empty .empty-desc").evaluate((descEl) => {
          const chatEl = document.getElementById("voice-chat");
          const emptyEl = document.getElementById("voice-empty");
          const micPanel = document.getElementById("voice-mic-panel");
          if (!chatEl || !emptyEl || !micPanel) return null;
          const descRect = descEl.getBoundingClientRect();
          const chatRect = chatEl.getBoundingClientRect();
          const micRect = micPanel.getBoundingClientRect();
          const insideChat =
            descRect.top >= chatRect.top &&
            descRect.bottom <= chatRect.bottom &&
            descRect.left >= chatRect.left &&
            descRect.right <= chatRect.right;
          const noOverflow = chatEl.scrollHeight <= chatEl.clientHeight + 1;
          const clearOfMicPanel = descRect.bottom <= micRect.top && chatRect.bottom <= micRect.top;
          return {
            insideChat,
            noOverflow,
            clearOfMicPanel,
            descBottom: descRect.bottom,
            chatBottom: chatRect.bottom,
            micTop: micRect.top,
          };
        });
        check(
          `${theme}-${width}: Empty-state text is fully inside its card without scroll or cutoff`,
          !!emptyStateMetrics && emptyStateMetrics.insideChat && emptyStateMetrics.noOverflow,
        );
        check(
          `${theme}-${width}: Empty-state text and chat card sit strictly above mic panel (no overlap)`,
          !!emptyStateMetrics && emptyStateMetrics.clearOfMicPanel,
          `descBottom=${emptyStateMetrics?.descBottom} <= micTop=${emptyStateMetrics?.micTop}, chatBottom=${emptyStateMetrics?.chatBottom} <= micTop=${emptyStateMetrics?.micTop}`,
        );

        // Check credit line exists, has exact text and link, and is fully inside viewport without clipping
        const creditLocator = page.locator("#voice-credit");
        check(`${theme}-${width}: Voice credit line visible`, await creditLocator.isVisible());
        const creditLinkLocator = page.locator("#voice-credit a");
        const creditText = (await creditLinkLocator.innerText()).trim();
        check(
          `${theme}-${width}: Credit text is exactly "Voice by Supertonic"`,
          creditText === "Voice by Supertonic",
          `got "${creditText}"`,
        );
        const creditHref = await creditLinkLocator.getAttribute("href");
        check(
          `${theme}-${width}: Credit link href is https://huggingface.co/Supertone/supertonic-3`,
          creditHref === "https://huggingface.co/Supertone/supertonic-3",
          `got "${creditHref}"`,
        );
        const creditTarget = await creditLinkLocator.getAttribute("target");
        const creditRel = (await creditLinkLocator.getAttribute("rel")) ?? "";
        check(
          `${theme}-${width}: Credit link target=_blank and rel has noopener noreferrer`,
          creditTarget === "_blank" && creditRel.includes("noopener") && creditRel.includes("noreferrer"),
          `target="${creditTarget}", rel="${creditRel}"`,
        );

        const creditMetrics = await creditLinkLocator.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return {
            unclipped: el.scrollWidth <= el.clientWidth + 1,
            insideViewport:
              rect.top >= 0 &&
              rect.left >= 0 &&
              rect.right <= window.innerWidth &&
              rect.bottom <= window.innerHeight,
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
            left: Math.round(rect.left),
            right: Math.round(rect.right),
          };
        });
        check(
          `${theme}-${width}: Credit link is unclipped and fully inside viewport`,
          creditMetrics.unclipped && creditMetrics.insideViewport,
          `unclipped=${creditMetrics.unclipped}, inside=${creditMetrics.insideViewport}, rect=[${creditMetrics.top},${creditMetrics.bottom},${creditMetrics.left},${creditMetrics.right}]`,
        );

        if (width === 390) {
          const bnavBox = await page.locator(".bottom-nav").boundingBox();
          const bnavTop = bnavBox ? bnavBox.y : height;
          const idleMicVisibleWithoutScrolling = !!micBox && micBox.y >= 0 && (micBox.y + micBox.height <= bnavTop) && (micBox.y + micBox.height <= height);
          check(
            `${theme}-${width}: Idle Talk button fully visible without scrolling at 390x844`,
            idleMicVisibleWithoutScrolling,
            `mic.y=${micBox?.y}, mic.bottom=${(micBox?.y ?? 0) + (micBox?.height ?? 0)}, bnav.top=${bnavTop}`,
          );
          const creditBox = await creditLocator.boundingBox();
          const creditAboveNav = !!creditBox && creditBox.y >= 0 && (creditBox.y + creditBox.height <= bnavTop);
          check(
            `${theme}-${width}: Credit line sits strictly above bottom nav at 390x844`,
            creditAboveNav,
            `credit.bottom=${(creditBox?.y ?? 0) + (creditBox?.height ?? 0)}, bnav.top=${bnavTop}`,
          );
        }

        // Capture initial idle screenshot with credit line
        await page.screenshot({ path: `${output}/voice-idle-${theme}-${width}.png`, fullPage: false });
        await page.screenshot({ path: `${output}/voice-credit-${theme}-${width}.png`, fullPage: false });

        // 2. Transcripts list displays initial sessions
        if (width === 1440) {
          await page.locator(".voice-session-row").first().waitFor();
          const sessionTitle = await page.locator(".voice-session-title").first().innerText();
          check(`${theme}-${width}: Transcript list shows session title`, sessionTitle.includes("Fleet status overview"));
          const metas = await page.locator(".voice-session-meta").allInnerTexts();
          const hasSingular = metas.some((m) => m.includes("1 turn") && !m.includes("1 turns"));
          const hasPlural = metas.some((m) => m.includes("2 turns"));
          check(`${theme}-${width}: Pluralises turn count ("1 turn" and "2 turns")`, hasSingular && hasPlural, metas.join(" | "));
        } else {
          // On mobile, check drawer toggle
          const histBtn = page.locator("#voice-toggle-history-btn");
          check(`${theme}-${width}: Mobile history toggle button visible`, await histBtn.isVisible());
          await histBtn.click();
          await page.locator(".voice-transcripts-panel").waitFor();
          check(`${theme}-${width}: Mobile history panel opens`, await page.locator(".voice-transcripts-panel").isVisible());
          const metas = await page.locator(".voice-session-meta").allInnerTexts();
          const hasSingular = metas.some((m) => m.includes("1 turn") && !m.includes("1 turns"));
          const hasPlural = metas.some((m) => m.includes("2 turns"));
          check(`${theme}-${width}: Mobile pluralises turn count ("1 turn" and "2 turns")`, hasSingular && hasPlural, metas.join(" | "));
          await page.screenshot({ path: `${output}/voice-history-mobile-${theme}-${width}.png`, fullPage: false });
          // Toggle back to chat
          await histBtn.click();
          await page.locator(".voice-chat-col").waitFor();
        }

        // -------------------------------------------------------------
        // 3. Hands-free conversation mode (AGEN-59)
        // -------------------------------------------------------------
        hubTtsEnabled = false; // ensure fallback to browser speechSynthesis is used

        // Click "Start conversation"
        await page.locator("#voice-conversation-btn").click();
        await page.locator("#voice-state-row:not([hidden])").waitFor();
        await page.locator("#voice-state-label").waitFor();
        await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);

        const stateText = await page.locator("#voice-state-label").evaluate((el) => el.textContent?.trim());
        check(`${theme}-${width}: Start conversation opens hands-free mode in Listening state`, stateText === "Listening");
        check(`${theme}-${width}: Hands-free conversation shows End conversation button`, await page.locator("#voice-end-btn").isVisible());

        // 3a. Turn 1: Human speaks (sustained energy >= 300ms)
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        check(`${theme}-${width}: Speech detection transitions state to Hearing you`, true);

        // Silence >= 800ms ends utterance -> Thinking -> Speaking. The VAD can miss the first
        // silence window on a loaded machine, so retry the silence step once; Speaking is still
        // required, this only removes the race.
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));
        // A loaded m4 can take well over the default 30 s to drive this mock turn; the wait is the
        // check (a stuck turn still fails), it just needs a budget that is not the Playwright default.
        try {
          await page.waitForFunction(
            () => document.getElementById("voice-state-label")?.textContent?.trim() === "Speaking",
            null,
            { timeout: 45000 },
          );
        } catch {
          throw new Error(
            `${theme}-${width}: the mocked turn never reached Speaking after 45 s ` +
              `(the page/renderer did not advance; the STT service is mocked and healthy, so this is not an STT failure)`,
          );
        }
        check(`${theme}-${width}: Turn transitions to Speaking`, true);
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));

        // Verify spoken reply was played through speechSynthesis
        const spoken = await page.evaluate(() => (window as any).synthFixture.spokenTexts);
        check(`${theme}-${width}: Reply spoken via speechSynthesis`, spoken.some((s: string) => s.includes("There are 3 open tasks")));

        // Speech ends -> state automatically returns to Listening without taps
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");
        check(`${theme}-${width}: Automatically resumes Listening without further taps`, true);

        // Verify bubbles & cards rendered
        await page.locator(".voice-user-bubble").waitFor();
        const userText = await page.locator(".voice-user-bubble").innerText();
        check(`${theme}-${width}: User speech bubble rendered`, userText.includes("What tasks are open in fleet?"));

        await page.locator(".voice-agent-bubble").waitFor();
        const agentText = await page.locator(".voice-agent-bubble").innerText();
        check(`${theme}-${width}: Agent reply bubble rendered`, agentText.includes("There are 3 open tasks"));

        await page.locator(".voice-tool-card").waitFor();
        const toolName = await page.locator(".voice-tool-name").innerText();
        check(`${theme}-${width}: Tool card rendered with name`, toolName === "list_tasks");

        await page.locator(".voice-timings").waitFor();
        const timingsText = await page.locator(".voice-timings").innerText();
        check(`${theme}-${width}: Timings indicator rendered`, timingsText.includes("listen ") && timingsText.includes("think "));
        check(
          `${theme}-${width}: Timings indicator shows STT server time and upload KB`,
          timingsText.includes("stt ") && timingsText.includes("server") && timingsText.includes("KB"),
          timingsText,
        );

        check(`${theme}-${width}: Turn payload carries workspaceId`, !!lastTurnWorkspaceId);
        check(`${theme}-${width}: Turn payload carries sttMs`, typeof lastTurnSttMs === "number" && lastTurnSttMs >= 0);
        check(`${theme}-${width}: Credit line remains visible during hands-free conversation`, await page.locator("#voice-credit").isVisible());

        // Capture populated conversation screenshot
        await page.screenshot({ path: `${output}/voice-conversation-${theme}-${width}.png`, fullPage: false });

        // The reply can finish while the screenshot is taken on a fast machine. Turn 2 must start from
        // Listening, otherwise the next state waits race a reply that is already over.
        await page.waitForFunction(
          () => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening",
          null,
          { timeout: 15000 },
        );

        // 3b. Turn 2: Test Barge-in
        // The fake utterance auto-ends after 60 ms, which is shorter than the barge-in setup on a
        // loaded machine. Hold this turn's utterance until the test cancels it, then restore.
        await page.evaluate(() => { (window as any).synthHoldMs = 5000; });
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Speaking");

        // While assistant is speaking, human barges in with high energy >= 0.08 for >= 300ms
        const initialCancels = await page.evaluate(() => (window as any).synthFixture.cancelledCount);
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.25));

        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        const afterCancels = await page.evaluate(() => (window as any).synthFixture.cancelledCount);
        check(`${theme}-${width}: Barge-in immediately cancels spoken playback`, afterCancels > initialCancels);
        check(`${theme}-${width}: Barge-in transitions state to Hearing you`, true);
        await page.evaluate(() => { (window as any).synthHoldMs = 60; });

        // Silence ends barged-in turn -> Thinking -> Speaking -> Listening
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));

        // 3c. Turn 3: Noise / hallucination rejection
        forceHallucinationTranscribe = true;
        const turnCountBeforeNoise = turnCallCount;
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.18));
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(0.005));
        // Returns directly to Listening without calling /api/voice/turn
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");
        await page.evaluate(() => (window as any).__voiceTab.setSimulatedEnergy(null));
        check(`${theme}-${width}: Noise/hallucination ignored, turn not called`, turnCallCount === turnCountBeforeNoise);
        check(`${theme}-${width}: Noise/hallucination ignored, turn not called`, turnCallCount === turnCountBeforeNoise);

        // 3d. End conversation button
        await page.locator("#voice-end-btn").click();
        await page.waitForFunction(() => !document.getElementById("voice-state-row") || document.getElementById("voice-state-row")?.hidden === true);
        check(`${theme}-${width}: End button exits hands-free mode`, await page.locator("#voice-actions-row").isVisible());

        // 3e. Hidden page stops hands-free conversation
        await page.locator("#voice-conversation-btn").click();
        await page.waitForFunction(() => (window as any).__voiceTab?.vadReady);
        await page.waitForFunction(() => document.getElementById("voice-state-label")?.textContent?.trim() === "Listening");
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { value: true, configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await page.waitForFunction(() => !document.getElementById("voice-state-row") || document.getElementById("voice-state-row")?.hidden === true);
        check(`${theme}-${width}: Hidden page stops hands-free conversation`, await page.locator("#voice-actions-row").isVisible());
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { value: false, configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });

        // -------------------------------------------------------------
        // 4. Push-to-talk secondary mode ("Tap to talk")
        // -------------------------------------------------------------
        hubTtsEnabled = true; // test hub audio on PTT
        await page.locator("#voice-mic-btn").click();
        await page.locator("#voice-mic-btn.listening").waitFor();
        check(`${theme}-${width}: Mic button transitions to listening state`, true);
        check(`${theme}-${width}: Meter row is visible when listening`, await page.locator("#voice-meter-row").isVisible());
        check(`${theme}-${width}: Title reflects recording`, (await page.title()).includes("Voice"));

        await page.locator("#voice-mic-btn").click();
        await page.waitForFunction(() => document.querySelectorAll(".voice-turn-group").length >= 2);
        check(`${theme}-${width}: Push-to-talk completes a turn`, true);

        // 4. Test "Don't save this session" toggle sends save:false
        const saveCheckbox = page.locator("#voice-dont-save");
        await saveCheckbox.check();
        check(`${theme}-${width}: Don't save toggle checked`, await saveCheckbox.isChecked());

        // Perform another recording turn. Wait for the mic to be idle: under load the previous turn may still be
        // finishing, and a click during that window would be ignored.
        const prevBubbleCount = await page.locator(".voice-user-bubble").count();
        await page.locator("#voice-mic-btn.idle").waitFor({ state: "visible", timeout: 10000 });
        await page.locator("#voice-mic-btn").click();
        await page.locator("#voice-mic-btn.listening").waitFor();
        await page.locator("#voice-mic-btn").click();
        await page.locator(".voice-agent-bubble").nth(prevBubbleCount).waitFor();

        check(`${theme}-${width}: POST /api/voice/turn received save=false`, lastTurnSaveOption === false);

        // Reset save toggle
        await saveCheckbox.uncheck();

        // 5. Test page visibilitychange stops recording and playback
        await page.locator("#voice-mic-btn").click();
        await page.locator("#voice-mic-btn.listening").waitFor();

        // Simulate backgrounding / phone locking (visibilitychange to hidden)
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { value: true, configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await page.locator("#voice-mic-btn.idle").waitFor();

        const micStateAfterHide = await page.locator("#voice-mic-btn").getAttribute("class");
        check(`${theme}-${width}: Hidden page stops mic recording`, micStateAfterHide?.includes("idle"));

        // Restore hidden
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { value: false, configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });

        // 6. Test opening a session from transcripts list
        if (width === 1440) {
          const sessionRowBtn = page.locator(".voice-session-open-btn").first();
          await sessionRowBtn.click();
          await page.waitForTimeout(300);
          const turnsCount = await page.locator(".voice-turn-group").count();
          check(`${theme}-${width}: Opening saved session loads turns`, turnsCount >= 1);
        } else {
          await page.locator("#voice-toggle-history-btn").click();
          await page.evaluate(() => { const b = document.getElementById("body"); if (b) b.scrollTop = 0; });
          const sessionRowBtn = page.locator(".voice-session-open-btn").first();
          await sessionRowBtn.click();
          await page.waitForTimeout(300);
          const turnsCount = await page.locator(".voice-turn-group").count();
          check(`${theme}-${width}: Opening saved session loads turns`, turnsCount >= 1);
        }

        // 7. Test "New session" resets current conversation turns
        await page.locator("#voice-new-btn").click();
        await page.waitForTimeout(200);
        check(`${theme}-${width}: New session clears active turns`, (await page.locator(".voice-turn-group").count()) === 0);
        check(`${theme}-${width}: Empty prompt shown after New session`, await page.locator("#voice-empty").isVisible());

        // 8. Test Delete All sessions with confirmation
        page.on("dialog", async (dialog) => {
          await dialog.accept();
        });
        if (width === 390) {
          const panelVis = await page.locator(".voice-transcripts-panel").isVisible();
          if (!panelVis) await page.locator("#voice-toggle-history-btn").click();
        }
        await page.locator("#voice-del-all-btn").click();
        await page.locator(".voice-sessions-empty").waitFor();
        const emptyMsg = await page.locator(".voice-sessions-empty").innerText();
        check(`${theme}-${width}: Delete all clears sessions list`, emptyMsg.includes("No saved transcripts"));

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

// -------------------------------------------------------------
// Real-audio hands-free verification with real Chromium audio capture
// -------------------------------------------------------------
console.log("\n--- Running real-audio hands-free verification (Chromium fake-audio file) ---");
const realAudioFile = ensureRealAudioFile();

const realAudioBrowser = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--disable-gpu",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${realAudioFile}`,
  ],
});

try {
  const { app, hub, store } = createApp(":memory:", "preview-token", {
    hubOwner: "owner",
  });
  store.addAgent({ name: "codex-1", owner: "owner", device: "Mac", skills: [] });
  hub.humanCreateTask({ project: "agent-fleet", title: "Real audio voice test" });

  const realContext = await realAudioBrowser.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ["microphone"],
  });

  const capturedUploads: { buffer: Buffer; contentType: string }[] = [];
  const capturedTurns: any[] = [];

  await realContext.route("http://localhost:8787/**", async (route: any) => {
    const req = route.request();
    const url = new URL(req.url());

    if (url.pathname === "/api/voice/transcribe" && req.method() === "POST") {
      const buf = req.postDataBuffer() ?? Buffer.alloc(0);
      capturedUploads.push({
        buffer: buf,
        contentType: req.headers()["content-type"] || "",
      });
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ text: "What tasks are open in fleet?" }),
      });
    }

    if (url.pathname === "/api/voice/turn" && req.method() === "POST") {
      const data = JSON.parse(req.postData() || "{}");
      capturedTurns.push(data);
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

    const res = await app.request(url.pathname + url.search, {
      method: req.method(),
      headers: { authorization: "Bearer preview-token" },
    });
    route.fulfill({
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: Buffer.from(await res.arrayBuffer()),
    });
  });

  const realPage = await realContext.newPage();
  await realPage.addInitScript(() => {
    localStorage.setItem("fleet-tour-done", "1");
        localStorage.setItem("fleet-voice-preferences", JSON.stringify({transport:"classic",interruption:"headphones"}));
    localStorage.setItem("token", "preview-token");
    const sy: any = window.speechSynthesis;
    (window as any).__spoken = [];
    if (sy) {
      sy.speak = (u: any) => {
        (window as any).__spoken.push(u.text);
        setTimeout(() => u.onend && u.onend(new Event("end")), 600);
      };
    }
  });

  await realPage.goto("http://localhost:8787/#/voice");
  await realPage.waitForSelector("#voice-conversation-btn");
  await realPage.click("#voice-conversation-btn");

  // Wait for VAD detection: Listening -> Hearing you -> upload
  await realPage.waitForFunction(
    () => document.getElementById("voice-state-label")?.textContent?.trim() === "Hearing you",
    null,
    { timeout: 15000 },
  );
  check("Real-audio: Speech onset detected via real audio stream (Listening -> Hearing you)", true);

  // Wait for transcription upload and turn completion
  await realPage.waitForFunction(
    () => {
      const s = document.getElementById("voice-state-label")?.textContent?.trim();
      return s === "Speaking" || s === "Listening" || (window as any).__spoken?.length > 0;
    },
    null,
    { timeout: 15000 },
  );

  check("Real-audio: Hands-free completed at least 1 turn", capturedUploads.length >= 1, `uploads=${capturedUploads.length}`);

  for (let i = 0; i < capturedUploads.length; i++) {
    const up = capturedUploads[i];
    check(`Real-audio: Upload ${i} Content-Type is audio/wav`, up.contentType.includes("audio/wav"), up.contentType);

    const tempFile = resolve(output, `real-upload-${i}.wav`);
    writeFileSync(tempFile, up.buffer);

    // Assert ffprobe exit 0, format is wav, 16 kHz mono, duration 1..8s, close to 3s ± 1.5s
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
    const decodesOk = probeExit && format.includes("wav") && duration >= 1.0 && duration <= 8.0;
    const durationCloseTo3 = duration >= 1.5 && duration <= 4.5;
    check(`Real-audio: Upload ${i} decodes with ffprobe (duration 1..8s)`, decodesOk, `exit=${probe.status}, format=${format}, duration=${duration.toFixed(2)}s`);
    check(`Real-audio: Upload ${i} is 16 kHz mono PCM16`, sampleRate === 16000 && channels === 1, `sampleRate=${sampleRate}, channels=${channels}`);
    check(`Real-audio: Upload ${i} speech clip duration close to 3s ± 1.5`, durationCloseTo3, `duration=${duration.toFixed(2)}s`);

    // Assert ffmpeg volumedetect mean_volume > -50 dB (non-silent, contains speech)
    const detect = spawnSync("ffmpeg", ["-i", tempFile, "-af", "volumedetect", "-f", "null", "/dev/null"]);
    const stderr = detect.stderr.toString();
    const match = stderr.match(/mean_volume:\s*([\d.-]+)\s*dB/);
    const meanVolume = match ? Number(match[1]) : -999;
    check(`Real-audio: Upload ${i} contains speech (mean_volume > -50 dB)`, meanVolume > -50, `mean_volume=${meanVolume} dB`);
  }

  await realPage.close();
  store.db.close();
  rmSync(hub.dataDir, { recursive: true, force: true });
} finally {
  await closeBrowserQuietly(realAudioBrowser);
}

let failed = 0;
for (const c of checks) {
  if (!c.ok) failed++;
}
console.log(`\n========================================`);
console.log(`${checks.length} checks, ${failed} failed. Screenshots in ${output}`);
console.log(`========================================\n`);

process.exit(failed ? 1 : 0);
