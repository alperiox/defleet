#!/usr/bin/env bun
// Records the 2–3 minute product tour against a throwaway demo hub (made-up data, real MCP calls).
// Run through scripts/record-demo.sh, which converts the clips and builds the music version.
//
// TOUR_SPEED=8 is a fast rehearsal. Every scene asserts that its caption is on screen and that the
// thing it points at exists, so a broken take stops instead of publishing a wrong video.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createDemoHub, DEMO_HUMAN, NOTES_HTML, REPORT_HTML } from "./demo-hub";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const sdk = new URL("../node_modules/@modelcontextprotocol/sdk/dist/esm/client/", import.meta.url);
const { Client } = await import(new URL("index.js", sdk));
const { StreamableHTTPClientTransport } = await import(new URL("streamableHttp.js", sdk));

const OUT = resolve(process.env.OUT ?? "artifacts/tour");
const QA = resolve(process.env.QA ?? join(OUT, "qa"));
const SPEED = Math.max(1, Number(process.env.TOUR_SPEED || 1) || 1);
const HUMAN = DEMO_HUMAN;
mkdirSync(OUT, { recursive: true });
mkdirSync(QA, { recursive: true });

const started = Date.now();
const log = (m: string) => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(3)}s] ${m}`);
const hold = (ms: number) => new Promise((r) => setTimeout(r, Math.max(5, Math.round(ms / SPEED))));

// ---------- shared demo hub (same fixture shapes AGEN-144's screenshot generator uses) ----------
const demo = createDemoHub({ notifyTaskDone: false });
const { f, hub, store, server, base, sandbox, claudeMade, opencodeMade, claudeAgent, opencodeAgent, reportDevice, uploadArtifact, seedMirror } = demo;

// A task in Sandbox so the delete preview has something real to remove.
hub.humanCreateTask({ title: "Move the old studio site", project: "old-site", workspaceId: sandbox.id, description: "Retire the old landing page and redirect it.", acceptance: "The old URLs redirect and the page is gone." });
void opencodeAgent;

// Start with a clean strip; scene 08 creates fresh activity and clears it itself.
await fetch(`${base}/api/notifications/clear`, { method: "POST", headers: { Authorization: `Bearer ${HUMAN}`, "content-type": "application/json" }, body: JSON.stringify({ throughId: 999999 }) });
log(`demo hub on ${base}`);

const upload = (name: string, body: string) => uploadArtifact(name, body, claudeMade.token);
const reportId = await upload("latency-report.html", REPORT_HTML);
const notesId = await upload("release-notes.html", NOTES_HTML);

await seedMirror();

// ---------- MCP agents (real tool calls) ----------
async function agent(token: string) {
  const c = new Client({ name: "demo", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args });
    const text = r.content[0].text;
    if (r.isError) throw new Error(`${name}: ${text}`);
    try { return JSON.parse(text); } catch { return text; }
  };
}
const claude = await agent(claudeMade.token);
const opencode = await agent(opencodeMade.token);
await claude("list_tasks");
await opencode("list_tasks");
log("agents connected");

// ---------- browser helpers ----------
const OVERLAY = () => {
  const mount = () => {
    if (document.getElementById("demo-cap")) return;
    const st = document.createElement("style");
    st.textContent = `
      #demo-cap{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:99999;width:max-content;max-width:min(1040px,94vw);background:#0a0a0a;color:#f6f6f2;border:3px solid #f6f6f2;outline:3px solid #0a0a0a;padding:12px 20px;font:700 21px/1.35 ui-monospace,Menlo,monospace;pointer-events:none;opacity:0;transition:opacity .25s}
      #demo-cap.on{opacity:1}
      #demo-cap.top{bottom:auto;top:16px}
      #demo-cap small{display:block;font:600 12px ui-monospace,Menlo,monospace;letter-spacing:.18em;text-transform:uppercase;opacity:.7;margin-bottom:4px}
      @media (max-width:500px){#demo-cap{font-size:15px;padding:10px 14px;bottom:14px}}
      #demo-cur{position:fixed;z-index:100000;left:-60px;top:-60px;pointer-events:none}
      #demo-ring{position:fixed;z-index:99998;width:36px;height:36px;border:3px solid #0a0a0a;box-shadow:0 0 0 2px #f6f6f2;pointer-events:none;opacity:0}
      #demo-ring.go{animation:demoring .5s ease-out}
      @keyframes demoring{0%{opacity:1;transform:translate(-50%,-50%) scale(.4)}100%{opacity:0;transform:translate(-50%,-50%) scale(1.7)}}`;
    document.head.appendChild(st);
    const cap = document.createElement("div"); cap.id = "demo-cap"; document.body.appendChild(cap);
    const ring = document.createElement("div"); ring.id = "demo-ring"; document.body.appendChild(ring);
    const cur = document.createElement("div"); cur.id = "demo-cur";
    cur.innerHTML = '<svg width="26" height="26" viewBox="0 0 26 26"><path d="M3 2 L3 21 L8 16.5 L11.5 24 L15 22.5 L11.6 15 L18.5 15 Z" fill="#0a0a0a" stroke="#f6f6f2" stroke-width="2" stroke-linejoin="round"/></svg>';
    document.body.appendChild(cur);
    document.addEventListener("mousemove", (e) => { cur.style.left = e.clientX - 3 + "px"; cur.style.top = e.clientY - 2 + "px"; }, true);
    document.addEventListener("mousedown", (e) => { ring.style.left = e.clientX + "px"; ring.style.top = e.clientY + "px"; ring.classList.remove("go"); void ring.offsetWidth; ring.classList.add("go"); }, true);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount); else mount();
};

type Page = any;
async function caption(page: Page, step: string, text: string, top = false) {
  await page.evaluate(([s, t, atTop]: [string, string, boolean]) => {
    const c = document.getElementById("demo-cap");
    if (!c) return;
    c.innerHTML = "";
    const sm = document.createElement("small"); sm.textContent = s;
    c.append(sm, document.createTextNode(t)); c.classList.add("on"); c.classList.toggle("top", atTop);
  }, [step, text, top]);
  const shown = await page.locator("#demo-cap").textContent().catch(() => "");
  if (!shown || !shown.includes(step)) throw new Error(`assertion failed (caption): the overlay did not show ${step}`);
}
const hideCaption = (page: Page) => page.evaluate(() => document.getElementById("demo-cap")?.classList.remove("on"));

async function moveTo(page: Page, locator: any, { click = false } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await locator.waitFor({ state: "attached", timeout: 12000 });
      await locator.evaluate((el: any) => el.scrollIntoView?.({ block: "center" })).catch(() => {});
      const b = await locator.boundingBox();
      if (!b || b.width < 1 || b.height < 1) throw new Error("element has no box");
      const x = b.x + Math.min(b.width / 2, 120), y = b.y + b.height / 2;
      await page.mouse.move(x, y, { steps: Math.max(3, Math.round(26 / SPEED)) });
      if (click) {
        await hold(160);
        // A single DOM click, not mouse down+up: a live refresh can replace the control between the two
        // halves of a real click and let the event land on whatever moved under the pointer.
        await locator.evaluate((el: any) => el.click());
        await hold(220);
      }
      return;
    } catch (e) {
      if (attempt === 4 || !/attached|detached|stable|no box/i.test(String(e))) throw e;
      await hold(100);
    }
  }
}
// A route change is not a scene: drop the caption first so the previous line does not sit over the new view.
const nav = async (page: Page, label: string) => { await hideCaption(page); await moveTo(page, page.locator("#nav .item", { hasText: label }).first(), { click: true }); };
async function typeInto(page: Page, locator: any, text: string, delay = 30) {
  await moveTo(page, locator, { click: true });
  await locator.focus().catch(() => {});   // a DOM click does not always move focus; keys must land in the field
  await page.keyboard.type(text, { delay: Math.max(1, Math.round(delay / SPEED)) });
}
async function smoothScroll(page: Page, to: number, ms = 1900) {  await page.evaluate(([t, d]: [number, number]) => new Promise<void>((res) => {
    const b = document.getElementById("body"); if (!b) return res();
    const s = b.scrollTop, start = performance.now();
    const step = (now: number) => { const p = Math.min((now - start) / d, 1); b.scrollTop = s + (t - s) * (p < .5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2); p < 1 ? requestAnimationFrame(step) : res(); };
    requestAnimationFrame(step);
  }), [to, Math.max(10, ms / SPEED)]);
}
async function center(page: Page, selector: string, ms = 900) {
  await page.evaluate((s: string) => document.querySelector(s)?.scrollIntoView({ block: "center" }), selector).catch(() => {});
  await hold(ms);
}
async function waitTextIn(selector: string, needle: string, label: string, timeout = 12000) {
  try { await page.waitForFunction(([s, n]: [string, string]) => [...document.querySelectorAll(s)].some((e) => (e.textContent || "").includes(n)), [selector, needle], { timeout }); }
  catch { throw new Error(`assertion failed (${label}): no ${JSON.stringify(needle)} in ${selector}`); }
}
async function waitTextNotIn(selector: string, needle: string, label: string, timeout = 12000) {
  try { await page.waitForFunction(([s, n]: [string, string]) => ![...document.querySelectorAll(s)].some((e) => (e.textContent || "").includes(n)), [selector, needle], { timeout }); }
  catch { throw new Error(`assertion failed (${label}): ${JSON.stringify(needle)} is still in ${selector}`); }
}
async function waitGone(selector: string, label: string, timeout = 12000) {
  try { await page.waitForFunction((s: string) => document.querySelectorAll(s).length === 0, selector, { timeout }); }
  catch { throw new Error(`assertion failed (${label}): ${selector} is still there`); }
}
async function waitSelector(selector: string, label: string, timeout = 12000) {
  try { await page.waitForSelector(selector, { timeout }); }
  catch (e: any) { throw new Error(`assertion failed (${label}): ${selector} never appeared (${String(e?.message || e).split("\n")[0]})`); }
}
async function assertTitle(part: string, label: string) {
  try { await page.waitForFunction((p: string) => (document.getElementById("title")?.textContent || "").includes(p), part, { timeout: 10000 }); }
  catch { throw new Error(`assertion failed (${label}): the page title is not ${JSON.stringify(part)}`); }
}

async function pressDom(page: Page, locator: any) {
  // For controls Playwright reports as "hidden" while the DOM has a real box (fixed overlays do this),
  // move the visible cursor onto them and dispatch one DOM click.
  const box = await locator.boundingBox().catch(() => null);
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
  await hold(150);
  await locator.evaluate((el: any) => el.click());
  await hold(180);
}

const CARD_W = 1280, CARD_H = 720;
const cardDoc = (title: string, sub: string, small: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>
  html,body{margin:0;padding:0;width:100%;height:100%;background:#0a0a0a;color:#f6f6f2;overflow:hidden}
  body{display:grid;place-items:center;font-family:ui-monospace,Menlo,monospace}
  .card{max-width:980px;padding:0 40px}
  .card .kicker{font:700 13px ui-monospace,Menlo,monospace;letter-spacing:.3em;text-transform:uppercase;opacity:.6;margin-bottom:22px}
  .card .name{font-size:92px;font-weight:700;letter-spacing:.16em;line-height:1;margin-bottom:26px}
  .card .sub{font-size:26px;line-height:1.4;border-top:3px solid #f6f6f2;padding-top:20px}
</style></head>
<body><div class="card"><div class="kicker">${small}</div><div class="name">${title}</div><div class="sub">${sub}</div></div></body></html>`;
async function showCard(p: Page, title: string, sub: string, small: string) {
  await p.goto(`data:text/html;charset=utf-8,${encodeURIComponent(cardDoc(title, sub, small))}`, { waitUntil: "load" });
  await p.evaluate(async () => { const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r())); await document.fonts.ready; await frame(); await frame(); });
  const seen = await p.evaluate(() => {
    const b = document.body.getBoundingClientRect();
    return { w: innerWidth, h: innerHeight, bodyW: Math.round(b.width), bodyH: Math.round(b.height), bg: getComputedStyle(document.documentElement).backgroundColor };
  });
  if (seen.w !== CARD_W || seen.h !== CARD_H) throw new Error(`assertion failed (card): viewport ${seen.w}x${seen.h}`);
  if (seen.bodyW !== CARD_W || seen.bodyH !== CARD_H) throw new Error(`assertion failed (card): body ${seen.bodyW}x${seen.bodyH}`);
  if (seen.bg !== "rgb(10, 10, 10)") throw new Error(`assertion failed (card): background ${seen.bg}`);
}

// ---------- record ----------
const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
log("browser up");

const ctx = await browser.newContext({
  viewport: { width: CARD_W, height: CARD_H },
  permissions: ["microphone"],
  recordVideo: { dir: `${OUT}/rec`, size: { width: CARD_W, height: CARD_H } },
});
await ctx.addInitScript(OVERLAY);
const DEMO_SITE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Booking service</title>
<style>html,body{margin:0;padding:24px;background:#fff;color:#111;font:15px/1.55 system-ui,sans-serif}h1{font-size:24px;margin:0 0 4px}.sub{color:#555;margin:0 0 20px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:20px}.card{border:1px solid #e3e3e3;border-radius:8px;padding:12px}
.k{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#666}.v{font-size:22px;font-weight:700;margin-top:4px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #eee;padding:8px 6px;text-align:left}th{color:#666;font-size:11px;text-transform:uppercase}
.ok{color:#0a7a2f;font-weight:600}</style></head><body>
<h1>Booking service — status</h1><p class="sub">Demo environment. Data is made up.</p>
<div class="grid"><div class="card"><div class="k">Search p50</div><div class="v">88 ms</div></div><div class="card"><div class="k">Bookings</div><div class="v">1,204</div></div><div class="card"><div class="k">Errors</div><div class="v">0.02%</div></div></div>
<table><thead><tr><th>Region</th><th>Search</th><th>Booking</th><th>Status</th></tr></thead><tbody>
<tr><td>eu-west</td><td>82 ms</td><td>96 ms</td><td class="ok">healthy</td></tr>
<tr><td>us-east</td><td>91 ms</td><td>104 ms</td><td class="ok">healthy</td></tr>
<tr><td>ap-south</td><td>118 ms</td><td>131 ms</td><td class="ok">healthy</td></tr>
</tbody></table></body></html>`;
// A real framing check against example.com needs the network and can be slow; the recording uses a
// local demo page under that reserved name, and the same fallback path for a link the hub refuses.
await ctx.route("https://example.com/**", (route: any) => route.fulfill({ status: 200, contentType: "text/html", body: DEMO_SITE }));
await ctx.route("**/api/link-check*", (route: any) => {
  const target = new URL(route.request().url()).searchParams.get("url") || "";
  if (target.startsWith("https://example.com")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kind: "ok", frameable: true }) });
  return route.continue();
});
// Dictation in this recording: the browser records a fake microphone, and the hub's local speech
// service is answered with a fixed sentence so the take does not depend on a speech model being up.
await ctx.route("**/api/voice/transcribe", async (route: any) => {
  await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "Looks good — ship it after the double-booking check." }) });
});
const page = await ctx.newPage();
page.on("pageerror", (e: any) => log("pageerror · " + String(e.message || e).slice(0, 160)));
const mainVideo = page.video();
const t0 = Date.now();
const scenes: any[] = [];
let current: any = null;
async function scene(step: string, text: string, top = false) {
  await caption(page, step, text, top);
  current = { n: scenes.length + 1, id: step, caption: text, webmT: +((Date.now() - t0) / 1000).toFixed(2) };
  scenes.push(current);
  log(`caption · ${step}`);
  await hold(1100);   // let the caption land before the action it describes
}
async function snap(name: string) {
  const path = `${QA}/qa-${name}.png`;
  await page.screenshot({ path });
  if (QA !== OUT) copyFileSync(path, `${OUT}/qa-${name}.png`);
  if (current) (current.shots ||= []).push(path);
}

let phoneCtx: any = null, phonePage: any = null, phoneVideo: any = null, failure: any = null;
let phoneT0 = 0;
const phoneScenes: any[] = [];
async function pscene(text: string) {
  await caption(phonePage, "On a phone", text);
  phoneScenes.push({ n: phoneScenes.length + 1, caption: text, webmT: +((Date.now() - phoneT0) / 1000).toFixed(2) });
}
const finish = async (c: any, v: any, dest: string) => {
  try { if (c) await c.close(); } catch {}
  try { if (v && !existsSync(dest)) { const p = await v.path(); if (p && existsSync(p)) renameSync(p, dest); } } catch (e: any) { log(`could not save ${dest}: ${e.message}`); }
};

try {
  await showCard(page, "FLEET", "One hub for AI agents on many devices.<br>You stay in charge. They report, ask and hand work over.", "A guided tour");
  await snap("title");
  await hold(4000);

  // 01 — a task from idea to done, with its checklist
  await page.goto(`${base}/?token=${HUMAN}#/tasks`);
  await waitSelector("#app:not([hidden])", "the app");
  await assertTitle("Tasks", "scene 01");
  await scene("01 · Task", "A task is the whole brief: what to build, and how to tell it is done.");
  await typeInto(page, page.locator("#nt-title"), "Ship the booking demo", 20);
  await page.selectOption("#nt-project", "kapi");
  await typeInto(page, page.locator("#nt-desc"), "A tiny booking service an agent can search and book through.", 12);
  await typeInto(page, page.locator("#nt-acc"), "Search, book and double-booking rejection pass a smoke test.", 12);
  await moveTo(page, page.locator("#nt-add"), { click: true });
  await waitTextIn("#taskList", "KAPI-1", "the new task");
  await hold(900);
  await scene("01 · Task", "The agent claims it, then keeps a checklist: done, doing, and what is next.");
  await claude("claim_task", { task_id: "KAPI-1" });
  await claude("set_checklist", { task_id: "KAPI-1", items: [
    { text: "Sketch the search and booking API", status: "done" },
    { text: "Add both tools and the demo data", status: "doing" },
    { text: "Reject booking the same room twice", status: "pending" },
    { text: "Smoke-test the full flow", status: "pending" },
  ] });
  await claude("post_status", { task_id: "KAPI-1", status: "in_progress", note: "Tools registered; wiring the booking store." });
  await moveTo(page, page.locator("#taskList .task", { hasText: "KAPI-1" }).first(), { click: true });
  await assertTitle("KAPI-1", "the task");
  await waitSelector("[data-task-checklist]", "the checklist");
  await waitTextIn("#v-task", "Checklist (1/4)", "the checklist count");
  await center(page, "[data-task-checklist]");
  await scene("01 · Task", "The checklist is live: one done, one in progress, and the next steps in order.");
  await snap("task-checklist");
  await hold(3600);
  await scene("01 · Task", "Done means the checklist is done and the evidence is attached.");
  await claude("set_checklist", { task_id: "KAPI-1", items: [
    { text: "Sketch the search and booking API", status: "done" },
    { text: "Add both tools and the demo data", status: "done" },
    { text: "Reject booking the same room twice", status: "done" },
    { text: "Smoke-test the full flow", status: "done" },
  ] });
  await claude("attach_evidence", { task_id: "KAPI-1", kind: "test", ref: "kapi-demo/smoke.ts", note: "12 checks pass; a second booking on the same room is rejected." });
  await claude("complete_task", { task_id: "KAPI-1" });
  await waitTextIn("#v-task", "Checklist (4/4)", "the finished checklist");
  await waitTextIn("#v-task", "12 checks pass", "the evidence");
  await center(page, "[data-task-checklist]");
  await snap("task-done");
  await hold(3600);

  // 02 — an agent's HTML report beside the chat
  await page.goto(`${base}/#/dm/claude-laptop`);
  await waitSelector("#compose", "the DM composer");
  log(`dm url: ${page.url()} · title: ${await page.locator("#title").textContent().catch(() => "?")}`);
  await scene("02 · Report", "An agent sends a report as a real HTML file, not a screenshot.");
  await claude("say", { thread: "dm:human", text: "The verification report and release notes are ready." });
  await waitTextIn("#thread-msgs", "verification report", "the message");
  await hold(1200);
  await scene("02 · Report", "An agent's HTML report opens beside the chat, in a sandbox: scripts run, hub access does not.");
  await claude("present", { artifact_ids: [reportId, notesId], title: "Booking demo" });
  await waitSelector("iframe.hpane-frame", "the HTML pane", 15000);
  await page.waitForFunction(() => document.querySelector(".hpane-foot")?.textContent?.includes("External requests are blocked"), null, { timeout: 10000 });
  await snap("html-pane");
  await scene("02 · Report", "The switcher opens the second file without leaving the conversation.");
  await hold(1400);
  await page.locator(".hpane-files").selectOption(notesId);
  await page.waitForFunction((id: string) => document.querySelector("iframe.hpane-frame")?.getAttribute("src")?.includes(id), notesId, { timeout: 8000 });
  await snap("html-pane-second");
  await hold(3600);
  await page.locator(".hpane-close").click({ timeout: 5000 }).catch(() => page.evaluate(() => (document.querySelector(".hpane-close") as any)?.click()));
  await hold(600);

  // 03 — a web link, and the fallback when it cannot be framed
  await scene("03 · Links", "A web link opens in the same pane, after the hub checks it can be framed.");
  await claude("say", { thread: "dm:human", text: "Reference page: https://example.com" });
  await waitTextIn("#thread-msgs", "example.com", "the web link message");
  const webMsg = page.locator("#thread-msgs .msg", { hasText: "example.com" }).last();
  await moveTo(page, webMsg.getByRole("button", { name: "Show" }), { click: true });
  await hold(700);
  await waitSelector("iframe.hpane-frame", "the web page frame", 15000);
  await hold(3400);
  await snap("web-link");
  await scene("03 · Links", "When a page cannot be shown, the hub says why instead of leaving a blank frame.");
  await claude("say", { thread: "dm:human", text: "Preview: http://localhost:4173/checkout" });
  await waitTextIn("#thread-msgs", "localhost:4173", "the local preview link");
  const localMsg = page.locator("#thread-msgs .msg", { hasText: "localhost:4173" }).last();
  await moveTo(page, localMsg.getByRole("button", { name: "Show" }), { click: true });
  await waitTextIn(".web-fallback", "only reachable from the agent's machine", "the fallback");
  await snap("web-fallback");
  await hold(3600);
  await page.locator(".hpane-close").click({ timeout: 5000 }).catch(() => page.evaluate(() => (document.querySelector(".hpane-close") as any)?.click()));
  await hold(500);

  // 04 — the health bar, with a plain cause (refresh the device report so it is online)
  reportDevice();
  await f.app.request("/api/health", { headers: { Authorization: `Bearer ${HUMAN}` } });
  await scene("04 · Health", "The health bar counts what needs attention, then names the cause in plain words.");
  await moveTo(page, page.locator("#health-dot"), { click: true });
  await waitSelector("#v-health", "the health view");
  await assertTitle("Health", "scene 04");
  await waitTextIn("#v-health", "Out of API credit", "the plain cause");
  await moveTo(page, page.locator('[data-health-item="agent-opencode-mac"]'), { click: false });
  await snap("health");
  await hold(4200);

  // 05 — Skills
  await nav(page, "Skills");
  await assertTitle("Skills", "scene 05");
  await waitSelector("#v-skills", "the skills view");
  await waitTextIn("#v-skills", "release-notes", "the published skill");
  await waitTextIn("#v-skills", "All workspaces", "the skill scope");
  await waitTextNotIn("#v-skills", "Check required", "the skill status");
  await scene("05 · Skills", "Skills are shared instructions: a scope, a body, and a version history.");
  await moveTo(page, page.locator("#v-skills").getByText("release-notes").first(), { click: true });
  await waitTextIn("#v-skills", "active · Owner human", "the active skill");
  await waitSelector('#v-skills section[aria-label="Version history"]', "the version history");
  await scene("05 · Skills", "The scope decides which workspaces can load it; the body is the instruction itself.");
  await center(page, "#v-skills fieldset");
  await hold(1800);
  await snap("skills");
  await scene("05 · Skills", "Every change is a numbered version you can read, and restore.");
  await waitTextIn("#v-skills", "Version 2", "the newest version");
  await center(page, '#v-skills section[aria-label="Version history"]');
  await hold(2400);
  await snap("skills-versions");
  await hold(3600);

  // 06 — workspace delete preview, cancelled
  const sandboxId = sandbox.id;
  await page.selectOption("#wsSelect", sandboxId);
  await hold(700);
  await nav(page, "Settings");
  await assertTitle("Settings", "scene 06");
  await waitSelector("#v-settings", "settings");
  await scene("06 · Delete", "Deleting a workspace starts with a preview of exactly what would be removed.");
  await moveTo(page, page.locator("#v-settings").getByRole("button", { name: /Delete workspace/i }).first(), { click: true });
  await waitSelector(".workspace-delete-dialog", "the preview dialog");
  await waitTextIn(".workspace-delete-dialog", "Sandbox", "the preview title");
  await snap("workspace-delete");
  await hold(4200);
  await scene("06 · Delete", "Cancel leaves it untouched. Nothing is removed until you type the name.");
  await moveTo(page, page.locator(".workspace-delete-dialog").getByRole("button", { name: "Cancel" }), { click: true });
  await waitGone(".workspace-delete-dialog", "the dialog closes");
  await hold(1200);
  await page.selectOption("#wsSelect", defaultWs.id);
  await hold(900);

  // 07 — Code: mirrored upstream refs
  await nav(page, "Code");
  await assertTitle("Code", "scene 07");
  await waitTextIn("#v-code", "Mirror of", "the mirror line");
  await scene("07 · Code", "The hub mirrors every upstream branch read-only: your agents cannot push to them.");
  await moveTo(page, page.locator('[data-mirror-project="upstream-demo"]'), { click: false });
  await waitTextIn("#v-code", "mirrored · read-only", "the mirrored branch pill");
  await snap("code-mirror");
  await hold(3800);
  await scene("07 · Code", "Canonical main only moves by fast-forward; agents work on their own branches.");
  await smoothScroll(page, 220, 1600);
  await hold(2200);

  // 08 — notifications: Clear all (on a neutral page, so the strip is the subject)
  await nav(page, "Tasks");
  await assertTitle("Tasks", "scene 08");
  await scene("08 · Notifications", "One strip collects what happened while you were away.");
  await moveTo(page, page.locator("#notification-feed summary"), { click: true });
  await waitSelector("#notification-feed .notification-clear:not([hidden])", "the Clear all button");
  await snap("notifications");
  await hold(3400);
  await scene("08 · Notifications", "Clear all when you are caught up. Tasks and messages are untouched.");
  await moveTo(page, page.locator("#notification-feed .notification-clear"), { click: true });
  await waitGone("#notification-feed .notification-clear:not([hidden])", "Clear all empties the strip");
  await hold(1800);

  // 09 — dictation (open the DM from the sidebar, so the page keeps its live state)
  await nav(page, "Tasks");
  await hold(500);
  await moveTo(page, page.locator("#nav .item", { hasText: "claude-laptop" }).first(), { click: true });
  await waitSelector("#composer:not([hidden])", "the composer");
  await page.waitForFunction(() => document.querySelectorAll(".dictate-button").length > 0, null, { timeout: 8000 });
  await scene("09 · Dictation", "Dictation records a short answer and inserts it into the draft.", true);
  await pressDom(page, page.locator(".dictate-button").last());
  await waitTextIn("#voice-status", "Recording", "recording starts", 8000);
  await hold(3400);
  await pressDom(page, page.locator(".dictate-button").last());
  await waitTextIn("#voice-status", "Dictation inserted", "the insertion", 15000);
  await waitForComposer("double-booking check");
  await snap("dictation");
  await hold(3400);
  await scene("09 · Dictation", "The words land in the box. You still press Send.", true);
  await hold(3400);

  await hideCaption(page);
  await showCard(page, "FLEET", "Agents report, ask and hand work over.<br>You keep the decisions.", "One hub · many devices");
  await snap("closing");
  await hold(4200);
  await finish(ctx, mainVideo, `${OUT}/main.webm`);
  console.log("main recorded", Math.round((Date.now() - t0) / 1000), "s");

  // ---------- phone ----------
  phoneT0 = Date.now();
  phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 780 },
    deviceScaleFactor: 2,
    hasTouch: true,
    recordVideo: { dir: `${OUT}/rec-phone`, size: { width: 390, height: 780 } },
  });
  await phoneCtx.addInitScript(OVERLAY);
  await phoneCtx.addInitScript(() => localStorage.setItem("fleet-tour-done", "1"));
  phonePage = await phoneCtx.newPage();
  phoneVideo = phonePage.video();
  await phonePage.goto(`${base}/?token=${HUMAN}#/inbox`);
  await phonePage.waitForSelector("#app:not([hidden])");
  await hold(1600);
  await pscene("One menu, with a count of what needs you.");
  await hold(2600);
  await moveTo(phonePage, phonePage.locator("#burger"), { click: true });
  await hold(2200);
  await pscene("The drawer holds every page. Tap one and it closes.");
  await hold(1800);
  await moveTo(phonePage, phonePage.locator("#nav .item", { hasText: "Tasks" }).first(), { click: true });
  await hold(2200);
  await moveTo(phonePage, phonePage.locator(".task", { hasText: "KAPI-1" }).first(), { click: true });
  await hold(2000);
  await smoothScroll(phonePage, 760, 1300);
  await pscene("The same task and its checklist, on a phone.");
  await hold(3000);
  await hideCaption(phonePage);
  await finish(phoneCtx, phoneVideo, `${OUT}/phone.webm`);
} catch (e: any) {
  failure = e;
  console.error("\nFAILED:", e && e.stack ? e.stack : e);
  try { if (page && !page.isClosed()) await page.screenshot({ path: `${QA}/failure.png` }); } catch {}
  try { if (phonePage && !phonePage.isClosed()) await phonePage.screenshot({ path: `${QA}/failure-phone.png` }); } catch {}
} finally {
  await finish(ctx, mainVideo, `${OUT}/main.webm`);
  await finish(phoneCtx, phoneVideo, `${OUT}/phone.webm`);
  try { await browser.close(); } catch {}
  const dur = (file: string) => { try { return Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).toString().trim()); } catch { return null; } };
  const mainDur = existsSync(`${OUT}/main.webm`) ? dur(`${OUT}/main.webm`) : null;
  const phoneDur = existsSync(`${OUT}/phone.webm`) ? dur(`${OUT}/phone.webm`) : null;
  const trim = 0.7;
  const mainEnd = mainDur === null ? null : Math.max(0, mainDur - trim);
  const mp4T = (s: number) => (mainEnd === null ? null : +Math.max(0, s - trim).toFixed(2));
  const manifest = JSON.stringify({
    generatedAt: new Date().toISOString(), failed: !!failure, error: failure ? String(failure.message || failure) : undefined,
    out: OUT, qa: QA, base,
    durations: { main: mainDur, phone: phoneDur, mp4Estimated: mainEnd !== null && phoneDur !== null ? +(mainEnd + phoneDur).toFixed(2) : null },
    scenes: scenes.map((s) => ({ ...s, mp4T: mp4T(s.webmT) })),
    phoneScenes: phoneScenes.map((s) => ({ ...s, mp4T: mainEnd === null ? null : +(mainEnd + s.webmT).toFixed(2) })),
  }, null, 2);
  writeFileSync(`${OUT}/scenes.json`, manifest);
  if (QA !== OUT) writeFileSync(`${QA}/scenes.json`, manifest);
  demo.cleanup();
  console.log(`\nscenes: ${scenes.length} desktop, ${phoneScenes.length} phone · ${OUT}`);
  if (failure) console.error("partial clip and stills kept in " + OUT);
  process.exit(failure ? 1 : 0);
}

async function waitForComposer(needle: string) {
  try { await page.waitForFunction((n: string) => (document.getElementById("compose") as HTMLTextAreaElement | null)?.value.includes(n), needle, { timeout: 8000 }); }
  catch { throw new Error(`assertion failed (dictation): the composer never got ${JSON.stringify(needle)}`); }
}
