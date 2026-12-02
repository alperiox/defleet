#!/usr/bin/env bun
// A reader scrolled up in a long chat must stay where they are through every re-render (new messages, tab focus, the periodic tick).
import { createRequire } from "node:module";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const { app, hub, store } = createApp(":memory:", "t");
const agent: any = store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] });
for (let i = 0; i < 80; i++) { hub.humanSay("human message " + i + " " + "lorem ipsum ".repeat(8)); hub.say(agent, "room", "agent reply " + i + " " + "dolor sit amet ".repeat(10)); }
const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
try {
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage();
  await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
  await page.goto("http://localhost:" + server.port + "/#/room");
  const top = () => page.evaluate(() => Math.round(document.getElementById("body")!.scrollTop));
  const max = () => page.evaluate(() => { const b = document.getElementById("body")!; return b.scrollHeight - b.clientHeight; });
  await page.waitForFunction(() => { const b = document.getElementById("body")!; return b.scrollHeight > b.clientHeight * 3; });
  await page.waitForTimeout(500);
  check("opens at the newest message", Math.abs((await max()) - (await top())) < 4);
  await page.evaluate(() => { document.getElementById("body")!.scrollTop = 4000; });
  await page.waitForTimeout(300);
  hub.say(agent, "room", "a new message while reading"); await page.waitForTimeout(2500);
  check("an incoming message does not move a reader", (await top()) === 4000, String(await top()));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); await page.waitForTimeout(500);
  check("returning to the tab does not move a reader", (await top()) === 4000, String(await top()));
  await page.evaluate(() => { document.getElementById("body")!.scrollTop = document.getElementById("body")!.scrollHeight; }); await page.waitForTimeout(300);
  hub.say(agent, "room", "a new message while at the bottom"); await page.waitForTimeout(2500);
  check("a reader at the bottom follows new messages", Math.abs((await max()) - (await top())) < 4);
  // Layout can grow without a scroll event (an image loads, a status line appears); a pinned reader must still follow the next message.
  await page.evaluate(() => { document.getElementById("body")!.scrollTop = document.getElementById("body")!.scrollHeight; }); await page.waitForTimeout(300);
  await page.evaluate(() => { const pad = document.createElement("div"); pad.id = "test-pad"; pad.style.height = "300px"; document.getElementById("thread-msgs")!.after(pad); });
  hub.say(agent, "room", "a reply after the layout grew"); await page.waitForTimeout(2500);
  check("a pinned reader follows even after the layout grew below them", Math.abs((await max()) - (await top())) < 4, String((await max()) - (await top())));
} finally { await browser.close(); server.stop(true); }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
