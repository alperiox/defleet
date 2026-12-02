// bun scripts/verify-assignee-scope.ts [output-directory]
// Two workspaces with the SAME number of agents and different names: the new-task form must follow the active workspace.
// In-process Hono, no listener.
import { createRequire } from "node:module";
import { mkdirSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/assignee-scope");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const checks: unknown[] = [];
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

const options = async (page: any, id: string) => page.locator(`#${id} option`).evaluateAll((os: HTMLOptionElement[]) => os.map((o) => o.value));
// A closed select shows one line only, and a native popup is not captured by a screenshot. Expanding it to a listbox for
// the shot makes the whole option list visible, which is the point of the preview.
const listOpen = async (page: any, id: string) => page.evaluate((sel: string) => {
  const s = document.getElementById(sel) as HTMLSelectElement;
  s.dataset.size = s.getAttribute("size") ?? "";
  s.size = Math.min(6, s.options.length);
  s.scrollIntoView({ block: "center" });
}, id);
const listClosed = async (page: any, id: string) => page.evaluate((sel: string) => {
  const s = document.getElementById(sel) as HTMLSelectElement;
  s.removeAttribute("size");
}, id);
const labels = async (page: any, id: string) => page.locator(`#${id} option`).allTextContents();

try {
  for (const theme of ["light", "dark"]) for (const width of [1440, 400]) {
    const { app, hub, store } = createApp(":memory:", "preview-only", { hubOwner: "owner" });
    const acme = hub.createWorkspace("acme");
    // The same count on purpose: the old code rebuilt the list only when the number changed.
    store.addAgent({ name: "claude-1", owner: "owner", device: "test", skills: [] });
    store.addAgent({ name: "codex-1", owner: "owner", device: "test", skills: [] });
    const alpha = store.addAgent({ name: "alpha", owner: "owner", device: "test", skills: [], workspaceId: acme.id });
    store.addAgent({ name: "beta", owner: "owner", device: "test", skills: [], workspaceId: acme.id });
    hub.humanCreateTask({ title: "Fleet task", project: "demo" });
    hub.humanCreateTask({ title: "Acme task", project: "acme-project", workspaceId: acme.id });

    const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme: theme, reducedMotion: "reduce", ...(theme === "light" && width === 1440 ? { recordVideo: { dir: output, size: { width: 1440, height: 1000 } } } : {}) });
    const page = await context.newPage();
    const errors: string[] = []; page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.route("**/*", async (route: any) => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (path === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "event: hello\ndata: 1\n\n" });
      const res = await app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(), body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
    const overflow = async () => check(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), `sideways scroll at ${theme}/${width}`);

    try {
      await page.goto("http://fleet.test/?token=preview-only#/tasks");
      await page.locator("#nt-assignee").waitFor();
      check(JSON.stringify(await options(page, "nt-assignee")) === JSON.stringify(["", "claude-1", "codex-1"]), `fleet assignee options: ${JSON.stringify(await options(page, "nt-assignee"))}`);
      const projects = await options(page, "nt-project");
      check(projects.includes("demo") && !projects.includes("acme-project"), `fleet project options: ${JSON.stringify(projects)}`);
      await overflow(); await listOpen(page, "nt-assignee"); await page.screenshot({ path: `${output}/${theme}-${width}-assignee-fleet.png`, fullPage: true }); await listClosed(page, "nt-assignee");

      // Choosing an agent and then switching must not carry that name into the other workspace.
      await page.locator("#nt-assignee").selectOption("claude-1");
      await page.locator("#wsSelect").selectOption(acme.id);
      await page.waitForTimeout(200);   // the switch re-renders synchronously; give the page one frame
      check(JSON.stringify(await options(page, "nt-assignee")) === JSON.stringify(["", "alpha", "beta"]), `acme assignee options: ${JSON.stringify(await options(page, "nt-assignee"))}`);
      check((await page.locator("#nt-assignee").inputValue()) === "", `the old selection leaked: ${await page.locator("#nt-assignee").inputValue()}`);
      check(JSON.stringify(await labels(page, "nt-assignee")) === JSON.stringify(["Unassigned", "alpha", "beta"]), `acme assignee labels: ${JSON.stringify(await labels(page, "nt-assignee"))}`);
      const acmeProjects = await options(page, "nt-project");
      check(acmeProjects.includes("acme-project") && !acmeProjects.includes("demo"), `acme project options: ${JSON.stringify(acmeProjects)}`);
      await overflow(); await listOpen(page, "nt-assignee"); await page.screenshot({ path: `${output}/${theme}-${width}-assignee-acme.png`, fullPage: true }); await listClosed(page, "nt-assignee");

      // And back: the fleet names return, nothing from acme stays selected or listed.
      await page.locator("#wsSelect").selectOption("default");
      await page.waitForTimeout(200);
      check(JSON.stringify(await options(page, "nt-assignee")) === JSON.stringify(["", "claude-1", "codex-1"]), `fleet assignee options after switching back: ${JSON.stringify(await options(page, "nt-assignee"))}`);
      check(!(await options(page, "nt-assignee")).includes("alpha"), "acme agents leaked into the fleet list");

      // Creating with the scoped selection really assigns that agent (not a stale id or name).
      await page.locator("#wsSelect").selectOption(acme.id);
      await page.waitForTimeout(200);
      await page.locator("#nt-title").fill("Assigned in acme");
      await page.locator("#nt-assignee").selectOption("alpha");
      await page.locator("#nt-add").click();
      await page.waitForFunction(() => (document.getElementById("taskList") as HTMLElement).textContent?.includes("Assigned in acme"));
      const made = store.listTasks("acme-project").find((t) => t.title === "Assigned in acme");
      check(!!made, "the task was not created in the acme workspace");
      check(made!.assignee === alpha.id, `assignee is ${made!.assignee}, wanted ${alpha.id}`);
      check(errors.length === 0, errors.join("\n"));
      checks.push({ theme, width, fleetList: "pass", acmeList: "pass", noLeakEitherWay: "pass", projectsScoped: "pass", createdWithScopedAgent: "pass", sidewaysScroll: false, pageErrors: errors });
    } finally {
      const video = page.video(); await page.close(); await context.close(); if (video) renameSync(await video.path(), `${output}/assignee-scope-demo.webm`);
      store.db.close();
    }
  }
} finally { await browser.close(); }
await Bun.write(`${output}/checks.json`, JSON.stringify(checks, null, 2));
console.log(JSON.stringify(checks, null, 2));
