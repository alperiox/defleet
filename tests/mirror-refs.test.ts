// AGEN-129: the hub mirror carries all upstream branches (and GitLab MR tips), not only the default branch.
// Refs land read-only under refs/heads/gl/<branch> and refs/heads/gl/mr/<n>; main keeps its fast-forward rule;
// secret scanning applies to every newly carried tip; a per-sync cap bounds large repos; agents can never write gl/.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createApp } from "../src/app";
import { gitRun, withRepoWriteLock } from "../src/git";
import { syncMirror } from "../src/mirrors";
import { syncMirrorCheckout, type MirrorClient } from "../shared/mirror";

const CAP = 100;

function setup(storageFree = () => 20 * 1024 ** 3) {
  const root = mkdtempSync(join(tmpdir(), "mirror-refs-"));
  const dataDir = join(root, "hub"), source = join(root, "upstream"), checkout = join(root, "checkout");
  const f = createApp(":memory:", "scratch-owner", { dataDir, hubOwner: "owner", storage: () => ({ free: storageFree(), repos: 0, artifacts: 0, db: 0 }) });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: f.app.fetch, idleTimeout: 0 });
  const builder = f.store.addAgent({ name: "syncer", owner: "owner", device: "fixture", skills: [] });
  const other = f.store.addAgent({ name: "bystander", owner: "owner", device: "fixture", skills: [] });
  return { root, dataDir, source, checkout, f, server, builder, other, cleanup: () => { server.stop(true); f.store.db.close(); rmSync(root, { recursive: true, force: true }); } };
}

async function fixture(hub: ReturnType<typeof setup>) {
  const { root, source, checkout, f, builder } = hub;
  await gitRun(root, "init", "-b", "main", source);
  const commit = async (dir: string, file: string, contents?: string) => {
    writeFileSync(join(dir, file), contents ?? file);
    await gitRun(dir, "add", file);
    await gitRun(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@local", "commit", "-m", file);
    return gitRun(dir, "rev-parse", "HEAD");
  };
  const base = await commit(source, "base");
  const upstream = pathToFileURL(source).href;
  await gitRun(root, "clone", upstream, checkout);
  f.store.ensureProject("mirror-refs", "default");
  await f.app.request("/api/projects/mirror-refs/mirror", {
    method: "PUT", headers: { Authorization: "Bearer scratch-owner", "content-type": "application/json" },
    body: JSON.stringify({ upstream, syncAgentId: builder.id }),
  });
  const agentClient: MirrorClient = { hubUrl: hub.server.url.origin, token: builder.token, kind: "agent" };
  const humanClient: MirrorClient = { hubUrl: hub.server.url.origin, token: "scratch-owner", kind: "human" };
  // for-each-ref globs do not cross "/", so pass the namespace itself and rely on prefix matching.
  const hubRefs = async (pattern = "refs/heads") =>
    (await gitRun(join(hub.dataDir, "repos", "mirror-refs.git"), "for-each-ref", "--format=%(refname) %(objectname)", pattern))
      .split("\n").filter(Boolean).map(l => { const [ref, sha] = l.split(" "); return { ref, sha }; })
      .sort((a, b) => a.ref < b.ref ? -1 : 1)
      .map(x => x.sha + " " + x.ref);
  // The commit helper commits on upstream main; branch tips are cut from those commits, so put main back.
  const resetMain = async () => {
    const tip = await gitRun(source, "rev-parse", "refs/heads/main");
    if (tip !== base) await gitRun(source, "update-ref", "refs/heads/main", base, tip);
  };
  return { base, commit, upstream, agentClient, humanClient, hubRefs, source, checkout, resetMain };
}

test("all upstream branches and MR tips are carried as read-only gl/ refs; main still follows the default branch", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const featureA = await t.commit(t.source, "a.txt", "feature a");
    await gitRun(t.source, "branch", "feature-a", featureA);
    const featureB = await t.commit(t.source, "b.txt", "feature b");
    await gitRun(t.source, "branch", "feature-b", featureB);
    const mr1 = await t.commit(t.source, "mr1.txt", "mr one");
    await gitRun(t.source, "update-ref", "refs/merge-requests/1/head", mr1);
    const mr2 = await t.commit(t.source, "mr2.txt", "mr two");
    await gitRun(t.source, "update-ref", "refs/merge-requests/2/head", mr2);
    await t.resetMain();

    const result = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(result.status).toBe("synced");
    expect(result.main).toBe(t.base);
    expect(result.mirrored).toBe(4);
    expect(result.skipped).toEqual([]);
    const refs = await t.hubRefs("refs/heads/gl");
    expect(refs).toEqual([
      featureA + " refs/heads/gl/feature-a",
      featureB + " refs/heads/gl/feature-b",
      mr1 + " refs/heads/gl/mr/1",
      mr2 + " refs/heads/gl/mr/2",
    ]);
    // The default branch is main itself: not duplicated in the gl/ namespace.
    expect(await t.hubRefs("refs/heads/gl/main")).toEqual([]);
    // Tags stay off by default.
    await gitRun(t.source, "tag", "v1");
    await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(await t.hubRefs("refs/tags")).toEqual([]);
  } finally { h.cleanup(); }
}, 30000);

test("sync is incremental: no change means no new carried refs; an advanced branch moves its gl ref", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const featureA = await t.commit(t.source, "a.txt", "feature a");
    await gitRun(t.source, "branch", "feature-a", featureA);
    await t.resetMain();
    const first = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(first.mirrored).toBe(1);
    const second = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(second.mirrored).toBe(0);
    expect(second.skipped).toEqual([]);
    expect(await t.hubRefs("refs/heads/gl")).toEqual([featureA + " refs/heads/gl/feature-a"]);

    const advanced = await t.commit(t.source, "a2.txt", "feature a advanced");
    await gitRun(t.source, "update-ref", "refs/heads/feature-a", advanced, featureA);
    await t.resetMain();
    const third = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(third.mirrored).toBe(1);
    expect(await t.hubRefs("refs/heads/gl")).toEqual([advanced + " refs/heads/gl/feature-a"]);
  } finally { h.cleanup(); }
}, 30000);

test("a force-moved upstream branch is applied by the explicit mirror rule: the gl ref tracks upstream exactly, main untouched", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const featureA = await t.commit(t.source, "a.txt", "feature a");
    await gitRun(t.source, "branch", "feature-a", featureA);
    await t.resetMain();
    await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(await t.hubRefs("refs/heads/gl")).toEqual([featureA + " refs/heads/gl/feature-a"]);
    expect(await t.hubRefs("refs/heads/main")).toEqual([t.base + " refs/heads/main"]);

    // Force-move the upstream branch: rewrite history onto a divergent commit.
    const tree = await gitRun(t.source, "rev-parse", featureA + "^{tree}");
    const rewritten = await gitRun(t.source, "-c", "user.name=Fixture", "-c", "user.email=fixture@local", "commit-tree", tree, "-m", "rewritten feature");
    await gitRun(t.source, "update-ref", "refs/heads/feature-a", rewritten, featureA);
    const result = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(result.mirrored).toBe(1);
    expect(result.skipped).toEqual([]);
    expect(await t.hubRefs("refs/heads/gl")).toEqual([rewritten + " refs/heads/gl/feature-a"]);
    // main is history; a rewritten default branch is still refused for it.
    const mainTree = await gitRun(t.source, "rev-parse", t.base + "^{tree}");
    const forkedMain = await gitRun(t.source, "-c", "user.name=Fixture", "-c", "user.email=fixture@local", "commit-tree", mainTree, "-m", "rewritten main");
    await gitRun(t.source, "update-ref", "refs/heads/main", forkedMain, t.base);
    await expect(syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout)).rejects.toThrow("diverges");
    expect(await t.hubRefs("refs/heads/main")).toEqual([t.base + " refs/heads/main"]);
  } finally { h.cleanup(); }
}, 30000);

test("a deleted upstream branch is removed on the next sync", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const featureA = await t.commit(t.source, "a.txt", "feature a");
    await gitRun(t.source, "branch", "feature-a", featureA);
    const featureB = await t.commit(t.source, "b.txt", "feature b");
    await gitRun(t.source, "branch", "feature-b", featureB);
    await t.resetMain();
    await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect((await t.hubRefs("refs/heads/gl")).length).toBe(2);
    await gitRun(t.source, "branch", "-D", "feature-b");
    const result = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(result.deleted).toBe(1);
    expect(await t.hubRefs("refs/heads/gl")).toEqual([featureA + " refs/heads/gl/feature-a"]);
  } finally { h.cleanup(); }
}, 30000);

test("a dirty tip is skipped without blocking the others, and a later clean version is carried", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const clean = await t.commit(t.source, "ok.txt", "clean branch");
    await gitRun(t.source, "branch", "clean-branch", clean);
    const dirty = await t.commit(t.source, ".env.production", "API_KEY='supersecretvalue123456'");
    await gitRun(t.source, "branch", "dirty-branch", dirty);
    await t.resetMain();
    const result = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(result.mirrored).toBe(1);
    expect(result.skipped).toEqual([{ kind: "branch", name: "dirty-branch", reason: expect.stringContaining("secret") }]);
    const refs = await t.hubRefs("refs/heads/gl");
    expect(refs).toEqual([clean + " refs/heads/gl/clean-branch"]);

    await gitRun(t.source, "branch", "-f", "dirty-branch", clean);
    const retried = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(retried.mirrored).toBe(1);
    expect(retried.skipped).toEqual([]);
    expect((await t.hubRefs("refs/heads/gl")).length).toBe(2);
  } finally { h.cleanup(); }
}, 30000);

test("the per-sync cap bounds large repos; a second sync carries the remainder", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    for (let i = 0; i < CAP + 2; i++) {
      const sha = await t.commit(t.source, `f${i}.txt`, "branch " + i);
      await gitRun(t.source, "branch", "feature-" + String(i).padStart(3, "0"), sha);
    }
    await t.resetMain();
    const first = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(first.mirrored).toBe(CAP);
    expect(first.skipped).toHaveLength(2);
    expect(first.skipped.every(s => s.reason.includes("cap"))).toBe(true);
    const second = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(second.mirrored).toBe(2);
    expect(second.skipped).toEqual([]);
    expect((await t.hubRefs("refs/heads/gl")).length).toBe(CAP + 2);
    // Exactly at the cap: nothing is skipped.
    const extra = await t.commit(t.source, "one-more.txt", "one more");
    await gitRun(t.source, "branch", "feature-exact", extra);
    await t.resetMain();
    const third = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(third.mirrored).toBe(1);
    expect(third.skipped).toEqual([]);
  } finally { h.cleanup(); }
}, 60000);

test("a non-designated agent is refused; an upstream branch cannot squat the MR namespace", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const sha = await t.commit(t.source, "a.txt", "feature a");
    await gitRun(t.source, "branch", "feature-a", sha);
    const squat = await t.commit(t.source, "s.txt", "squatting");
    await gitRun(t.source, "branch", "mr/1", squat);
    await t.resetMain();
    await expect(syncMirrorCheckout({ hubUrl: h.server.url.origin, token: h.other.token, kind: "agent" }, "mirror-refs", t.checkout))
      .rejects.toThrow("not designated");
    expect(await t.hubRefs("refs/heads/gl")).toEqual([]);
    const result = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(result.mirrored).toBe(1);
    expect(result.skipped).toEqual([{ kind: "branch", name: "mr/1", reason: expect.stringContaining("reserved") }]);
  } finally { h.cleanup(); }
}, 30000);

test("agents can never push into the mirrored namespace; the human sync path carries tips too", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const sha = await t.commit(t.source, "a.txt", "feature a");
    await gitRun(t.source, "branch", "feature-a", sha);
    await t.resetMain();
    const result = await syncMirrorCheckout(t.humanClient, "mirror-refs", t.checkout);
    expect(result.mirrored).toBe(1);
    expect(await t.hubRefs("refs/heads/gl")).toEqual([sha + " refs/heads/gl/feature-a"]);

    const w = mkdtempSync(join(tmpdir(), "gl-hijack-"));
    try {
      await gitRun(w, "init");
      writeFileSync(join(w, "hax.txt"), "hax");
      await gitRun(w, "add", ".");
      await gitRun(w, "-c", "user.name=H", "-c", "user.email=h@h", "commit", "-m", "hax");
      const url = h.server.url.origin + "/git/mirror-refs.git";
      const auth = "Authorization: Basic " + Buffer.from("agent:" + h.builder.token).toString("base64");
      const push = await gitRun(w, "-c", "http.extraHeader=" + auth, "push", url, "HEAD:refs/heads/gl/evil");
      // gitRun throws on failure; a resolved call here means the hook did NOT refuse.
      expect(push).toBeUndefined();
    } catch (e) { expect(String(e)).toContain("reserved"); }
    finally { rmSync(w, { recursive: true, force: true }); }
  } finally { h.cleanup(); }
}, 30000);

test("the last non-default upstream branch is pruned too: an empty advertised set removes every gl ref", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const featureA = await t.commit(t.source, "a.txt", "feature a");
    await gitRun(t.source, "branch", "feature-a", featureA);
    await t.resetMain();
    await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(await t.hubRefs("refs/heads/gl")).toEqual([featureA + " refs/heads/gl/feature-a"]);
    await gitRun(t.source, "branch", "-D", "feature-a");
    const result = await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    expect(result.deleted).toBe(1);
    expect(await t.hubRefs("refs/heads/gl")).toEqual([]);
  } finally { h.cleanup(); }
}, 30000);

test("candidate branches are cleaned up: only gl/ refs and main remain after a sync", async () => {
  const h = setup(); const t = await fixture(h);
  try {
    const sha = await t.commit(t.source, "a.txt", "feature a");
    await gitRun(t.source, "branch", "feature-a", sha);
    await t.resetMain();
    await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    const refs = await t.hubRefs("refs/heads");
    expect(refs).toEqual([sha + " refs/heads/gl/feature-a", t.base + " refs/heads/main"]);
  } finally { h.cleanup(); }
}, 30000);

test("Phase A disk refusal is audited and updates one standing mirror request", async () => {
  let free = 20 * 1024 ** 3;
  const h = setup(() => free);
  try {
    const t = await fixture(h);
    await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    const branch = "syncer/mirror-disk-test";
    await gitRun(join(h.dataDir, "repos", "mirror-refs.git"), "update-ref", "refs/heads/" + branch, t.base);
    const before = await t.hubRefs();
    const send = () => h.f.app.request("/agent/repos/mirror-refs/mirror-sync", {
      method: "POST",
      headers: { Authorization: "Bearer " + h.builder.token, "content-type": "application/json" },
      body: JSON.stringify({ upstream: t.upstream, branch, sha: t.base,
        tips: [{ kind: "branch", name: "feature", sha: t.base, candidate: branch }] }),
    });
    free = 7 * 1024 ** 3;
    const reason = "Not enough disk space: 8 GiB free required for pushes";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const response = await send();
      expect(h.f.store.db.query("SELECT result, reason FROM mirror_sync_events WHERE branch = ?").all(branch))
        .toEqual(Array.from({ length: attempt }, () => ({ result: "refused", reason })));
      expect(await response.json()).toEqual({ status: "refused", reason });
      expect(h.f.store.openRequests().filter(r => r.text.startsWith("Sync mirror mirror-refs:")).map(r => r.text))
        .toEqual(["Sync mirror mirror-refs: " + reason]);
      expect(await t.hubRefs()).toEqual(before);
    }
  } finally { h.cleanup(); }
}, 30000);

test("Phase A audits a configuration change while queued and leaves tips alone", async () => {
  const h = setup();
  try {
    const t = await fixture(h);
    await syncMirrorCheckout(t.agentClient, "mirror-refs", t.checkout);
    const branch = "syncer/mirror-config-test";
    await gitRun(join(h.dataDir, "repos", "mirror-refs.git"), "update-ref", "refs/heads/" + branch, t.base);
    const before = await t.hubRefs();
    const actor = h.f.store.agentById(h.builder.id)!;
    let pending!: ReturnType<typeof syncMirror>;
    await withRepoWriteLock(h.dataDir, () => {
      pending = syncMirror(h.f.hub, "mirror-refs", actor, { upstream: t.upstream, branch, sha: t.base,
        tips: [{ kind: "branch", name: "feature", sha: t.base, candidate: branch }] }, () => null);
      h.f.store.setProjectMirror("mirror-refs", "https://example.test/reconfigured.git", actor.id);
    });
    const reason = "Mirror configuration changed; reload before syncing.";
    expect(await pending).toEqual({ status: "refused", reason });
    expect(h.f.store.db.query("SELECT result, reason FROM mirror_sync_events WHERE branch = ?").get(branch)).toEqual({ result: "refused", reason });
    expect(await t.hubRefs()).toEqual(before);
  } finally { h.cleanup(); }
}, 30000);
