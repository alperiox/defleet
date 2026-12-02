// AGEN-117: a new project's canonical main seeds itself from the agent checkout's REAL default branch, without a manual `fleet seed`.
// Trust boundary (read this before changing anything):
//  - an agent can only push refs/heads/<its-name>/..., so the candidate is `<agent>/seed-auto-<time>`; the hub never reads the agent's checkout.
//  - the hub accepts only when: the project has no main; the workspace allows it; the agent belongs to that workspace and may use the repo;
//    the candidate tip equals the sha the agent reported; the reported default branch is a conventional default name (not a task/feature branch);
//    the existing size/disk limits pass; and no reachable file looks like a secret. Anything else becomes ONE "needs you" request.
//  - main is created only when absent (update-ref with a zero old value), so an auto-seed can never overwrite or move an existing main.
import { gitRun, seedFromBranch, repoStatus, ensureRepo } from "./git";
import type { Agent } from "./store";

export const DEFAULT_BRANCH_NAMES = ["main", "master", "trunk"];
const SECRET_LINE: RegExp[] = [
  /AKIA[0-9A-Z]{16}/, /gh[pousr]_[A-Za-z0-9]{30,}/, /xox[baprs]-[A-Za-z0-9-]{10,}/, /sk-[A-Za-z0-9_-]{24,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["'][A-Za-z0-9+/_=-]{16,}["']/i,
];
const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|id_rsa|id_ed25519|[^/]+\.pem|[^/]+\.p12|\.npmrc|\.netrc|credentials\.json)$/i;
const SAFE_ENV_FILE = /(^|\/)\.env\.(example|sample|template|dist)$/i;
const MAX_SCAN_BLOB = 1024 * 1024, MAX_SCAN_TOTAL = 256 * 1024 * 1024;

/** Every file reachable from `sha` (history included): returns the first few findings as "path: kind", never the matched text. */
export async function scanSeedSecrets(repo: string, sha: string): Promise<string[]> {
  const rows = (await gitRun(repo, "rev-list", "--objects", sha)).split("\n").filter(Boolean);
  const named = new Map<string, string>();
  for (const row of rows) { const i = row.indexOf(" "); if (i > 0) named.set(row.slice(0, i), row.slice(i + 1)); }
  const findings: string[] = [];
  for (const [, path] of named) if (SECRET_FILE.test(path) && !SAFE_ENV_FILE.test(path)) findings.push(`${path}: secret-like file name`);
  const proc = Bun.spawn(["git", "-C", repo, "cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { stdin: Buffer.from([...named.keys()].join("\n") + "\n"), stdout: "pipe", stderr: "pipe" });
  const [sizes] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (await proc.exited) throw Error("seed scan could not inspect the candidate");
  const small: string[] = []; let total = 0;
  for (const line of sizes.split("\n").filter(Boolean)) { const [id, type, size] = line.split(" "); const n = Number(size); if (type === "blob" && n <= MAX_SCAN_BLOB) { small.push(id); total += n; } }
  if (total > MAX_SCAN_TOTAL) throw Error("candidate too large to scan for secrets");
  for (let i = 0; i < small.length && findings.length < 5; i += 200) {
    const slice = small.slice(i, i + 200);
    const cat = Bun.spawn(["git", "-C", repo, "cat-file", "--batch"], { stdin: Buffer.from(slice.join("\n") + "\n"), stdout: "pipe", stderr: "pipe" });
    const [out] = await Promise.all([new Response(cat.stdout).arrayBuffer(), new Response(cat.stderr).text()]);
    if (await cat.exited) throw Error("seed scan could not read the candidate");
    const buf = Buffer.from(out); let at = 0;
    while (at < buf.length) {
      const nl = buf.indexOf(10, at); if (nl < 0) break;
      const [id, , size] = buf.toString("utf8", at, nl).split(" "); const n = Number(size); const body = buf.subarray(nl + 1, nl + 1 + n); at = nl + 1 + n + 1;
      if (body.includes(0)) continue; // binary
      const text = body.toString("utf8");
      const hit = SECRET_LINE.find(p => p.test(text));
      if (hit) findings.push(`${named.get(id) ?? id}: secret-like content`);
    }
  }
  return [...new Set(findings)].slice(0, 5);
}

export interface AutoSeedDeps {
  dataDir: string;
  store: any;
  hub: any;
  guard: () => string | null;
}
export type AutoSeedResult = { status: "seeded"; main: string; branch: string; commits: number; size: number } | { status: "refused"; reason: string; needsYou: boolean };

export function autoSeedEnabled(store: any, workspaceId: string): boolean {
  const row: any = store.db.query("SELECT auto_seed FROM workspaces WHERE id=?").get(workspaceId);
  return !row || row.auto_seed !== 0;
}

export async function autoSeedProject(deps: AutoSeedDeps, agent: Agent, project: string, input: { branch?: unknown; sha?: unknown; defaultBranch?: unknown }): Promise<AutoSeedResult> {
  const { store, hub } = deps;
  const workspace = store.projectWorkspace(project);
  if (!workspace) throw Error("Project not found");
  if (agent.workspaceId !== workspace || !hub.canAccessRepo(agent, project)) throw Error("no repository access");
  const refuse = (reason: string, needsYou = true): AutoSeedResult => {
    if (needsYou) askToSeed(deps, agent, project, reason);
    return { status: "refused", reason, needsYou };
  };
  if (store.projectMirror(project)) return { status: "refused", reason: "Mirror main requires fleet mirror sync", needsYou: false };
  if (!autoSeedEnabled(store, workspace)) return { status: "refused", reason: "auto-seed is off for this workspace", needsYou: false };
  const { branch, sha, defaultBranch } = input;
  if (typeof branch !== "string" || typeof sha !== "string" || typeof defaultBranch !== "string") throw Error("branch, sha and defaultBranch are required");
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error("sha must be a full commit SHA");
  // The candidate lives in the agent's own namespace and is named for seeding; a task branch can never be used.
  if (!new RegExp(`^${agent.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/seed-auto-[a-z0-9-]{1,60}$`).test(branch)) throw Error("auto-seed candidate must be <agent>/seed-auto-<id>");
  if (!DEFAULT_BRANCH_NAMES.includes(defaultBranch)) return refuse(`the checkout's default branch is "${defaultBranch}", not one of ${DEFAULT_BRANCH_NAMES.join("/")}; seed it yourself from the right branch`);
  await ensureRepo(`${deps.dataDir}/repos`, project);
  const status = await repoStatus(deps.dataDir, project);
  if (status.main) return { status: "refused", reason: "canonical main already exists", needsYou: false };
  const repo = `${deps.dataDir}/repos/${project}.git`;
  try {
    const result = await seedFromBranch(deps.dataDir, project, branch, sha, {
      guard: () => store.projectMirror(project) ? "Mirror main requires fleet mirror sync" : deps.guard(),
      scan: async (path, tip) => { const found = await scanSeedSecrets(path, tip); return found.length ? `candidate looks like it contains secrets (${found.join("; ")})` : null; },
      audit: r => {
        store.db.transaction(() => {
          store.addIntegration({ project: r.project, branch: r.branch, fromSha: "0".repeat(40), toSha: r.main, actor: agent.id, createdAt: Date.now() });
          store.addMessage({ thread: workspace === "default" ? "room" : `room:${workspace}`, from: "human", text: `Auto-seeded ${project} canonical main from ${agent.name}'s default branch at ${r.main} (${r.branch})` });
          store.recordNotification({ url: "/#/code", workspaceId: workspace, title: `${project} seeded from ${agent.name}'s default branch`, kind: "code", timestamp: Date.now() });
        })();
      },
    });
    const meta = await commitStats(repo, result.main);
    await hub.integrations?.onPush(project);
    hub.notify();
    return { status: "seeded", main: result.main, branch: result.branch, ...meta };
  } catch (e) {
    const message = (e as Error).message;
    if (/already exists/.test(message)) return { status: "refused", reason: "canonical main already exists", needsYou: false };
    return refuse(message);
  }
}

async function commitStats(repo: string, sha: string) {
  const commits = Number(await gitRun(repo, "rev-list", "--count", sha));
  const objects = (await gitRun(repo, "rev-list", "--objects", sha)).split("\n").filter(Boolean).map(l => l.split(" ")[0]);
  const proc = Bun.spawn(["git", "-C", repo, "cat-file", "--batch-check=%(objectsize)"], { stdin: Buffer.from(objects.join("\n") + "\n"), stdout: "pipe", stderr: "pipe" });
  const [text] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { commits, size: text.split("\n").filter(Boolean).reduce((n, v) => n + Number(v), 0) };
}

/** One open "seed project X" item per project, whatever the number of retries; its text carries the reason. */
function askToSeed({ store, hub }: AutoSeedDeps, agent: Agent, project: string, reason: string) {
  const prefix = `Seed project ${project}:`;
  if (store.openRequests().some((r: any) => r.text.startsWith(prefix))) return;
  hub.askHuman(agent, { kind: "approval", text: `${prefix} automatic seeding stopped: ${reason}. Run \`fleet seed ${project}\` from a checkout of its default branch.` });
}
