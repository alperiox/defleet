// Runs INSIDE the throwaway fresh-install container (scripts/verify-fresh-install.sh, complete mode only; AGEN-150).
// Drives the real hub UI with Playwright chromium and prints one PASS or FAIL line per check, plus a screenshot
// for every checked surface into the screenshots directory. It makes no model calls and needs no hub-side setup
// beyond what fresh-install-inner.sh prepared: a master token, and (phase "no") a real agent token issued by
// `fleet agent add` — the smoke uploads a hostile HTML file through the agent API, posts it to the room with the
// agent's own fleet tools, and expects Show to open it in the pane with every external request blocked. With
// --stt fake the hub has been restarted with HUB_STT_URL pointing at a local fake, and the transcript must land
// in the composer's text box.
//
// Usage: node fresh-install-ui-smoke.cjs <hub-address> <master-token> <screenshots-dir>
//        [--stt no|fake] [--agent-token <agent token>] [--task <task title>] [--label <name-suffix>]
// Exit code is the number of failed checks.
const pw = require(process.env.FRESH_SMOKE_PW || "playwright");
const fs = require("fs");

const A = (process.argv[2] || "").replace(/\/$/, "");
const T = process.argv[3] || "";
const OUT = process.argv[4] || "/tmp/shots";
const opt = (name, fallback) => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : fallback; };
const STT = opt("stt", null);                      // "no": dictation must explain itself; "fake": transcript must appear
const AGTOK = opt("agent-token", null);            // a real agent token (phase "no" only)
const TASK_TITLE = opt("task", null);              // a task created before the smoke ran
const LABEL = opt("label", "");                    // suffix so two phases do not overwrite screenshots
const suf = LABEL ? "-" + LABEL : "";
const MARKER = "DICTATION PATH WORKS";
const routes = ["inbox", "room", "tasks", "voice", "team", "devices", "health", "usage", "activity", "knowledge", "skills", "code", "access", "settings"];
fs.mkdirSync(OUT, { recursive: true });

const rows = [];
const add = (state, name, detail) => { rows.push(state); console.log(state + " " + name + (detail ? " | " + detail : "")); };
const ok = (name, detail) => add("PASS", name, detail);
const bad = (name, detail) => add("FAIL", name, detail);

// Collects what would make a check fail: console errors, uncaught exceptions, same-origin HTTP >= 400,
// and any request that slipped out to the hostile page's external address.
function watch(page) {
  const errs = [], badHTTP = [], external = [];
  page.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 140)); });
  page.on("pageerror", (e) => errs.push("pageerror: " + String(e).slice(0, 140)));
  page.on("response", (r) => {
    const u = r.url();
    if (u.startsWith(A) && r.status() >= 400) badHTTP.push(r.status() + " " + u.replace(A, "").replace(/[?&](token|sig|exp)=[^&]*/g, "").slice(0, 80));
    if (/^https?:\/\/203\.0\.113\./.test(u)) external.push(r.status() + " " + u.slice(0, 80));
  });
  return { errs, badHTTP, external };
}
const overflowAndText = (page) => page.evaluate(() => ({
  over: document.documentElement.scrollWidth - window.innerWidth,
  text: (document.body.innerText || "").trim().length,
}));
async function settle(page, ms = 1100) { await page.waitForTimeout(ms); }
const api = async (path, method, body, token, mime) => {
  const headers = { authorization: "Bearer " + token };
  if (mime) headers["content-type"] = mime;
  const res = await fetch(A + path, { method: method ?? "GET", headers, body });
  return { status: res.status, text: await res.text() };
};

// A page an agent would attach: it must render, and its outside calls must never leave the pane.
const HOSTILE = `<!doctype html><html><head><title>Fresh smoke report</title></head><body>
<h1>Fresh-install smoke report</h1><p>Served inside the pane. External requests must be blocked.</p>
<img src="http://203.0.113.7/leak.png" alt="external image">
<script>fetch("http://203.0.113.7/beacon").catch(function(){});</script>
</body></html>`;

(async () => {
  if (!A || !T) { console.log("FAIL smoke setup | hub address and master token required"); process.exit(1); }
  const launch = { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--no-sandbox"] };
  if (process.env.FRESH_SMOKE_CHANNEL) launch.channel = process.env.FRESH_SMOKE_CHANNEL;   // local iteration: the system Chrome
  const browser = await pw.chromium.launch(launch);

  // 1. The login gate: without a token the UI must ask for one, not leak the room.
  {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(A + "/");
    await settle(page, 1200);
    const vis = await page.evaluate(() => { const l = document.getElementById("login"); return !!l && !l.hidden; });
    await page.screenshot({ path: `${OUT}/login-gate${suf}.png` });
    vis ? ok("login screen shows without a token") : bad("login screen shows without a token");
    await ctx.close();
  }

  // 2. Every tab renders at desktop and phone width, light and dark, with no errors, no failing requests, no overflow.
  // (Only the full phase sweeps the tabs: the fake-STT phase exists to prove the dictation path on a restarted hub.)
  const FULL = STT === null || STT === "no";
  if (FULL) for (const [w, h] of [[1440, 900], [390, 844]]) for (const theme of ["light", "dark"]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme });
    const page = await ctx.newPage();
    const w1 = watch(page);
    await page.goto(A + "/?token=" + T + "#/inbox");
    await settle(page, 1500);
    for (const r of routes) {
      w1.errs.length = 0; w1.badHTTP.length = 0;
      await page.evaluate((hash) => { location.hash = hash; }, "#/" + r);
      await settle(page);
      const m = await overflowAndText(page);
      await page.screenshot({ path: `${OUT}/${r}-${w}-${theme}${suf}.png` });
      const good = w1.errs.length === 0 && w1.badHTTP.length === 0 && m.over <= 2 && m.text > 20;
      const name = `${r} tab @${w} ${theme}`;
      good ? ok(name) : bad(name, `overflow=${m.over} text=${m.text} errors=${JSON.stringify(w1.errs.slice(0, 2))} http=${JSON.stringify(w1.badHTTP.slice(0, 3))}`);
    }
    await ctx.close();
  }

  // 3. A created task is visible on the Tasks tab.
  if (FULL && TASK_TITLE) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(A + "/?token=" + T + "#/tasks");
    await settle(page, 1800);
    const seen = (await page.evaluate(() => document.body.innerText)).includes(TASK_TITLE);
    await page.screenshot({ path: `${OUT}/task-visible${suf}.png` });
    seen ? ok("assigned task is visible on the Tasks tab") : bad("assigned task is visible on the Tasks tab", `title "${TASK_TITLE}" not on the page`);
    await ctx.close();
  }

  // 4. A workspace can be created, its delete preview explains what goes, and it can be deleted again.
  if (FULL) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const w1 = watch(page);
    await page.goto(A + "/?token=" + T + "#/inbox");
    await settle(page, 1500);
    const name = "Smoke WS" + (LABEL ? " " + LABEL : "");
    try {
      await page.locator("#wsSelect").selectOption("__new__");
      await page.locator("#wsNewName").fill(name);
      await page.locator("#wsCreate").click();
      await page.waitForFunction((n) => [...document.querySelectorAll("#wsSelect option")].some((o) => o.textContent === n), name, { timeout: 8000 });
      await settle(page, 800);
      await page.screenshot({ path: `${OUT}/ws-created${suf}.png` });
      ok("a workspace can be created from the sidebar");
    } catch (e) {
      await page.screenshot({ path: `${OUT}/ws-created${suf}.png` });
      bad("a workspace can be created from the sidebar", String(e).slice(0, 140));
    }
    // Delete preview on the workspace we just made (never the default one), then the deletion itself.
    try {
      await page.evaluate(() => { location.hash = "#/settings"; });
      await page.getByRole("button", { name: "Delete workspace…" }).first().waitFor({ timeout: 8000 });
      await page.getByRole("button", { name: "Delete workspace…" }).first().click();
      const dialog = page.locator(".workspace-delete-dialog");
      await dialog.waitFor({ timeout: 8000 });
      await page.getByText("Open or claimed tasks:").waitFor({ timeout: 8000 });
      await settle(page, 600);
      await page.screenshot({ path: `${OUT}/ws-delete-preview${suf}.png` });
      ok("the workspace delete preview explains what is removed");
      await page.locator('.workspace-delete-dialog input[aria-label="Type workspace name"]').fill(name);
      await page.locator("[data-workspace-confirm]").click();
      await page.waitForFunction((n) => ![...document.querySelectorAll("#wsSelect option")].some((o) => o.textContent === n), name, { timeout: 10000 });
      await settle(page, 800);
      await page.screenshot({ path: `${OUT}/ws-deleted${suf}.png` });
      ok("the created workspace can be deleted again");
    } catch (e) {
      await page.screenshot({ path: `${OUT}/ws-delete-preview${suf}.png` });
      bad("workspace delete preview + delete", String(e).slice(0, 160));
    }
    const m = await overflowAndText(page);
    if (m.over > 2 || w1.errs.length) bad("workspace flow stays clean", `overflow=${m.over} errors=${JSON.stringify(w1.errs.slice(0, 2))}`);
    await ctx.close();
  }

  // 5. A skill can be created through the Skills tab editor and appears in the list.
  if (FULL) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(A + "/?token=" + T + "#/skills");
    await settle(page, 1800);
    const skillName = "fresh-smoke-skill" + (LABEL ? "-" + LABEL : "");
    try {
      await page.getByRole("button", { name: "New skill" }).click();
      const form = page.locator(".skill-form");
      await form.waitFor({ timeout: 8000 });
      await form.locator("input[maxlength='28']").first().fill(skillName);
      await form.locator("input[maxlength='64']").first().fill("Created by the fresh-install UI smoke");
      await form.locator("textarea").first().fill("# Instructions\nDo the fresh-install smoke checks.");
      await page.getByRole("button", { name: "Save draft" }).click();
      await page.locator(".skill-list-row", { hasText: skillName }).waitFor({ timeout: 10000 });
      await settle(page, 500);
      await page.screenshot({ path: `${OUT}/skill-saved${suf}.png` });
      ok("a skill can be created from the Skills tab");
    } catch (e) {
      await page.screenshot({ path: `${OUT}/skill-saved${suf}.png` });
      bad("a skill can be created from the Skills tab", String(e).slice(0, 160));
    }
    await ctx.close();
  }

  // 6. A knowledge note can be written by the human and appears under Approved.
  if (FULL) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(A + "/?token=" + T + "#/knowledge");
    await settle(page, 1800);
    const noteTitle = "Fresh install smoke note" + (LABEL ? " · " + LABEL : "");
    try {
      await page.locator("#kb-new").click();
      await page.locator("#kb-title").waitFor({ timeout: 8000 });
      await page.locator("#kb-title").fill(noteTitle);
      await page.locator("#kb-body").fill("Written by scripts/fresh-install-ui-smoke.cjs inside the throwaway container. No secrets.");
      await page.locator("#kb-verify").fill("Run scripts/verify-fresh-install.sh and read this note under Approved.");
      await page.locator("#kb-save").click();
      await page.locator('[data-kb-filter="approved"]').click();
      await page.locator(".kb-entry", { hasText: noteTitle }).first().waitFor({ timeout: 10000 });
      await settle(page, 500);
      await page.screenshot({ path: `${OUT}/knowledge-saved${suf}.png` });
      ok("a knowledge note can be written from the Knowledge tab");
    } catch (e) {
      await page.screenshot({ path: `${OUT}/knowledge-saved${suf}.png` });
      bad("a knowledge note can be written from the Knowledge tab", String(e).slice(0, 160));
    }
    await ctx.close();
  }

  // 7. An agent's HTML attachment opens in the pane (Show), and the hostile page cannot call out.
  if (STT === "no" && AGTOK) {
    let aid = "";
    try {
      const up = await api("/agent/artifacts?name=smoke-report.html&kind=file", "POST", HOSTILE, AGTOK, "text/html");
      aid = (JSON.parse(up.text).id) ?? "";
      aid ? ok("the agent can upload an HTML attachment through the agent API") : bad("the agent can upload an HTML attachment through the agent API", up.status + " " + up.text.slice(0, 120));
    } catch (e) { bad("the agent can upload an HTML attachment through the agent API", String(e).slice(0, 140)); }
    if (aid) {
      try {
        // The hub's streamable MCP transport refuses any request that does not accept both response types (and sends no session id).
        const mcpHeaders = { authorization: "Bearer " + AGTOK, "content-type": "application/json", accept: "application/json, text/event-stream" };
        const call = (payload) => fetch(A + "/mcp", { method: "POST", headers: mcpHeaders, body: JSON.stringify(payload) }).then((r) => r.text());
        await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fresh-smoke", version: "1" } } });
        await call({ jsonrpc: "2.0", method: "notifications/initialized" });
        const said = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "say", arguments: { thread: "room", text: "Fresh-install smoke report", attachments: [aid] } } });
        if (said.includes('"error"')) throw Error(said.slice(0, 140));
        said.includes('"isError":true') ? bad("the agent can post the attachment to the room with its own fleet tools", said.slice(0, 160))
          : ok("the agent can post the attachment to the room with its own fleet tools");
      } catch (e) { bad("the agent can post the attachment to the room with its own fleet tools", String(e).slice(0, 140)); }
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const w1 = watch(page);
      await page.goto(A + "/?token=" + T + "#/room");
      await settle(page, 1800);
      try {
        const show = page.locator(".showbtn:visible").first();
        await show.waitFor({ timeout: 8000 });
        await show.click();
        await page.locator(".hpane:not([hidden])").waitFor({ timeout: 8000 });
        await page.locator(".hpane-frame").waitFor({ timeout: 8000 });
        await settle(page, 2500);
        const fallback = await page.locator(".web-fallback").count();
        await page.screenshot({ path: `${OUT}/hpane-open${suf}.png` });
        const good = fallback === 0 && w1.external.length === 0;
        good ? ok("an agent HTML attachment opens in the pane with no external request")
             : bad("an agent HTML attachment opens in the pane with no external request", `fallback=${fallback} external=${JSON.stringify(w1.external.slice(0, 3))}`);
      } catch (e) {
        await page.screenshot({ path: `${OUT}/hpane-open${suf}.png` });
        bad("an agent HTML attachment opens in the pane", String(e).slice(0, 160));
      }
      await ctx.close();
    }
  }

  // 8./9. Dictation through the room composer with a fake microphone.
  if (STT === "no" || STT === "fake") {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["microphone"] });
    const page = await ctx.newPage();
    await page.goto(A + "/?token=" + T + "#/room");
    await settle(page, 1800);
    try {
      const btn = page.locator(".composer .dictate-button:visible").first();
      await btn.waitFor({ timeout: 8000 });
      await btn.click();
      await settle(page, 2200);
      const pressed = await btn.getAttribute("aria-pressed");
      await page.screenshot({ path: `${OUT}/dictate-recording${suf}.png` });
      pressed === "true" ? ok("dictate starts recording with a fake microphone") : bad("dictate starts recording with a fake microphone", "aria-pressed=" + pressed);
      await btn.click();                                   // stop → the hub transcribes (or refuses, when no STT)
      await page.locator("#voice-status:not([hidden])").waitFor({ timeout: 8000 });
      await settle(page, 3500);
      const panel = (await page.evaluate(() => (document.getElementById("voice-status")?.innerText || "").replace(/\s+/g, " "))).trim();
      await page.screenshot({ path: `${OUT}/dictate-after-stop${suf}.png` });
      if (STT === "no") {
        const good = /Dictation is not configured/.test(panel) && /HUB_STT_URL/.test(panel);
        good ? ok("stopping dictation with no speech service shows the plain reason")
             : bad("stopping dictation with no speech service shows the plain reason", `panel="${panel.slice(0, 200)}"`);
      } else {
        let found = false;
        for (let i = 0; i < 12 && !found; i++) {
          await settle(page, 1500);
          found = await page.evaluate((m) => (document.querySelector(".composer textarea")?.value || "").includes(m), MARKER);
        }
        await page.screenshot({ path: `${OUT}/dictate-inserted${suf}.png` });
        found ? ok("dictation with a working local STT inserts the transcript", `panel="${panel.slice(0, 120)}"`)
              : bad("dictation with a working local STT inserts the transcript", `panel="${panel.slice(0, 200)}" (expected ${JSON.stringify(MARKER)})`);
      }
    } catch (e) {
      await page.screenshot({ path: `${OUT}/dictate-after-stop${suf}.png` });
      bad("dictation click-through (" + STT + ")", String(e).slice(0, 160));
    }
    await ctx.close();
  }

  await browser.close();
  const fails = rows.filter((r) => r === "FAIL").length;
  const listed = fs.readdirSync(OUT).filter((f) => f.endsWith(".png"));
  console.log(`screenshots: ${listed.length} file(s) in ${OUT}`);
  console.log(`UI SMOKE${suf ? " [" + LABEL + "]" : ""}: ${rows.length - fails} pass, ${fails} fail`);
  process.exit(fails);
})().catch((e) => { console.log("FAIL smoke crashed | " + String(e).slice(0, 300)); process.exit(99); });
