import { createRequire } from "node:module";
import { mkdirSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { createApp } from "../src/app";
import { gitRun, seedRepo } from "../src/git";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/mirrors");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const { app, hub, store, integrations } = createApp(":memory:", "preview-only", {
  storage: () => ({ free: 20 * 1024 ** 3, repos: 0, artifacts: 0, db: 0 }),
});
try {
  const source = join(hub.dataDir, "scratch-upstream");
  const project = "telemetry-pipeline";
  const upstream = "https://gitlab.example.test/infrastructure/telemetry-pipeline.git";
  await gitRun(hub.dataDir, "init", "-b", "main", source);
  const commit = (message: string) => gitRun(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@local", "commit", "--allow-empty", "-m", message);
  await commit("Upstream baseline");
  store.ensureProject(project, "default");
  await seedRepo(hub.dataDir, project, source);
  const base = await gitRun(source, "rev-parse", "HEAD");
  const agent = store.addAgent({ name: "mirror-maintainer", owner: "owner", device: "preview", skills: [] });
  const builder = store.agentById(agent.id)!;
  const task = hub.humanCreateTask({ project, title: "Update telemetry retention", assignee: builder.name });
  const branch = builder.name + "/" + task.key;
  await gitRun(source, "switch", "-c", branch);
  await commit("Update retention");
  const reviewed = await gitRun(source, "rev-parse", "HEAD");
  await gitRun(join(hub.dataDir, "repos", project + ".git"), "fetch", "--", source, "refs/heads/" + branch + ":refs/heads/" + branch);
  store.setProjectMirror(project, upstream, builder.id);
  store.recordMirrorSync({project, actor:"human", branch:"main", sha:base, result:"advanced", at:Date.now()});
  hub.claim(builder, task.id);
  hub.attachEvidence(builder, task.id, { kind: "test", ref: "Fixture checks" });
  hub.complete(builder, task.id, { codeWork: true, branch });
  await integrations!.verify(null, task.key, branch, reviewed, "Verified for an MR");
  await integrations!.flush();

  for (const theme of ["light", "dark"]) for (const width of [400, 1440]) {
    const video = process.env.RECORD_MIRRORS === "1" && width === 400 && theme === "light";
    const size = { width, height: 950 };
    const context = await browser.newContext({ viewport: size, colorScheme: theme, reducedMotion: "reduce",
      ...(video ? { recordVideo: { dir: output, size } } : {}) });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.route("**/*", async (route: any) => {
      const req = route.request();
      if (new URL(req.url()).pathname === "/api/events") return route.fulfill({ contentType: "text/event-stream", body: ": preview\n\n" });
      const response = await app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(),
        body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    });
    const show = async (view: string, marker: string) => {
      await page.goto("http://fleet.test/?token=preview-only#/" + view);
      if (view === "code") {
        const queue = page.locator("#v-code [data-integration-details]");
        await queue.waitFor();
        if (await queue.getAttribute("open") === null) await queue.locator("summary").click();
      }

      await page.locator("#v-" + view).getByText(marker, { exact: false }).first().waitFor({ timeout: 10_000 });
      if (view === "health") await page.locator("#v-health").getByText(marker, { exact: false }).first().scrollIntoViewIfNeeded();

      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error(view + " overflow");
      await page.screenshot({ path: join(output, view + "-" + theme + "-" + width + ".png") });
    };
    try {
      await show("code", "ready for your MR");
      await page.locator("#v-code .cmdinline").filter({ hasText: "fleet worktree " + project + " " + branch + " --sha " + reviewed }).waitFor({ timeout: 5000 });
      if (await page.getByRole("button", { name: "Integrate", exact: true }).count()) throw Error("Mirror can be integrated manually");
      if (video) await page.waitForTimeout(700);
      await show("settings", "Project mirrors");
      const mirror = page.locator("[data-mirror-settings]");
      const url = mirror.getByRole("textbox", { name: "Upstream URL for " + project });
      const syncAgent = mirror.getByRole("combobox");
      await mirror.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, "settings-" + theme + "-" + width + ".png") });
      await url.fill(upstream.replace(".git", "-draft.git"));
      await page.evaluate(() => (window as any).refresh());
      if (!(await url.inputValue()).endsWith("-draft.git")) throw Error("Mirror draft lost on refresh");
      await url.fill(upstream);
      await syncAgent.selectOption("");
      await mirror.getByRole("button", { name: "Save mirror" }).click();
      await page.waitForResponse((res: any) => res.url().endsWith("/api/state"), { timeout: 10_000 });
      if (store.projectMirror(project)?.syncAgentId !== null) throw Error("Human-only mirror setting not saved");
      await syncAgent.selectOption(builder.id);
      await mirror.getByRole("button", { name: "Save mirror" }).click();
      await page.waitForResponse((res: any) => res.url().endsWith("/api/state"), { timeout: 10_000 });
      if (store.projectMirror(project)?.syncAgentId !== builder.id) throw Error("Designated sync agent not saved");
      if (video) await page.waitForTimeout(700);
      await show("health", "Mirror of https://gitlab.example.test");
      if (!(await page.locator("#v-health").innerText()).includes("last synced")) throw Error("Health mirror age missing");
      if (errors.length) throw Error(errors.join("\n"));
      console.log("PASS", width, theme);
    } finally {
      await context.close();
      if (video) await page.video()?.saveAs(join(output, "mirror-settings.webm"));
    }
  }
} finally {
  await browser.close();
  store.db.close();
  rmSync(hub.dataDir, { recursive: true, force: true });
}
