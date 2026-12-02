import { skillStore } from "./skills";
import type { TokenBreakdown } from "../shared/session-policy";
import { scheduleStore } from "./schedules";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { knowledgeStore } from "./knowledge";
import { digestMatches } from "./auth";

export type TaskStatus = "backlog" | "open" | "claimed" | "in_progress" | "blocked" | "done";
export type RequestKind = "decision" | "session" | "approval" | "dispute" | "handoff";

const USAGE_RETENTION_MS = 35 * 86_400_000;
export interface Agent { id: string; name: string; owner: string; device: string; skills: string[]; lastSeen: number; workspaceId: string; deviceId: string | null; autoStart?: boolean; autoStartError?: string | null; role: string; /** standing instructions from the human, shown to the agent every turn */ instructions: string; /** when this agent's token stops working (an outside agent's invite can expire); null means never */ expiresAt: number | null; /** set by the MCP layer for a quarantined turn; never stored */ quarantined?: boolean }
export interface Device { id: string; name: string; lastSeen: number; info: { canStartExisting?: boolean; canManage?: boolean; agents?: { name: string; running: boolean; lastActivity: number | null; errorLine: string | null; cause: string | null; failedTurns: number }[]; agentsAt?: number; hostname?: string; harnesses?: { id: string; label: string; path: string | null }[]; roots?: string[]; models?: Record<string, string[]>; /** Where each model list came from, or why it is empty: the UI says so instead of showing a blank list. */ modelInfo?: Record<string, { source?: string; found?: number; at?: number; error?: string }>; sessions?: { harness: string; id: string; dir: string; modified: number; preview: string }[]; /** Subscription usage per harness, measured on the device. */ usage?: Record<string, unknown>; /** Rises on every local device change; a report with a lower revision is stale and ignored. */ rev?: number; } }
export type DeviceRequestStatus = "pending" | "delivered" | "awaiting-confirmation" | "done" | "failed";
export interface DeviceRequest { id: string; deviceId: string; kind: string; payload: Record<string, any>; status: DeviceRequestStatus; message: string | null; agentId: string | null; needsConfirmation: boolean; createdAt: number; updatedAt: number }
export interface Workspace { id: string; name: string; createdAt: number; autoSeed?: boolean }
export interface Task {
  id: string; title: string; project: string; visibleToAgent: string | null; parentId: string | null; createdBy: string;
  aiGenerated: boolean; status: TaskStatus; claimedBy: string | null; assignee: string | null; note: string | null; createdAt: number; seq: number;
  key: string; description: string | null; acceptance: string | null; outcomeRequired: boolean; previewRequired: boolean; claimedAt: number | null; tainted: boolean;
  /** Set while the task is offered, not ordered: who offered it, and when. */
  offerBy: string | null; offerAt: number | null; /** the latest handoff brief */ handoff: string | null;
}
export type ArtifactKind = "report" | "screenshot" | "video" | "file";
export interface PresentationSummary { id: number; title: string | null; count: number; taskId: string | null }
export interface Presentation extends PresentationSummary { files: string[] }
export interface Artifact { id: string; taskId: string; kind: ArtifactKind; name: string; mime: string; size: number; uploadedBy: string; createdAt: number; messageId: number | null }
export interface TaskEvent { id: number; taskId: string; actor: string; kind: string; text: string; createdAt: number }
export interface Evidence { id: number; taskId: string; kind: string; ref: string; note: string | null }
export interface Message { attachments?: { id: string; name: string; size: number; mime: string; kind: ArtifactKind }[]; id: number; thread: string; from: string; text: string; createdAt: number; tainted: boolean; replyToAgent?: string | null }
export interface Request {
  id: string; fromAgent: string; owner: string; kind: RequestKind; text: string;
  link: string | null; taskId: string | null; answer: string | null; delivered: boolean; createdAt: number; withAgent: string | null; tainted: boolean;
}
export interface Touch { id: number; agentId: string; action: string; target: string; source: "hub" | "declared" | "human"; createdAt: number }
export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
  label: string | null;
  createdAt: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  failureCount: number;
}

export interface PublicPushSubscription {
  id: string;
  label: string | null;
  userAgent: string | null;
  createdAt: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  failureCount: number;
  endpointHost: string;
}

export function sanitizePushSubscription(sub: PushSubscriptionRecord): PublicPushSubscription {
  let endpointHost = "unknown";
  try {
    endpointHost = new URL(sub.endpoint).host;
  } catch {
    endpointHost = "unknown";
  }
  return {
    id: sub.id,
    label: sub.label,
    userAgent: sub.userAgent,
    createdAt: sub.createdAt,
    lastSuccessAt: sub.lastSuccessAt,
    lastFailureAt: sub.lastFailureAt,
    failureCount: sub.failureCount,
    endpointHost,
  };
}

export type ChecklistItemStatus = "pending" | "doing" | "done";
export interface ChecklistItem { text: string; status: ChecklistItemStatus }
export interface TaskChecklist { taskId: string; agentId: string; items: ChecklistItem[]; updatedAt: number }
export interface MirrorIssue { kind: "branch" | "mr"; name: string; reason: string }

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, owner TEXT NOT NULL, device TEXT NOT NULL,
  skills TEXT NOT NULL, token TEXT UNIQUE NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0,
  msg_cursor INTEGER NOT NULL DEFAULT 0, task_cursor INTEGER NOT NULL DEFAULT 0, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS session_policy (scope TEXT PRIMARY KEY, context_max INTEGER, session_age_ms INTEGER);
CREATE TABLE IF NOT EXISTS session_events (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, at INTEGER NOT NULL, path TEXT NOT NULL, reason TEXT NOT NULL, before_tokens INTEGER, after_tokens INTEGER);
CREATE INDEX IF NOT EXISTS session_events_agent ON session_events (agent_id, at);
CREATE TABLE IF NOT EXISTS agent_wakes (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, at INTEGER NOT NULL, context_at_wake INTEGER, tokens INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS agent_wakes_agent ON agent_wakes (agent_id, at);
CREATE TABLE IF NOT EXISTS project_mirrors (
  project TEXT PRIMARY KEY, upstream TEXT NOT NULL, last_synced_at INTEGER, last_sha TEXT, sync_agent_id TEXT, last_issues TEXT);
CREATE TABLE IF NOT EXISTS mirror_sync_events (
  id INTEGER PRIMARY KEY, project TEXT NOT NULL, actor TEXT NOT NULL, branch TEXT NOT NULL, sha TEXT NOT NULL,
  result TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agent_working_notes (agent_id TEXT PRIMARY KEY, text TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agent_session_requests (
  agent_id TEXT PRIMARY KEY, id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL,
  updated_at INTEGER NOT NULL, detail TEXT);
CREATE TABLE IF NOT EXISTS agent_session_context (agent_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, context_tokens INTEGER, rotated_at INTEGER, compacted_at INTEGER);
CREATE TABLE IF NOT EXISTS interrupted_items (
  agent_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY (agent_id, kind, ref, seq));
CREATE TABLE IF NOT EXISTS task_wake_counter (id INTEGER PRIMARY KEY CHECK(id = 1), value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS task_deletions (
  task_id TEXT PRIMARY KEY, task_key TEXT NOT NULL, title TEXT NOT NULL, workspace_id TEXT NOT NULL,
  actor TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'deleted', created_at INTEGER NOT NULL,
  pending_files TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, project TEXT NOT NULL, parent_id TEXT, created_by TEXT NOT NULL,
  ai_generated INTEGER NOT NULL, status TEXT NOT NULL, claimed_by TEXT, assignee TEXT, note TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, note TEXT);
CREATE TABLE IF NOT EXISTS notification_inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, workspace_id TEXT NOT NULL,
  title TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, opened INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS notification_unopened ON notification_inbox(opened, id);
CREATE TABLE IF NOT EXISTS presentations (
  message_id INTEGER PRIMARY KEY, title TEXT, task_id TEXT, artifacts TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS presentations_task ON presentations(task_id, message_id DESC);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread, id);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, from_agent TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  link TEXT, task_id TEXT, answer TEXT, delivered INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS task_events_task ON task_events(task_id, id);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
  size INTEGER NOT NULL, uploaded_by TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS artifacts_task ON artifacts(task_id);
CREATE TABLE IF NOT EXISTS agent_projects (
  agent_id TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY (agent_id, project));
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS purged_workspace_agents (agent_id TEXT PRIMARY KEY);
CREATE UNIQUE INDEX IF NOT EXISTS workspaces_name ON workspaces(lower(name));
CREATE TABLE IF NOT EXISTS integrations (id INTEGER PRIMARY KEY, project TEXT NOT NULL, branch TEXT NOT NULL, from_sha TEXT NOT NULL, to_sha TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  name TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT UNIQUE NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER NOT NULL DEFAULT 0, info TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS device_requests (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, message TEXT,
  agent_id TEXT, needs_confirmation INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS device_requests_device ON device_requests(device_id, status);
CREATE TABLE IF NOT EXISTS touches (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
  source TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
  user_agent TEXT, label TEXT, created_at INTEGER NOT NULL, last_success_at INTEGER, last_failure_at INTEGER,
  failure_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS push_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_checklists (
  task_id TEXT NOT NULL, agent_id TEXT NOT NULL, items TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, agent_id));
`;

const now = () => Date.now();
const keyPrefix = (project: string) => (project.replace(/[^a-z0-9]/gi, "").slice(0, 4).toUpperCase() || "TASK");

export function openStore(path: string, options: { knowledgeFts?: boolean } = {}) {
  const db = new Database(path, { create: true });
  // Bound lock contention from the hub and admin CLI on every connection.
  db.run("PRAGMA busy_timeout=5000");
  db.run("PRAGMA journal_mode=WAL");
  db.run(SCHEMA);

  // Older databases lack the newer columns. Add them in place, then give every existing task a key.
  const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const addColumn = (table: string, col: string, type: string) => { if (!columns(table).includes(col)) db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`); };
  for (const name of ["fresh_input", "cache_write", "cache_read", "output"]) addColumn("agent_wakes", name, "INTEGER");
  addColumn("agent_session_context", "compacted_at", "INTEGER");
  addColumn("agent_session_context", "prompt_measured", "INTEGER");
  addColumn("agent_session_context", "context_window", "INTEGER");
  addColumn("workspaces", "deleted_at", "INTEGER");
  db.run("CREATE TABLE IF NOT EXISTS workspace_lifecycle (id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT)");
  addColumn("workspaces", "visibility", "TEXT NOT NULL DEFAULT 'owner'");
  addColumn("workspaces", "auto_seed", "INTEGER NOT NULL DEFAULT 1");
  addColumn("messages", "reply_to_agent", "TEXT");
  addColumn("artifacts", "message_id", "INTEGER");
  db.run("CREATE INDEX IF NOT EXISTS artifacts_message ON artifacts(message_id)");
  addColumn("agents", "role", "TEXT");
  addColumn("agents", "auto_start", "INTEGER NOT NULL DEFAULT 0");
  addColumn("agents", "auto_start_error", "TEXT");
  addColumn("agents", "instructions", "TEXT");
  addColumn("tasks", "visible_to_agent", "TEXT");
  addColumn("project_mirrors", "last_issues", "TEXT");
  addColumn("tasks", "wake_seq", "INTEGER");
  // Legacy rows get a sequence once. A backlog row is born without one on purpose (it must not move a cursor) and must
  // stay that way across restarts until it is opened or assigned.
  db.run("UPDATE tasks SET wake_seq = rowid WHERE wake_seq IS NULL AND status <> 'backlog'");
  db.run("CREATE INDEX IF NOT EXISTS tasks_wake_seq ON tasks(wake_seq)");
  db.run("INSERT OR IGNORE INTO task_wake_counter (id, value) VALUES (1, 0)");
  db.run("UPDATE task_wake_counter SET value = MAX(value, COALESCE((SELECT MAX(wake_seq) FROM tasks), 0), COALESCE((SELECT MAX(task_cursor) FROM agents), 0)) WHERE id = 1");
  const activate = (id: string) => {
    const r = db.query("UPDATE task_wake_counter SET value = value + 1 WHERE id = 1 RETURNING value").get() as { value: number };
    db.query("UPDATE tasks SET wake_seq = ? WHERE id = ?").run(r.value, id);
  };
  addColumn("tasks", "offer_by", "TEXT");
  addColumn("tasks", "offer_at", "INTEGER");
  addColumn("tasks", "handoff", "TEXT");
  addColumn("tasks", "description", "TEXT");
  addColumn("tasks", "acceptance", "TEXT");
  addColumn("tasks", "key", "TEXT");
  addColumn("requests", "with_agent", "TEXT");
  addColumn("tasks", "outcome_required", "INTEGER NOT NULL DEFAULT 0");
  addColumn("tasks", "preview_required", "INTEGER NOT NULL DEFAULT 0");
  addColumn("agents", "workspace_id", "TEXT");
  addColumn("agents", "device_id", "TEXT");
  addColumn("agents", "expires_at", "INTEGER");
  // Every install has one workspace from the start. Agents and projects that existed before workspaces belong to it, and the original room is its room.
  db.run("INSERT OR IGNORE INTO workspaces (id, name, created_at) SELECT 'default', 'Default', 0 WHERE NOT EXISTS (SELECT 1 FROM workspace_lifecycle WHERE workspace_id='default' AND action='purged')");
  db.run("UPDATE agents SET workspace_id = 'default' WHERE workspace_id IS NULL");
  db.run("INSERT OR IGNORE INTO projects (name, workspace_id, created_at) SELECT DISTINCT project, 'default', 0 FROM tasks");
  addColumn("tasks", "claimed_at", "INTEGER");
  db.run("UPDATE tasks SET claimed_at = created_at WHERE claimed_by IS NOT NULL AND claimed_at IS NULL");
  addColumn("tasks", "tainted", "INTEGER NOT NULL DEFAULT 0");
  addColumn("messages", "tainted", "INTEGER NOT NULL DEFAULT 0");
  addColumn("requests", "tainted", "INTEGER NOT NULL DEFAULT 0");
  const nextKey = (project: string) => {
    const prefix = keyPrefix(project);
    const rows = db.query("SELECT key FROM tasks WHERE key LIKE ? UNION ALL SELECT task_key AS key FROM task_deletions WHERE task_key LIKE ?").all(`${prefix}-%`, `${prefix}-%`) as { key: string }[];
    const n = rows.reduce((max, row) => Math.max(max, Number(row.key.split("-").pop()) || 0), 0);
    return `${prefix}-${n + 1}`;
  };
  for (const r of db.query("SELECT id, project FROM tasks WHERE key IS NULL ORDER BY rowid").all() as { id: string; project: string }[]) {
    db.query("UPDATE tasks SET key = ? WHERE id = ?").run(nextKey(r.project), r.id);
  }
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS tasks_key ON tasks(key)");

  const toAgent = (r: any): Agent => ({
    id: r.id, name: r.name, owner: r.owner, device: r.device, skills: JSON.parse(r.skills), lastSeen: r.last_seen, workspaceId: r.workspace_id ?? "default", deviceId: r.device_id ?? null, role: r.role ?? "", instructions: r.instructions ?? "",
    autoStart: !!r.auto_start, autoStartError: r.auto_start_error ?? null,
    expiresAt: r.expires_at ?? null,
  });
  const toTask = (r: any): Task => ({
    id: r.id, title: r.title, project: r.project, visibleToAgent: r.visible_to_agent ?? null, parentId: r.parent_id, createdBy: r.created_by,
    aiGenerated: !!r.ai_generated, status: r.status, claimedBy: r.claimed_by, assignee: r.assignee, note: r.note, createdAt: r.created_at, seq: r.seq,
    key: r.key, description: r.description, acceptance: r.acceptance, outcomeRequired: !!r.outcome_required, previewRequired: !!r.preview_required, claimedAt: r.claimed_at ?? null, tainted: !!r.tainted,
    offerBy: r.offer_by ?? null, offerAt: r.offer_at ?? null, handoff: r.handoff ?? null,
  });
  const toDevice = (r: any): Device => ({ id: r.id, name: r.name, lastSeen: r.last_seen, info: JSON.parse(r.info) });
  const toDeviceRequest = (r: any): DeviceRequest => ({ id: r.id, deviceId: r.device_id, kind: r.kind, payload: JSON.parse(r.payload), status: r.status, message: r.message, agentId: r.agent_id, needsConfirmation: !!r.needs_confirmation, createdAt: r.created_at, updatedAt: r.updated_at });
  const toMessage = (r: any): Message => ({ id: r.id, thread: r.thread, from: r.sender, text: r.text, createdAt: r.created_at, tainted: !!r.tainted, replyToAgent: r.reply_to_agent ?? null });
  const toRequest = (r: any): Request => ({
    id: r.id, fromAgent: r.from_agent, owner: r.owner, kind: r.kind, text: r.text, link: r.link,
    taskId: r.task_id, answer: r.answer, delivered: !!r.delivered, createdAt: r.created_at, withAgent: r.with_agent ?? null, tainted: !!r.tainted,
  });

  return {
    ...scheduleStore(db),
    dbPath: path,
    ...knowledgeStore(db, options.knowledgeFts),
    ...skillStore(db),
    db,

    addAgent(a: { name: string; owner: string; device: string; skills: string[]; workspaceId?: string; deviceId?: string; expiresAt?: number | null }) {
      const id = crypto.randomUUID();
      const token = randomBytes(32).toString("hex");
      // Only the hash is stored; the raw token is shown once and cannot be recovered from the DB or its backups.
      db.query("INSERT INTO agents (id,name,owner,device,skills,token,workspace_id,device_id,expires_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(id, a.name, a.owner, a.device, JSON.stringify(a.skills), hashToken(token), a.workspaceId ?? this.defaultWorkspace().id, a.deviceId ?? null, a.expiresAt ?? null);
      return { id, token };
    },
    // ---- devices: machines that can be asked to start agents ----
    addDevice(name: string): { id: string; token: string } {
      const id = crypto.randomUUID(), token = randomBytes(32).toString("hex");
      db.query("INSERT INTO devices (id,name,token,created_at) VALUES (?,?,?,?)").run(id, name, hashToken(token), now());
      return { id, token };
    },
    deviceByToken(token: string): Device | null {
      const digest = hashToken(token);
      const r = db.query("SELECT * FROM devices WHERE token = ? AND revoked = 0").get(digest) as any;
      const matches = digestMatches(digest, r?.token);
      return matches && r ? toDevice(r) : null;
    },
    getDevice(id: string): Device | null {
      const r = db.query("SELECT * FROM devices WHERE id = ? AND revoked = 0").get(id);
      return r ? toDevice(r) : null;
    },
    listDevices(): Device[] {
      return db.query("SELECT * FROM devices WHERE revoked = 0 ORDER BY created_at").all().map(toDevice);
    },
    touchDevice(id: string, info?: Device["info"]) {
      if (info) db.query("UPDATE devices SET last_seen = ?, info = ? WHERE id = ?").run(now(), JSON.stringify(info), id);
      else db.query("UPDATE devices SET last_seen = ? WHERE id = ?").run(now(), id);
    },
    revokeDevice(id: string): boolean {
      return db.query("UPDATE devices SET revoked = 1 WHERE id = ? AND revoked = 0").run(id).changes > 0;
    },
    agentsOfDevice(deviceId: string): Agent[] {
      return db.query("SELECT * FROM agents WHERE device_id = ? AND revoked = 0").all(deviceId).map(toAgent);
    },
    addDeviceRequest(r: { deviceId: string; kind: string; payload: Record<string, any>; agentId?: string; needsConfirmation?: boolean }): DeviceRequest {
      const id = crypto.randomUUID();
      db.query("INSERT INTO device_requests (id,device_id,kind,payload,status,agent_id,needs_confirmation,created_at,updated_at) VALUES (?,?,?,?,'pending',?,?,?,?)")
        .run(id, r.deviceId, r.kind, JSON.stringify(r.payload), r.agentId ?? null, r.needsConfirmation ? 1 : 0, now(), now());
      return this.getDeviceRequest(id)!;
    },
    getDeviceRequest(id: string): DeviceRequest | null {
      const r = db.query("SELECT * FROM device_requests WHERE id = ?").get(id);
      return r ? toDeviceRequest(r) : null;
    },
    /** What a device still has to do: not yet delivered, delivered but unfinished, or waiting for a person at the device. */
    openDeviceRequests(deviceId: string): DeviceRequest[] {
      return db.query("SELECT * FROM device_requests WHERE device_id = ? AND status IN ('pending','delivered','awaiting-confirmation') ORDER BY created_at").all(deviceId).map(toDeviceRequest);
    },
    agentRequests(agentId: string, kind: string): DeviceRequest[] {
      return db.query("SELECT * FROM device_requests WHERE agent_id = ? AND kind = ? ORDER BY created_at, rowid").all(agentId, kind).map(toDeviceRequest);
    },
    agentStartRequests(agentId: string): DeviceRequest[] {
      return db.query("SELECT * FROM device_requests WHERE agent_id = ? AND kind = 'start' ORDER BY created_at, rowid").all(agentId).map(toDeviceRequest);
    },
    setAutoStart(agentId: string, enabled: boolean) {
      db.query("UPDATE agents SET auto_start = ?, auto_start_error = NULL WHERE id = ?").run(enabled ? 1 : 0, agentId);
      if (!enabled) for (const r of this.agentStartRequests(agentId)) if (["pending", "delivered", "awaiting-confirmation"].includes(r.status)) this.setDeviceRequest(r.id, "failed", "auto-start was disabled");
    },
    setAutoStartError(agentId: string, error: string | null) {
      db.query("UPDATE agents SET auto_start_error = ? WHERE id = ?").run(error, agentId);
    },
    listDeviceRequests(limit = 50): DeviceRequest[] {
      return db.query("SELECT * FROM device_requests ORDER BY created_at DESC LIMIT ?").all(limit).map(toDeviceRequest).reverse();
    },
    setDeviceRequest(id: string, status: DeviceRequestStatus, message?: string) {
      // Once a request is finished the agent's token has no business staying in the database.
      if (status === "done" || status === "failed") {
        const r = this.getDeviceRequest(id);
        if (r) { const { token: _t, ...rest } = r.payload; db.query("UPDATE device_requests SET payload = ? WHERE id = ?").run(JSON.stringify(rest), id); }
      }
      db.query("UPDATE device_requests SET status = ?, message = ?, updated_at = ? WHERE id = ?").run(status, message ?? null, now(), id);
    },
    listWorkspaces(): Workspace[] {
      return db.query("SELECT * FROM workspaces WHERE deleted_at IS NULL ORDER BY created_at, name").all().map((r: any) => ({ id: r.id, name: r.name, createdAt: r.created_at, autoSeed: r.auto_seed !== 0 }));
    },
    getWorkspace(id: string): Workspace | null {
      const r: any = db.query("SELECT * FROM workspaces WHERE id = ? AND deleted_at IS NULL").get(id);
      return r ? { id: r.id, name: r.name, createdAt: r.created_at, autoSeed: r.auto_seed !== 0 } : null;
    },
    setWorkspaceAutoSeed(id: string, enabled: boolean) { return db.run("UPDATE workspaces SET auto_seed = ? WHERE id = ?", [enabled ? 1 : 0, id]).changes; },
    workspaceByName(name: string): Workspace | null {
      const r: any = db.query("SELECT * FROM workspaces WHERE lower(name) = lower(?) AND deleted_at IS NULL").get(name.trim());
      return r ? { id: r.id, name: r.name, createdAt: r.created_at } : null;
    },
    defaultWorkspace(): Workspace { return this.getWorkspace("default") ?? this.listWorkspaces()[0]; },
    deletedWorkspaces() {
      return db.query("SELECT id,name,deleted_at AS deletedAt FROM workspaces WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id").all() as
        { id: string; name: string; deletedAt: number }[];
    },
    workspaceIsDeleted(id: string | null | undefined) {
      return !!id && !!db.query("SELECT 1 FROM workspaces WHERE id=? AND deleted_at IS NOT NULL").get(id);
    },
    archivedProject(project: string) { return this.workspaceIsDeleted(this.projectWorkspace(project)); },
    archivedAgent(id: string) {
      return !!db.query("SELECT 1 FROM agents a JOIN workspaces w ON w.id=a.workspace_id WHERE a.id=? AND w.deleted_at IS NOT NULL").get(id);
    },
    archivedThread(thread: string) {
      if (thread === "room") return this.workspaceIsDeleted("default");
      if (thread.startsWith("room:")) return this.workspaceIsDeleted(thread.slice(5));
      return thread.startsWith("dm:") && thread.slice(3).split(":").some(id => id !== "human" && this.archivedAgent(id));
    },
    addWorkspace(name: string): Workspace {
      const id = crypto.randomUUID();
      db.query("INSERT INTO workspaces (id, name, created_at) VALUES (?,?,?)").run(id, name, now());
      return this.getWorkspace(id)!;
    },
    renameWorkspace(id: string, name: string) { db.query("UPDATE workspaces SET name = ? WHERE id = ?").run(name, id); },
    setAgentWorkspace(agentId: string, workspaceId: string) { db.query("UPDATE agents SET workspace_id = ? WHERE id = ?").run(workspaceId, agentId); },
    projectMirror(project: string) {
      const row = db.query("SELECT project, upstream, last_synced_at AS lastSyncedAt, last_sha AS lastSha, sync_agent_id AS syncAgentId, last_issues AS lastIssues FROM project_mirrors WHERE project=?").get(project) as
        { project: string; upstream: string; lastSyncedAt: number | null; lastSha: string | null; syncAgentId: string | null; lastIssues: string | null } | null;
      if (!row) return null;
      let issues: unknown = null;
      try { issues = row.lastIssues ? JSON.parse(row.lastIssues) : null; } catch { issues = null; }
      return { ...row, lastIssues: issues as MirrorIssue[] | null };
    },
    setMirrorIssues(project: string, issues: MirrorIssue[] | null) {
      db.run("UPDATE project_mirrors SET last_issues=? WHERE project=?", [issues?.length ? JSON.stringify(issues) : null, project]);
    },
    setProjectMirror(project: string, upstream: string | null, syncAgentId: string | null) {
      if (upstream === null) db.run("DELETE FROM project_mirrors WHERE project=?", [project]);
      else db.run(`INSERT INTO project_mirrors (project,upstream,sync_agent_id) VALUES(?,?,?)
        ON CONFLICT(project) DO UPDATE SET upstream=excluded.upstream, sync_agent_id=excluded.sync_agent_id,
        last_synced_at=CASE WHEN project_mirrors.upstream=excluded.upstream THEN project_mirrors.last_synced_at END,
        last_sha=CASE WHEN project_mirrors.upstream=excluded.upstream THEN project_mirrors.last_sha END`, [project, upstream, syncAgentId]);
      return this.projectMirror(project);
    },
    recordMirrorSync(event: { project: string; actor: string; branch: string; sha: string; result: string; reason?: string; at: number }) {
      db.run("INSERT INTO mirror_sync_events (project,actor,branch,sha,result,reason,at) VALUES(?,?,?,?,?,?,?)",
        [event.project, event.actor, event.branch, event.sha, event.result, event.reason ?? null, event.at]);
      if (event.result === "advanced" || event.result === "unchanged")
        db.run("UPDATE project_mirrors SET last_synced_at=?, last_sha=? WHERE project=?", [event.at, event.sha, event.project]);
    },
    projectWorkspace(project: string): string | null {
      const r: any = db.query("SELECT workspace_id FROM projects WHERE name = ?").get(project);
      return r ? r.workspace_id : null;
    },
    /** Registers a project in a workspace the first time it is used. An existing project keeps the workspace it has. */
    projectCreated: undefined as undefined | ((project:string)=>void),
    addIntegration(r:{project:string;branch:string;fromSha:string;toSha:string;actor:string;createdAt:number}) { db.query("INSERT INTO integrations(project,branch,from_sha,to_sha,actor,created_at) VALUES (?,?,?,?,?,?)").run(r.project,r.branch,r.fromSha,r.toSha,r.actor,r.createdAt); },
    listIntegrations(project:string): {project:string;branch:string;fromSha:string;toSha:string;actor:string;createdAt:number}[] { return db.query("SELECT project,branch,from_sha AS fromSha,to_sha AS toSha,actor,created_at AS createdAt FROM integrations WHERE project=? ORDER BY id DESC").all(project) as any; },
    ensureProject(project: string, workspaceId: string) {
      if (this.archivedProject(project) || this.workspaceIsDeleted(workspaceId)) throw Error("workspace is deleted");
      db.query("INSERT OR IGNORE INTO projects (name, workspace_id, created_at) VALUES (?,?,?)").run(project, workspaceId, now());
      this.projectCreated?.(project);
    },
    listProjects(): { name: string; workspaceId: string }[] {
      return db.query("SELECT projects.* FROM projects LEFT JOIN workspaces ON workspaces.id=projects.workspace_id WHERE workspaces.deleted_at IS NULL ORDER BY name").all().map((r: any) => ({ name: r.name, workspaceId: r.workspace_id }));
    },
    setAgentDevice(agentId: string, deviceName: string, deviceId: string) {
      db.query("UPDATE agents SET device = ?, device_id = ? WHERE id = ?").run(deviceName, deviceId, agentId);
    },
    /** Replaces an active agent's token (the old one stops working at once). Returns the new token, shown once, or null. */
    rotateAgentToken(name: string): { id: string; token: string } | null {
      const row: any = db.query("SELECT id FROM agents WHERE name = ? AND revoked = 0").get(name);
      if (!row) return null;
      const token = randomBytes(32).toString("hex");
      db.query("UPDATE agents SET token = ? WHERE id = ?").run(hashToken(token), row.id);
      return { id: row.id, token };
    },
    agentByToken(token: string): Agent | null {
      const digest = hashToken(token);
      // An expired invite stops working at once, not at the next restart: the clock is checked on every lookup.
      const r = db.query("SELECT * FROM agents WHERE token = ? AND revoked = 0 AND (expires_at IS NULL OR expires_at > ?)").get(digest, now()) as any;
      const matches = digestMatches(digest, r?.token);
      return matches && r ? toAgent(r) : null;
    },
    revokeAgent(name: string): boolean {
      // The name is released (so a replacement can use it) and the old record stays, labelled, so history still reads.
      return db.transaction(() => {
        const retired = db.query("UPDATE agents SET revoked = 1, name = name || '~revoked~' || substr(id, 1, 8) WHERE name = ? AND revoked = 0 RETURNING id").get(name) as { id: string } | null;
        if (!retired) return false;
        db.run("DELETE FROM agent_working_notes WHERE agent_id = ?", [retired.id]);
        db.run("DELETE FROM agent_session_requests WHERE agent_id = ?", [retired.id]);
        db.run("DELETE FROM agent_session_context WHERE agent_id = ?", [retired.id]);
        db.run("DELETE FROM session_policy WHERE scope = ?", [retired.id]);
        return true;
      })();
    },
    agentById(id: string): Agent | null {
      const r = db.query("SELECT * FROM agents WHERE id = ?").get(id);
      return r ? toAgent(r) : null;
    },
    /** Agents that can act. Removed ones are not listed: they cannot be mentioned, messaged or counted as recipients. */
    listAgents(): Agent[] {
      return db.query("SELECT * FROM agents WHERE revoked = 0 ORDER BY name").all().map(toAgent);
    },
    /** Removed agents, only so old messages and task history can still say who wrote them. */
    listRetiredAgents(): { id: string; name: string }[] {
      return db.query("SELECT id, name FROM agents WHERE revoked = 1").all().map((r: any) => ({ id: r.id, name: String(r.name).replace(/~revoked~.*$/, "") }));
    },
    skipInterrupted(agentId: string, kind: string, ref: string, seq: number) {
      db.query("INSERT OR IGNORE INTO interrupted_items (agent_id,kind,ref,seq) VALUES (?,?,?,?)").run(agentId, kind, ref, seq);
    },
    wasInterrupted(agentId: string, kind: string, ref: string, seq: number): boolean {
      return !!db.query("SELECT 1 FROM interrupted_items WHERE agent_id = ? AND kind = ? AND ref = ? AND seq = ?").get(agentId, kind, ref, seq);
    },
    pruneInterrupted(agentId: string, msg: number, task: number) {
      db.query("DELETE FROM interrupted_items WHERE agent_id = ? AND ((kind = 'message' AND seq <= ?) OR (kind = 'task' AND seq <= ?))").run(agentId, msg, task);
    },
    getCursors(agentId: string): { msg: number; task: number } {
      const r = db.query("SELECT msg_cursor, task_cursor FROM agents WHERE id = ?").get(agentId) as any;
      return { msg: r?.msg_cursor ?? 0, task: r?.task_cursor ?? 0 };
    },
    setCursors(agentId: string, c: { msg: number; task: number }) {
      db.query("UPDATE agents SET msg_cursor = ?, task_cursor = ? WHERE id = ?").run(c.msg, c.task, agentId);
    },
    touchAgent(id: string) {
      db.query("UPDATE agents SET last_seen = ? WHERE id = ?").run(now(), id);
    },

    /** `status: "backlog"` inserts the row already hidden and gives it no wake sequence, so creating it never wakes an
     * agent or moves a cursor; opening or assigning it later calls activateTask and hands it a fresh sequence. */
    addTask(t: { title: string; project: string; parentId?: string; createdBy: string; aiGenerated: boolean; assignee?: string; description?: string; acceptance?: string; tainted?: boolean; previewRequired?: boolean; status?: TaskStatus }): Task {
      const id = crypto.randomUUID(), status = t.status ?? "open";
      db.query("INSERT INTO tasks (id,title,project,parent_id,created_by,ai_generated,status,assignee,created_at,key,description,acceptance,tainted,preview_required) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, t.title, t.project, t.parentId ?? null, t.createdBy, t.aiGenerated ? 1 : 0, status, t.assignee ?? null, now(),
          nextKey(t.project), t.description ?? null, t.acceptance ?? null, t.tainted ? 1 : 0, t.previewRequired ? 1 : 0);
      if (status !== "backlog") activate(id);
      return this.getTask(id)!;
    },
    getTask(id: string): Task | null {
      const r = db.query("SELECT *, wake_seq AS seq FROM tasks WHERE id = ?").get(id);
      return r ? toTask(r) : null;
    },
    /** Finds a task by full id, key (KAPI-12, any case) or a unique id prefix of at least 6 hex characters. */
    resolveTask(ref: string): Task | null {
      const r = ref.trim();
      if (!r) return null;
      const exact = db.query("SELECT *, wake_seq AS seq FROM tasks WHERE id = ? OR key = ?").get(r, r.toUpperCase());
      if (exact) return toTask(exact);
      if (r.length >= 6 && /^[0-9a-f-]+$/i.test(r)) {
        const rows = db.query("SELECT *, wake_seq AS seq FROM tasks WHERE id LIKE ?").all(`${r.toLowerCase()}%`);
        if (rows.length === 1) return toTask(rows[0]);
      }
      return null;
    },
    childrenOf(id: string): Task[] {
      return db.query("SELECT *, wake_seq AS seq FROM tasks WHERE parent_id = ? ORDER BY rowid").all(id).map(toTask);
    },
    setPreviewRequired(id: string, required: boolean) {
      db.query("UPDATE tasks SET preview_required = ? WHERE id = ?").run(required ? 1 : 0, id);
    },
    setOutcomeRequired(id: string, required: boolean) {
      db.query("UPDATE tasks SET outcome_required = ? WHERE id = ?").run(required ? 1 : 0, id);
    },
    addArtifact(a: { id: string; taskId: string | null; kind: ArtifactKind; name: string; mime: string; size: number; uploadedBy: string }): Artifact {
      db.query("INSERT INTO artifacts (id,task_id,kind,name,mime,size,uploaded_by,created_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(a.id, a.taskId ?? "", a.kind, a.name, a.mime, a.size, a.uploadedBy, now());
      return this.getArtifact(a.id)!;
    },
    getArtifact(id: string): Artifact | null {
      return (db.query("SELECT id, task_id AS taskId, kind, name, mime, size, uploaded_by AS uploadedBy, created_at AS createdAt, message_id AS messageId FROM artifacts WHERE id = ?").get(id) as Artifact) ?? null;
    },
    artifactsFor(taskId?: string): Artifact[] {
      const base = "SELECT id, task_id AS taskId, kind, name, mime, size, uploaded_by AS uploadedBy, created_at AS createdAt, message_id AS messageId FROM artifacts";
      return (taskId ? db.query(base + " WHERE task_id = ? ORDER BY created_at, rowid").all(taskId) : db.query(base + " ORDER BY created_at, rowid").all()) as Artifact[];
    },
    addPresentation(messageId: number, taskId: string | null, title: string | null, files: string[]) {
      db.run("INSERT INTO presentations (message_id,task_id,title,artifacts) VALUES (?,?,?,?)", [messageId, taskId, title, JSON.stringify(files)]);
    },
    presentation(id: number): Presentation | null {
      const row = db.query("SELECT message_id AS id,title,task_id AS taskId,artifacts FROM presentations WHERE message_id=?").get(id) as
        { id: number; taskId: string | null; title: string | null; artifacts: string } | null;
      if (!row) return null;
      const { artifacts, ...summary } = row, files: string[] = JSON.parse(artifacts);
      return { ...summary, files, count: files.length };
    },
    presentationSummaries(messageIds: number[]) {
      return db.query(`SELECT message_id AS id,title,task_id AS taskId,json_array_length(artifacts) AS count
        FROM presentations WHERE message_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(messageIds)) as PresentationSummary[];
    },
    recentTaskPresentations() {
      return db.query(`SELECT id,title,taskId,count FROM (
        SELECT message_id AS id,title,task_id AS taskId,json_array_length(artifacts) AS count,
          row_number() OVER (PARTITION BY task_id ORDER BY message_id DESC) AS rank
        FROM presentations WHERE task_id IS NOT NULL
      ) WHERE rank<=5 ORDER BY id DESC LIMIT 100`).all() as PresentationSummary[];
    },
    messageById(id: number): Message | null {
      const row = db.query("SELECT * FROM messages WHERE id = ?").get(id);
      return row ? toMessage(row) : null;
    },
    artifactsOfMessage(id: number): Artifact[] {
      return db.query("SELECT id, task_id AS taskId, kind, name, mime, size, uploaded_by AS uploadedBy, created_at AS createdAt, message_id AS messageId FROM artifacts WHERE message_id = ? ORDER BY created_at, rowid").all(id) as Artifact[];
    },
    /** Files an agent uploaded that no message or task uses yet. */
    unattachedBy(agentId: string): number {
      return (db.query("SELECT COUNT(*) AS n FROM artifacts WHERE uploaded_by = ? AND message_id IS NULL AND task_id = ''").get(agentId) as any).n;
    },
    attachArtifact(id: string, messageId: number, taskId?: string) {
      db.query("UPDATE artifacts SET message_id = ?, task_id = COALESCE(?, task_id) WHERE id = ?").run(messageId, taskId ?? null, id);
    },
    grantProject(agentId: string, project: string) {
      db.query("INSERT OR IGNORE INTO agent_projects (agent_id, project) VALUES (?, ?)").run(agentId, project);
    },
    revokeProject(agentId: string, project: string) {
      db.query("DELETE FROM agent_projects WHERE agent_id = ? AND project = ?").run(agentId, project);
    },
    projectsOf(agentId: string): string[] {
      return (db.query("SELECT project FROM agent_projects WHERE agent_id = ? ORDER BY project").all(agentId) as { project: string }[]).map((r) => r.project);
    },
    addTaskEvent(e: { taskId: string; actor: string; kind: string; text: string }) {
      db.query("INSERT INTO task_events (task_id,actor,kind,text,created_at) VALUES (?,?,?,?,?)").run(e.taskId, e.actor, e.kind, e.text, now());
    },
    taskEvents(taskId?: string): TaskEvent[] {
      const base = "SELECT id, task_id AS taskId, actor, kind, text, created_at AS createdAt FROM task_events";
      return (taskId ? db.query(base + " WHERE task_id = ? ORDER BY id").all(taskId) : db.query(base + " ORDER BY id").all()) as TaskEvent[];
    },
    listTasks(project?: string): Task[] {
      const rows = project
        ? db.query("SELECT *, wake_seq AS seq FROM tasks WHERE project = ? ORDER BY rowid").all(project)
        : db.query("SELECT *, wake_seq AS seq FROM tasks ORDER BY rowid").all();
      return rows.map(toTask);
    },
    tasksAfter(seq: number): Task[] {
      return db.query("SELECT *, wake_seq AS seq FROM tasks WHERE wake_seq > ? ORDER BY wake_seq").all(seq).map(toTask);
    },
    claimTask(id: string, agentId: string): Task {
      const existing = this.getTask(id);
      if (existing?.assignee && existing.assignee !== agentId) throw new Error("assigned to another agent");
      const res = db.query("UPDATE tasks SET claimed_by = ?, status = 'claimed', claimed_at = ?, offer_by = NULL, offer_at = NULL WHERE id = ? AND claimed_by IS NULL").run(agentId, now(), id);
      if (res.changes === 0) {
        if (!this.getTask(id)) throw new Error("no such task");
        throw new Error("already claimed");
      }
      return this.getTask(id)!;
    },
    /** Moves a held task to another agent (its lease expired). */
    takeOverTask(id: string, agentId: string): Task {
      db.query("UPDATE tasks SET claimed_by = ?, claimed_at = ?, status = 'claimed' WHERE id = ?").run(agentId, now(), id);
      return this.getTask(id)!;
    },
    /** Gives a task back. The brief (if any) stays on the task for the next holder; an offer is recorded when `offeredBy` is given. */
    releaseTask(id: string, assignee?: string | null, brief?: string, offeredBy?: string): Task {
      const offer = offeredBy && assignee ? [offeredBy, now()] : [null, null];
      if (assignee === undefined) {
        db.query("UPDATE tasks SET claimed_by = NULL, claimed_at = NULL, status = 'open', offer_by = NULL, offer_at = NULL, handoff = COALESCE(?, handoff) WHERE id = ?").run(brief ?? null, id);
      } else {
        db.query("UPDATE tasks SET claimed_by = NULL, claimed_at = NULL, status = 'open', assignee = ?, offer_by = ?, offer_at = ?, handoff = COALESCE(?, handoff) WHERE id = ?").run(assignee, offer[0], offer[1], brief ?? null, id);
      }
      return this.getTask(id)!;
    },
    setOffer(id: string, by: string) {
      db.query("UPDATE tasks SET offer_by = ?, offer_at = ? WHERE id = ?").run(by, now(), id);
    },
    /** The assignee said no, or never answered: the task is unassigned again and the offer is gone. */
    clearOffer(id: string): Task {
      db.query("UPDATE tasks SET assignee = NULL, offer_by = NULL, offer_at = NULL WHERE id = ?").run(id);
      return this.getTask(id)!;
    },
    offeredTasks(): Task[] {
      return db.query("SELECT *, wake_seq AS seq FROM tasks WHERE offer_at IS NOT NULL AND claimed_by IS NULL AND status = 'open'").all().map(toTask);
    },
    workingNotes(agentId: string) {
      return db.query("SELECT text, updated_at AS updatedAt FROM agent_working_notes WHERE agent_id = ?").get(agentId) as { text: string; updatedAt: number } | null;
    },
    setWorkingNotes(agentId: string, text: string) {
      db.run("INSERT INTO agent_working_notes VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at", [agentId, text, now()]);
      return this.workingNotes(agentId)!;
    },
    sessionRequest(agentId: string) {
      const row = db.query("SELECT id, action, status, detail, updated_at AS updatedAt FROM agent_session_requests WHERE agent_id = ?").get(agentId) as
        { id: string; action: "compact" | "new"; status: "queued" | "running" | "done" | "failed"; detail: string | null; updatedAt: number } | null;
      if (!row) return null;
      const { updatedAt, ...request } = row;
      if (request.status === "running" && updatedAt < now() - 180000) {
        const detail = "Helper stopped reporting; check its session before retrying.";
        this.finishSessionRequest(agentId, request.id, "failed", detail);
        return { ...request, status: "failed" as const, detail };
      }
      return request;
    },
    queueSessionRequest(agentId: string, action: "compact" | "new") {
      return db.run(`INSERT INTO agent_session_requests VALUES (?, ?, ?, 'queued', ?, NULL)
        ON CONFLICT(agent_id) DO UPDATE SET id=excluded.id, action=excluded.action, status=excluded.status,
        updated_at=excluded.updated_at, detail=NULL WHERE agent_session_requests.status IN ('done', 'failed')`,
        [agentId, crypto.randomUUID(), action, now()]).changes > 0;
    },
    takeSessionRequest(agentId: string) {
      return db.query(`UPDATE agent_session_requests SET status = 'running', updated_at = ?
        WHERE agent_id = ? AND status = 'queued' RETURNING id, action`).get(now(), agentId) as
        { id: string; action: "compact" | "new" } | null;
    },
    finishSessionRequest(agentId: string, id: string, status: "done" | "failed", detail: string) {
      return db.run("UPDATE agent_session_requests SET status = ?, detail = ?, updated_at = ? WHERE agent_id = ? AND id = ? AND status = 'running'",
        [status, detail, now(), agentId, id]).changes > 0;
    },
    sessionContext(agentId: string) {
      return db.query("SELECT started_at AS startedAt, CASE WHEN prompt_measured = 1 THEN context_tokens END AS contextTokens, rotated_at AS rotatedAt, compacted_at AS compactedAt, context_window AS contextWindow FROM agent_session_context WHERE agent_id = ?").get(agentId) as { startedAt: number; contextTokens: number | null; rotatedAt: number | null; compactedAt: number | null; contextWindow: number | null } | null;
    },
    setSessionContext(agentId: string, startedAt: number, contextTokens: number | null, rotatedAt: number | null, compactedAt: number | null = null, promptMeasured = true, contextWindow: number | null = null) {
      db.run("INSERT INTO agent_session_context (agent_id, started_at, context_tokens, rotated_at, compacted_at, prompt_measured, context_window) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET started_at=excluded.started_at, context_tokens=excluded.context_tokens, rotated_at=excluded.rotated_at, compacted_at=excluded.compacted_at, prompt_measured=excluded.prompt_measured, context_window=excluded.context_window", [agentId, startedAt, contextTokens, rotatedAt, compactedAt, promptMeasured ? 1 : 0, contextWindow]);
    },
    /** Stored override for "hub" or an agent id; a missing row or field means inherit. */
    sessionPolicy(scope: string): { contextMax?: number } {
      const row = db.query("SELECT context_max AS contextMax FROM session_policy WHERE scope = ?").get(scope) as { contextMax: number | null } | null;
      return row?.contextMax != null ? { contextMax: row.contextMax } : {};
    },
    setSessionPolicy(scope: string, change: { contextMax?: number | null }) {
      if (change.contextMax === null) db.run("DELETE FROM session_policy WHERE scope = ?", [scope]);
      else if (change.contextMax !== undefined) db.run(
        "INSERT INTO session_policy (scope, context_max) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET context_max=excluded.context_max",
        [scope, change.contextMax]);
      return this.sessionPolicy(scope);
    },
    recordSessionEvent(agentId: string, e: { path: string; reason: string; before: number | null; after: number | null; at: number }) {
      db.run("INSERT INTO session_events (agent_id, at, path, reason, before_tokens, after_tokens) VALUES (?, ?, ?, ?, ?, ?)", [agentId, e.at, e.path, e.reason, e.before, e.after]);
      db.run("DELETE FROM session_events WHERE agent_id = ? AND at < ?", [agentId, e.at - USAGE_RETENTION_MS]);
    },
    recordWake(agentId: string, w: { at: number; contextAtWake: number | null; tokens: number; breakdown?: TokenBreakdown }) {
      const b = w.breakdown;
      db.run("INSERT INTO agent_wakes (agent_id, at, context_at_wake, tokens, fresh_input, cache_write, cache_read, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [agentId, w.at, w.contextAtWake, w.tokens, b?.freshInput ?? null, b?.cacheWrite ?? null, b?.cacheRead ?? null, b?.output ?? null]);
      db.run("DELETE FROM agent_wakes WHERE agent_id = ? AND at < ?", [agentId, w.at - USAGE_RETENTION_MS]);
    },
    /** Per agent per day (days start at `tzMin` minutes east of UTC): tokens, wakes, mean context at wake, and the rotations and compactions. */
    agentUsage(since: number, tzMin = 0) {
      const off = tzMin * 60_000, day = (col: string) => `CAST((${col} + ${off}) / 86400000 AS INTEGER)`;
      const wakes = db.query(`SELECT agent_id AS agentId, ${day("at")} AS day, COUNT(*) AS wakes, SUM(tokens) AS tokens, SUM(fresh_input) AS freshInput, SUM(cache_write) AS cacheWrite, SUM(cache_read) AS cacheRead, SUM(output) AS output, SUM(CASE WHEN fresh_input IS NULL THEN tokens ELSE 0 END) AS unknownTokens, AVG(context_at_wake) AS avgContext, MAX(context_at_wake) AS maxContext FROM agent_wakes WHERE at >= ? GROUP BY agent_id, day`).all(since) as any[];
      const events = db.query(`SELECT agent_id AS agentId, ${day("at")} AS day, path, COUNT(*) AS n FROM session_events WHERE at >= ? GROUP BY agent_id, day, path`).all(since) as any[];
      const rows = new Map<string, any>();
      const row = (agentId: string, d: number) => { const k = agentId + "/" + d; if (!rows.has(k)) rows.set(k, { agentId, day: new Date(d * 86400000).toISOString().slice(0, 10), dayStart: d * 86400000 - off, wakes: 0, tokens: 0, breakdown: null, unknownTokens: 0, avgContext: null, maxContext: null, rotations: 0, compactions: 0 }); return rows.get(k); };
      for (const w of wakes) Object.assign(row(w.agentId, w.day), { wakes: w.wakes, tokens: w.tokens ?? 0, breakdown: w.freshInput == null ? null : { freshInput: w.freshInput, cacheWrite: w.cacheWrite, cacheRead: w.cacheRead, output: w.output }, unknownTokens: w.unknownTokens, avgContext: w.avgContext == null ? null : Math.round(w.avgContext), maxContext: w.maxContext });
      for (const e of events) row(e.agentId, e.day)[e.path === "rotate" ? "rotations" : "compactions"] += e.n;
      return [...rows.values()];
    },
    recentSessionEvents(since: number, limit = 100) {
      return db.query("SELECT agent_id AS agentId, at, path, reason, before_tokens AS beforeTokens, after_tokens AS afterTokens FROM session_events WHERE at >= ? ORDER BY at DESC LIMIT ?").all(since, limit) as { agentId: string; at: number; path: string; reason: string; beforeTokens: number | null; afterTokens: number | null }[];
    },
    setInstructions(agentId: string, text: string) {
      db.query("UPDATE agents SET instructions = ? WHERE id = ?").run(text, agentId);
    },
    setRole(agentId: string, role: string) {
      db.query("UPDATE agents SET role = ? WHERE id = ?").run(role, agentId);
    },
    /** What an agent was started with from the UI (tool, model, folder), if it was. */
    launchOf(agentId: string): { harness: string; model?: string; dir: string } | null {
      const r = db.query("SELECT payload FROM device_requests WHERE agent_id = ? AND status = 'done' ORDER BY created_at DESC LIMIT 1").get(agentId) as any;
      if (!r) return null;
      const p = JSON.parse(r.payload);
      return p.harness ? { harness: p.harness, model: p.model || undefined, dir: p.dir } : null;
    },
    activateTask(id: string) { activate(id); },
    setTaskAudience(id: string, agentId: string | null) {
      db.query("UPDATE tasks SET visible_to_agent = ? WHERE id = ?").run(agentId, id);
    },
    deletedTasks(): { taskId: string; key: string; title: string; workspaceId: string; actor: string; kind: string; createdAt: number; pendingFiles: string[] }[] {
      return (db.query("SELECT task_id AS taskId, task_key AS key, title, workspace_id AS workspaceId, actor, kind, created_at AS createdAt, pending_files FROM task_deletions ORDER BY created_at DESC").all() as any[]).map(({ pending_files, ...r }) => ({ ...r, pendingFiles: JSON.parse(pending_files) }));
    },
    setDeletionPending(id: string, ids: string[]) {
      db.query("UPDATE task_deletions SET pending_files = ? WHERE task_id = ?").run(JSON.stringify(ids), id);
    },
    deleteTaskRecord(task: Task) {
      db.transaction(() => {
        const files = this.artifactsFor(task.id).map((a) => a.id);
        db.query("INSERT INTO task_deletions (task_id, task_key, title, workspace_id, actor, created_at, pending_files) VALUES (?,?,?,?,?,?,?)")
          .run(task.id, task.key, task.title, this.projectWorkspace(task.project) ?? "default", "human", now(), JSON.stringify(files));
        for (const table of ["artifacts", "evidence", "task_events", "requests"]) db.query(`DELETE FROM ${table} WHERE task_id = ?`).run(task.id);
        db.query("DELETE FROM tasks WHERE id = ?").run(task.id);
      })();
    },
    setStatus(id: string, status: TaskStatus, note?: string) {
      db.query("UPDATE tasks SET status = ?, note = COALESCE(?, note) WHERE id = ?").run(status, note ?? null, id);
    },

    addEvidence(taskId: string, e: { kind: string; ref: string; note?: string }) {
      db.query("INSERT INTO evidence (task_id,kind,ref,note) VALUES (?,?,?,?)").run(taskId, e.kind, e.ref, e.note ?? null);
    },
    evidenceFor(taskId: string): Evidence[] {
      return db.query("SELECT id, task_id AS taskId, kind, ref, note FROM evidence WHERE task_id = ? ORDER BY id").all(taskId) as Evidence[];
    },

    recordNotification(data: { url: string; workspaceId: string; title: string; kind: string; timestamp: number }) {
      db.run("INSERT INTO notification_inbox (url,workspace_id,title,kind,at) VALUES (?,?,?,?,?)",
        [data.url, data.workspaceId, data.title, data.kind, data.timestamp]);
      // Bounded whatever the human does: nothing past the newest 500 rows, opened or not, and nothing unread for more than two weeks.
      db.run("DELETE FROM notification_inbox WHERE id <= (SELECT MAX(id) - 500 FROM notification_inbox) OR at < ?", [data.timestamp - 14 * 86_400_000]);
    },
    unopenedCount() {
      return (db.query("SELECT COUNT(*) AS n FROM notification_inbox WHERE opened = 0").get() as { n: number }).n;
    },
    unopenedNotifications() {
      return db.query("SELECT id,url,workspace_id AS workspaceId,title,kind,at FROM notification_inbox WHERE opened = 0 ORDER BY id DESC LIMIT 100").all() as
        { id: number; url: string; workspaceId: string; title: string; kind: string; at: number }[];
    },
    openNotifications(ids: number[]) {
      return db.run("UPDATE notification_inbox SET opened = 1 WHERE opened = 0 AND id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)]).changes;
    },
    clearNotificationsThrough(id: number) {
      return db.run("UPDATE notification_inbox SET opened = 1 WHERE opened = 0 AND id <= ?", [id]).changes;
    },
    clearDoneNotifications() {
      // Task rows start with "<task key> is <status>", followed by the optional title excerpt.
      return db.run(`UPDATE notification_inbox SET opened = 1 WHERE opened = 0 AND kind = 'task'
        AND (substr(title, instr(title, ' ')) = ' is done' OR substr(title, instr(title, ' ')) GLOB ' is done · *')`).changes;
    },
    addMessage(m: { thread: string; from: string; text: string; tainted?: boolean; replyToAgent?: string }, createdAt = now()): Message {
      const res = db.query("INSERT INTO messages (thread,sender,text,created_at,tainted,reply_to_agent) VALUES (?,?,?,?,?,?)").run(m.thread, m.from, m.text, createdAt, m.tainted ? 1 : 0, m.replyToAgent ?? null);
      return toMessage(db.query("SELECT * FROM messages WHERE id = ?").get(Number(res.lastInsertRowid)));
    },
    latestAgentMessage(thread: string): Message | null {
      const row = db.query("SELECT * FROM messages WHERE thread = ? AND sender != 'human' ORDER BY id DESC LIMIT 1").get(thread);
      return row ? toMessage(row) : null;
    },
    /** Every workspace's room, oldest first. */
    roomMessages(): Message[] {
      return db.query("SELECT * FROM messages WHERE thread = 'room' OR thread LIKE 'room:%' ORDER BY id").all().map(toMessage);
    },
    messagesSince(thread: string, afterId: number): Message[] {
      return db.query("SELECT * FROM messages WHERE thread = ? AND id > ? ORDER BY id").all(thread, afterId).map(toMessage);
    },
    threadHead(thread: string, cursor: number, viewer: string) {
      return db.query(`SELECT MAX(created_at) AS lastActivity,
        COUNT(CASE WHEN id > ? AND sender != ? AND NOT EXISTS (
          SELECT 1 FROM interrupted_items WHERE agent_id = ? AND kind = 'message' AND ref = CAST(messages.id AS TEXT) AND seq = messages.id
        ) THEN 1 END) AS unread FROM messages WHERE thread = ?`).get(cursor, viewer, viewer, thread) as { lastActivity: number | null; unread: number };
    },
    searchMessages(threads: string[], query: string, from: string | null, since: number, limit: number) {
      if (!threads.length) return [];
      return db.query(`WITH matches AS (
        SELECT thread, id, created_at, sender, text, tainted, instr(lower(text), lower(?)) AS pos
        FROM messages WHERE thread IN (SELECT value FROM json_each(?)) AND created_at >= ? AND (? IS NULL OR sender = ?)
      ) SELECT thread, id, created_at AS time, sender, tainted,
        substr(text, max(1, pos - min(80, 200 - length(?))), 200) AS snippet
        FROM matches WHERE pos > 0 ORDER BY id DESC LIMIT ?`).all(query, JSON.stringify(threads), since, from, from, query, limit) as
        { thread: string; id: number; time: number; sender: string; snippet: string; tainted: number }[];
    },
    dmsWithHuman(): Message[] {
      return db.query("SELECT * FROM messages WHERE thread LIKE 'dm:%:human' OR thread LIKE 'dm:human:%' ORDER BY id").all().map(toMessage);
    },
    /** One page of a thread, oldest first: the `limit` messages before `before` (or the newest when omitted). */
    threadPage(thread: string, before: number | null, limit: number): { messages: Message[]; hasMore: boolean } {
      const rows = (before == null
        ? db.query("SELECT * FROM messages WHERE thread = ? ORDER BY id DESC LIMIT ?").all(thread, limit + 1)
        : db.query("SELECT * FROM messages WHERE thread = ? AND id < ? ORDER BY id DESC LIMIT ?").all(thread, before, limit + 1)) as any[];
      return { messages: rows.slice(0, limit).reverse().map(toMessage), hasMore: rows.length > limit };
    },
    /** Direct threads between two agents, which the human may read but not write to. */
    dmsBetweenAgents(): Message[] {
      return db.query("SELECT * FROM messages WHERE thread LIKE 'dm:%' AND thread NOT LIKE '%:human' AND thread NOT LIKE 'dm:human:%' ORDER BY id").all().map(toMessage);
    },
    allEvidence(): Evidence[] {
      return db.query("SELECT id, task_id AS taskId, kind, ref, note FROM evidence ORDER BY id").all() as Evidence[];
    },
    messagesAnySince(afterId: number): Message[] {
      return db.query("SELECT * FROM messages WHERE id > ? ORDER BY id").all(afterId).map(toMessage);
    },

    addRequest(r: { fromAgent: string; owner: string; kind: RequestKind; text: string; link?: string; taskId?: string; withAgent?: string; tainted?: boolean }): Request {
      const id = crypto.randomUUID();
      db.query("INSERT INTO requests (id,from_agent,owner,kind,text,link,task_id,created_at,with_agent,tainted) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(id, r.fromAgent, r.owner, r.kind, r.text, r.link ?? null, r.taskId ?? null, now(), r.withAgent ?? null, r.tainted ? 1 : 0);
      return toRequest(db.query("SELECT * FROM requests WHERE id = ?").get(id));
    },
    getRequest(id: string): Request | null {
      const r = db.query("SELECT * FROM requests WHERE id = ?").get(id);
      return r ? toRequest(r) : null;
    },
    answerRequest(id: string, answer: string) {
      const res = db.query("UPDATE requests SET answer = ? WHERE id = ? AND answer IS NULL").run(answer, id);
      if (res.changes === 0) throw new Error("no open request");
    },
    openRequests(): Request[] {
      return db.query("SELECT * FROM requests WHERE answer IS NULL ORDER BY created_at, rowid").all().map(toRequest);
    },
    requestsFor(agentId: string): Request[] {
      return db.query("SELECT * FROM requests WHERE from_agent = ? ORDER BY created_at, rowid").all(agentId).map(toRequest);
    },
    undeliveredAnswers(agentId: string): Request[] {
      return db.query("SELECT * FROM requests WHERE from_agent = ? AND answer IS NOT NULL AND delivered = 0 ORDER BY created_at, rowid")
        .all(agentId).map(toRequest);
    },
    markDelivered(id: string) {
      db.query("UPDATE requests SET delivered = 1 WHERE id = ?").run(id);
    },

    addTouch(t: { agentId: string; action: string; target: string; source: "hub" | "declared" | "human" }) {
      db.query("INSERT INTO touches (agent_id,action,target,source,created_at) VALUES (?,?,?,?,?)")
        .run(t.agentId, t.action, t.target, t.source, now());
    },
    touchesFor(agentId?: string): Touch[] {
      const base = "SELECT id, agent_id AS agentId, action, target, source, created_at AS createdAt FROM touches";
      return (agentId
        ? db.query(base + " WHERE agent_id = ? ORDER BY id").all(agentId)
        : db.query(base + " ORDER BY id").all()) as Touch[];
    },

    savePushSubscription(sub: { endpoint: string; p256dh: string; auth: string; userAgent?: string; label?: string }): PushSubscriptionRecord {
      const existing = db.query("SELECT id FROM push_subscriptions WHERE endpoint = ?").get(sub.endpoint) as { id: string } | null;
      if (!existing) {
        const total = db.query("SELECT COUNT(*) AS c FROM push_subscriptions").get() as { c: number };
        if (total.c >= 10) {
          throw new Error("maximum 10 push devices allowed");
        }
      }
      const id = existing?.id || crypto.randomUUID();
      const userAgent = sub.userAgent ?? null;
      const label = sub.label ?? null;
      const t = now();

      db.query(`
        INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, user_agent, label, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          user_agent = COALESCE(excluded.user_agent, push_subscriptions.user_agent),
          label = COALESCE(excluded.label, push_subscriptions.label)
      `).run(id, sub.endpoint, sub.p256dh, sub.auth, userAgent, label, t);

      // Enforce max 10 devices limit: evict oldest
      const total = db.query("SELECT COUNT(*) AS c FROM push_subscriptions").get() as { c: number };
      if (total.c > 10) {
        const excess = total.c - 10;
        db.query(`
          DELETE FROM push_subscriptions WHERE id IN (
            SELECT id FROM push_subscriptions ORDER BY created_at ASC LIMIT ?
          )
        `).run(excess);
      }

      return db.query(`
        SELECT id, endpoint, p256dh, auth, user_agent AS userAgent, label,
               created_at AS createdAt, last_success_at AS lastSuccessAt,
               last_failure_at AS lastFailureAt, failure_count AS failureCount
        FROM push_subscriptions WHERE endpoint = ?
      `).get(sub.endpoint) as PushSubscriptionRecord;
    },

    listPushSubscriptions(): PushSubscriptionRecord[] {
      return db.query(`
        SELECT id, endpoint, p256dh, auth, user_agent AS userAgent, label,
               created_at AS createdAt, last_success_at AS lastSuccessAt,
               last_failure_at AS lastFailureAt, failure_count AS failureCount
        FROM push_subscriptions ORDER BY created_at DESC
      `).all() as PushSubscriptionRecord[];
    },

    removePushSubscription(target: string): boolean {
      const r = db.query("DELETE FROM push_subscriptions WHERE endpoint = ? OR id = ?").run(target, target);
      return r.changes > 0;
    },

    updatePushSubscriptionStatus(endpoint: string, success: boolean): void {
      const t = now();
      if (success) {
        db.query("UPDATE push_subscriptions SET last_success_at = ?, failure_count = 0 WHERE endpoint = ?").run(t, endpoint);
      } else {
        db.query("UPDATE push_subscriptions SET last_failure_at = ?, failure_count = failure_count + 1 WHERE endpoint = ?").run(t, endpoint);
      }
    },

    getPushSettings(): any {
      const row = db.query("SELECT data FROM push_settings WHERE id = 1").get() as { data: string } | null;
      if (!row) return null;
      try { return JSON.parse(row.data); } catch { return null; }
    },

    setPushSettings(settings: any): void {
      db.query("INSERT INTO push_settings (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
        .run(JSON.stringify(settings));
    },

    setTaskChecklist(taskId: string, agentId: string, items: ChecklistItem[]): TaskChecklist {
      const updatedAt = now();
      db.query("INSERT INTO task_checklists (task_id, agent_id, items, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(task_id, agent_id) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at")
        .run(taskId, agentId, JSON.stringify(items), updatedAt);
      return { taskId, agentId, items, updatedAt };
    },

    taskChecklists(taskId?: string): TaskChecklist[] {
      const rows = (taskId
        ? db.query("SELECT task_id, agent_id, items, updated_at FROM task_checklists WHERE task_id = ? ORDER BY updated_at DESC").all(taskId)
        : db.query("SELECT task_id, agent_id, items, updated_at FROM task_checklists ORDER BY updated_at DESC").all()) as { task_id: string; agent_id: string; items: string; updated_at: number }[];
      return rows.map((r) => {
        let items: ChecklistItem[] = [];
        try { items = JSON.parse(r.items); } catch {}
        return { taskId: r.task_id, agentId: r.agent_id, items, updatedAt: r.updated_at };
      });
    },
  };
}

export type Store = ReturnType<typeof openStore>;
