#!/usr/bin/env bun
// On a phone the keyboard's Send key must send the message, including right after dictation (iOS reports it as insertLineBreak, not as an Enter keydown).
import { createRequire } from "node:module";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const { app } = createApp(":memory:", "t");
const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
try {
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage();
  await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
  await page.goto("http://localhost:" + server.port + "/#/room");
  await page.waitForSelector("#compose:not([hidden])");
  const texts = () => page.evaluate(() => [...document.querySelectorAll("#thread-msgs .bubble")].map((b) => b.textContent));
  // The soft keyboard's Send key: a cancelable beforeinput with insertLineBreak.
  await page.fill("#compose", "sent with the phone Send key");
  const prevented = await page.evaluate(() => { const c = document.getElementById("compose")!; const ev = new InputEvent("beforeinput", { inputType: "insertLineBreak", cancelable: true, bubbles: true }); c.dispatchEvent(ev); return ev.defaultPrevented; });
  await page.waitForTimeout(1500);
  check("the Send key sends the message", (await texts()).some((t) => t?.includes("sent with the phone Send key")), JSON.stringify(await texts()));
  check("the Send key does not insert a newline", prevented);
  check("the box is cleared after sending", (await page.inputValue("#compose")) === "");
} finally { await browser.close(); server.stop(true); }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
