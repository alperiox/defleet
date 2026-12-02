#!/usr/bin/env bun
// AGEN-105: moving between agents with J / K keeps the open agent visible in the sidebar list.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const { app, store } = createApp(":memory:", "t");
for (let i = 0; i < 30; i++) store.addAgent({ name: "agent-" + String(i).padStart(2, "0"), owner: "o", device: "Mac", skills: [] });
const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
const out = new URL("../artifacts/nav-scroll/", import.meta.url).pathname; mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
// the active sidebar item is fully inside the visible part of the nav scroller
const visible = (page: any) => page.evaluate(() => {
  const nav = document.getElementById("nav")!, act = nav.querySelector(".item.active") as HTMLElement | null;
  if (!act) return { ok: false, why: "no active item" };
  const sc = (() => { let e: HTMLElement | null = nav; while (e && e.scrollHeight <= e.clientHeight + 1) e = e.parentElement; return e ?? nav; })();
  const a = act.getBoundingClientRect(), s = sc.getBoundingClientRect();
  return { ok: a.top >= s.top - 1 && a.bottom <= s.bottom + 1, why: `item ${Math.round(a.top)}-${Math.round(a.bottom)} scroller ${Math.round(s.top)}-${Math.round(s.bottom)}`, name: act.textContent };
});
try {
  for (const [label, width, height] of [["desktop", 1100, 600], ["phone", 390, 640]] as const) for (const theme of ["light", "dark"] as const) {
    const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce", ...(label === "phone" ? { hasTouch: true, isMobile: true } : {}) });
    const page = await ctx.newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
    const tag = `${label}-${theme}`;
    await page.goto(`http://localhost:${server.port}/#/dm/agent-00`);
    await page.waitForFunction(() => document.querySelector("#nav .item.active"));
    if (label === "phone") await page.evaluate(() => document.body.classList.add("drawer"));
    let allVisible = true, last = "";
    for (let i = 1; i <= 25; i++) {
      await page.keyboard.press("Shift+J");
      await page.waitForFunction((n) => location.hash === "#/dm/agent-" + String(n).padStart(2, "0"), i);
      await page.waitForTimeout(40);
      const v: any = await visible(page);
      if (!v.ok) { allVisible = false; last = `agent-${i}: ${v.why}`; break; }
    }
    check(`${tag}: J x25 keeps the open agent visible`, allVisible, last);
    await page.screenshot({ path: out + `down-${tag}.png` });
    let upVisible = true; last = "";
    for (let i = 24; i >= 0; i--) {
      await page.keyboard.press("Shift+K");
      await page.waitForFunction((n) => location.hash === "#/dm/agent-" + String(n).padStart(2, "0"), i);
      await page.waitForTimeout(40);
      const v: any = await visible(page);
      if (!v.ok) { upVisible = false; last = `agent-${i}: ${v.why}`; break; }
    }
    check(`${tag}: K x25 back up keeps it visible`, upVisible, last);
    // a re-render without a route change must not move a manual scroll (let the last navigation finish rendering first)
    await page.waitForTimeout(400);
    await page.evaluate(() => { let e: HTMLElement | null = document.getElementById("nav"); while (e && e.scrollHeight <= e.clientHeight + 1) e = e.parentElement; (e ?? document.getElementById("nav")!).scrollTop = 200; });
    const before = await page.evaluate(() => { let e: HTMLElement | null = document.getElementById("nav"); while (e && e.scrollHeight <= e.clientHeight + 1) e = e.parentElement; return (e ?? document.getElementById("nav")!).scrollTop; });
    await fetch(`http://localhost:${server.port}/api/room`, { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify({ text: "re-render please" }) });
    await page.waitForTimeout(800);
    const after = await page.evaluate(() => { let e: HTMLElement | null = document.getElementById("nav"); while (e && e.scrollHeight <= e.clientHeight + 1) e = e.parentElement; return (e ?? document.getElementById("nav")!).scrollTop; });
    check(`${tag}: a hub update without a route change leaves a manual sidebar scroll alone`, Math.abs(after - before) <= 2, `before=${before} after=${after}`);
    await ctx.close();
  }
} finally { await browser.close(); server.stop(true); }
console.log(failed ? failed + " check(s) failed" : "all checks passed; screenshots in " + out);
process.exit(failed ? 1 : 0);
