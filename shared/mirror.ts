import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";

const PROJECT = /^[a-z0-9][a-z0-9._-]{0,60}$/;
export function upstreamLabel(value: string): string {
  const url = value.trim();
  if (!url || url.length > 500 || /[\s\x00-\x1f]/.test(url)) throw Error("Enter a valid upstream URL without credentials.");
  // Git's scp-like SSH syntax is a URL label too.
  if (/^(?:[\w.-]+@)?[\w.-]+:[\w./-]+$/.test(url) && !url.includes("://")) return url;
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw Error("Enter a valid upstream URL without credentials."); }
  if (!["https:", "http:", "ssh:", "file:"].includes(parsed.protocol) || parsed.password || parsed.search || parsed.hash ||
      (parsed.username && parsed.protocol !== "ssh")) throw Error("Enter a valid upstream URL without credentials.");
  return parsed.href.replace(/\/$/, "");
}

export interface MirrorClient { hubUrl: string; token: string; kind: "human" | "agent" }

/** Largest number of changed tips one sync transfers; the rest are skipped and reported. Keep in step with the hub. */
export const MIRROR_TIP_CAP = 100;

function urls(client: MirrorClient, project: string) {
  if (!PROJECT.test(project)) throw Error("Invalid project name.");
  const hub = new URL(client.hubUrl);
  if (!["http:", "https:"].includes(hub.protocol) || hub.username || hub.password || hub.search || hub.hash)
    throw Error("Hub URL must be HTTP(S) without credentials.");
  return { base: hub.href.replace(/\/$/, ""), git: new URL("/git/" + project + ".git", hub).href };
}
function auth(client: MirrorClient) { return { Authorization: "Bearer " + client.token, "content-type": "application/json" }; }

async function git(cwd: string, args: string[], env?: Record<string, string | undefined>, message = "Git operation failed.") {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (await proc.exited) throw Error(message);
  return stdout.trim();
}

// A private bare repo and clean Git configuration keep URL rewrites, remotes,
// hooks, and credentials in the caller's checkout out of the hub transport.
async function transport<T>(client: MirrorClient, fn: (dir: string, run: (...args: string[]) => Promise<string>) => Promise<T>) {
  const dir = mkdtempSync(resolve(tmpdir(), "fleet-mirror-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", FLEET_MIRROR_TOKEN: client.token });
  const credential = `!f() { [ "$1" = get ] && printf 'username=${client.kind}\\npassword=%s\\n' "$FLEET_MIRROR_TOKEN"; }; f`;
  const run = (...args: string[]) => git(dir, ["-c", "credential.helper=", "-c", "credential.helper=" + credential, "-c", "http.followRedirects=false", ...args], env);
  try { await run("init", "--bare", "--initial-branch=fleet-staged"); return await fn(dir, run); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function syncMirrorCheckout(client: MirrorClient, project: string, cwd: string) {
  const endpoint = urls(client, project), headers = auth(client);
  const path = client.kind === "human" ? "/api/projects/" + project + "/mirror" : "/agent/repos/" + project;
  const status = await fetch(endpoint.base + path, { headers });
  if (!status.ok) throw Error("Cannot read the hub mirror configuration.");
  const { mirror, agent } = await status.json() as { mirror?: { upstream: string; canSync?: boolean }; agent?: string };
  if (!mirror) throw Error("Project is not configured as a mirror.");
  if (client.kind === "agent" && (!agent || mirror.canSync !== true)) throw Error("This agent is not designated to refresh the mirror.");
  const origin = await git(cwd, ["remote", "get-url", "origin"], undefined, "Set the checkout's origin to the upstream repository first.");
  if (upstreamLabel(origin) !== mirror.upstream) throw Error("Checkout origin does not match the configured upstream URL.");
  const head = await git(cwd, ["ls-remote", "--symref", "origin", "HEAD"], undefined, "Cannot read the upstream default branch.");
  const ref = /^ref: (refs\/heads\/[^\s]+)\s+HEAD$/m.exec(head)?.[1];
  if (!ref) throw Error("Upstream did not advertise a default branch.");
  await git(cwd, ["check-ref-format", ref]);
  await git(cwd, ["fetch", "--no-tags", "origin", ref], undefined, "Cannot fetch the upstream default branch.");
  const sha = await git(cwd, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
  // Every upstream branch and GitLab MR tip is staged into private refs of this checkout; tags stay off.
  // --prune drops staged refs whose upstream branch was deleted, so the next sync reconciles deletions.
  await git(cwd, ["fetch", "--no-tags", "--force", "--prune", "origin", "+refs/heads/*:refs/upstream/heads/*", "+refs/merge-requests/*/head:refs/upstream/mr/*"],
    undefined, "Cannot fetch the upstream branches and merge requests.");
  const defaultName = ref.slice("refs/heads/".length);
  type Tip = { kind: "branch" | "mr"; name: string; sha: string; candidate: string | null; reason?: string };
  const tips: Tip[] = [], skipped: { kind: string; name: string; reason: string }[] = [];
  for (const line of (await git(cwd, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/upstream"])).split("\n").filter(Boolean)) {
    const [tipSha, tipRef] = line.split(" ");
    let kind: Tip["kind"], name: string;
    if (tipRef.startsWith("refs/upstream/heads/")) { kind = "branch"; name = tipRef.slice("refs/upstream/heads/".length); }
    else if (tipRef.startsWith("refs/upstream/mr/")) { kind = "mr"; name = tipRef.slice("refs/upstream/mr/".length); }
    else continue;
    if (kind === "branch") {
      // main already carries the default branch; a branch named mr/<n> would collide with MR tip refs —
      // it is still advertised, so the hub skips it and records the reason for the Code view.
      if (name === defaultName) continue;
      if (/^mr\/\d+$/.test(name)) { tips.push({ kind, name, sha: tipSha, candidate: null, reason: "reserved: gl/mr/<n> holds MR tips" }); continue; }
    }
    if (kind === "mr" && !/^\d{1,18}$/.test(name)) continue;
    tips.push({ kind, name, sha: tipSha, candidate: null });
  }
  const target = (t: Tip) => (t.kind === "mr" ? "mr/" : "") + t.name;
  const who = client.kind === "human" ? "human" : agent!;
  return transport(client, async (_dir, run) => {
    const source = await git(cwd, ["rev-parse", "--show-toplevel"]);
    await run("fetch", "--no-tags", "--", source, sha + ":refs/heads/fleet-staged");
    if (tips.length) await run("fetch", "--no-tags", "--", source, "+refs/upstream/heads/*:refs/mirror-stage/heads/*", "+refs/upstream/mr/*:refs/mirror-stage/mr/*");
    // Read the hub's mirrored refs so only new or moved tips are transferred.
    const ls = await run("ls-remote", endpoint.git, "refs/heads/gl/*");
    const hubGl = new Map<string, string>();
    for (const line of ls.split("\n").filter(Boolean)) { const [tipSha, tipRef] = line.split("\t"); hubGl.set(tipRef, tipSha); }
    const changed = tips.filter(t => hubGl.get("refs/heads/gl/" + target(t)) !== t.sha);
    const capped = changed.slice(0, MIRROR_TIP_CAP);
    for (const tip of changed.slice(MIRROR_TIP_CAP)) {
      tip.reason = `per-sync cap (${MIRROR_TIP_CAP} refs) reached; sync again to carry the rest`;
      skipped.push({ kind: tip.kind, name: tip.name, reason: tip.reason });
    }
    const refspecs: string[] = [];
    for (const tip of capped) {
      // One candidate branch per distinct tip sha keeps the agent namespace clean and the transfer idempotent.
      const candidate = who + "/mirror-" + tip.sha;
      tip.candidate = candidate;
      if (!refspecs.some(r => r.endsWith(":refs/heads/" + candidate))) refspecs.push(tip.sha + ":refs/heads/" + candidate);
    }
    const mainCandidate = who + "/mirror-" + crypto.randomUUID();
    const pushes = [sha + ":refs/heads/" + mainCandidate, ...refspecs];
    // This is the only push; the target is computed from the saved hub, never from an upstream remote.
    await run("push", "--", endpoint.git, ...pushes);
    const res = await fetch(endpoint.base + path + (client.kind === "human" ? "/sync" : "/mirror-sync"),
      { method: "POST", headers, body: JSON.stringify({ branch: mainCandidate, sha, upstream: mirror.upstream, tips }) });
    const result = await res.json() as { status: string; main?: string; reason?: string; error?: string; mirrored?: number; deleted?: number; skipped?: { kind: string; name: string; reason: string }[] };
    if (!res.ok || result.status === "refused") throw Error(result.reason || result.error || "Mirror sync refused.");
    const reported = new Set((result.skipped ?? []).map(s => s.kind + ":" + s.name));
    return { ...result, skipped: [...(result.skipped ?? []), ...skipped.filter(s => !reported.has(s.kind + ":" + s.name))] };
  });
}

export async function checkoutHubBranch(client: MirrorClient, project: string, branch: string, cwd: string, dir?: string, expectedSha?: string) {
  const endpoint = urls(client, project);
  if (!branch || branch.startsWith("-")) throw Error("A valid hub branch is required.");
  await git(cwd, ["check-ref-format", "refs/heads/" + branch], undefined, "A valid hub branch is required.");
  if (expectedSha !== undefined && !/^[a-f0-9]{40}$/.test(expectedSha)) throw Error("Expected SHA must be a full commit ID.");
  let existing: string | null = null;
  try { existing = await git(cwd, ["rev-parse", "--show-toplevel"]); } catch {}
  const target = resolve(cwd, dir ?? (existing ? resolve(dirname(existing), project + "-" + branch.replace(/[^a-zA-Z0-9.-]+/g, "-")) : "."));
  if (existsSync(target) && (!dir && existing || readdirSync(target).length)) throw Error("Worktree destination must be empty or absent.");
  return transport(client, async (scratch, run) => {
    await run("fetch", "--no-tags", "--", endpoint.git, "refs/heads/" + branch + ":refs/heads/fleet-staged");
    const sha = await run("rev-parse", "refs/heads/fleet-staged");
    if (expectedSha && expectedSha !== sha) throw Error("Hub branch moved; review its new tip before checking it out.");
    if (existing) {
      await git(existing, ["fetch", "--no-tags", "--", scratch, "refs/heads/fleet-staged"]);
      await git(existing, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", target, sha]);
    } else {
      await run("-c", "core.hooksPath=/dev/null", "clone", "--no-hardlinks", "--branch", "fleet-staged", "--", scratch, target);
      await git(target, ["branch", "-m", branch]);
      await git(target, ["remote", "rename", "origin", "fleet"]);
      await git(target, ["remote", "set-url", "fleet", endpoint.git]);
      await git(target, ["config", "branch." + branch + ".merge", "refs/heads/" + branch]);
      await git(target, ["update-ref", "refs/remotes/fleet/" + branch, sha]);
      if (branch !== "fleet-staged") await git(target, ["update-ref", "-d", "refs/remotes/fleet/fleet-staged"]);
    }
    return { dir: target, sha };
  });
}
