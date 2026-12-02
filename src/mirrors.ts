import { seedFromBranch, withRepoWriteLock, ensureRepo, gitRun, inspectSeed } from "./git";
import { scanSeedSecrets } from "./auto-seed";
import type { Hub } from "./hub";
import type { Agent, MirrorIssue } from "./store";
import { upstreamLabel, MIRROR_TIP_CAP } from "../shared/mirror";

/** An upstream branch with this name would collide with an MR tip's gl/mr/<n> ref, so it is skipped and reported. */
const MR_NAME = /^mr\/\d+$/;

export interface MirrorTip { kind: "branch" | "mr"; name: string; sha: string; candidate?: string | null; reason?: string }
export interface MirrorTipResult { mirrored: number; deleted: number; skipped: MirrorIssue[] }

export function mirrorTargetRef(tip: { kind: string; name: string }): string | null {
  if (typeof tip.name !== "string" || !tip.name || tip.name.startsWith("-") || tip.name.includes("..") || /[\\\s~^:?*\[]/.test(tip.name)) return null;
  if (tip.kind === "mr") return /^\d{1,18}$/.test(tip.name) ? "refs/heads/gl/mr/" + tip.name : null;
  if (tip.kind !== "branch") return null;
  if (MR_NAME.test(tip.name)) return null;
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(tip.name)) return null;
  return "refs/heads/gl/" + tip.name;
}

export async function configureMirror(hub: Hub, project: string, upstream: unknown, syncAgentId: unknown) {
  if (!/^[a-z0-9][a-z0-9._-]{0,60}$/.test(project) || !hub.store.projectWorkspace(project)) throw Error("No such project.");
  if (upstream !== null && typeof upstream !== "string") throw Error("An upstream URL or null is required.");
  const label = upstream === null ? null : upstreamLabel(upstream);
  const result = await withRepoWriteLock(hub.dataDir, () => {
    const selected = syncAgentId === undefined ? hub.store.projectMirror(project)?.syncAgentId ?? null : syncAgentId;
    if (selected !== null && typeof selected !== "string") throw Error("Select a sync agent or use human-only sync.");
    if (label && selected) {
      const agent = hub.store.listAgents().find(a => a.id === selected);
      if (!agent || hub.isExternal(agent) || agent.workspaceId !== hub.store.projectWorkspace(project) || !hub.canAccessRepo(agent, project))
        throw Error("The sync agent must be an active team agent in the project workspace.");
    }
    return hub.store.setProjectMirror(project, label, selected);
  });
  hub.notify();
  return result;
}

export async function syncMirror(hub: Hub, project: string, actor: Agent | null, input: { branch?: unknown; sha?: unknown; upstream?: unknown; tips?: unknown }, guard: () => string | null) {
  const { store } = hub, workspace = store.projectWorkspace(project), setting = store.projectMirror(project);
  if (actor && (hub.isExternal(actor) || !hub.canAccessRepo(actor, project) || workspace !== actor.workspaceId)) throw Error("No repository access.");
  if (!workspace || !setting) throw Error("Project is not configured as a mirror.");
  if (actor && setting.syncAgentId !== actor.id) throw Error("This agent is not designated to refresh the mirror.");
  const { branch, sha, upstream } = input;
  const prefix = actor ? actor.name + "/mirror-" : "human/mirror-";
  if (typeof branch !== "string" || !branch.startsWith(prefix) || !/^[a-z0-9-]{1,80}$/.test(branch.slice(prefix.length)) ||
      typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha))
    throw Error("Push an exact mirror candidate in your own namespace first.");
  if (upstream !== setting.upstream) throw Error("Checkout upstream does not match the configured mirror URL.");
  const checkSync = () => store.projectMirror(project)?.upstream !== setting.upstream ? "Mirror configuration changed; reload before syncing." :
    actor && (!store.listAgents().some(a => a.id === actor.id && !hub.isExternal(a) && a.workspaceId === workspace && hub.canAccessRepo(a, project)) ||
      store.projectMirror(project)?.syncAgentId !== actor.id) ? "Repository access changed." : guard();
  const at = () => Date.now();
  const requestPrefix = `Sync mirror ${project}:`;
  const waiting = () => store.openRequests().find(r => r.text.startsWith(requestPrefix));
  try {
    // Phase A carries branch and MR tips; Phase B alone may move main.
    const carried = Array.isArray(input.tips) ? await applyMirrorTips(hub, project, actor, input.tips, checkSync) : null;
    const result = await seedFromBranch(hub.dataDir, project, branch, sha, {
      mirror: true,
      guard: checkSync,
      scan: async (repo, tip) => (await scanSeedSecrets(repo, tip)).length ? "The candidate appears to contain secrets; inspect its history locally." : null,
      audit: r => store.db.transaction(() => {
        const changed = r.previous !== r.main, time = at();
        store.recordMirrorSync({ project, actor: actor?.id ?? "human", branch, sha, result: changed ? "advanced" : "unchanged", at: time });
        if (changed) store.addIntegration({ project, branch, fromSha: r.previous ?? "0".repeat(40), toSha: sha, actor: actor?.id ?? "human", createdAt: time });
        if (r.previous === null) store.recordNotification({ url: "/#/code", workspaceId: workspace, title: `${project} mirror initialized`, kind: "code", timestamp: time });
        const existing = waiting();
        if (existing) store.answerRequest(existing.id, "The mirror has synced successfully.");
      })(),
    });
    await hub.integrations?.onPush(project).catch(() => {});
    hub.notify();
    return { status: result.previous === result.main ? "unchanged" : "synced", main: result.main,
      ...(carried ? { mirrored: carried.mirrored, deleted: carried.deleted, skipped: carried.skipped } : {}) };
  } catch (error) {
    const reason = (error as Error).message;
    const request = store.db.transaction(() => {
      store.recordMirrorSync({ project, actor: actor?.id ?? "human", branch, sha, result: "refused", reason, at: at() });
      const existing = waiting(), text = requestPrefix + " " + reason;
      if (existing) { store.db.run("UPDATE requests SET text=? WHERE id=?", [text, existing.id]); return null; }
      return store.addRequest({ fromAgent: actor?.id ?? "human", owner: hub.hubOwner, kind: "approval", text });
    })();
    if (request) hub.dispatchPush({ kind: "request", request: { ...request, workspaceId: workspace } });
    hub.notify();
    return { status: "refused", reason };
  }
}

const resolveCommit = (repo: string, ref: string) =>
  gitRun(repo, "rev-parse", "--verify", ref + "^{commit}").catch(() => null);

/**
 * Applies the sync agent's advertised upstream tips as read-only mirrored refs under refs/heads/gl/.
 * Safety: the caller is already vetted as the designated sync agent; the refs are written here by the hub
 * itself (update-ref), never accepted through a push; agents cannot create them (the push hook refuses
 * refs/heads/gl/ for everyone); and main is untouched — it still only moves by the default-branch seed.
 * Explicit rules: a mirrored ref always tracks the upstream tip exactly (force-moves included, since the
 * upstream is the source of truth); a tip that fails the secret scan is skipped and reported, the rest still
 * sync; at most MIRROR_TIP_CAP changed tips are transferred per sync; refs the upstream no longer has are
 * deleted when the client advertised at least one valid upstream tip. Tags are not carried.
 */
async function applyMirrorTips(hub: Hub, project: string, actor: Agent | null, tips: unknown[], guard: () => string | null): Promise<MirrorTipResult> {
  const { store } = hub;
  const repo = `${hub.dataDir}/repos/${project}.git`;
  const prefix = actor ? actor.name + "/mirror-" : "human/mirror-";
  const result: MirrorTipResult = { mirrored: 0, deleted: 0, skipped: [] };
  const skip = (tip: MirrorTip, reason: string) => { if (result.skipped.length < 500) result.skipped.push({ kind: tip.kind === "mr" ? "mr" : "branch", name: String(tip.name ?? ""), reason }); };
  return withRepoWriteLock(hub.dataDir, async () => {
    const refusal = guard();
    if (refusal) throw Error(refusal);
    try {
      await ensureRepo(`${hub.dataDir}/repos`, project);
      // 1. Validate the advertised tips; the gl/ namespace and its MR subrange are reserved shapes.
      const wanted = new Map<string, MirrorTip>();
      for (const raw of tips.slice(0, 5000)) {
        const tip = raw as MirrorTip;
        if (!tip || typeof tip !== "object") continue;
        if (tip.kind === "branch" && MR_NAME.test(String(tip.name ?? ""))) { skip(tip, "reserved: gl/mr/<n> holds MR tips"); continue; }
        const target = mirrorTargetRef(tip);
        if (!target || !target.startsWith("refs/heads/gl/")) { skip(tip, "invalid mirrored ref name"); continue; }
        if (typeof tip.sha !== "string" || !/^[a-f0-9]{40}$/.test(tip.sha)) { skip(tip, "invalid sha"); continue; }
        if (typeof tip.candidate === "string" && (!tip.candidate.startsWith(prefix) || !/^[a-z0-9-]{1,80}$/.test(tip.candidate.slice(prefix.length)))) { skip(tip, "candidate branch is outside your own namespace"); continue; }
        if (wanted.has(target)) { skip(tip, "duplicate mirrored ref"); continue; }
        wanted.set(target, { kind: tip.kind, name: tip.name, sha: tip.sha, candidate: typeof tip.candidate === "string" ? tip.candidate : null, reason: typeof tip.reason === "string" ? tip.reason : undefined });
      }
      const glRefs = new Map<string, string>();
      for (const line of (await gitRun(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/gl")).split("\n").filter(Boolean)) {
        const [ref, sha] = line.split(" "); glRefs.set(ref, sha);
      }
      // 2. Refs the upstream no longer has are removed. The client aborts before reporting if its upstream
      //    fetch fails, so reaching here means the advertised set (possibly empty) is the upstream truth.
      const deletions = [...glRefs.keys()].filter(ref => !wanted.has(ref));
      // 3. Incremental: a tip whose target already holds the advertised sha transfers nothing.
      const changed = [...wanted.values()].filter(tip => glRefs.get("refs/heads/gl/" + tipTarget(tip)) !== tip.sha);
      changed.sort((a, b) => tipTarget(a).localeCompare(tipTarget(b)));
      const capped = changed.slice(0, MIRROR_TIP_CAP);
      for (const tip of changed.slice(MIRROR_TIP_CAP))
        skip(tip, typeof tip.reason === "string" && tip.reason ? tip.reason : `per-sync cap (${MIRROR_TIP_CAP} refs) reached; sync again to carry the rest`);
      // 4. Fetch each changed candidate to a temporary ref and verify it still holds the advertised sha.
      const batch = crypto.randomUUID();
      const staged = new Map<MirrorTip, string>();
      const candidates = new Map<string, string>();
      let index = 0;
      for (const tip of capped) {
        const temp = `refs/fleet-mirror/${batch}/${index++}`;
        if (!tip.candidate) { skip(tip, "not transferred this sync (no candidate branch was pushed)"); continue; }
        try {
          await gitRun(repo, "check-ref-format", "refs/heads/gl/" + tipTarget(tip));
          await gitRun(repo, "fetch", "--no-tags", repo, `refs/heads/${tip.candidate}:${temp}`);
        }
        catch { skip(tip, "candidate branch not found on the hub"); continue; }
        if (await resolveCommit(repo, temp) !== tip.sha) { skip(tip, "candidate moved during sync; review and retry"); continue; }
        staged.set(tip, temp);
        if (!candidates.has(tip.candidate)) candidates.set(tip.candidate, tip.sha);
      }
      // 5. Size budget once per sync; secret scan on every newly carried tip, dirty tips skipped.
      if (staged.size) {
        await inspectSeed(hub.dataDir, repo);
        for (const tip of [...staged.keys()]) {
          const found = await scanSeedSecrets(repo, tip.sha);
          if (!found.length) continue;
          skip(tip, `secret scan failed: ${found[0]}`);
          await gitRun(repo, "update-ref", "-d", staged.get(tip)!).catch(() => {});
          staged.delete(tip);
        }
      }
      // 6. Apply atomically; on a batch refusal, apply ref by ref so one bad tip does not block the rest.
      const zero = "0".repeat(40), lines: string[] = [];
      for (const [tip] of staged) lines.push(`update refs/heads/gl/${tipTarget(tip)} ${tip.sha} ${glRefs.get("refs/heads/gl/" + tipTarget(tip)) ?? zero}`);
      for (const ref of deletions) lines.push(`delete ${ref} ${glRefs.get(ref)}`);
      if (lines.length) {
        const applied = await updateRefStdin(repo, "start\n" + lines.join("\n") + "\ncommit\n");
        if (applied) { result.mirrored = staged.size; result.deleted = deletions.length; }
        else {
          for (const [tip] of staged) {
            try { await gitRun(repo, "update-ref", "refs/heads/gl/" + tipTarget(tip), tip.sha, glRefs.get("refs/heads/gl/" + tipTarget(tip)) ?? zero); result.mirrored++; }
            catch (error) { skip(tip, "refused: " + (error as Error).message); }
          }
          for (const ref of deletions) {
            try { await gitRun(repo, "update-ref", "-d", ref, glRefs.get(ref)!); result.deleted++; }
            catch { skip({ kind: "branch", name: ref.slice("refs/heads/gl/".length), sha: "" } as MirrorTip, "delete refused"); }
          }
        }
      }
      // 7. Clean up: temporary staging refs and this sync's candidate branches never linger.
      for (const temp of [...staged.values()]) await gitRun(repo, "update-ref", "-d", temp).catch(() => {});
      for (const temp of (await gitRun(repo, "for-each-ref", "--format=%(refname)", `refs/fleet-mirror/${batch}`)).split("\n").filter(Boolean))
        await gitRun(repo, "update-ref", "-d", temp).catch(() => {});
      for (const [candidate, sha] of candidates) await gitRun(repo, "update-ref", "-d", "refs/heads/" + candidate, sha).catch(() => {});
      // 8. The Code view reads the skipped refs of the last sync from here.
      store.setMirrorIssues(project, result.skipped.length ? result.skipped : null);
      return result;
    } catch (error) {
      skip({ kind: "branch", name: "(sync)", sha: "" } as MirrorTip, "mirror refs failed: " + (error as Error).message);
      store.setMirrorIssues(project, result.skipped);
      return result;
    }
  });
}

const tipTarget = (tip: MirrorTip) => tip.kind === "mr" ? "mr/" + tip.name : tip.name;

async function updateRefStdin(repo: string, input: string): Promise<boolean> {
  const proc = Bun.spawn(["git", "-C", repo, "update-ref", "--stdin"], { stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" });
  await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return await proc.exited === 0;
}
