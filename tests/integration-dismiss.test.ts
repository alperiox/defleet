import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createApp } from "../src/app";
import { gitRun, seedRepo } from "../src/git";

function fixture(path = ":memory:", dataDir?: string, storage?: () => {free:number;repos:number;artifacts:number;db:number}) {
  const f = createApp(path, "human", { dataDir, hubOwner: "o", storage });
  const a = f.store.addAgent({ name: "worker", owner: "o", device: "test", skills: [] });
  const agent = f.store.agentById(a.id)!;
  const complete = (project: string) => {
    const t = f.hub.humanCreateTask({ project, title: "External code", assignee: agent.name });
    f.hub.claim(agent, t.id); f.hub.attachEvidence(agent, t.id, { kind: "tests", ref: "fixture" });
    const result = f.hub.complete(agent, t.id, { codeWork: true, branch: "worker/" + t.key });
    return { ...t, result };
  };
  const dismiss = (body: object, token = "human") => f.app.request("/api/integration/dismiss", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ...f, a, agent, complete, dismiss };
}

test("unseeded code is informational, not awaiting verification or notifying forever; completion records the note once", async () => {
  const f = fixture();
  try {
    const tasks = Array.from({ length: 30 }, () => f.complete("external")); await f.integrations.flush();
    const view = await f.integrations.view();
    expect(view.pending).toHaveLength(0); expect(view.unhosted).toHaveLength(30);
    expect(view.notificationCandidates).toHaveLength(0);
    expect(view.summary).toMatchObject({ actionable: 0, informational: 30, verified: 0 });
    expect(tasks[0].result.codeWarning).toContain("no integration queued");
    f.integrations.beforeComplete(f.agent, f.store.getTask(tasks[0].id)!, { codeWork: true, branch: "worker/" + tasks[0].key });
    expect(f.store.taskEvents(tasks[0].id).filter(e => e.kind === "code-not-hosted")).toHaveLength(1);
    expect(f.store.db.query("SELECT * FROM task_verifications WHERE state='waiting'").all()).toHaveLength(0);
    expect(f.integrations.snapshot("default").pending).toHaveLength(0);
    await expect(f.integrations.verify(null, tasks[0].id, "worker/" + tasks[0].key, "a".repeat(40), "reviewed")).rejects.toThrow("seed main");
  } finally { await f.integrations.flush(); f.store.db.close(); }
});

test("dismiss all is human-only, audited once per declaration, persisted across restart, and reversible", async () => {
  const root = mkdtempSync(tmpdir() + "/integration-dismiss-"); const path = root + "/hub.db";
  const f = fixture(path, root + "/data"); let next: ReturnType<typeof createApp> | null = null;
  try {
    const tasks = Array.from({ length: 3 }, () => f.complete("external")); await f.integrations.flush();
    for (const token of [f.a.token, "wrong", ""]) expect([401, 403]).toContain((await f.dismiss({ project: "external", dismissed: true }, token)).status);
    expect((await f.dismiss({ project: "external", dismissed: true })).status).toBe(200);
    expect((await f.dismiss({ project: "external", dismissed: true })).status).toBe(200);
    let view = await f.integrations.view(); expect(view.unhosted).toHaveLength(0); expect(view.dismissed).toHaveLength(3); expect(view.notificationCandidates).toHaveLength(0);
    for (const t of tasks) expect(f.store.taskEvents(t.id).filter(e => e.kind === "code-dismissed")).toHaveLength(1);
    await f.integrations.flush(); f.store.db.close();
    next = createApp(path, "human", { dataDir: root + "/data", hubOwner: "o" });
    view = await next.integrations.view(); expect(view.dismissed).toHaveLength(3);
    await next.integrations.setDismissed({ task: tasks[0].key, dismissed: false }); await next.integrations.flush();
    view = await next.integrations.view(); expect(view.unhosted).toHaveLength(1); expect(view.dismissed).toHaveLength(2);
    expect(next.store.taskEvents(tasks[0].id).at(-1)?.kind).toBe("code-restored");
    expect(view.notificationCandidates).toHaveLength(0);
  } finally { if (next) { await next.integrations.flush(); next.store.db.close(); } else { try { f.store.db.close(); } catch {} } rmSync(root, { recursive: true, force: true }); }
});

test("a seeded verified branch stays actionable; dismiss blocks integration and restore preserves exact review guards", async () => {
  const root = mkdtempSync(tmpdir() + "/integration-hosted-"); const f = fixture(":memory:", root + "/data");
  try {
    const src = root + "/src"; await gitRun(root, "init", "-b", "main", src);
    const commit = async (name: string) => { writeFileSync(src + "/" + name, name); await gitRun(src, "add", "."); await gitRun(src, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-m", name); return gitRun(src, "rev-parse", "HEAD"); };
    const base = await commit("base"); f.store.ensureProject("hosted", "default"); await seedRepo(f.hub.dataDir, "hosted", src);
    await f.integrations.setProject("hosted", { enabled: false });
    const t = f.complete("hosted"), branch = "worker/" + t.key;
    await gitRun(src, "checkout", "-b", branch); const sha = await commit("change");
    await gitRun(f.hub.dataDir + "/repos/hosted.git", "fetch", src, branch + ":refs/heads/" + branch);
    await f.integrations.verify(null, t.id, branch, sha, "human reviewed"); await f.integrations.flush();
    let view = await f.integrations.view(); expect(view.pending[0].verified).toBe(true); expect(view.summary.actionable).toBe(1);
    await f.integrations.setDismissed({ task: t.key, dismissed: true });
    await f.integrations.setProject("hosted", { enabled: true }); await f.integrations.flush();
    expect(await gitRun(f.hub.dataDir + "/repos/hosted.git", "rev-parse", "main")).toBe(base);
    view = await f.integrations.view(); expect(view.pending).toHaveLength(0); expect(view.notificationCandidates).toHaveLength(0);
    await expect(f.integrations.verify(null, t.id, branch, sha, "human reviewed")).rejects.toThrow("restore");
    await f.integrations.setDismissed({ task: t.id, dismissed: false }); await f.integrations.flush();
    expect(await gitRun(f.hub.dataDir + "/repos/hosted.git", "rev-parse", "main")).toBe(sha);
  } finally { await f.integrations.flush(); f.store.db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("state and integration reads stay free of synchronous git with dismissed and unseeded code", async () => {
  const f = fixture();
  try {
    f.complete("external"); await f.integrations.flush();
    const real = Bun.spawnSync; let calls = 0; (Bun as any).spawnSync = (...args: any[]) => { calls++; return (real as any)(...args); };
    try {
      for (const path of ["/api/state", "/api/integration"]) expect((await f.app.request(path, { headers: { authorization: "Bearer human" } })).status).toBe(200);
      expect(calls).toBe(0);
    } finally { (Bun as any).spawnSync = real; }
    expect((await f.dismiss({ task: "missing", dismissed: true })).status).toBe(400);
    expect((await f.dismiss({ project: "external", task: "x", dismissed: true })).status).toBe(400);
  } finally { await f.integrations.flush(); f.store.db.close(); }
});


test("legacy missing-branch declarations in unseeded projects are informational without rewriting history", async () => {
  const f = fixture();
  try {
    const t = f.hub.humanCreateTask({ project: "legacy", title: "Older external work" });
    f.store.db.query("INSERT INTO task_code(task_id,branch,reason,updated_at) VALUES(?,?,?,?)").run(t.id, "worker/old", "branch missing on the hub; push and verify again", Date.now());
    const oldEvents = f.store.taskEvents(t.id).length;
    const view = await f.integrations.view();
    expect(view.pending).toHaveLength(0); expect(view.unhosted[0].key).toBe(t.key);
    expect(view.unhosted[0].reason).toContain("code not hosted"); expect(view.notificationCandidates).toHaveLength(0);
    expect(f.store.taskEvents(t.id)).toHaveLength(oldEvents);
  } finally { await f.integrations.flush(); f.store.db.close(); }
});


test("dismissal inside either publication guard preserves the exact review and Restore resumes it", async () => {
  for (const dismissAt of [1, 2]) {
    const root = mkdtempSync(tmpdir() + "/dismiss-race-");
    let armed = false, calls = 0, taskId = "";
    const f = fixture(":memory:", root + "/data", () => {
      if (armed && ++calls === dismissAt) void f.integrations.setDismissed({ task: taskId, dismissed: true });
      return { free: 20 * 1024 ** 3, repos: 0, artifacts: 0, db: 0 };
    });
    try {
      const src = root + "/src"; await gitRun(root, "init", "-b", "main", src);
      const commit = async (name: string) => { writeFileSync(src + "/" + name, name); await gitRun(src, "add", "."); await gitRun(src, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-m", name); return gitRun(src, "rev-parse", "HEAD"); };
      const base = await commit("base"); f.store.ensureProject("hosted", "default"); await seedRepo(f.hub.dataDir, "hosted", src);
      await f.integrations.setProject("hosted", { enabled: false });
      const t = f.complete("hosted"), branch = "worker/" + t.key; taskId = t.id;
      await gitRun(src, "checkout", "-b", branch); const sha = await commit("feature");
      await gitRun(f.hub.dataDir + "/repos/hosted.git", "fetch", src, branch + ":refs/heads/" + branch);
      const original = await f.integrations.verify(null, t.id, branch, sha, "reviewed exact SHA"); await f.integrations.flush();
      armed = true; await f.integrations.setProject("hosted", { enabled: true }); await f.integrations.flush(); armed = false;
      expect(calls).toBe(dismissAt);
      expect(await gitRun(f.hub.dataDir + "/repos/hosted.git", "rev-parse", "main")).toBe(base);
      const row: any = f.store.db.query("SELECT * FROM task_verifications WHERE id=?").get(original.id);
      expect(row.state).toBe("waiting"); expect(row.sha).toBe(sha);
      expect((await f.integrations.view()).dismissed).toHaveLength(1);
      await f.integrations.setDismissed({ task: t.id, dismissed: false }); await f.integrations.flush();
      expect(await gitRun(f.hub.dataDir + "/repos/hosted.git", "rev-parse", "main")).toBe(sha);
      expect((f.store.db.query("SELECT * FROM task_verifications WHERE task_id=?").all(t.id))).toHaveLength(1);
    } finally { await f.integrations.flush(); f.store.db.close(); rmSync(root, { recursive: true, force: true }); }
  }
});

test("a new branch cannot silently clear the human's dismissal and completion explains Restore", async () => {
  const f = fixture();
  try {
    const t = f.complete("external"); await f.integrations.setDismissed({ task: t.id, dismissed: true });
    const note = f.integrations.beforeComplete(f.agent, f.store.getTask(t.id)!, { codeWork: true, branch: "worker/new-branch" });
    expect(note).toContain("Restore"); expect(note).toContain("branch changes");
    expect((await f.integrations.view()).dismissed[0].branch).toBe("worker/new-branch");
  } finally { await f.integrations.flush(); f.store.db.close(); }
});
