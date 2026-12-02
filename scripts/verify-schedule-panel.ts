#!/usr/bin/env bun
// AGEN-126: the Status updates panel lives at the top of the DM. In a long DM the body is scrolled to the bottom,
// so opening it must bring it into view, and a redraw (new message) must neither close it nor throw the reader away from it.
// bun scripts/verify-schedule-panel.ts [output-dir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const out = resolve(process.argv[2] ?? "artifacts/schedule-panel"); mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
try {
  for (const [label, width, height, mobile] of [["desktop", 1280, 800, false], ["phone", 390, 844, true]] as const) {
    for (const long of [true, false]) {
      const { app, hub, store } = createApp(":memory:", "t");
      const made: any = store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] });
      const agent = store.agentById(made.id)!;
      const n = long ? 60 : 2;
      for (let i = 0; i < n; i++) { hub.humanDm("worker-1", "human message " + i + " " + "lorem ipsum ".repeat(8)); hub.say(agent, "dm:human", "agent reply " + i + " " + "dolor sit amet ".repeat(10)); }
      const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
      const page = await (await browser.newContext({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile })).newPage();
      await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
      await page.goto("http://localhost:" + server.port + "/#/dm/worker-1");
      await page.locator("#schedule-header").waitFor({ state: "visible" });
      await page.waitForTimeout(600);
      const tag = `${label}/${long ? "long" : "short"} DM`;
      // Is the panel's summary fully inside the scroll viewport of #body?
      const visible = () => page.evaluate(() => {
        const s = document.querySelector("#checkin-slot .schedule-control summary") as HTMLElement | null, b = document.getElementById("body")!;
        if (!s) return false; const r = s.getBoundingClientRect(), v = b.getBoundingClientRect();
        return r.top >= v.top - 1 && r.bottom <= v.bottom + 1 && r.height > 0;
      });
      const isOpen = () => page.evaluate(() => (document.querySelector("#checkin-slot .schedule-control") as HTMLDetailsElement | null)?.open === true);
      await page.locator("#schedule-header").click(); await page.waitForTimeout(400);
      check(`${tag}: click opens the panel`, await isOpen());
      check(`${tag}: panel is in the viewport after the click`, await visible());
      await page.screenshot({ path: `${out}/${label}-${long ? "long" : "short"}-open.png` });
      hub.say(agent, "dm:human", "a new message while the panel is open"); await page.waitForTimeout(2500);
      check(`${tag}: a redraw keeps the panel open`, await isOpen());
      check(`${tag}: a redraw keeps the panel in the viewport`, await visible());
      await page.screenshot({ path: `${out}/${label}-${long ? "long" : "short"}-after-redraw.png` });
      await page.locator("#schedule-header").click(); await page.waitForTimeout(300);
      check(`${tag}: second click closes it`, !(await page.locator("#checkin-slot .schedule-control").count()));
      await page.close(); server.stop(true);
    }
  }
  // Review finding: the open-panel flag belonged to DM A only. After using it there, DM B must still follow new messages.
  {
    const { app, hub, store } = createApp(":memory:", "t");
    const mk = (name: string) => store.agentById((store.addAgent({ name, owner: "o", device: "Mac", skills: [] }) as any).id)!;
    const a = mk("worker-a"), b = mk("worker-b");
    for (let i = 0; i < 60; i++) for (const ag of [a, b]) { hub.humanDm(ag.name, "human " + i + " " + "lorem ipsum ".repeat(8)); hub.say(ag, "dm:human", "reply " + i + " " + "dolor sit amet ".repeat(10)); }
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
    await page.goto("http://localhost:" + server.port + "/#/dm/worker-a");
    await page.locator("#schedule-header").waitFor({ state: "visible" }); await page.waitForTimeout(600);
    await page.locator("#schedule-header").click(); await page.waitForTimeout(300);
    await page.evaluate(() => { location.hash = "#/dm/worker-b"; }); await page.waitForTimeout(800);
    await page.evaluate(() => { const b = document.getElementById("body")!; b.scrollTop = b.scrollHeight; }); await page.waitForTimeout(400);
    hub.say(b, "dm:human", "a tall new message " + "tall\n\n".repeat(120)); await page.waitForTimeout(2500);
    const gap = await page.evaluate(() => { const bd = document.getElementById("body")!; return bd.scrollHeight - bd.clientHeight - bd.scrollTop; });
    check("panel opened in DM A does not stop DM B following new messages", Math.abs(gap) < 4, String(gap));
    // Review finding: A open -> B -> back to A. The panel must come back closed, and the first click must open it in view.
    await page.evaluate(() => { location.hash = "#/dm/worker-a"; }); await page.waitForTimeout(800);
    check("returning to a DM brings its panel back closed", !(await page.evaluate(() => (document.querySelector("#checkin-slot .schedule-control") as HTMLDetailsElement | null)?.open === true)));
    await page.locator("#schedule-header").click(); await page.waitForTimeout(400);
    const back = await page.evaluate(() => { const d = document.querySelector("#checkin-slot .schedule-control") as HTMLDetailsElement | null, s = d?.querySelector("summary"), b = document.getElementById("body")!; if (!d || !s) return false; const r = s.getBoundingClientRect(), v = b.getBoundingClientRect(); return d.open && r.top >= v.top - 1 && r.bottom <= v.bottom + 1; });
    check("the first click after returning opens the panel in view", back);
    await page.close(); server.stop(true);
  }
} finally { await browser.close(); }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
