import { chromium } from "playwright-core";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApp } from "../src/app";

const output = resolve(process.argv[2] ?? "artifacts/workspace-delete");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const check = (ok: unknown, message: string) => { if (!ok) throw Error(message); };
try {
  for (const theme of ["light", "dark"] as const) for (const width of [390, 400, 1440]) {
    const f = createApp(":memory:", "fixture-token", { hubOwner: "owner" });
    const workspace = f.hub.createWorkspace("Old studio");
    const agent = f.store.addAgent({ name: "studio-agent", owner: "owner", device: "fixture", skills: [], workspaceId: workspace.id });
    const task = f.hub.humanCreateTask({ title: "Keep the handoff", project: "studio", workspaceId: workspace.id, assignee: "studio-agent" });
    f.hub.claim(f.store.agentById(agent.id)!, task.id);
    const size = { width, height: 900 };
    const video = process.env.RECORD_WORKSPACE_DELETE === "1" && width === 400 && theme === "light";
    const context = await browser.newContext({ viewport: size, colorScheme: theme, reducedMotion: "reduce",
      ...(video ? { recordVideo: { dir: output, size } } : {}) });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    try {
      await page.addInitScript(id => {
        localStorage.setItem("fleet-human-token", "fixture-token");
        localStorage.setItem("fleet-tour-done", "1");
        localStorage.setItem("fleet-ws", id);
      }, workspace.id);
      await page.route("**/*", async route => {
        const req = route.request();
        if (new URL(req.url()).pathname === "/api/events") return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
        const response = await f.app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(),
          body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
      });
      const card = page.locator(".workspace-delete-card");
      const remove = card.getByRole("button", { name: "Delete workspace…" });
      const dialog = page.getByRole("dialog", { name: "Delete Old studio?" });
      const snap = (stage: string) => page.screenshot({ path: join(output, `${stage}-${width}-${theme}.png`) });
      await page.goto("http://fleet.test/?ws=" + encodeURIComponent(workspace.id) + "#/settings");
      await remove.click();
      await dialog.getByText("Projects retained: studio (repository)", { exact: true }).waitFor();
      check((await dialog.textContent()).includes("Agents removed: studio-agent"), "Missing impacted agent");
      const confirm = dialog.locator("[data-workspace-confirm]");
      check(await confirm.isDisabled(), "Confirmation should require matching name");
      const name = dialog.getByRole("textbox", { name: "Type workspace name" });
      await name.fill("old studio");
      check(await confirm.isDisabled(), "Case mismatch enabled confirmation");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "detached" });
      check(f.store.agentByToken(agent.token), "Cancel revoked the token");
      await remove.click();
      await name.fill("Old studio");
      check(await confirm.isEnabled(), "Confirmation remained disabled");
      await snap("preview");
      if (video) await page.waitForTimeout(800);
      await confirm.click();
      await dialog.waitFor({ state: "detached" });
      const restore = card.getByRole("button", { name: "Restore Old studio" });
      await restore.waitFor();
      check(await page.locator("#wsSelect").inputValue() === "default", "Deleted workspace remained selected");
      check(f.store.getTask(task.id)?.status === "open", "Released task missing");
      check(f.store.agentByToken(agent.token) == null, "Revoked token remains active");
      await restore.scrollIntoViewIfNeeded();
      await snap("deleted");
      if (video) await page.waitForTimeout(800);
      await restore.click();
      await restore.waitFor({ state: "detached" });
      await page.waitForFunction(id => [...(document.getElementById("wsSelect") as HTMLSelectElement).options].some(option => option.value === id), workspace.id);
      check(f.store.getWorkspace(workspace.id), "Workspace not restored");
      check(f.store.agentByToken(agent.token) == null, "Restore reactivated old token");
      await page.locator("#wsSelect").selectOption(workspace.id);
      await remove.click();
      await name.fill("Old studio");
      await confirm.click();
      await dialog.waitFor({ state: "detached" });
      const purge = card.getByRole("button", { name: "Purge Old studio", exact: true });
      const purgeDialog = page.getByRole("dialog", { name: "Purge Old studio?" });
      await purge.click();
      const permanent = purgeDialog.getByRole("button", { name: "Purge permanently" });
      const phrase = purgeDialog.getByRole("textbox", { name: "Type purge confirmation" });
      await phrase.fill("Old studio");
      check(await permanent.isDisabled(), "Ordinary delete confirmation also enabled Purge");
      await purgeDialog.getByRole("button", { name: "Cancel" }).click();
      check(f.store.getTask(task.id), "Cancel purged task");
      await purge.click();
      await phrase.fill("Purge Old studio");
      await snap("purge");
      await permanent.click();
      await purge.waitFor({ state: "detached" });
      check(!f.store.getTask(task.id), "Confirmed Purge left exclusive task");
      check(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), "Horizontal overflow");
      check(!errors.length, errors.join("\n"));
      console.log("PASS", width, theme);
    } finally {
      await context.close();
      if (video) await page.video()?.saveAs(join(output, "workspace-delete.webm"));
      f.store.db.close();
      rmSync(f.hub.dataDir, { recursive: true, force: true });
    }
  }
} finally { await browser.close(); }
