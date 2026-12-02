import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { withRepoWriteLock } from "./git";
import { exportSkill } from "./skills";
import type { Hub } from "./hub";

const liveStatuses = new Set(["open", "claimed", "in_progress", "blocked"]);
export function workspaceDeletePreview(hub: Hub, id: string) {
  const { store } = hub;
  const workspace = store.getWorkspace(id);
  if (!workspace) return null;
  const agents = store.listAgents().filter(agent => agent.workspaceId === id);
  const ids = new Set(agents.map(agent => agent.id));
  const projects = store.listProjects().filter(project => project.workspaceId === id)
    .map(project => ({ name: project.name, repo: existsSync(join(hub.dataDir, "repos", project.name + ".git")) }));
  const projectNames = new Set(projects.map(project => project.name));
  const tasks = store.listTasks().filter(task => projectNames.has(task.project));
  const taskIds = new Set(tasks.map(task => task.id));
  const protectedAgents = agents.filter(agent => !hub.isExternal(agent) && (
    /(?:^|[-\s])(?:manager|reviewer)(?:$|[-\s/])/i.test(agent.name) ||
    store.listWorkspaces().some(w => w.id !== id && hub.integrations?.reviewers(w.id).includes(agent.id))
  )).map(agent => agent.name);
  const blocked = store.listWorkspaces().length === 1 ? "The last workspace cannot be deleted."
    : protectedAgents.length ? "Remove these manager or integration agents first: " + protectedAgents.join(", ") : null;
  return {
    workspace, agents: agents.map(agent => agent.name), projects, blocked,
    openTasks: tasks.filter(task => liveStatuses.has(task.status)).length,
    knowledge: (store.db.query("SELECT count(*) AS count FROM knowledge WHERE workspace_id=?").get(id) as { count: number }).count,
    skills: store.skillList().filter(skill => Array.isArray(skill.scope) && skill.scope.length === 1 && skill.scope[0] === id).map(skill => skill.name),
    schedules: store.listSchedules().filter(schedule => ids.has(schedule.agentId) || !!schedule.taskId && taskIds.has(schedule.taskId)).length,
    pendingRequests: store.openRequests().filter(request => ids.has(request.fromAgent) || !!request.taskId && taskIds.has(request.taskId)).length,
  };
}

function backupWorkspace(hub: Hub, id: string) {
  const { store, dataDir } = hub;
  const root = process.env.HUB_BACKUP_DIR || join(store.dbPath === ":memory:" ? dataDir : dirname(store.dbPath), "backups");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = `workspace-${id}-${Date.now()}-${crypto.randomUUID()}.db`;
  const staging = mkdtempSync(join(root, ".workspace-backup-"));
  const pending = join(staging, "fleet.db"), destination = join(root, file);
  try {
    store.db.run("VACUUM INTO ?", [pending]);
    chmodSync(pending, 0o600);
    renameSync(pending, destination);
  } finally { rmSync(staging, { force: true, recursive: true }); }
  return file;
}

function refreshExports(hub: Hub, before: ReturnType<Hub["store"]["skillList"]>) {
  const exportable = (skill: typeof before[number]) => skill.status === "active" && skill.verified;
  const previous = new Set(before.filter(exportable).map(skill => skill.id));
  return hub.store.skillList().filter(skill => previous.has(skill.id) !== exportable(skill))
    .filter(skill => !exportSkill(hub.dataDir, skill, previous.has(skill.id) ? skill.name : null)).map(skill => skill.name);
}

export async function deleteWorkspace(hub: Hub, id: string, name: unknown) {
  return withRepoWriteLock(hub.dataDir, () => {
    const { store } = hub;
    if (store.workspaceIsDeleted(id)) return { ok: true, alreadyDeleted: true };
    const preview = workspaceDeletePreview(hub, id);
    if (!preview) return { error: "No workspace with that id.", status: 404 as const };
    if (preview.blocked) return { error: preview.blocked, status: 409 as const };
    if (name !== preview.workspace.name) return { error: "Type the workspace name to confirm.", status: 400 as const };
    const before = store.skillList(), backup = backupWorkspace(hub, id);
    const staged = hub.stageHumanEffects(() => store.db.transaction(() => {
      for (const name of preview.agents) {
        const agent = store.listAgents().find(candidate => candidate.name === name)!;
        if (!hub.isExternal(agent)) hub.stopAgent(name);
        hub.removeAgent(name);
      }
      const at = Date.now();
      store.db.run("UPDATE workspaces SET deleted_at=? WHERE id=?", [at, id]);
      store.db.run("INSERT INTO workspace_lifecycle (workspace_id,actor,action,at,detail) VALUES (?,?,?,?,?)",
        [id, "human", "deleted", at, JSON.stringify({ ...preview, backup })]);
    })());
    staged.commit();
    const exportsFailed = refreshExports(hub, before);
    hub.notify();
    return { ok: true, backup, exportsFailed };
  });
}

export async function restoreWorkspace(hub: Hub, id: string) {
  return withRepoWriteLock(hub.dataDir, () => {
    const { store } = hub;
    if (!store.workspaceIsDeleted(id)) return { error: "No deleted workspace with that id.", status: 404 as const };
    const before = store.skillList();
    store.db.transaction(() => {
      store.db.run("UPDATE workspaces SET deleted_at=NULL WHERE id=?", [id]);
      store.db.run("INSERT INTO workspace_lifecycle (workspace_id,actor,action,at) VALUES (?,?,?,?)", [id, "human", "restored", Date.now()]);
    })();
    const exportsFailed = refreshExports(hub, before);
    hub.notify();
    return { ok: true, workspace: store.getWorkspace(id), exportsFailed };
  });
}

const purgePrefix = ".workspace-purge-";
const safeLeaf = (name: string) => name && basename(name) === name && name !== "." && name !== "..";

export function recoverWorkspacePurges(hub: Hub) {
  if (!existsSync(hub.dataDir)) return;
  for (const entry of readdirSync(hub.dataDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(purgePrefix)) continue;
    recoverWorkspacePurge(hub, join(hub.dataDir, entry.name));
  }
}

function recoverWorkspacePurge(hub: Hub, stage: string) {
  const journal = join(stage, "journal");
  if (!existsSync(journal)) {
    if (readdirSync(stage).length === 0) rmSync(stage, { recursive: true });
    return;
  }
  const [header, ...lines] = readFileSync(journal, "utf8").trim().split("\n");
  const id = JSON.parse(header) as string;
  const committed = hub.store.db.query("SELECT 1 FROM workspace_lifecycle WHERE workspace_id=? AND action='purged'").get(id);
  if (!committed) {
    for (const [index, line] of lines.entries()) {
      const staged = join(stage, String(index));
      if (!existsSync(staged)) continue;
      const { directory, name } = JSON.parse(line) as { directory: string; name: string };
      if (!["artifacts", "repos"].includes(directory) || !safeLeaf(name)) throw Error("Unsafe workspace purge journal entry.");
      const path = join(hub.dataDir, directory, name);
      if (existsSync(path)) throw Error("Workspace purge recovery would overwrite an existing file.");
      renameSync(staged, path);
    }
  }
  rmSync(stage, { force: true, recursive: true });
}

export async function purgeWorkspace(hub: Hub, id: string, confirmation: unknown) {
  return withRepoWriteLock(hub.dataDir, () => {
    const { store, dataDir } = hub;
    const { db } = store;
    const workspace = store.deletedWorkspaces().find(candidate => candidate.id === id);
    if (!workspace) return store.getWorkspace(id)
      ? { error: "Delete the workspace before purging it.", status: 409 as const }
      : { error: "No deleted workspace with that id.", status: 404 as const };
    if (confirmation !== "Purge " + workspace.name)
      return { error: "Type Purge followed by the workspace name to confirm.", status: 400 as const };
    const backup = backupWorkspace(hub, id);
    const stage = mkdtempSync(join(dataDir, purgePrefix)), journal = join(stage, "journal");
    writeFileSync(journal, JSON.stringify(id) + "\n", { mode: 0o600 });
    let nextFile = 0;
    const stagePath = (directory: string, name: string) => {
      if (!safeLeaf(name)) throw Error("Unsafe workspace file name.");
      const path = join(dataDir, directory, name);
      if (existsSync(path)) {
        appendFileSync(journal, JSON.stringify({ directory, name }) + "\n");
        renameSync(path, join(stage, String(nextFile++)));
      }
    };
    const values = (sql: string, ...args: string[]) =>
      (db.query(sql).all(...args) as { value: string }[]).map(row => row.value);
    const remove = (table: string, column: string, ids: readonly (string | number)[]) => {
      if (ids.length) db.run(`DELETE FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]);
    };
    try {
      db.transaction(() => {
        const agents = values("SELECT id AS value FROM agents WHERE workspace_id=?", id);
        const ownedAgents = new Set(agents);
        const removedAgents = new Set([...agents, ...values("SELECT agent_id AS value FROM purged_workspace_agents")]);
        const projects = values("SELECT name AS value FROM projects WHERE workspace_id=?", id);
        const tasks = values("SELECT id AS value FROM tasks WHERE project IN (SELECT value FROM json_each(?))", JSON.stringify(projects));
        const taskIds = new Set(tasks);
        const rooms = id === "default" ? new Set(["room", "room:default"]) : new Set(["room:" + id]);
        const deletedMessages = new Set<number>();
        for (const message of db.query("SELECT id,thread FROM messages").all() as { id: number; thread: string }[]) {
          const [kind, left, right, extra] = message.thread.split(":");
          const exclusiveDm = kind === "dm" && !!left && !!right && !extra &&
            (ownedAgents.has(left) || ownedAgents.has(right)) &&
            [left, right].every(participant => participant === "human" || removedAgents.has(participant));
          if (rooms.has(message.thread) || exclusiveDm) deletedMessages.add(message.id);
        }
        const retainedFiles = new Set<string>(), detachedFiles = new Set<string>();
        const presentations = db.query("SELECT message_id AS id, task_id AS taskId, artifacts FROM presentations").all() as
          { id: number; taskId: string | null; artifacts: string }[];
        for (const presentation of presentations) {
          const lostMessage = deletedMessages.has(presentation.id) || !store.messageById(presentation.id);
          const lostTask = presentation.taskId != null && taskIds.has(presentation.taskId);
          const files = JSON.parse(presentation.artifacts) as string[];
          if (lostMessage && (!presentation.taskId || lostTask)) {
            remove("presentations", "message_id", [presentation.id]);
            for (const file of files) detachedFiles.add(file);
          } else {
            if (lostTask) db.run("UPDATE presentations SET task_id=NULL WHERE message_id=?", [presentation.id]);
            for (const file of files) retainedFiles.add(file);
          }
        }

        const artifacts = db.query("SELECT id,task_id AS taskId,message_id AS messageId,uploaded_by AS uploader FROM artifacts").all() as
          { id: string; taskId: string; messageId: number | null; uploader: string }[];
        for (const artifact of artifacts) {
          const lostTask = taskIds.has(artifact.taskId);
          const lostMessage = artifact.messageId != null && deletedMessages.has(artifact.messageId);
          if (!lostTask && !lostMessage && !ownedAgents.has(artifact.uploader) &&
              !(detachedFiles.has(artifact.id) && removedAgents.has(artifact.uploader))) continue;
          const keepTask = !!artifact.taskId && !lostTask;
          const keepMessage = artifact.messageId != null && !lostMessage;
          if (keepTask || keepMessage || retainedFiles.has(artifact.id)) {
            db.run("UPDATE artifacts SET task_id=?,message_id=? WHERE id=?",
              [keepTask ? artifact.taskId : "", keepMessage ? artifact.messageId : null, artifact.id]);
          } else {
            stagePath("artifacts", artifact.id);
            remove("artifacts", "id", [artifact.id]);
          }
        }
        remove("messages", "id", [...deletedMessages]);

        const entries = values("SELECT id AS value FROM knowledge WHERE workspace_id=? AND scope!='global'", id);
        const disputes = values("SELECT id AS value FROM knowledge_disputes WHERE entry_id IN (SELECT value FROM json_each(?))", JSON.stringify(entries));
        for (const table of ["knowledge_dispute_reasons", "knowledge_author_requests"]) remove(table, "dispute_id", disputes);
        for (const table of ["knowledge_sources", "knowledge_events", "knowledge_disputes"]) remove(table, "entry_id", entries);
        remove("knowledge", "id", entries);
        db.run("UPDATE knowledge SET workspace_id=? WHERE workspace_id=? AND scope='global'", [store.defaultWorkspace().id, id]);

        const skillIds = values("SELECT id AS value FROM fleet_skills");
        const scopeAfterPurge = (scope: unknown) => Array.isArray(scope) ? scope.filter(workspaceId => workspaceId !== id) : scope;
        for (const skillId of skillIds) {
          const skill = db.query("SELECT scope FROM fleet_skills WHERE id=?").get(skillId) as { scope: string };
          const versions = db.query("SELECT version,snapshot FROM fleet_skill_versions WHERE skill_id=?").all(skillId) as
            { version: number; snapshot: string }[];
          const current = JSON.parse(skill.scope);
          const snapshots = versions.map(row => ({ version: row.version, fields: JSON.parse(row.snapshot) }));
          const targetsWorkspace = (scope: unknown) => Array.isArray(scope) && scope.includes(id);
          if (!targetsWorkspace(current) && !snapshots.some(row => targetsWorkspace(row.fields.scope))) continue;
          const scope = scopeAfterPurge(current);
          const stillShared = (scope: unknown) => scope === "all" || Array.isArray(scope) && scope.length > 0;
          const surviving = snapshots.filter(row => stillShared(scopeAfterPurge(row.fields.scope)));
          if (!stillShared(scope) && !surviving.length) {
            remove("fleet_skill_versions", "skill_id", [skillId]);
            remove("fleet_skills", "id", [skillId]);
            continue;
          }
          if (stillShared(scope)) db.run("UPDATE fleet_skills SET scope=? WHERE id=?", [JSON.stringify(scope), skillId]);
          else {
            const archived = surviving.sort((a, b) => b.version - a.version)[0].fields;
            db.run("UPDATE fleet_skills SET description=?,owner=?,body=?,scope='[]',status='archived' WHERE id=?",
              [archived.description, archived.owner, archived.body, skillId]);
          }
          for (const version of snapshots) {
            if (!targetsWorkspace(version.fields.scope)) continue;
            version.fields.scope = scopeAfterPurge(version.fields.scope);
            if (!stillShared(version.fields.scope))
              db.run("DELETE FROM fleet_skill_versions WHERE skill_id=? AND version=?", [skillId, version.version]);
            else db.run("UPDATE fleet_skill_versions SET snapshot=? WHERE skill_id=? AND version=?",
              [JSON.stringify(version.fields), skillId, version.version]);
          }
        }

        const scheduleIds = values("SELECT id AS value FROM schedules WHERE agent_id IN (SELECT value FROM json_each(?)) OR task_id IN (SELECT value FROM json_each(?))",
          JSON.stringify(agents), JSON.stringify(tasks));
        remove("schedule_events", "schedule_id", scheduleIds);
        remove("schedules", "id", scheduleIds);
        for (const table of ["evidence", "task_events", "task_checklists", "requests", "task_code", "task_verifications"])
          remove(table, "task_id", tasks);
        db.run("DELETE FROM requests WHERE task_id IS NULL AND from_agent IN (SELECT value FROM json_each(?))", [JSON.stringify(agents)]);
        db.run("UPDATE tasks SET parent_id=NULL WHERE parent_id IN (SELECT value FROM json_each(?))", [JSON.stringify(tasks)]);
        remove("tasks", "id", tasks);
        for (const table of ["agent_projects", "integrations", "integration_settings", "integration_alerts", "project_mirrors", "mirror_sync_events"])
          remove(table, "project", projects);
        for (const table of ["agent_projects", "touches", "device_requests", "agent_wakes", "session_events", "checkin_pending",
          "integration_reviewers", "interrupted_items"]) remove(table, "agent_id", agents);
        for (const table of ["integration_reviewers", "notification_inbox"]) remove(table, "workspace_id", [id]);
        remove("voice_turns", "session_id", values("SELECT id AS value FROM voice_sessions WHERE workspace_id=?", id));
        for (const table of ["voice_actions", "voice_sessions"]) remove(table, "workspace_id", [id]);
        for (const project of projects) stagePath("repos", project + ".git");
        remove("projects", "name", projects);
        for (const agent of agents) db.run("INSERT OR IGNORE INTO purged_workspace_agents(agent_id) VALUES (?)", [agent]);
        remove("agents", "id", agents);
        remove("workspaces", "id", [id]);
        db.run("INSERT INTO workspace_lifecycle (workspace_id,actor,action,at,detail) VALUES (?,?,?,?,?)",
          [id, "human", "purged", Date.now(), JSON.stringify({ backup, projects: projects.length, messages: deletedMessages.size })]);
      })();
    } catch (error) {
      recoverWorkspacePurge(hub, stage);
      throw error;
    }
    let cleanupPending = false;
    try { rmSync(stage, { force: true, recursive: true }); } catch { cleanupPending = true; }
    hub.notify();
    return { ok: true, cleanupPending };
  });
}
