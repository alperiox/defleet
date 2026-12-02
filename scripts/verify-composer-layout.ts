// bun scripts/verify-composer-layout.ts [output-directory]
// Measures the composer with real layout: attach row on the chat column's left edge, action buttons bottom-aligned to the
// text box at 1, 3 and 8 lines, chips, and no overflow from phone to desktop. In-process Hono, no listener.
import { createRequire } from "node:module";
import { mkdirSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/composer-layout");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const checks: unknown[] = [];
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

const measure = (page: any) => page.evaluate(() => {
  const r = (el: Element | null) => { if (!el) return null; const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
  const buttons = [...document.querySelectorAll(".composer-actions button, .composer .dictate-button")].map((b) => ({ id: b.id || b.className, ...r(b) }));
  const voice = document.querySelector("#voice-status");
  const voiceButtons = voice && !(voice as HTMLElement).hidden ? [...voice.querySelectorAll("button")].map((b) => ({ id: b.textContent || b.id, ...r(b) })) : [];
  const compose = r(document.querySelector("#compose"))!;
  return {
    attach: r(document.querySelector("#attachBtn")),
    attachTools: r(document.querySelector(".attachment-tools")),
    inner: r(document.querySelector(".composer-inner")),
    compose,
    buttons,
    dictate: r(document.querySelector(".composer .dictate-button")),
    voice: r(document.querySelector("#voice-status")),
    voiceButtons,
    chip: r(document.querySelector(".attachment-chip")),
    overflowing: document.documentElement.scrollWidth > window.innerWidth + 1,
  };
});

const near = (a: number, b: number, tolerance = 1) => Math.abs(a - b) <= tolerance;

try {
  for (const theme of ["light", "dark"]) for (const width of [1440, 430, 390]) {
    const { app, hub, store } = createApp(":memory:", "preview-only", { hubOwner: "owner" });
    store.addAgent({ name: "claude-1", owner: "owner", device: "test", skills: [] });
    const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme: theme, reducedMotion: "reduce", ...(theme === "light" && width === 1440 ? { recordVideo: { dir: output, size: { width: 1440, height: 1000 } } } : {}) });
    await context.addInitScript(() => {
      const w = window as any;
      Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
      class FakeAudioContext {
        sampleRate = 16000;
        destination = {};
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 256, frequencyBinCount: 128, connect() {}, disconnect() {}, getByteTimeDomainData(a: Uint8Array) { a.fill(128); } }; }
        resume() { return Promise.resolve(); }
        close() { return Promise.resolve(); }
      }
      w.AudioContext = FakeAudioContext;
      Object.defineProperty(window, "MediaRecorder", { configurable: true, value: undefined });
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }], getAudioTracks: () => [{ stop() {} }] }) } });
    });
    const page = await context.newPage();
    const errors: string[] = []; page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.route("**/*", async (route: any) => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (path === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: hello\ndata: 1\n\n" });
      const res = await app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(), body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
    const setLines = async (lines: number) => {
      const text = Array.from({ length: lines }, (_, i) => "line " + (i + 1) + " of the message").join("\n");
      await page.locator("#compose").fill(text);
      await page.locator("#compose").dispatchEvent("input");
      await page.waitForTimeout(80);
    };
    const assertAligned = async (label: string, viewportWidth: number) => {
      const m = await measure(page);
      check(m.attach, `${label}: no attach button`);
      if (viewportWidth <= 820) {
        check(near(m.attach!.left, m.inner!.left), `${label}: attach left ${m.attach!.left} != inner left ${m.inner!.left}`);
        check(near(m.attach!.bottom, m.compose.bottom), `${label}: attach bottom ${m.attach!.bottom} != compose bottom ${m.compose.bottom}`);
        check(m.attach!.height >= 44 && m.attach!.width >= 44, `${label}: attach target < 44px`);
      } else {
        check(near(m.attach!.left, m.compose.left), `${label}: attach left ${m.attach!.left} != compose left ${m.compose.left}`);
        check(m.attachTools!.right <= m.inner!.right + 1, `${label}: the attach row overflows the chat column`);
      }
      check(m.dictate, `${label}: no Dictate button in the composer`);
      check(m.buttons.length >= 2, `${label}: expected Dictate and Send, got ${m.buttons.length}`);
      const heights = new Set(m.buttons.map((b: any) => Math.round(b.height)));
      check(heights.size === 1, `${label}: action buttons differ in height ${JSON.stringify([...heights])}`);
      check([...heights][0] >= 44, `${label}: action button height ${[...heights][0]} < 44`);
      for (const b of m.buttons) check(near(b.bottom, m.compose.bottom), `${label}: ${b.id} bottom ${b.bottom} != text box bottom ${m.compose.bottom}`);
      check(!m.overflowing, `${label}: sideways scroll`);
      return m;
    };

    try {
      await page.goto("http://fleet.test/?token=preview-only#/dm/claude-1");
      await page.locator("#compose").waitFor();
      await page.locator("#composer").evaluate((el: HTMLElement) => { el.hidden = false; });
      await assertAligned(`${theme}/${width} 1 line`, width);
      await page.screenshot({ path: `${output}/${theme}-${width}-1line.png`, fullPage: true });

      await setLines(3);
      await assertAligned(`${theme}/${width} 3 lines`, width);
      await setLines(6);
      const six = await assertAligned(`${theme}/${width} 6 lines`, width);
      check(six.compose.height > 90, `${theme}/${width}: the text box did not grow (${six.compose.height})`);
      await page.screenshot({ path: `${output}/${theme}-${width}-6lines.png`, fullPage: true });
      await setLines(8);
      await assertAligned(`${theme}/${width} 8 lines`, width);

      // An attachment chip sits in the same column and must not push anything sideways.
      await setLines(1);
      await page.locator("#attachmentInput").setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: PNG });
      await page.locator(".attachment-chip").first().waitFor({ timeout: 5000 });
      const chip = await assertAligned(`${theme}/${width} with a chip`, width);
      check(chip.chip && near(chip.chip.left, chip.inner!.left), `${theme}/${width}: chip left ${chip.chip?.left} != ${chip.inner!.left}`);
      await page.screenshot({ path: `${output}/${theme}-${width}-chip.png`, fullPage: true });

      // The recording bar is an overlay, but its Stop/Cancel are part of the states the brief names.
      await page.locator(".composer .dictate-button").click();
      await page.locator("#voice-status[data-state='recording']").waitFor({ timeout: 5000 });
      const rec = await measure(page);
      check(rec.voiceButtons.length >= 2, `${theme}/${width}: recording bar has no Stop/Cancel`);
      for (const b of rec.voiceButtons) check(b.height >= 44, `${theme}/${width}: ${b.id} is ${b.height}px in the recording bar`);
      await page.screenshot({ path: `${output}/${theme}-${width}-recording.png`, fullPage: true });
      await page.locator("#voice-status").getByRole("button", { name: "Cancel" }).click();
      await page.waitForTimeout(100);
      checks.push({ theme, width, attachAligned: "pass", oneThreeEightLines: "pass", equalHeights: "pass", dictate: "pass", chip: "pass", recordingBar: "pass", sidewaysScroll: false, pageErrors: errors });
      check(errors.length === 0, errors.join("\n"));
    } finally {
      const video = page.video(); await page.close(); await context.close(); if (video) renameSync(await video.path(), `${output}/composer-layout-demo.webm`);
      store.db.close();
    }
  }

  // Tablet and laptop widths: alignment without screenshots.
  for (const width of [1280, 768, 400]) {
    const { app, store } = createApp(":memory:", "preview-only", { hubOwner: "owner" });
    store.addAgent({ name: "claude-1", owner: "owner", device: "test", skills: [] });
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "light", reducedMotion: "reduce" });
    const page = await context.newPage();
    await page.route("**/*", async (route: any) => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (path === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: hello\ndata: 1\n\n" });
      const res = await app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(), body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
    try {
      await page.goto("http://fleet.test/?token=preview-only#/dm/claude-1");
      await page.locator("#compose").waitFor();
      await page.locator("#composer").evaluate((el: HTMLElement) => { el.hidden = false; });
      await page.waitForTimeout(250);   // let the dictation observer inject Dictate before measuring
      const m = await page.evaluate(() => {
        const r = (el: Element | null) => { const b = el!.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
        const c = r(document.querySelector("#compose"));
        return { attach: r(document.querySelector("#attachBtn")), inner: r(document.querySelector(".composer-inner")), compose: c, buttons: [...document.querySelectorAll(".composer-actions button, .composer .dictate-button")].map((b) => r(b)), overflow: document.documentElement.scrollWidth > innerWidth + 1 };
      });
      if (width <= 820) {
        check(near(m.attach.left, m.inner.left), `${width}: attach left ${m.attach.left} != ${m.inner.left}`);
        check(near(m.attach.bottom, m.compose.bottom), `${width}: attach bottom ${m.attach.bottom} != ${m.compose.bottom}`);
      } else {
        check(near(m.attach.left, m.compose.left), `${width}: attach left ${m.attach.left} != ${m.compose.left}`);
      }
      for (const b of m.buttons) check(near(b.bottom, m.compose.bottom), `${width}: button bottom ${b.bottom} != ${m.compose.bottom}`);
      check(!m.overflow, `${width}: sideways scroll`);
      checks.push({ width, attachAligned: "pass", buttonsBottomAligned: "pass", sidewaysScroll: false });
    } finally { await page.close(); await context.close(); store.db.close(); }
  }
} finally { await browser.close(); }
await Bun.write(`${output}/checks.json`, JSON.stringify(checks, null, 2));
console.log(JSON.stringify(checks, null, 2));
