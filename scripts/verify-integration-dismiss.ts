import { chromium } from "playwright-core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createApp } from "../src/app";
import { gitRun, seedRepo } from "../src/git";
process.env.NODE_ENV = "test";
const out = new URL("../artifacts/integration-dismiss/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
let failed = 0;
const check = (label: string, ok: boolean) => { console.log((ok ? "PASS " : "FAIL ") + label); if (!ok) failed++; };
try {
  for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 1000]] as const) for (const theme of ["light", "dark"] as const) {
    const root = mkdtempSync(tmpdir() + "/dismiss-preview-");
    const f = createApp(":memory:", "t", { hubOwner: "o", dataDir: root + "/data" });
    const a = f.store.addAgent({ name: "worker", owner: "o", device: "Mac", skills: [] }), agent = f.store.agentById(a.id)!;
    for (let i = 0; i < 30; i++) {
      const t = f.hub.humanCreateTask({ project: "external", title: "External code " + i, assignee: "worker" });
      f.hub.claim(agent, t.id); f.hub.attachEvidence(agent, t.id, { kind: "test", ref: "fixture" });
      f.hub.complete(agent, t.id, { codeWork: true, branch: "worker/" + t.key });
    }
    f.hub.askHuman(agent, { kind: "approval", text: "Approve the release plan before publishing." });
    f.hub.askHuman(agent, { kind: "decision", text: "Choose the next customer interview date." });
    await f.integrations.flush();
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce", ...(label === "desktop" && theme === "light" ? { recordVideo: { dir: out + "video", size: { width, height } } } : {}) });
    const page = await context.newPage(); const errors: string[] = []; page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(() => { localStorage.setItem("fleet-human-token", "t"); localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-checklist-dismissed", "1"); });
    await page.route("**/*", async route => {
      const req = route.request(); if (new URL(req.url()).pathname === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" });
      const res = await f.app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(), body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
    const tag = `${label}-${theme}`;
    try {
      await page.goto("http://fleet.test/#/inbox"); await page.locator("[data-integration-summary]").waitFor();
      check(`${tag} asks before code`, await page.evaluate(() => !!(document.getElementById("reqBox")!.compareDocumentPosition(document.getElementById("integration-needs")!) & Node.DOCUMENT_POSITION_FOLLOWING)));
      check(`${tag} two real asks`, await page.locator("#reqBox .req").count() === 2);
      check(`${tag} unseeded list starts collapsed`, !(await page.locator("[data-integration-details]").evaluate((n: HTMLDetailsElement) => n.open)));
      check(`${tag} informational count`, (await page.locator("[data-integration-summary]").innerText()).includes("0 actionable · 30 informational"));
      check(`${tag} no code attention notification`, (await f.integrations.view()).notificationCandidates.length === 0);
      await page.screenshot({ path: out + `before-${tag}.png`, fullPage: true });
      await page.locator("[data-integration-summary]").click();
      await page.locator('[data-integration-dismiss-project="external"]').click();
      await page.locator("[data-show-dismissed]").waitFor();
      check(`${tag} project dismissal hides all entries`, await page.locator("[data-integration-list] [data-code-entry]").count() === 0);
      await page.evaluate(() => (window as any).refresh());
      check(`${tag} dismissal survives refresh`, (await page.locator("[data-show-dismissed]").innerText()).includes("30"));
      await page.screenshot({ path: out + `after-${tag}.png`, fullPage: true });
      await page.locator("[data-show-dismissed]").click();
      const restore = page.locator("[data-integration-restore]").first(); await restore.click();
      await page.waitForFunction(() => document.querySelector('[data-integration-summary]')?.textContent?.includes("1 informational"));
      check(`${tag} restore is audited`, f.store.db.query("SELECT * FROM task_events WHERE kind='code-restored'").all().length === 1);
      // A real seeded verified branch remains prominent, above informational declarations in its section.
      const src = root + "/source"; await gitRun(root, "init", "-b", "main", src);
      const commit = async (file: string) => { writeFileSync(src + "/" + file, file); await gitRun(src, "add", "."); await gitRun(src, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-m", file); return gitRun(src, "rev-parse", "HEAD"); };
      await commit("base"); f.store.ensureProject("hosted", "default"); await seedRepo(f.hub.dataDir, "hosted", src); await f.integrations.setProject("hosted", { enabled: false });
      const t = f.hub.humanCreateTask({ project: "hosted", title: "Real reviewed code", assignee: "worker" });
      f.hub.claim(agent, t.id); f.hub.attachEvidence(agent, t.id, { kind: "test", ref: "fixture" });
      const branch = "worker/" + t.key; await gitRun(src, "checkout", "-b", branch); const sha = await commit("change");
      await gitRun(f.hub.dataDir + "/repos/hosted.git", "fetch", src, branch + ":refs/heads/" + branch);
      f.hub.complete(agent, t.id, { codeWork: true, branch }); await f.integrations.verify(null, t.id, branch, sha, "Human reviewed fixture"); await f.integrations.flush();
      await page.evaluate(() => (window as any).refresh());
      check(`${tag} verified branch is actionable`, (await page.locator("[data-integration-summary]").innerText()).includes("1 actionable"));
      check(`${tag} verified entry comes first`, (await page.locator("[data-integration-list] [data-code-entry]").first().getAttribute("data-code-entry")) === t.key);
      check(`${tag} no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      check(`${tag} no page errors`, errors.length === 0);
      await page.screenshot({ path: out + `hosted-${tag}.png`, fullPage: true });
    } finally { await context.close(); await f.integrations.flush(); f.store.db.close(); rmSync(root, { recursive: true, force: true }); }
  }
} finally { await browser.close(); }
process.exit(failed ? 1 : 0);
