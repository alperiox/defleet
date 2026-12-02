#!/usr/bin/env bun
// AGEN-128: literal "*" in a sentence (refs/heads/gl/*) must render as written, not as italic. bun scripts/verify-markdown-glob.ts [output-dir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const out = resolve(process.argv[2] ?? "artifacts/markdown-glob"); mkdirSync(out, { recursive: true });
const sentence = "A runner may push only refs/heads/<its-own-name>/*. To allow (1) a shared branch or (2) refs/heads/gl/* for claude-manager, ask the owner. Real *emphasis* still works.";
const { app, hub, store } = createApp(":memory:", "t");
const agent = store.agentById((store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] }) as any).id)!;
hub.humanDm("worker-1", "which refs can you push?");
hub.say(agent, "dm:human", sentence);
const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
try {
  for (const [label, width, height] of [["desktop", 1280, 800], ["phone", 390, 844]] as const) {
    const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
    await page.goto("http://localhost:" + server.port + "/#/dm/worker-1");
    await page.locator("#thread-msgs .msg").last().waitFor(); await page.waitForTimeout(500);
    const r = await page.evaluate(() => { const b = [...document.querySelectorAll("#thread-msgs .bubble")].pop()!; return { text: b.textContent || "", em: [...b.querySelectorAll("em, i")].map((e) => e.textContent) }; });
    check(`${label}: both literal asterisks are kept`, r.text.includes("<its-own-name>/*. To allow") && r.text.includes("refs/heads/gl/* for claude-manager"), JSON.stringify(r.em));
    check(`${label}: only the real emphasis is italic`, r.em.length === 1 && r.em[0] === "emphasis", JSON.stringify(r.em));
    await page.screenshot({ path: `${out}/${label}.png` });
    await page.close();
  }
} finally { await browser.close(); server.stop(true); }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
