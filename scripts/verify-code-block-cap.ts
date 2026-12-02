#!/usr/bin/env bun
// AGEN-136: a fenced code block in a message is bounded: at most ~60vh tall (it scrolls inside), never wider than its bubble, and it never pushes the page sideways or the composer off screen.
// Matrix: fence language (json, text, none, html) x lines (1, 80, 500) x line length (short, 3000 chars) x message shape (whole message, fence then more text) x width (390, 1440) x theme.
// bun scripts/verify-code-block-cap.ts [output-dir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const out = resolve(process.argv[2] ?? "artifacts/code-block-cap"); mkdirSync(out, { recursive: true });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };

const SHORT = '{"role":"customer","message":"hello"}', LONG = '[{"role":"customer","message":"Bir saniye, kapida biri var, hemen bakip"}]'.repeat(60);   // 3000+ chars
type Case = { id: number; lang: string; lines: number; long: boolean; shape: "whole" | "then-text"; text: string };
const cases: Case[] = [];
for (const lang of ["json", "text", "", "html"]) for (const [lines, long] of [[1, false], [1, true], [80, false], [80, true], [500, false]] as const) for (const shape of ["whole", "then-text"] as const) {
  const body = Array.from({ length: lines }, (_, i) => (long ? LONG : SHORT) + (lines > 1 ? " #" + i : "")).join("\n");
  const fence = "```" + lang + "\n" + body + "\n```";
  cases.push({ id: cases.length, lang, lines, long, shape, text: shape === "whole" ? fence : "case " + cases.length + " intro\n\n" + fence + "\n\nafter the fence " + cases.length });
}
const batches: Case[][] = []; for (let i = 0; i < cases.length; i += 20) batches.push(cases.slice(i, i + 20));

const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
try {
  for (const [label, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const)
    for (const scheme of ["light", "dark"] as const) {
      let worst = { h: 0, id: -1 }, tall = 0, wide = 0, composerBad = 0, overflowBad = 0, afterBad = 0, measured = 0;
      for (const batch of batches) {
        const { app, hub, store } = createApp(":memory:", "t", { hubOwner: "o" });
        const made: any = store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] });
        const agent = store.agentById(made.id)!;
        hub.humanDm("worker-1", "go");
        for (const c of batch) hub.say(agent, "dm:human", c.text);
        const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
        const page = await (await browser.newContext({ viewport: { width, height }, colorScheme: scheme })).newPage();
        await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
        await page.goto("http://localhost:" + server.port + "/#/dm/worker-1");
        await page.locator("#thread-msgs .msg").nth(batch.length).waitFor(); await page.waitForTimeout(1200);
        const m = await page.evaluate(() => {
          const vh = innerHeight, msgs = [...document.querySelectorAll("#thread-msgs .msg")].slice(1);   // the first is the human "go"
          const body = document.getElementById("body")!, comp = document.getElementById("compose")!.getBoundingClientRect();
          return { vh, docOverflow: document.documentElement.scrollWidth - innerWidth, bodyOverflow: body.scrollWidth - body.clientWidth, composerOnScreen: comp.top >= 0 && comp.bottom <= innerHeight + 1,
            rows: msgs.map((m) => { const b = m.querySelector(".bubble")!.getBoundingClientRect(), pre = m.querySelector("pre"), r = pre?.getBoundingClientRect(); return { n: pre ? 1 : 0, h: r ? Math.round(r.height) : 0, w: r ? Math.round(r.width) : 0, bw: Math.round(b.width), right: r ? Math.round(r.right) : 0, bright: Math.round(b.right), text: (m.textContent || "").slice(-40) }; }) };
        });
        if (m.docOverflow > 0 || m.bodyOverflow > 0) overflowBad++;
        if (!m.composerOnScreen) composerBad++;
        m.rows.forEach((r: any, i: number) => {
          const c = batch[i]; measured++;
          if (r.h > worst.h) worst = { h: r.h, id: c.id };
          if (r.h > m.vh * 0.62) tall++;                    // about 60vh, a little slack for borders
          if (r.right > r.bright + 1) wide++;
          if (c.shape === "then-text" && c.text.length <= 10000 && !r.text.includes("after the fence " + c.id)) afterBad++;   // the hub cuts bodies at 10,000 characters (a Show full control follows)
        });
        if (batch === batches[0]) await page.screenshot({ path: `${out}/${label}-${scheme}-first.png` });
        // The tallest case, scrolled to its block, for the screenshot.
        const idx = batch.findIndex((c) => c.lines === 500 && c.shape === "then-text" && c.lang === "json");
        if (idx >= 0) { await page.locator("#thread-msgs .msg").nth(idx + 1).scrollIntoViewIfNeeded(); await page.waitForTimeout(300); await page.screenshot({ path: `${out}/${label}-${scheme}-500-lines.png` }); }
        await page.close(); server.stop(true);
      }
      const tag = `${label}/${scheme}`;
      check(`${tag}: all ${measured} fenced blocks measured`, measured === cases.length, String(measured));
      check(`${tag}: no fenced block is taller than about 60vh`, tall === 0, `${tall} too tall, tallest ${worst.h}px (case ${worst.id}, ${worst.h > 0 ? "vh " + height : ""})`);
      check(`${tag}: no fenced block is wider than its bubble`, wide === 0, String(wide));
      check(`${tag}: the page and the chat never scroll sideways`, overflowBad === 0, String(overflowBad));
      check(`${tag}: the composer stays on screen`, composerBad === 0, String(composerBad));
      check(`${tag}: text after a fence is still there`, afterBad === 0, String(afterBad));
    }
} finally { await browser.close(); }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
