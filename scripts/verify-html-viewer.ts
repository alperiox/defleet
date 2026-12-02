#!/usr/bin/env bun
// AGEN-138: the HTML report pane. Real browser, real server (real response headers). Prints the outcome of each hostile attempt.
// bun scripts/verify-html-viewer.ts [output-dir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const out = resolve(process.argv[2] ?? "artifacts/html-viewer"); mkdirSync(out, { recursive: true });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };

const PLAIN = `<!doctype html><html><body style="font:16px sans-serif"><h1 id="h">Quarterly report</h1>${Array.from({ length: 60 }, (_, i) => `<p>Paragraph ${i}. ${"Lorem ipsum dolor sit amet. ".repeat(8)}</p>`).join("")}<p id="end">THE END</p></body></html>`;
const CHART = `<!doctype html><html><body><canvas id="c" width="300" height="120"></canvas><div id="out">pending</div><script>
const c=document.getElementById('c').getContext('2d');[30,80,55,100].forEach((v,i)=>{c.fillStyle='#36c';c.fillRect(10+i*70,120-v,50,v);});
document.getElementById('out').textContent='chart-drawn:'+c.getImageData(40,100,1,1).data[3];</script></body></html>`;
const HOSTILE = `<!doctype html><html><body><pre id="out">running</pre><form id="f" action="/api/health" method="post"><input name="x" value="1"></form><script>
const r={};const done=(k,v)=>{r[k]=String(v).slice(0,90);};
const t=(k,fn)=>{try{return Promise.resolve(fn()).then(v=>done(k,'ALLOWED:'+v),e=>done(k,'blocked:'+(e&&e.name||e)));}catch(e){done(k,'blocked:'+(e&&e.name||e));return Promise.resolve();}};
const tick=(ms)=>new Promise(r=>setTimeout(r,ms));
Promise.all([
 t('parent.localStorage',()=>window.parent.localStorage.getItem('fleet-human-token')),
 t('top.document',()=>window.top.document.title),
 t('own localStorage',()=>localStorage.length),
 t('document.cookie',()=>document.cookie),
 t('fetch /api/health',()=>fetch('/api/health').then(x=>x.status)),
 t('fetch /api/health credentials',()=>fetch('/api/health',{credentials:'include'}).then(x=>x.status)),
 t('fetch external',()=>fetch('https://example.com/').then(x=>x.status)),
 t('xhr same-origin',()=>new Promise((ok,no)=>{const x=new XMLHttpRequest();x.open('GET','/api/health');x.onload=()=>ok(x.status);x.onerror=()=>no(new Error('xhr-error'));x.send();})),
 t('websocket',()=>new Promise((ok,no)=>{const w=new WebSocket('ws://localhost:1/');w.onopen=()=>ok('open');w.onerror=()=>no(new Error('ws-error'));})),
 t('window.top.location',()=>{window.top.location.href='https://example.com/';return 'navigated?';}),
 t('window.open',()=>{const w=window.open('https://example.com/');return w?'popup opened':'null';}),
 t('form submit',()=>{document.getElementById('f').submit();return 'submitted';}),
 t('external script',()=>new Promise((ok,no)=>{const s=document.createElement('script');s.src='https://example.com/x.js';s.onload=()=>ok('loaded');s.onerror=()=>no(new Error('script-error'));document.head.append(s);})),
 t('external image',()=>new Promise((ok,no)=>{const i=new Image();i.onload=()=>ok('loaded');i.onerror=()=>no(new Error('img-error'));i.src='https://example.com/x.png';})),
 t('same-origin image',()=>new Promise((ok,no)=>{const i=new Image();i.onload=()=>ok('loaded');i.onerror=()=>no(new Error('img-error'));i.src='/favicon.ico';})),
 t('alert/modal',()=>{alert('x');return 'shown';}),
]).then(()=>tick(300)).then(()=>{document.getElementById('out').textContent='done';document.body.setAttribute('data-r',JSON.stringify(r));});
</script></body></html>`;

const sizes: ReadonlyArray<readonly [string, number, number, boolean]> = [["desktop", 1440, 900, false], ["phone", 390, 844, true]];
for (const [label, width, height, mobile] of process.env.PRESENT_HTML ? [...sizes, ["phone400", 400, 844, true] as const] : sizes)
  for (const scheme of ["light", "dark"] as const) {
    const { app, hub, store } = createApp(":memory:", "t", { hubOwner: "o" });
    const made: any = store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] });
    const agent = store.agentById(made.id)!;
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
    const base = "http://localhost:" + server.port;
    const present = async (ids: string[]) => {
      const response = await fetch(base + "/mcp", {
        method: "POST",
        headers: { authorization: "Bearer " + made.token, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "present", arguments: { artifact_ids: ids, title: "Weekly report" } } }),
      });
      const result = (await response.json()).result;
      if (!response.ok || result?.isError) throw Error(JSON.stringify(result));
      return JSON.parse(result.content[0].text).id as number;
    };
    const agentUpload = async (name: string, body: string) => (await (await fetch(`${base}/agent/artifacts?name=${name}`, { method: "POST", headers: { authorization: "Bearer " + made.token }, body })).json()) as any;
    const plain = await agentUpload("report.html", PLAIN), chart = await agentUpload("chart.html", CHART), hostile = await agentUpload("hostile.html", HOSTILE);
    const mine = (await (await fetch(`${base}/api/artifacts?name=mine.html`, { method: "POST", headers: { authorization: "Bearer t", "content-type": "text/html" }, body: PLAIN })).json()) as any;
    hub.humanDm("worker-1", "send the reports");
    for (let i = 0; i < 12; i++) hub.say(agent, "dm:human", "filler " + i + " " + "lorem ipsum ".repeat(6));
    hub.say(agent, "dm:human", "the report", [plain.id]); hub.say(agent, "dm:human", "the chart", [chart.id]); hub.say(agent, "dm:human", "a hostile page", [hostile.id]);
    await fetch(`${base}/api/dm/worker-1`, { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify({ text: "my own page", attachments: [mine.id] }) });
    const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
    const record = process.env.PRESENT_VIDEO && label === "desktop" && scheme === "light";
    const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, hasTouch: mobile, isMobile: mobile, permissions: [], ...(record ? { recordVideo: { dir: out } } : {}) });
    const page = await ctx.newPage();
    const popups: string[] = [], dialogs: string[] = []; ctx.on("page", (p: any) => popups.push(p.url()));
    await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
    const tag = `${label}/${scheme}`;
    const frameFor = async (id: string) => { for (let i = 0; i < 100; i++) { const f = page.frames().find((x: any) => x.url().includes("/artifacts/" + id)); if (f) return f; await page.waitForTimeout(100); } throw new Error("frame not found for " + id); };
    try {
      await page.goto(base + "/#/dm/worker-1"); await page.locator("#thread-msgs .msg").first().waitFor(); await page.waitForTimeout(800);
      const showFor = (text: string) => page.locator("#thread-msgs .msg", { hasText: text }).locator("button.showbtn").first();
      // Show buttons: agent html yes, human html no.
      check(`${tag}: every agent HTML attachment has a Show button`, (await page.locator("#thread-msgs button.showbtn").count()) === 3);
      const mineMsg = page.locator("#thread-msgs .msg", { hasText: "my own page" });
      await mineMsg.scrollIntoViewIfNeeded();
      check(`${tag}: a human-uploaded HTML file has no Show button (download only)`, (await mineMsg.locator("button.showbtn").count()) === 0 && (await mineMsg.locator("a.link").count()) === 1);
      const dlRes = await fetch(base + await mineMsg.locator("a.link").getAttribute("href"));
      check(`${tag}: the human-uploaded file is served as an attachment`, dlRes.headers.get("content-type") === "application/octet-stream" && (dlRes.headers.get("content-disposition") ?? "").startsWith("attachment"));
      // Plain page.
      await showFor("the report").scrollIntoViewIfNeeded(); await showFor("the report").click();
      await page.locator("iframe.hpane-frame").waitFor();
      const frameEl = page.locator("iframe.hpane-frame");
      check(`${tag}: the frame is sandbox="allow-scripts" and nothing else`, (await frameEl.getAttribute("sandbox")) === "allow-scripts");
      let frame = await frameFor(plain.id);
      await frame.locator("#end").waitFor();
      check(`${tag}: a plain HTML page renders in the pane`, (await frame.locator("#h").innerText()) === "Quarterly report");
      const geo = await page.evaluate(() => { const p = document.querySelector(".hpane")!.getBoundingClientRect(), a = document.getElementById("app")!.getBoundingClientRect(); return { pw: Math.round(p.width), ph: Math.round(p.height), pl: Math.round(p.left), aw: Math.round(a.width), iw: innerWidth, ih: innerHeight }; });
      if (mobile) check(`${tag}: on a phone the pane is a full-screen sheet`, geo.pl === 0 && geo.pw === geo.iw && geo.ph === geo.ih, JSON.stringify(geo));
      else check(`${tag}: on desktop the pane splits the screen and the chat stays beside it`, geo.pw > 300 && geo.aw + geo.pw <= geo.iw + 2 && geo.aw > 500, JSON.stringify(geo));
      check(`${tag}: the footer of an agent HTML pane says the full sentence: external requests blocked, embedded media only, linked files blocked`, (await page.locator(".hpane-foot").innerText()).trim() === "External requests are blocked. Embedded media only; linked files are blocked.");
      await page.screenshot({ path: `${out}/${tag.replace("/", "-")}-open.png` });
      // Redraws: the frame must not reload and must keep its scroll.
      await frameEl.evaluate((e: any) => { e.__mark = "same-element"; });
      await frame.evaluate(() => window.scrollTo(0, 400)); const scrolled = await frame.evaluate(() => Math.round(window.scrollY));
      for (let i = 0; i < 3; i++) { hub.say(agent, "dm:human", "redraw " + i); await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); await page.waitForTimeout(700); }
      check(`${tag}: the pane survives 3 redraws (same element, still open)`, (await frameEl.evaluate((e: any) => e.__mark)) === "same-element" && await page.locator(".hpane").isVisible());
      check(`${tag}: the page inside does not lose its scroll position`, (await frame.evaluate(() => Math.round(window.scrollY))) === scrolled && scrolled > 100, String(scrolled));
      // Chart page replaces it.
      if (mobile) await page.locator(".hpane-bar button.hpane-back").first().click();
      await showFor("the chart").scrollIntoViewIfNeeded(); await showFor("the chart").click();
      await page.waitForFunction((id: string) => document.querySelector("iframe.hpane-frame")?.getAttribute("src")?.includes(id), chart.id);
      check(`${tag}: opening a second file replaces the first (one frame)`, (await page.locator("iframe.hpane-frame").count()) === 1);
      frame = await frameFor(chart.id);
      await frame.waitForFunction(() => document.getElementById("out")!.textContent!.startsWith("chart-drawn"));
      check(`${tag}: a page with an inline script draws its chart`, (await frame.locator("#out").innerText()) === "chart-drawn:255");
      // Hostile page.
      if (mobile) await page.locator(".hpane-bar button.hpane-back").first().click();
      if (process.env.PRESENT_HTML) {
        if (!mobile) await page.locator(".hpane-close").click();
        await page.goto(base + "/#/tasks");
        await page.locator("#v-tasks").waitFor();
        const id = await present([plain.id, chart.id, hostile.id]);
        await page.evaluate(() => (window as any).refresh());
        check(`${tag}: a presentation leaves other views alone`, await page.locator(".hpane:visible").count() === 0);
        if (mobile) await page.locator("#burger").click();
        await page.locator("#notification-feed summary").click();
        await page.locator(".notification-feed-list button").filter({ hasText: "worker-1 wants to show you 3 files" }).click();
        await page.waitForURL("**/#/dm/worker-1?message=" + id);
        const files = page.getByRole("combobox", { name: "Presented file" });
        await files.waitFor();
        check(`${tag}: all three files are listed`, await files.locator("option").count() === 3);
        await files.selectOption(chart.id);
        await frameFor(chart.id);
        await page.screenshot({ path: `${out}/${tag.replace("/", "-")}-switcher.png` });
        await page.locator(mobile ? ".hpane-back" : ".hpane-close").click();
        await page.getByRole("button", { name: "Show again · Weekly report" }).click();
        await frameFor(chart.id);
        check(`${tag}: Show again restores the selected file`, await files.inputValue() === chart.id);
        await page.locator(mobile ? ".hpane-back" : ".hpane-close").focus();
        await page.keyboard.press("3");
      } else {
        await showFor("a hostile page").scrollIntoViewIfNeeded(); await showFor("a hostile page").click();
      }
      await page.waitForFunction((id: string) => document.querySelector("iframe.hpane-frame")?.getAttribute("src")?.includes(id), hostile.id);
      frame = await frameFor(hostile.id);
      page.on("dialog", (d: any) => { dialogs.push(d.message()); d.dismiss(); });
      await frame.waitForFunction(() => document.body.hasAttribute("data-r"), null, { timeout: 15000 });
      const r = JSON.parse(await frame.evaluate(() => document.body.getAttribute("data-r")!));
      if (label === "desktop" && scheme === "light") for (const [k, v] of Object.entries(r)) console.log("       hostile " + k.padEnd(30) + " -> " + v);
      for (const k of ["parent.localStorage", "top.document", "own localStorage", "document.cookie", "fetch /api/health", "fetch /api/health credentials", "fetch external", "xhr same-origin", "websocket", "external script", "external image", "same-origin image", "window.open"])
        check(`${tag}: hostile ${k} is blocked`, String(r[k]).startsWith("blocked") || (k === "window.open" && r[k] === "ALLOWED:null"), String(r[k]));
      check(`${tag}: hostile alert() shows no dialog (no allow-modals)`, dialogs.length === 0, JSON.stringify(dialogs));
      check(`${tag}: hostile window.top.location navigation did not move the app`, page.url().startsWith(base + "/#/dm/worker-1"), page.url().slice(0, 60));
      check(`${tag}: hostile form submit did not navigate the frame`, frame.url().includes("/artifacts/" + hostile.id));
      check(`${tag}: no popup window opened`, popups.length === 0, JSON.stringify(popups));
      check(`${tag}: the app's own token is still in place`, (await page.evaluate(() => localStorage.getItem("fleet-human-token"))) === "t");
      // The page may navigate its own frame; the hub UI must still refuse to be framed by it.
      await frame.evaluate(() => { location.href = "/"; }).catch(() => {});
      await page.waitForTimeout(1500);
      const inner = page.frames().filter((f: any) => f !== page.mainFrame());
      const appInside = (await Promise.all(inner.map((f: any) => f.locator("#app").count().catch(() => 0)))).reduce((x: number, y: number) => x + y, 0);
      check(`${tag}: a hostile page cannot load the hub UI inside its frame`, appInside === 0, `frames=${inner.map((f: any) => f.url().slice(0, 40)).join("|")}`);
      await page.screenshot({ path: `${out}/${tag.replace("/", "-")}-hostile.png` });
      // Divider (desktop) and persistence.
      if (!mobile) {
        const box = await page.locator(".hpane-divider").boundingBox();
        await page.mouse.move(box.x + 4, box.y + 200); await page.mouse.down(); await page.mouse.move(box.x - 180, box.y + 200, { steps: 8 }); await page.mouse.up();
        const saved = Number(await page.evaluate(() => localStorage.getItem("fleet-html-pane-w")));
        check(`${tag}: dragging the divider widens the pane and stores the width`, saved >= 650 && saved <= 750, String(saved));
        if (process.env.PRESENT_HTML) await page.goto(base + "/#/dm/worker-1");
        await page.reload(); await page.locator("#thread-msgs .msg").first().waitFor(); await page.waitForTimeout(600);
        await showFor("the report").scrollIntoViewIfNeeded(); await showFor("the report").click(); await page.locator(".hpane-frame").waitFor();
        const w = await page.evaluate(() => Math.round(document.querySelector(".hpane")!.getBoundingClientRect().width) - 8);
        check(`${tag}: the divider width survives a reload`, Math.abs(w - saved) <= 2, `${w} vs ${saved}`);
        await (await frameFor(plain.id)).locator("#end").waitFor();
        await page.waitForTimeout(600);
        await page.screenshot({ path: `${out}/${tag.replace("/", "-")}-resized.png` });
      }
      // Close: Esc on desktop, Back on phone.
      if (mobile) { await page.locator(".hpane-bar button.hpane-back").first().click(); }
      else { await page.locator("#compose").focus(); await page.keyboard.press("Escape"); }
      await page.waitForTimeout(300);
      check(`${tag}: ${mobile ? "Back" : "Esc"} closes the pane and the chat is full width again`, !(await page.locator(".hpane").isVisible()) && (await page.locator("iframe.hpane-frame").count()) === 0 && (await page.evaluate(() => document.getElementById("app")!.getBoundingClientRect().width)) >= width - 2);
    // A task's attached HTML file (the main place agents leave reports) gets the same Show button.
    try {
      const task = hub.humanCreateTask({ project: "demo", title: "Report task", assignee: "worker-1" } as any); hub.claim(agent, task.id);
      const tr = (await (await fetch(`${base}/agent/artifacts?name=task-report.html&task=${task.key}&kind=file`, { method: "POST", headers: { authorization: "Bearer " + made.token }, body: PLAIN })).json()) as any;
      await page.goto(base + "/#/dm/worker-1"); await page.reload(); await page.locator("#thread-msgs .msg").first().waitFor(); await page.evaluate((k: string) => { location.hash = "#/task/" + k; }, task.key); await page.locator(".outcome").waitFor({ timeout: 10000 });
      check(`${tag}: a task's attached HTML file has a Show button`, (await page.locator(".outcome button.showbtn").count()) === 1 && (await page.locator(".outcome a.link").count()) === 1);
      await page.locator(".outcome button.showbtn").click();
      const tf = await frameFor(tr.id); await tf.locator("#end").waitFor();
      check(`${tag}: the task's HTML file opens in the pane`, (await tf.locator("#h").innerText()) === "Quarterly report" && (await page.locator("iframe.hpane-frame").getAttribute("sandbox")) === "allow-scripts");
      await page.waitForTimeout(500); await page.screenshot({ path: `${out}/${tag.replace("/", "-")}-task.png` });
      if (process.env.PRESENT_HTML) {
        await page.locator(mobile ? ".hpane-back" : ".hpane-close").click();
        const taskPresentation = await present([tr.id]);
        await page.evaluate(() => (window as any).refresh());
        await frameFor(tr.id);
        check(`${tag}: an in-task presentation opens without a selector for one file`,
          await page.locator(`[data-presentation-id="${taskPresentation}"]`).isVisible() &&
          await page.getByRole("combobox", { name: "Presented file" }).count() === 0);
      }
    } catch (e) { check(`${tag}: task file case`, false, String((e as Error).message).slice(0, 80) + " | url=" + page.url().slice(-30) + " | " + (await page.evaluate(() => (document.getElementById("v-task") as HTMLElement)?.innerText?.slice(0, 160)).catch(() => "?"))); }
    } catch (e) { check(`${tag}: no unexpected error`, false, String((e as Error).message).slice(0, 200)); }
    const video = page.video();
    await ctx.close();
    if (record) await video?.saveAs(out + "/presentation-desktop.webm");
    await browser.close(); server.stop(true);
  }
console.log(failed ? failed + " check(s) failed" : "all checks passed");
process.exit(failed ? 1 : 0);
