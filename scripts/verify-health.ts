#!/usr/bin/env bun
// AGEN-96: the Health view, healthy and problem states, phone and desktop, light and dark. Fixtures only: no real service, no model.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
import { createApp } from "../src/app";
const GB = 1024 ** 3;
function build(problem: boolean) {
  const f = createApp(":memory:", "t", { health: {
    services: [{ id: "stt", label: "Speech-to-text (:18114)", kind: "http", url: "http://stt.test/health" }, { id: "tts", label: "Text-to-speech (:18116)", kind: "http", url: "http://tts.test/health" }, { id: "ffmpeg", label: "ffmpeg installed", kind: "cmd", cmd: ["x"], severity: "warn" }],
    disk: async () => ({ total: 500 * GB, free: (problem ? 35 : 300) * GB }), quickCheck: () => "ok",
    fetch: (async (url: any) => new Response("", { status: problem && String(url).includes("tts.test") ? 503 : 200 })) as any, run: async () => true,
  } });
  const skill = f.store.proposeSkill({ name: "release-check", description: "Check a release", body: "# Release check", owner: "human", scope: "all" }, "human");
  f.store.changeSkill(skill.id, "publish", {}, "human");
  const device = f.store.addDevice("online-mac");
  const add = (name: string, online: boolean) => { const a = f.store.addAgent({ name, owner: "o", device: "online-mac", skills: [], deviceId: device.id }); if (online) f.store.touchAgent(a.id); return a; };
  const facts: any[] = [];
  if (!problem) { add("worker-1", true); add("worker-2", true); facts.push({ name: "worker-1", running: true, lastActivity: Date.now(), errorLine: null, cause: null, failedTurns: 0 }, { name: "worker-2", running: true, lastActivity: Date.now(), errorLine: null, cause: null, failedTurns: 0 }); }
  else {
    const others = [add("healthy-agent", true), add("dead-runner", false), add("login-expired", false), add("no-credit", false), add("dns-drop", false)]; add("far-behind", true);
    let last = 0; for (let i = 0; i < 200; i++) last = f.store.addMessage({ thread: "room", from: "human", text: "m" + i }).id;
    for (const a of others) f.store.setCursors(a.id, { msg: last, task: 0 });          // only far-behind has not read them
    const second = f.hub.createWorkspace("Second"); const faraway = f.store.addAgent({ name: "other-workspace-agent", owner: "o", device: "online-mac", skills: [], deviceId: device.id, workspaceId: second.id });
    f.store.touchAgent(faraway.id); f.store.setCursors(faraway.id, { msg: last, task: 0 });
    facts.push({ name: "other-workspace-agent", running: true, lastActivity: Date.now() - 30_000, errorLine: "API Error 400: Credit balance is too low", cause: "out-of-credit", failedTurns: 3 });
    facts.push(
      { name: "healthy-agent", running: true, lastActivity: Date.now(), errorLine: null, cause: null, failedTurns: 0 },
      { name: "dead-runner", running: false, lastActivity: Date.now() - 5 * 86_400_000, errorLine: null, cause: "not-running", failedTurns: 0 },
      { name: "login-expired", running: true, lastActivity: Date.now() - 600_000, errorLine: "claude: API Error: Failed to authenticate. OAuth session expired", cause: "login-expired", failedTurns: 6 },
      { name: "no-credit", running: true, lastActivity: Date.now() - 60_000, errorLine: "API Error 400: Credit balance is too low to access the API", cause: "out-of-credit", failedTurns: 9 },
      { name: "dns-drop", running: true, lastActivity: Date.now() - 120_000, errorLine: "fetch failed: getaddrinfo ENOTFOUND hub.example.com", cause: "hub-unreachable", failedTurns: 0 });
  }
  const sessionAgent = f.store.listAgents().find((a: any) => a.name === (problem ? "no-credit" : "worker-1"))!;
  f.store.setSessionContext(sessionAgent.id, Date.now() - 3_600_000, problem ? 201000 : 37000, Date.now() - 3_600_000, Date.now() - 13 * 3_600_000);
  const onlineAgents = f.store.listAgents().filter((a: any) => ["worker-1", "worker-2", "healthy-agent", "far-behind", "other-workspace-agent"].includes(a.name));
  // reports and heartbeats are repeated while the browser works, as a real device and real agents would
  const beat = () => { f.store.touchDevice(device.id, { canManage: true, agents: facts, agentsAt: Date.now() }); for (const a of onlineAgents) f.store.touchAgent(a.id); };
  beat(); setInterval(beat, 10_000).unref();
  // a fake device daemon: it answers every restart request
  setInterval(() => { for (const r of f.store.openDeviceRequests(device.id)) if (r.kind === "restart") f.store.setDeviceRequest(r.id, "done", "stopped and restarted (pid 4242)"); }, 150).unref();
  return f;
}
const out = new URL("../artifacts/health/", import.meta.url).pathname; mkdirSync(out, { recursive: true });
const healthy = build(false), troubled = build(true);
await healthy.hub.health!.view(); await troubled.hub.health!.view();
const servers = { healthy: Bun.serve({ port: 0, fetch: healthy.app.fetch, idleTimeout: 0 }), troubled: Bun.serve({ port: 0, fetch: troubled.app.fetch, idleTimeout: 0 }) };
const browser = await chromium.launch({ channel: "chrome", headless: true });
let failed = 0;
const check = (label: string, ok: boolean) => { console.log((ok ? "PASS " : "FAIL ") + label); if (!ok) failed++; };
try {
  for (const [label, width, height] of [["phone", 400, 844], ["desktop", 1440, 1000]] as const) for (const theme of ["light", "dark"] as const) for (const mode of ["healthy", "troubled"] as const) {
    const tag = `${label}/${theme}/${mode}`, file = `${label}-${theme}-${mode}`;
    troubled.store.db.query("DELETE FROM device_requests WHERE kind = 'restart'").run();           // the 2-minute cooldown would block the next combination
    const page = await (await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" })).newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-human-token", "t"); localStorage.setItem("fleet-tour-done", "1"); });
    await page.goto(`http://localhost:${servers[mode].port}/#/inbox`);
    await page.locator("#health-dot").waitFor();
    const dot = await page.locator("#health-dot").getAttribute("data-health-dot");
    check(`${tag} top-bar dot is ${mode === "healthy" ? "green" : "red"}`, dot === (mode === "healthy" ? "green" : "red"));
    check(`${tag} top-bar dot shows the count`, (await page.locator("#health-dot").innerText()).trim() === (mode === "healthy" ? "OK" : "8"));
    await page.locator("#health-dot").click();
    await page.locator("[data-health-status]").waitFor();
    check(`${tag} status banner`, (await page.locator("[data-health-status]").getAttribute("data-health-status")) === (mode === "healthy" ? "green" : "red"));
    check(`${tag} no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const measured = mode === "healthy" ? "worker-1" : "no-credit";
    const context = await page.locator(`[data-health-item="agent-${measured}"] [data-session-context]`).innerText();
    check(`${tag} context size, maintenance events and no age`, /context tokens.*rotated.*compacted/.test(context) && !/session age|tokens \/ .* h/.test(context));
    check(`${tag} threshold warning`, context.includes("above context threshold") === (mode === "troubled"));
    const skill = page.locator("[data-health-item^=skill-]");
    check(`${tag} Skills group shows active skill and verification`, (await skill.innerText()).includes("active · verified · never used") &&
      (await page.locator(".hgroup").filter({ hasText: "Skills" }).count()) === 1);
    if (mode === "troubled") {
      const cause = (agent: string) => page.locator(`[data-health-item="agent-${agent}"] [data-cause]`).first().getAttribute("data-cause");
      check(`${tag} dead runner`, (await cause("dead-runner")) === "not-running");
      check(`${tag} login expired`, (await cause("login-expired")) === "login-expired");
      check(`${tag} out of credit`, (await cause("no-credit")) === "out-of-credit");
      check(`${tag} cannot reach hub/DNS`, (await cause("dns-drop")) === "hub-unreachable");
      check(`${tag} 200 messages behind`, (await cause("far-behind")) === "behind");
      check(`${tag} disk red with free space`, (await page.locator('[data-health-item="disk"]').innerText()).includes("93% used"));
      check(`${tag} stopped service`, (await page.locator('[data-health-item="svc-tts"]').getAttribute("class"))!.includes("bad"));
      check(`${tag} agents sort problems first`, await page.locator('[data-health-item^="agent-"]').evaluateAll((els) => { const r = els.map((e) => (e.className.includes("bad") ? 0 : e.className.includes("warn") ? 1 : 2)); return r.every((v, i) => i === 0 || r[i - 1] <= v); }));
      check(`${tag} credit message plain`, (await page.locator('[data-health-item="agent-no-credit"]').innerText()).includes("Credit balance is too low"));
      check(`${tag} an agent of another workspace has its actions too`, (await page.locator('[data-health-item="agent-other-workspace-agent"] [data-health-logs]').count()) === 1 && (await page.locator('[data-health-item="agent-other-workspace-agent"] [data-health-restart]').count()) === 1);
      // restart confirmation and refusal survive a refresh of the page
      const rbtn = page.locator('[data-health-item="agent-no-credit"] [data-health-restart]'), rmsg = page.locator('[data-health-item="agent-no-credit"] [data-restart-state]');
      await rbtn.click(); check(`${tag} Health: first click asks to confirm`, (await rbtn.textContent()) === "Confirm restart");
      await page.evaluate(() => (window as any).refresh()); await page.waitForTimeout(400);
      check(`${tag} Health: the confirmation survives a refresh`, (await page.locator('[data-health-item="agent-no-credit"] [data-health-restart]').textContent()) === "Confirm restart");
      await page.locator('[data-health-item="agent-no-credit"] [data-health-restart]').click();
      await page.waitForFunction(() => document.querySelector('[data-health-item="agent-no-credit"] [data-restart-state]')?.textContent?.startsWith("Restarted at"));
      await page.locator('[data-health-item="agent-no-credit"] [data-health-restart]').click(); await page.locator('[data-health-item="agent-no-credit"] [data-health-restart]').click();
      await page.waitForFunction(() => document.querySelector('[data-health-item="agent-no-credit"] [data-restart-state]')?.textContent?.startsWith("Could not restart: Restarted"));
      await page.evaluate(() => (window as any).refresh()); await page.waitForTimeout(400);
      check(`${tag} Health: the refusal survives a refresh`, /Wait \d+ s before restarting again/.test(await rmsg.innerText()));
      check(`${tag} logs and restart actions`, (await page.locator("[data-health-logs]").count()) >= 5 && (await page.locator("[data-health-restart]").count()) >= 4);
      await page.screenshot({ path: out + file + "-top.png" });
      await page.locator('[data-health-item="agent-no-credit"]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: out + file + "-agents.png" });
    } else {
      check(`${tag} unknown context is visible`, (await page.locator('[data-health-item="agent-worker-2"] [data-session-context]').innerText()) === "Context unknown");
      check(`${tag} no problems listed`, (await page.locator(".hrow.bad, .hrow.warn").count()) === 0);
      await page.screenshot({ path: out + file + ".png", fullPage: true });
      await skill.scrollIntoViewIfNeeded();
      await page.screenshot({ path: out + file + "-skills.png" });
      await page.goto(`http://localhost:${servers.healthy.port}/#/dm/worker-2`);
      await page.locator('#chat-context [data-context-action="new"]').waitFor();
      check(`${tag} unverified Compact control is hidden`, (await page.locator('[data-context-action="compact"]').count()) === 0);
      check(`${tag} chat shows unknown context`, (await page.locator('#chat-context').innerText()).includes(width < 820 ? "Context ?" : "Context unknown"));
      await page.screenshot({ path: out + file + "-chat.png" });
    }
    await page.close();
  }
} finally { await browser.close(); servers.healthy.stop(true); servers.troubled.stop(true); }
console.log(failed ? `${failed} check(s) failed` : `all checks passed; screenshots in ${out}`);
process.exit(failed ? 1 : 0);
