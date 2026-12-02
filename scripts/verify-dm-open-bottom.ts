#!/usr/bin/env bun
// AGEN-127: a freshly opened long DM must land on the newest message, and a reader who scrolled up while it settled must not be dragged down.
// bun scripts/verify-dm-open-bottom.ts [output-dir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const out = resolve(process.argv[2] ?? "artifacts/dm-open-bottom"); mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
const gapOf = (page: any) => page.evaluate(() => { const b = document.getElementById("body")!; return Math.round(b.scrollHeight - b.clientHeight - b.scrollTop); });
try {
  for (const [label, width, height, mobile] of [["desktop", 1280, 800, false], ["phone", 390, 844, true]] as const) {
    const { app, hub, store } = createApp(":memory:", "t");
    const agent = store.agentById((store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] }) as any).id)!;
    for (let i = 0; i < 30; i++) { hub.humanDm("worker-1", "human message " + i + " " + "lorem ipsum ".repeat(9)); hub.say(agent, "dm:human", "agent reply " + i + " **bold** `code` " + "dolor sit amet ".repeat(9)); }
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
    const open = async (scrollUp = false) => {
      const page = await (await browser.newContext({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile })).newPage();
      await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
      await page.goto("http://localhost:" + server.port + "/#/dm/worker-1");
      await page.locator("#thread-msgs .msg").first().waitFor();
      if (scrollUp) { await page.waitForTimeout(300); await page.evaluate(() => { document.getElementById("body")!.scrollTop = 300; }); await page.waitForTimeout(300); }
      return page;
    };
    let page = await open();
    await page.waitForTimeout(1500);
    const gap = await gapOf(page);
    await page.screenshot({ path: `${out}/${label}-fresh-open.png` });
    check(`${label}: a fresh open lands on the newest message`, Math.abs(gap) < 4, "gap " + gap);
    await page.close();
    page = await open(true);
    hub.say(agent, "dm:human", "a message that arrives while the reader is scrolled up"); await page.waitForTimeout(2500);
    const top = await page.evaluate(() => Math.round(document.getElementById("body")!.scrollTop));
    check(`${label}: a reader who scrolled up while it loaded is not dragged down`, top < 1000, "scrollTop " + top);
    await page.close(); server.stop(true);
  }
} finally { await browser.close(); }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
