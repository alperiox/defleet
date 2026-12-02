#!/usr/bin/env bun
// AGEN-100: bare http(s) URLs in chat messages are clickable links that open in a new tab, in both directions (agent and human).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const { app, store } = createApp(":memory:", "t");
const a = store.addAgent({ name: "agent-0", owner: "o", device: "Mac", skills: [] });
const thread = `dm:${a.id}:human`;
store.addMessage({ thread, from: "human", text: "Is this the page? https://hub.example.com/#/health." });
store.addMessage({ thread, from: a.id, text: "Yes: https://hub.example.com/#/task/AGEN-96, also [the docs](https://example.com/docs) and `https://not-a-link.dev` and javascript:alert(1). A wiki (https://en.wikipedia.org/wiki/Foo_(bar)) one." });
const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
const out = new URL("../artifacts/autolink/", import.meta.url).pathname; mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
try {
  for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]] as const) for (const theme of ["light", "dark"] as const) {
    const page = await (await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" })).newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
    const tag = `${label}-${theme}`;
    await page.goto(`http://localhost:${server.port}/#/dm/agent-0`);
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("wiki"));
    const hrefs = await page.$$eval("#thread-msgs .bubble a", (as) => as.map((x: any) => [x.getAttribute("href"), x.target, x.rel]));
    const list = hrefs.map((h: any) => h[0]);
    check(`${tag}: links found`, JSON.stringify(list) === JSON.stringify(["https://hub.example.com/#/health", "https://hub.example.com/#/task/AGEN-96", "https://example.com/docs", "https://en.wikipedia.org/wiki/Foo_(bar)"]), JSON.stringify(list));
    check(`${tag}: all open in a new tab, safely`, hrefs.every((h: any) => h[1] === "_blank" && /noopener/.test(h[2]) && /noreferrer/.test(h[2])));
    check(`${tag}: code span and javascript: are plain text`, (await page.innerText("#thread-msgs")).includes("https://not-a-link.dev") && (await page.$$eval("#thread-msgs .bubble a", (as) => as.filter((x: any) => /not-a-link|javascript/.test(x.getAttribute("href"))).length)) === 0);
    check(`${tag}: no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: out + `autolink-${tag}.png` });
    await page.context().close();
  }
} finally { await browser.close(); server.stop(true); }
console.log(failed ? failed + " check(s) failed" : "all checks passed; screenshots in " + out);
process.exit(failed ? 1 : 0);
