#!/usr/bin/env bun
// AGEN-142: embedded audio and video in an agent's HTML page must play in the sandboxed pane (data: and blob: only); external and hub-origin media stay blocked.
// Real Chrome, real server, real response headers. bun scripts/verify-html-media.ts [output-dir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const out = resolve(process.argv[2] ?? "artifacts/html-media"); mkdirSync(out, { recursive: true });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };

// A short mono 16-bit WAV (a quiet tone), so a player really has something to decode.
function wav(): Buffer {
  const rate = 8000, n = 16000, data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(i / 8) * 3000), i * 2);
  const h = Buffer.alloc(44); h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const WAV64 = wav().toString("base64");
const VTT64 = Buffer.from("WEBVTT\n\n00:00.000 --> 00:00.500\nhello\n").toString("base64");
const PNG64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCVEAAAAASUVORK5CYII=";

const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome", args: ["--autoplay-policy=document-user-activation-required"] });
try {
  // A short WebM video, recorded by the browser itself, so a <video> has real frames to decode.
  const probe = await (await browser.newContext()).newPage();
  const WEBM64: string = await probe.evaluate(async () => {
    const c = document.createElement("canvas"); c.width = 64; c.height = 48; const g = c.getContext("2d")!;
    const rec = new MediaRecorder(c.captureStream(15), { mimeType: "video/webm" }); const chunks: Blob[] = []; rec.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((r) => (rec.onstop = r)); rec.start(); for (let i = 0; i < 40; i++) { g.fillStyle = `hsl(${i * 9},80%,50%)`; g.fillRect(0, 0, 64, 48); await new Promise((r) => setTimeout(r, 60)); }
    rec.stop(); await done; const buf = new Uint8Array(await new Blob(chunks).arrayBuffer()); let s = ""; for (const b of buf) s += String.fromCharCode(b); return btoa(s);
  });
  await probe.close();
  check("a real test video was recorded", WEBM64.length > 500, String(WEBM64.length));

  for (const [label, width, height, mobile] of [["desktop", 1440, 900, false], ["phone", 390, 844, true]] as const) {
    const { app, hub, store } = createApp(":memory:", "t", { hubOwner: "o" });
    const made: any = store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] });
    const agent = store.agentById(made.id)!;
    const hits = { hub: 0, external: 0 };
    const decoy = Bun.serve({ port: 0, fetch: () => { hits.external++; return new Response(wav(), { headers: { "content-type": "audio/wav" } }); } });
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (req) => { if (new URL(req.url).pathname === "/hubmedia.wav") { hits.hub++; return new Response(wav(), { headers: { "content-type": "audio/wav" } }); } return app.fetch(req); } });
    const base = "http://localhost:" + server.port;
    const PAGE = `<!doctype html><html><body style="font:16px sans-serif"><h1 id="h">Media report</h1>
<audio id="a1" controls muted preload="auto" src="data:audio/wav;base64,${WAV64}"></audio>
<audio id="a2" controls muted preload="auto"></audio>
<video id="v1" controls muted preload="auto" width="200" poster="data:image/png;base64,${PNG64}" src="data:video/webm;base64,${WEBM64}"></video>
<audio id="s1" controls muted preload="auto"><source src="data:audio/wav;base64,${WAV64}" type="audio/wav"></audio>
<video id="t1" controls muted preload="auto" width="200" src="data:video/webm;base64,${WEBM64}"><track id="tr" kind="subtitles" default src="data:text/vtt;base64,${VTT64}"></video>
<audio id="h1" muted preload="auto" src="http://127.0.0.1:${decoy.port}/x.wav"></audio>
<audio id="h2" muted preload="auto" src="/hubmedia.wav"></audio>
<audio id="auto" src="data:audio/wav;base64,${WAV64}"></audio>
<audio id="gesture" src="data:audio/wav;base64,${WAV64}"></audio>
<button id="playbtn" style="min-height:44px">Play with a click</button>
<script>
const r = {}, violations = [];
document.addEventListener("securitypolicyviolation", (e) => violations.push(e.violatedDirective + ":" + String(e.blockedURI).slice(0, 40)));
const bytes = Uint8Array.from(atob("${WAV64}"), (c) => c.charCodeAt(0));
document.getElementById("a2").src = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
const wait = (id) => new Promise((res) => { const m = document.getElementById(id); let done = false; const fin = (how) => { if (done) return; done = true; res({ how, readyState: m.readyState, error: m.error ? m.error.code : 0, duration: Number.isFinite(m.duration) ? Math.round(m.duration * 100) / 100 : null }); };
  m.addEventListener("canplaythrough", () => fin("canplaythrough")); m.addEventListener("loadeddata", () => fin("loadeddata")); m.addEventListener("error", () => fin("error")); setTimeout(() => fin("timeout"), 5000); if (m.readyState >= 2) fin("already"); });
(async () => {
  const ids = ["a1", "a2", "v1", "s1", "t1", "h1", "h2"]; (await Promise.all(ids.map(wait))).forEach((v, i) => (r[ids[i]] = v));
  const tr = document.getElementById("tr"); r.track = { readyState: tr.readyState, cues: tr.track && tr.track.cues ? tr.track.cues.length : -1 };
  try { await document.getElementById("auto").play(); r.autoplay = "resolved"; } catch (e) { r.autoplay = "rejected:" + e.name; }
  document.getElementById("playbtn").addEventListener("click", async () => { try { await document.getElementById("gesture").play(); document.body.setAttribute("data-play", "resolved"); } catch (e) { document.body.setAttribute("data-play", "rejected:" + e.name); } });
  const poster = new Image(); r.poster = await new Promise((res) => { poster.onload = () => res("loaded"); poster.onerror = () => res("error"); poster.src = "data:image/png;base64,${PNG64}"; });
  r.violations = violations;
  document.body.setAttribute("data-r", JSON.stringify(r));
})();
</script></body></html>`;
    const upload = async (name: string, body: string) => (await (await fetch(`${base}/agent/artifacts?name=${name}`, { method: "POST", headers: { authorization: "Bearer " + made.token }, body })).json()) as any;
    const art = await upload("media.html", PAGE);
    const mine = (await (await fetch(`${base}/api/artifacts?name=mine-media.html`, { method: "POST", headers: { authorization: "Bearer t", "content-type": "text/html" }, body: PAGE })).json()) as any;
    hub.humanDm("worker-1", "send the media report");
    hub.say(agent, "dm:human", "the media report", [art.id]);
    await fetch(`${base}/api/dm/worker-1`, { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify({ text: "my own page", attachments: [mine.id] }) });
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile });
    const page = await ctx.newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
    const tag = label;
    try {
      await page.goto(base + "/#/dm/worker-1"); await page.locator("#thread-msgs .msg").nth(2).waitFor(); await page.waitForTimeout(600);
      const csp = (await fetch(base + (await page.locator("#thread-msgs a.link").first().getAttribute("href"))!)).headers.get("content-security-policy") ?? "";
      check(`${tag}: the policy allows media from data: and blob: only`, /media-src data: blob:(;|$)/.test(csp) && !/media-src[^;]*(https?:|'self'|\*)/.test(csp), csp.match(/media-src[^;]*/)?.[0] ?? "no media-src");
      await page.locator("#thread-msgs .msg", { hasText: "the media report" }).locator("button.showbtn").click();
      let frame: any = null; for (let i = 0; i < 100 && !frame; i++) { frame = page.frames().find((f: any) => f.url().includes("/artifacts/" + art.id)); if (!frame) await page.waitForTimeout(100); }
      await frame.waitForFunction(() => document.body.hasAttribute("data-r"), null, { timeout: 20000 });
      const r = JSON.parse(await frame.evaluate(() => document.body.getAttribute("data-r")!));
      if (label === "desktop") for (const [k, v] of Object.entries(r)) console.log("       media " + k.padEnd(10) + " -> " + JSON.stringify(v));
      const plays = (c: any) => c && (c.how === "canplaythrough" || c.how === "loadeddata" || c.how === "already") && c.readyState >= 3 && !c.error;
      check(`${tag}: <audio> from a data: URI plays`, plays(r.a1), JSON.stringify(r.a1));
      check(`${tag}: <audio> from a Blob built in script plays`, plays(r.a2), JSON.stringify(r.a2));
      check(`${tag}: <video> from a data: URI plays`, plays(r.v1), JSON.stringify(r.v1));
      check(`${tag}: <audio><source> from a data: URI plays`, plays(r.s1), JSON.stringify(r.s1));
      check(`${tag}: a <track> from a data: URI loads its cues`, r.track.readyState === 2 && r.track.cues >= 1, JSON.stringify(r.track));
      check(`${tag}: a video poster from a data: URI loads`, r.poster === "loaded");
      check(`${tag}: media from an external http URL is blocked and reported`, !plays(r.h1) && r.violations.some((v: string) => v.startsWith("media-src") && v.includes("127.0.0.1")), JSON.stringify(r.h1));
      check(`${tag}: media from the hub's own origin is blocked and reported`, !plays(r.h2) && r.violations.some((v: string) => v.startsWith("media-src") && v.includes("hubmedia")), JSON.stringify(r.h2));
      check(`${tag}: neither blocked request reached its server`, hits.external === 0 && hits.hub === 0, JSON.stringify(hits));
      check(`${tag}: the allowed media produced no policy violation`, !r.violations.some((v: string) => v.endsWith(":data") || v.endsWith(":blob") || v.includes(":data:") || v.includes(":blob:")), JSON.stringify(r.violations));
      console.log(`       ${tag} autoplay without a gesture (informational: it is the browser's own policy, not ours): ${r.autoplay}`);
      await frame.locator("#playbtn").click(); await frame.waitForFunction(() => document.body.hasAttribute("data-play"), null, { timeout: 5000 });
      const played = await frame.evaluate(() => document.body.getAttribute("data-play"));
      check(`${tag}: a click on the page's own play button does start a player`, played === "resolved", String(played));
      // Settle, then show the players as a reader sees them: durations loaded, one player started by a click.
      await frame.evaluate(async () => { for (const m of document.querySelectorAll("audio,video")) { (m as HTMLMediaElement).load?.(); } await new Promise((r) => setTimeout(r, 1200)); });
      const ui = await frame.evaluate(() => [...document.querySelectorAll("audio,video")].map((m: any) => ({ id: m.id, readyState: m.readyState, duration: Number.isFinite(m.duration) ? Math.round(m.duration * 100) / 100 : null })));
      console.log(`       ${tag} players after settling: ${JSON.stringify(ui.filter((m: any) => ["a1", "a2", "v1", "s1", "t1"].includes(m.id)))}`);
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${out}/${label}-players.png` });
      // A human-uploaded copy is still download-only.
      const mineMsg = page.locator("#thread-msgs .msg", { hasText: "my own page" });
      check(`${tag}: the pane footer says embedded media only and linked files are blocked`, (await page.locator(".hpane-foot").innerText()).includes("Embedded media only; linked files are blocked."));
      check(`${tag}: a human-uploaded HTML file still has no Show button`, (await mineMsg.locator("button.showbtn").count()) === 0);
      const dl = await fetch(base + await mineMsg.locator("a.link").getAttribute("href"));
      check(`${tag}: and is still served as an attachment`, dl.headers.get("content-type") === "application/octet-stream" && (dl.headers.get("content-disposition") ?? "").startsWith("attachment"));
    } catch (e) { check(`${tag}: no unexpected error`, false, String((e as Error).message).slice(0, 240)); }
    await ctx.close(); server.stop(true); decoy.stop(true);
  }
} finally { await browser.close(); }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
