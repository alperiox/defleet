#!/usr/bin/env bun
// On a phone the composer (Attach, text box, Dictate, Send) must sit fully above the fixed bottom nav, also with a long thread that fills the screen.
import { createRequire } from "node:module";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const { app, hub, store } = createApp(":memory:", "t");
const agent: any = store.addAgent({ name: "claude-1", owner: "o", device: "Mac", skills: [] });
store.setAgentWorkspace(agent.id, "default");
for (let i = 0; i < 40; i++) hub.say(agent, "dm:human", "Message number " + i + " " + "lorem ipsum dolor sit amet ".repeat(10));
const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
try {
  for (const [w, h] of [[375, 667], [390, 844], [414, 896], [320, 568]]) {
    for (const route of ["room", "dm/claude-1"]) {
      const page = await (await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true, isMobile: true })).newPage();
      await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
      await page.goto("http://localhost:" + server.port + "/#/" + route);
      await page.waitForSelector("#compose:not([hidden])"); await page.waitForTimeout(800);
      const r = await page.evaluate(() => {
        const top = (s: string) => { const e = document.querySelector(s) as HTMLElement | null; if (!e || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; };
        return { nav: top(".bottom-nav"), composer: top("#composer"), send: top("#sendBtn"), compose: top("#compose"), attach: top("#attachBtn") };
      });
      const tag = `${w}x${h} ${route}`;
      check(`${tag}: composer, Send and bottom nav are all rendered`, !!r.composer && !!r.send && !!r.nav);
      if (r.nav && r.composer && r.send) {
        check(`${tag}: the composer ends above the bottom nav`, r.composer.bottom <= r.nav.top + 0.5, `${r.composer.bottom} <= ${r.nav.top}`);
        check(`${tag}: Send is fully above the bottom nav`, r.send.bottom <= r.nav.top + 0.5, `${r.send.bottom} <= ${r.nav.top}`);
        check(`${tag}: the text box is above the bottom nav`, !r.compose || r.compose.bottom <= r.nav.top + 0.5);
      }
      await page.close();
    }
  }
} finally { await browser.close(); server.stop(true); }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
