import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createApp } from "../src/app";
import { gitRun, repoStatus, seedRepo, integrate } from "../src/git";
import { checkoutHubBranch, syncMirrorCheckout } from "../shared/mirror";

test("mirror sync and pinned worktree end to end, with exact review, fast-forward and outside-push guards", async () => {
  const root = mkdtempSync(join(tmpdir(), "mirror-e2e-"));
  const dataDir = join(root, "hub"), source = join(root, "upstream"), checkout = join(root, "checkout"), trap = join(root, "trap.git");
  const f = createApp(":memory:", "scratch-owner", { dataDir, hubOwner: "owner", storage: () => ({ free: 20 * 1024 ** 3, repos: 0, artifacts: 0, db: 0 }) });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: f.app.fetch, idleTimeout: 0 });
  const human = { hubUrl: server.url.origin, token: "scratch-owner", kind: "human" as const };
  const { store, hub, integrations } = f;
  const made = store.addAgent({ name: "builder", owner: "owner", device: "fixture", skills: [] });
  const builder = store.agentById(made.id)!;
  const cli = async (dir: string, ...argv: string[]) => {
    const p = Bun.spawn([process.execPath, fileURLToPath(new URL("../cli/fleet.ts", import.meta.url)), ...argv], {
      cwd: dir, env: { ...process.env, FLEET_URL: human.hubUrl, FLEET_TOKEN: made.token }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  const commit = async (dir: string, file: string) => {
    writeFileSync(join(dir, file), file);
    await gitRun(dir, "add", file);
    await gitRun(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@local", "commit", "-m", file);
    return gitRun(dir, "rev-parse", "HEAD");
  };
  const head = async () => (await repoStatus(dataDir, "mirror-demo")).main;
  const requests = () => store.openRequests().filter(r => r.text.startsWith("Sync mirror mirror-demo:"));
  try {
    await gitRun(root, "init", "-b", "main", source);
    await gitRun(root, "init", "--bare", trap);
    const base = await commit(source, "base");
    const upstream = pathToFileURL(source).href;
    await gitRun(root, "clone", upstream, checkout);
    store.ensureProject("mirror-demo", "default");
    const configure = (token: string, syncAgentId?: string) => f.app.request("/api/projects/mirror-demo/mirror", {
      method: "PUT", headers: { Authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ upstream, syncAgentId }),
    });
    expect((await configure(made.token)).status).toBe(401);
    expect((await configure(human.token)).status).toBe(200);
    const unauthorized = await cli(checkout, "mirror", "sync", "mirror-demo");
    expect(unauthorized.err + unauthorized.out).toContain("not designated");
    expect(await head()).toBeNull();
    expect((await configure(human.token, builder.id)).status).toBe(200);

    // A pushInsteadOf rule in the calling checkout would redirect a normal push.
    // The mirror client must ignore it for hub transport, without altering upstream refs.
    await gitRun(checkout, "config", "url." + pathToFileURL(trap).href + ".pushInsteadOf", human.hubUrl + "/git/mirror-demo.git");
    expect(await cli(checkout, "mirror", "sync", "mirror-demo")).toMatchObject({ code: 0 });
    expect(await head()).toBe(base);
    expect(await gitRun(join(dataDir,"repos","mirror-demo.git"), "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    expect(await gitRun(trap, "for-each-ref", "--format=%(refname)")).toBe("");
    expect(await gitRun(source, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");

    const task = hub.humanCreateTask({ project: "mirror-demo", title: "Mirror work", assignee: builder.name });
    hub.claim(builder, task.id);
    hub.attachEvidence(builder, task.id, { kind: "test", ref: "scratch fixture passed" });
    const branch = builder.name + "/" + task.key;
    await gitRun(checkout, "switch", "-c", branch);
    const reviewed = await commit(checkout, "reviewed-file");
    const remote = human.hubUrl + "/git/mirror-demo.git";
    const auth = "Authorization: Basic " + Buffer.from("agent:" + made.token).toString("base64");
    // Push the task branch from a clean sibling checkout, without the fixture's deliberately bad rewrite.
    await gitRun(checkout, "config", "--unset", "url." + pathToFileURL(trap).href + ".pushInsteadOf");
    await gitRun(checkout, "-c", "credential.helper=", "-c", "http.extraHeader=" + auth, "push", remote, "HEAD:refs/heads/" + branch);
    hub.complete(builder, task.id, { codeWork: true, branch });
    await integrations!.verify(null, task.key, branch, reviewed, "Scratch review passed");
    await integrations!.flush();
    expect(await head()).toBe(base);
    const view = await integrations!.view();
    expect(view.pending.find((row: { key: string }) => row.key === task.key)).toMatchObject({ state: "mirror-ready", mirror: true, verified: true, sha: reviewed });
    await expect(integrate(dataDir, store, "mirror-demo", branch, base, "human")).rejects.toThrow("fleet mirror sync");

    const linked = join(root, "linked");
    expect(await cli(checkout, "worktree", "mirror-demo", branch, "--dir", linked, "--sha", reviewed)).toMatchObject({ code: 0 });
    expect(await gitRun(linked, "rev-parse", "HEAD")).toBe(reviewed);
    expect(await gitRun(linked, "status", "--porcelain")).toBe("");
    const empty = join(root, "empty"); mkdirSync(empty);
    const clone = await checkoutHubBranch(human, "mirror-demo", branch, empty, undefined, reviewed);
    expect(clone.sha).toBe(reviewed);
    expect(readFileSync(join(empty, "reviewed-file"), "utf8")).toBe("reviewed-file");
    expect(await gitRun(empty, "status", "--porcelain")).toBe("");
    expect(await gitRun(empty, "remote", "get-url", "fleet")).toBe(remote);

    const next = await commit(source, "second-upstream");
    // Still sitting on the task branch: sync must use upstream's advertised default.
    expect(await cli(checkout, "mirror", "sync", "mirror-demo")).toMatchObject({ code: 0 });
    expect(await head()).toBe(next);
    expect(await gitRun(checkout, "rev-parse", "HEAD")).toBe(reviewed);
    await syncMirrorCheckout(human, "mirror-demo", checkout); // same SHA: audited, no additional notification
    expect(store.db.query("SELECT result FROM mirror_sync_events ORDER BY id").all()).toEqual([
      { result: "advanced" }, { result: "advanced" }, { result: "unchanged" },
    ]);
    expect(store.unopenedNotifications().filter(row => row.title.includes("mirror initialized"))).toHaveLength(1);

    await gitRun(source, "update-ref", "refs/heads/main", base, next);
    const failure = await cli(checkout, "mirror", "sync", "mirror-demo");
    expect(failure.code).not.toBe(0);
    expect(failure.err + failure.out).toContain("behind hub main");
    expect(await head()).toBe(next);
    const tree = await gitRun(source, "rev-parse", base + "^{tree}");
    const fork = await gitRun(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@local", "commit-tree", tree, "-p", base, "-m", "rewritten upstream");
    await gitRun(source, "update-ref", "refs/heads/main", fork, base);
    await expect(syncMirrorCheckout(human, "mirror-demo", checkout)).rejects.toThrow("diverges");
    expect(await head()).toBe(next);
    expect(requests()).toHaveLength(1);
    expect(requests()[0].text).toContain("diverges");

    const health = await f.hub.health!.view();
    expect(health.mirrors[0]).toMatchObject({ group: "mirror", severity: "ok", extra: { main: next } });

    store.ensureProject("normal-demo", "default");
    await seedRepo(dataDir, "normal-demo", checkout);
    const normalBase = (await repoStatus(dataDir, "normal-demo")).main!;
    const normal = hub.humanCreateTask({ project: "normal-demo", title: "Normal work", assignee: builder.name });
    hub.claim(builder, normal.id);
    hub.attachEvidence(builder, normal.id, { kind: "test", ref: "normal scratch fixture" });
    const normalBranch = builder.name + "/" + normal.key;
    await gitRun(dataDir + "/repos/normal-demo.git", "fetch", checkout, reviewed + ":refs/heads/" + normalBranch);
    hub.complete(builder, normal.id, { codeWork: true, branch: normalBranch });
    await integrations!.verify(null, normal.key, normalBranch, reviewed, "Scratch review passed");
    await integrations!.flush();
    expect(normalBase).not.toBe(reviewed);
    expect((await repoStatus(dataDir, "normal-demo")).main).toBe(reviewed);
  } finally {
    server.stop(true);
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
