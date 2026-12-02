import { expect, afterEach } from "bun:test";
import { test } from "./slow";
import { createApp } from "../src/app";
import { seedRepo, gitRun } from "../src/git";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

// AGEN-82, behavioural: GET /api/state must not freeze the event loop. A source grep cannot see a new synchronous call added
// anywhere on the request path (view(), a helper, another store read); this measures what actually happens.
// Fixture: real bare repos, several projects, many code tasks, each with a declared branch that exists on the hub.
const PROJECTS = 3, TASKS_PER_PROJECT = 10, PARALLEL = 20;
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

async function fixture() {
  const root = mkdtempSync(tmpdir() + "/api-state-");
  roots.push(root);
  const f = createApp(":memory:", "human", { hubOwner: "owner", dataDir: root + "/data" }) as any;
  const a = f.store.addAgent({ name: "author", owner: "owner", device: "test", skills: [] });
  const agent = f.store.agentById(a.id);
  const git = (cwd: string, ...args: string[]) => gitRun(cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@local", ...args);
  for (let p = 0; p < PROJECTS; p++) {
    const project = "proj" + p, src = `${root}/src${p}`;
    f.store.ensureProject(project, "default");
    await gitRun(root, "init", "-b", "main", src);
    writeFileSync(src + "/base", "base");
    await git(src, "add", ".");
    await git(src, "commit", "-m", "base");
    await seedRepo(f.hub.dataDir, project, src);
    const repo = `${f.hub.dataDir}/repos/${project}.git`, sha = await gitRun(src, "rev-parse", "HEAD");
    for (let t = 0; t < TASKS_PER_PROJECT; t++) {
      const task = f.hub.humanCreateTask({ project, title: `Code ${p}.${t}`, assignee: "author" });
      f.hub.claim(agent, task.id);
      f.hub.attachEvidence(agent, task.id, { kind: "tests", ref: "fixture pass" });
      const branch = `author/${task.key}`;
      await gitRun(repo, "update-ref", "refs/heads/" + branch, sha);
      f.hub.complete(agent, task.id, { codeWork: true, branch });
    }
  }
  return f;
}

test("20 parallel /api/state requests never stall the event loop and spawn no synchronous git", async () => {
  const f = await fixture();
  const get = () => f.app.request("/api/state", { headers: { authorization: "Bearer human" } });
  expect((await get()).status).toBe(200); // warm up caches and the JIT so the measurement is the steady state

  const realSpawnSync = Bun.spawnSync;
  let syncSpawns = 0;
  (Bun as any).spawnSync = (...args: any[]) => { syncSpawns++; return (realSpawnSync as any)(...args); };

  // Heartbeat: while the requests run, an unblocked loop ticks every ~5 ms. The largest gap between ticks is the longest stall.
  let last = performance.now(), maxGap = 0;
  const beat = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
  const started = performance.now();
  let responses: Response[];
  try {
    responses = await Promise.all(Array.from({ length: PARALLEL }, get));
  } finally {
    clearInterval(beat);
    (Bun as any).spawnSync = realSpawnSync;
  }
  const total = performance.now() - started;
  maxGap = Math.max(maxGap, performance.now() - last); // a loop frozen for the whole run never ticks: count the final stretch too

  for (const r of responses) expect(r.status).toBe(200);
  const body: any = await responses[0].json();
  expect(body.integration.pending.length).toBe(PROJECTS * TASKS_PER_PROJECT); // the branches were really inspected
  expect(body.integration.pending.every((p: any) => p.reason !== "branch missing on the hub; push and verify again")).toBe(true);

  expect(syncSpawns).toBe(0);
  // Before AGEN-82 this fixture froze the loop for hundreds of ms per request (about 60 blocking spawns each).
  expect(maxGap).toBeLessThan(250);
  expect(total).toBeLessThan(10_000);
  console.log(`api-state: ${PARALLEL} parallel in ${total.toFixed(0)} ms, max event-loop stall ${maxGap.toFixed(0)} ms, spawnSync calls ${syncSpawns}`);
});
