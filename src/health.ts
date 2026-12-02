import { gitRun } from "./git";
import { statfsSync } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import type { Hub } from "./hub";
import type { Store, Agent } from "./store";
import { effectivePolicy, sessionDue } from "../shared/session-policy";
import { modelNotSupported } from "../shared/log-tools";

// Health view (AGEN-96): "is anything wrong, and why", without a terminal. One cheap, cached computation; nothing here may block the event loop
// (no spawnSync; the only synchronous work is small SQLite reads) and nothing here may carry a secret: agent facts arrive already redacted
// from the device and are redacted again by the device-report parser.

export type Severity = "ok" | "warn" | "bad";
export interface HealthItem { id: string; group: "hub" | "service" | "agent" | "skill" | "mirror"; label: string; severity: Severity; detail: string; cause?: string; agent?: string; workspace?: string; workspaceId?: string; actions?: ("logs" | "restart")[]; extra?: Record<string, unknown> }
export interface HealthView { status: "green" | "amber" | "red"; bad: number; warn: number; generatedAt: number; hub: HealthItem[]; services: HealthItem[]; agents: HealthItem[]; skills: HealthItem[]; mirrors: HealthItem[]; candidates: { id: string; kind: "health"; title: string; body: string; hash: string; workspaceId: string }[] }

export type ServiceProbe =
  | { id: string; label: string; kind: "http"; url: string; severity?: Severity }
  | { id: string; label: string; kind: "cmd"; cmd: string[]; severity?: Severity };

export const DEFAULT_SERVICES: ServiceProbe[] = [
  { id: "stt", label: "Speech-to-text (:18114)", kind: "http", url: "http://127.0.0.1:18114/health" },
  { id: "tts", label: "Text-to-speech (:18116)", kind: "http", url: "http://127.0.0.1:18116/health" },
  { id: "live", label: "Live voice worker (:18117)", kind: "http", url: "http://127.0.0.1:18117/ready" },
  { id: "cloudflared", label: "cloudflared tunnel", kind: "cmd", cmd: ["pgrep", "-x", "cloudflared"] },
  { id: "ffmpeg", label: "ffmpeg installed", kind: "cmd", cmd: ["sh", "-c", "command -v ffmpeg"], severity: "warn" },
  { id: "tailscale", label: "Tailscale up", kind: "cmd", cmd: ["sh", "-c", "tailscale ip -4 || /Applications/Tailscale.app/Contents/MacOS/Tailscale ip -4"], severity: "warn" },
];

export interface HealthOptions {
  dataDir: string; dbPath: string; publicUrl?: string;
  services?: ServiceProbe[];                                   // default: DEFAULT_SERVICES, except under tests (none)
  disk?: () => Promise<{ total: number; free: number }>;
  fetch?: typeof fetch; run?: (cmd: string[]) => Promise<boolean>;
  quickCheck?: () => string | Promise<string>; now?: () => number;
  dbCheckWorker?: string;                                        // worker script for the integrity scan (tests substitute a deliberately slow one)
  ttlMs?: number;
}

export const DISK_WARN = 0.85, DISK_BAD = 0.92, BEHIND_WARN = 20, BEHIND_BAD = 200, OFFLINE_MS = 45_000;
/** A device reports every 60 s; facts older than three reports are unknown, not current. A log silent for 2 h is history for an agent that is online; one silent for 24 h is only a "last known" cause for an offline agent. */
export const FACTS_FRESH_MS = 180_000, STALE_LOG_MS = 2 * 3_600_000, OLD_ERROR_MS = 24 * 3_600_000;

const p95 = (xs: number[]) => xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))] : 0;
const gb = (n: number) => (n / 1024 ** 3).toFixed(1) + " GB";
const CAUSE_TEXT: Record<string, string> = {
  "login-expired": "Login expired: sign in again on its machine, then restart.",
  "out-of-credit": "Out of API credit (\"Credit balance is too low\"): top up the account or switch the key.",
  "hub-unreachable": "Cannot reach the hub (DNS or network error).",
  "failing-turns": "Many turns failed in a row: read its log for the cause.",
  "not-running": "Runner not running on its machine: restart it.",
  unknown: "Offline, and its device has not reported recently, so the cause is unknown.",
};

export class Health {
  private slow: { at: number; hub: HealthItem[]; services: HealthItem[] } | null = null;
  private refreshing: Promise<void> | null = null;
  private quick: { at: number; text: string } | null = null;
  private stateMs: number[] = [];
  private lagMs: number[] = [];
  private last: HealthView | null = null;
  /** When each item turned red: a candidate id is per incident, so red -> green -> red notifies again. */
  private redSince = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;
  private lagTimer?: ReturnType<typeof setInterval>;
  readonly startedAt: number;
  private readonly now: () => number;
  private readonly services: ServiceProbe[];

  constructor(private hub: Hub, private store: Store, private o: HealthOptions) {
    this.now = o.now ?? Date.now; this.startedAt = this.now();
    this.services = o.services ?? (process.env.NODE_ENV === "test" ? [] : DEFAULT_SERVICES);
  }

  /** Background refresh every 30 s and an event-loop lag monitor. Both are unref'd: they never keep the process alive. */
  start() {
    if (this.timer) return;
    let expected = performance.now() + 500;
    this.lagTimer = setInterval(() => { const t = performance.now(); this.recordLag(Math.max(0, t - expected)); expected = t + 500; }, 500); this.lagTimer.unref();
    this.timer = setInterval(() => { void this.view().catch(() => {}); }, 30_000); this.timer.unref();
    void this.view().catch(() => {});
  }
  stop() { if (this.timer) clearInterval(this.timer); if (this.lagTimer) clearInterval(this.lagTimer); this.timer = this.lagTimer = undefined; }

  recordStateTime(ms: number) { this.stateMs.push(ms); if (this.stateMs.length > 200) this.stateMs.shift(); }
  recordLag(ms: number) { this.lagMs.push(ms); if (this.lagMs.length > 240) this.lagMs.shift(); }

  /** The last computed status for the top-bar dot and the notifications: instant, never computes. */
  summary(): { status: "green" | "amber" | "red"; bad: number; warn: number; candidates: HealthView["candidates"] } | null {
    return this.last ? { status: this.last.status, bad: this.last.bad, warn: this.last.warn, candidates: this.last.candidates } : null;
  }

  async view(): Promise<HealthView> {
    const ttl = this.o.ttlMs ?? 30_000;
    if (!this.slow) await this.refreshSlow();
    else if (this.now() - this.slow.at > ttl) void this.refreshSlow();              // stale-while-revalidate: answer now, refresh behind
    const agents = this.agentItems(), slow = this.slow!;
    const skills: HealthItem[] = this.store.skillList().map(skill => ({
      id: "skill-" + skill.id, group: "skill", label: skill.name || "(unnamed skill)", severity: skill.verified ? "ok" : "warn",
      detail: `${skill.status} · ${skill.verified ? "verified" : "unverified"} · ${skill.lastUsedAt ? "last used " + new Date(skill.lastUsedAt).toISOString() : "never used"}`,
      extra: { status: skill.status, verified: skill.verified, lastUsedAt: skill.lastUsedAt },
    }));
    const mirrors: HealthItem[] = await Promise.all(this.store.listProjects().flatMap(project => {
      const mirror = this.store.projectMirror(project.name);
      if (!mirror) return [];
      return [(async (): Promise<HealthItem> => {
        const main = await gitRun(this.hub.dataDir + "/repos/" + project.name + ".git", "rev-parse", "--verify", "refs/heads/main").catch(() => null);
        const ageHours = mirror.lastSyncedAt == null ? null : Math.floor(Math.max(0, this.now() - mirror.lastSyncedAt) / 3_600_000);
        return { id: "mirror-" + project.name, group: "mirror", label: project.name, severity: "ok",
          detail: `Mirror of ${mirror.upstream} · hub main ${main?.slice(0, 12) ?? "not seeded"} · ${ageHours === null ? "never synced" : "last synced " + (ageHours ? ageHours + " h ago" : "less than an hour ago")}`,
          extra: { main, lastSyncedAt: mirror.lastSyncedAt } };
      })()];
    }));
    const all = [...slow.hub, ...slow.services, ...agents, ...skills];
    const bad = all.filter((i) => i.severity === "bad").length, warn = all.filter((i) => i.severity === "warn").length;
    const rank = { bad: 0, warn: 1, ok: 2 } as const, byRank = (a: HealthItem, b: HealthItem) => rank[a.severity] - rank[b.severity];
    const firstWs = this.store.listWorkspaces()[0]?.id ?? "default";
    for (const i of all) { if (i.severity === "bad") { if (!this.redSince.has(i.id)) this.redSince.set(i.id, this.now()); } else this.redSince.delete(i.id); }
    for (const id of [...this.redSince.keys()]) if (!all.some((i) => i.id === id)) this.redSince.delete(id);
    const view: HealthView = {
      status: bad ? "red" : warn ? "amber" : "green", bad, warn, generatedAt: this.now(),
      hub: [...slow.hub].sort(byRank), services: [...slow.services].sort(byRank), agents: agents.sort(byRank), skills: skills.sort(byRank), mirrors,
      candidates: all.filter((i) => i.severity === "bad").map((i) => ({ id: `health:${i.id}:${this.redSince.get(i.id)}`, kind: "health" as const, title: `Health: ${i.label}`, body: i.cause ? (CAUSE_TEXT[i.cause] ?? i.detail) : i.detail, hash: "#/health", workspaceId: i.workspaceId ?? firstWs })),
    };
    this.last = view;
    return view;
  }

  // ---- the expensive part, cached ----
  private refreshSlow(): Promise<void> {
    return this.refreshing ??= this.computeSlow().then((s) => { this.slow = s; }).finally(() => { this.refreshing = null; });
  }

  private async computeSlow() {
    const [hub, services] = await Promise.all([this.hubItems(), Promise.all(this.services.map((s) => this.probe(s)))]);
    return { at: this.now(), hub, services };
  }

  private async hubItems(): Promise<HealthItem[]> {
    const items: HealthItem[] = [];
    const up = Math.max(0, this.now() - this.startedAt);
    items.push({ id: "hub-up", group: "hub", label: "Hub", severity: "ok", detail: `up ${up < 3_600_000 ? Math.round(up / 60_000) + " min" : (up / 3_600_000).toFixed(1) + " h"}` });
    // database: size and a cached quick_check (it reads the whole file, so at most every 10 minutes)
    try {
      const size = this.o.dbPath === ":memory:" ? null : (await stat(this.o.dbPath)).size;
      // A check that could not run (locked, unreadable, worker failed or timed out) is unknown, not damage: it is retried after a minute instead of ten.
      if (!this.quick || this.now() - this.quick.at > (this.quick.text.startsWith("unavailable") ? 60_000 : 600_000)) {
        let text: string; try { text = await (this.o.quickCheck ?? (() => quickCheckInWorker(this.o.dbPath, this.o.dbCheckWorker)))(); } catch (e) { text = "unavailable: " + (e as Error).message.slice(0, 120); }
        this.quick = { at: this.now(), text };
      }
      const t = this.quick.text, where = size === null ? "in memory" : (size / 1024 ** 2).toFixed(0) + " MB";
      if (t === "ok") items.push({ id: "db", group: "hub", label: "Database", severity: "ok", detail: where + ", integrity ok" });
      else if (t.startsWith("unavailable")) items.push({ id: "db", group: "hub", label: "Database", severity: "warn", detail: where + ", integrity check unavailable (" + t.replace(/^unavailable:\s*/, "").slice(0, 100) + "); will retry", cause: "db-check-unavailable" });
      else items.push({ id: "db", group: "hub", label: "Database", severity: "bad", detail: where + ", integrity check FAILED: " + t.replace(/^corrupt:\s*/, "").slice(0, 120), cause: "db-corrupt" });
    } catch (e) { items.push({ id: "db", group: "hub", label: "Database", severity: "warn", detail: "could not be checked: " + (e as Error).message.slice(0, 120) }); }
    // disk on the hub volume
    try {
      const d = await (this.o.disk ?? (async () => { const f = await statfs(this.o.dataDir); return { total: f.blocks * f.bsize, free: f.bavail * f.bsize }; }))();
      const used = d.total > 0 ? 1 - d.free / d.total : 0, pct = Math.round(used * 100);
      items.push({ id: "disk", group: "hub", label: "Disk", severity: used >= DISK_BAD ? "bad" : used >= DISK_WARN ? "warn" : "ok", detail: `${pct}% used, ${gb(d.free)} free of ${gb(d.total)}`, cause: used >= DISK_WARN ? "disk-full" : undefined, extra: { usedPct: pct, freeBytes: d.free } });
    } catch (e) { items.push({ id: "disk", group: "hub", label: "Disk", severity: "warn", detail: "could not be read: " + (e as Error).message.slice(0, 120) }); }
    // the public address, as the hub itself sees it
    if (this.o.publicUrl && !/^https?:\/\/(localhost|127\.|\[::1\])/.test(this.o.publicUrl)) {
      try { const r = await (this.o.fetch ?? fetch)(this.o.publicUrl, { method: "HEAD", signal: AbortSignal.timeout(3000) }); items.push({ id: "tunnel", group: "hub", label: "Public address", severity: r.status < 500 ? "ok" : "bad", detail: `${new URL(this.o.publicUrl).host} answers ${r.status}`, cause: r.status < 500 ? undefined : "tunnel-down" }); }
      catch (e) { items.push({ id: "tunnel", group: "hub", label: "Public address", severity: "bad", detail: `${new URL(this.o.publicUrl).host} is not reachable from the hub (${(e as Error).name === "TimeoutError" ? "timed out" : "connection failed"})`, cause: "tunnel-down" }); }
    }
    // responsiveness
    const lag = p95(this.lagMs), st = p95(this.stateMs);
    items.push({ id: "loop", group: "hub", label: "Responsiveness", severity: lag > 1000 || st > 2000 ? "bad" : lag > 200 || st > 500 ? "warn" : "ok", detail: `event-loop lag p95 ${Math.round(lag)} ms, state build p95 ${Math.round(st)} ms` });
    return items;
  }

  private async probe(s: ServiceProbe): Promise<HealthItem> {
    const down = s.severity ?? "bad";
    try {
      const ok = s.kind === "http"
        ? await (this.o.fetch ?? fetch)(s.url, { signal: AbortSignal.timeout(2500) }).then((r) => r.ok)
        : await (this.o.run ?? runCmd)(s.cmd);
      return { id: "svc-" + s.id, group: "service", label: s.label, severity: ok ? "ok" : down, detail: ok ? "running" : s.kind === "http" ? "not answering" : "not found or not running", cause: ok ? undefined : "service-down" };
    } catch { return { id: "svc-" + s.id, group: "service", label: s.label, severity: down, detail: s.kind === "http" ? "not answering" : "could not be checked", cause: "service-down" }; }
  }

  // ---- agents: cheap, computed on every call from facts the devices already reported ----
  private agentItems(): HealthItem[] {
    const now = this.now(), wsName = new Map(this.store.listWorkspaces().map((w) => [w.id, w.name]));
    return this.store.listAgents().filter((a) => !this.hub.isExternal(a)).map((a) => this.agentItem(a, now, wsName.get(a.workspaceId) ?? a.workspaceId));
  }

  private agentItem(a: Agent, now: number, workspace: string): HealthItem {
    const online = a.lastSeen > 0 && now - a.lastSeen < OFFLINE_MS;
    const device = a.deviceId ? this.store.getDevice(a.deviceId) : null;
    const deviceOnline = !!device && now - device.lastSeen < OFFLINE_MS;
    // Facts are current only when the device is online AND reported recently. Otherwise the cause is unknown: an old report is history.
    const factsFresh = deviceOnline && now - (device!.info.agentsAt ?? 0) <= FACTS_FRESH_MS;
    const facts = factsFresh ? device!.info.agents?.find((f) => f.name === a.name) ?? null : null;
    const behind = this.hub.messagesBehind(a);
    const logAge = facts?.lastActivity ? Math.max(0, now - facts.lastActivity) : null;
    let cause: string | null = null, severity: Severity = "ok", detail = online ? "online" : "offline", note = "";
    if (!online && a.deviceId && !deviceOnline) { cause = "device-offline"; severity = "warn"; detail = "offline: its device is offline too"; }
    else if (facts) {
      // a log cause is current while the agent is online only if the log is recent; for an offline agent it is the last known reason, red for a day, then amber
      const logCurrent = online ? logAge !== null && logAge <= STALE_LOG_MS : true;
      if (facts.cause && facts.cause !== "not-running" && logCurrent) { cause = facts.cause; severity = online || (logAge !== null && logAge <= OLD_ERROR_MS) ? "bad" : "warn"; if (severity === "warn") note = " (last known; the log is more than a day old)"; }
      else if (!online && !facts.running) { cause = "not-running"; severity = behind > 0 ? "bad" : "warn"; }
      else if (!online && facts.running) { cause = "silent"; severity = "warn"; detail = "runner is running but sent no heartbeat"; }
      else if (!online) severity = "warn";
    } else if (!online) { cause = a.deviceId ? "unknown" : null; severity = "warn"; }
    if (behind >= BEHIND_BAD && severity !== "bad") { cause = cause ?? "behind"; severity = "bad"; }
    else if (behind >= BEHIND_WARN && severity === "ok") { cause = "behind"; severity = "warn"; }
    const explain: Record<string, string> = { "device-offline": "The agent's device is offline, so Fleet cannot see or restart it.", silent: "The runner is up but silent: check its log.", behind: `${behind} messages are waiting beyond its cursor.` };
    const unsupportedModel = cause === "failing-turns" && facts?.errorLine ? modelNotSupported(facts.errorLine) : null;
    const noRoute = cause === "failing-turns" && facts?.errorLine && /provider\.no-route|\bModel unavailable\b/i.test(facts.errorLine);
    const text = unsupportedModel ? `Model ${unsupportedModel} is not supported by this harness; check the agent's model setting.` + note
      : noRoute ? "model unavailable: check the key or the model name" + note
      : cause ? (CAUSE_TEXT[cause] ?? explain[cause] ?? detail) + note : detail;
    const session = this.store.sessionContext(a.id);
    const agentPolicy = this.store.sessionPolicy(a.id);
    const policy = effectivePolicy(this.store.sessionPolicy("hub"), agentPolicy, session?.contextWindow);
    const contextWarning = sessionDue(session?.contextTokens, policy) !== null;
    if (contextWarning && severity === "ok") severity = "warn";
    const manageable = !!a.deviceId;
    return {
      id: "agent-" + a.name, group: "agent", label: a.name, severity, detail: cause ? text : detail, cause: cause ?? undefined, agent: a.name, workspace, workspaceId: a.workspaceId,
      actions: manageable && (cause || !online) ? ["logs", "restart"] : manageable ? ["logs"] : [],
      extra: { contextTokens: session?.contextTokens ?? null, contextMax: policy.contextMax, policyOverridden: agentPolicy.contextMax !== undefined, rotatedAt: session?.rotatedAt ?? null, compactedAt: session?.compactedAt ?? null, contextWarning, device: a.device, lastSeen: a.lastSeen || null, online, runnerRunning: facts ? facts.running : null, behind, errorLine: facts && (severity !== "ok") ? facts.errorLine : null, failedTurns: facts?.failedTurns ?? 0, lastActivity: facts?.lastActivity ?? null, factsFresh, factsAgeMs: device?.info.agentsAt ? now - device.info.agentsAt : null },
    };
  }
}

/** quick_check reads the whole file, so it runs in a worker thread: the hub keeps answering while it scans. An in-memory database has nothing to scan. */
function quickCheckInWorker(path: string, script = new URL("./health-dbcheck-worker.ts", import.meta.url).href): Promise<string> {
  if (path === ":memory:") return Promise.resolve("ok");
  return new Promise((resolve) => {
    const w = new Worker(script);
    const done = (text: string) => { clearTimeout(timer); w.terminate(); resolve(text); };
    const timer = setTimeout(() => done("unavailable: timed out after 120 s"), 120_000);
    w.onmessage = (e: MessageEvent) => done(String(e.data));
    w.onerror = (e: ErrorEvent) => done("unavailable: worker failed: " + String(e.message).slice(0, 120));
    w.postMessage({ path });
  });
}

async function runCmd(cmd: string[]): Promise<boolean> {
  const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  const t = setTimeout(() => p.kill(), 3000);
  try { return (await p.exited) === 0; } finally { clearTimeout(t); }
}
