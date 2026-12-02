import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/app";
import { recoverWorkspacePurges } from "../src/workspace-lifecycle";

test("startup restores staged files before a purge commit and removes them after a commit", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-purge-recovery-"));
  const { hub, store } = createApp(join(root, "fleet.db"), "human");
  try {
    const workspace = hub.createWorkspace("Recovery");
    const file = join(hub.dataDir, "artifacts", "fixture");
    const stage = mkdtempSync(join(hub.dataDir, ".workspace-purge-"));
    writeFileSync(join(stage, "journal"), JSON.stringify(workspace.id) + "\n" +
      JSON.stringify({ directory: "artifacts", name: "fixture" }) + "\n");
    writeFileSync(join(stage, "0"), "retained");
    recoverWorkspacePurges(hub);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(stage)).toBe(false);
    const committedStage = mkdtempSync(join(hub.dataDir, ".workspace-purge-"));
    writeFileSync(join(committedStage, "journal"), JSON.stringify(workspace.id) + "\n" +
      JSON.stringify({ directory: "artifacts", name: "fixture" }) + "\n");
    renameSync(file, join(committedStage, "0"));
    store.db.run("INSERT INTO workspace_lifecycle(workspace_id,actor,action,at) VALUES (?,?,'purged',?)",
      [workspace.id, "human", Date.now()]);
    recoverWorkspacePurges(hub);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(committedStage)).toBe(false);
  } finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Purge removes exclusive data and retains shared data until its last workspace is purged", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-purge-"));
  const { app, hub, store } = createApp(join(root, "fleet.db"), "human", { hubOwner: "owner" });
  const request = (method: string, path: string, body: object, token = "human") => app.request(path, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const first = hub.createWorkspace("First"), second = hub.createWorkspace("Second");
    const agent = (name: string, workspaceId: string) => store.addAgent({ name, workspaceId, owner: "owner", device: "fixture", skills: [] });
    const one = agent("one", first.id), two = agent("two", second.id), survivor = agent("survivor", "default");
    const dm = (left: string, right: string) => store.addMessage({ thread: "dm:" + [left, right].sort().join(":"), from: left, text: "Fixture history" });
    const shared = dm(one.id, two.id), retained = dm(one.id, survivor.id), exclusive = dm(one.id, "human");
    const task = hub.humanCreateTask({ project: "purge-demo", title: "Exclusive task", workspaceId: first.id });
    const files = ["shared.txt", "exclusive.txt"].map(name => store.addArtifact({
      id: crypto.randomUUID(), taskId: task.id, kind: "file", name, mime: "text/plain", size: 1, uploadedBy: one.id,
    }));
    for (const file of files) writeFileSync(join(hub.dataDir, "artifacts", file.id), "a");
    store.attachArtifact(files[0].id, shared.id);
    const presented = store.addArtifact({ id: crypto.randomUUID(), taskId: task.id, kind: "file",
      name: "shared.html", mime: "text/html", size: 1, uploadedBy: one.id });
    writeFileSync(join(hub.dataDir, "artifacts", presented.id), "a");
    store.addPresentation(shared.id, task.id, "Shared report", [presented.id]);
    const skill = async (name: string, scope: string[]) => {
      const draft = await (await request("POST", "/api/skills", { name, scope, description: "Fixture", body: "# Instructions", owner: "human" })).json();
      return (await (await request("POST", "/api/skills/" + draft.id + "/publish", {})).json()).id;
    };
    const localSkill = await skill("local-skill", [first.id]), sharedSkill = await skill("multi-skill", [first.id, second.id]);
    const archivedVersion = await skill("prior-shared-skill", [first.id, second.id]);
    store.changeSkill(archivedVersion, "edit", { scope: [first.id], body: "# Exclusive revision" }, "human");
    const path = (id: string) => "/api/workspaces/" + id;
    expect((await request("POST", path(first.id) + "/purge", { confirmation: "Purge First" })).status).toBe(409);
    expect((await request("DELETE", path(first.id), { name: first.name })).status).toBe(200);
    expect((await request("POST", path(first.id) + "/purge", { confirmation: "Purge First" }, survivor.token)).status).toBe(403);
    expect((await request("POST", path(first.id) + "/purge", { confirmation: "First" })).status).toBe(400);
    expect((await request("POST", path(first.id) + "/purge", { confirmation: "Purge First" })).status).toBe(200);
    expect(store.messageById(exclusive.id)).toBeNull();
    expect(store.messageById(shared.id)).not.toBeNull();
    expect(store.messageById(retained.id)).not.toBeNull();
    expect(store.getTask(task.id)).toBeNull();
    expect(store.getArtifact(files[0].id)?.messageId).toBe(shared.id);
    expect(store.getArtifact(files[1].id)).toBeNull();
    expect(store.presentation(shared.id)?.taskId).toBeNull();
    expect(store.getArtifact(presented.id)).not.toBeNull();
    expect(existsSync(join(hub.dataDir, "artifacts", files[0].id))).toBe(true);
    expect(existsSync(join(hub.dataDir, "artifacts", files[1].id))).toBe(false);
    expect(existsSync(join(hub.dataDir, "repos", "purge-demo.git"))).toBe(false);
    expect(store.skillByRef(localSkill)).toBeNull();
    expect(store.skillByRef(sharedSkill)?.scope).toEqual([second.id]);
    expect(store.skillByRef(archivedVersion)?.status).toBe("archived");
    expect(store.skillVersions(archivedVersion)?.map(version => version.scope)).toEqual([[second.id]]);
    expect(store.skillByRef(archivedVersion)?.body).toBe("# Instructions");
    expect((await request("POST", path(first.id) + "/restore", {})).status).toBe(404);
    expect((await request("DELETE", path(second.id), { name: second.name })).status).toBe(200);
    expect((await request("POST", path(second.id) + "/purge", { confirmation: "Purge Second" })).status).toBe(200);
    expect(store.messageById(shared.id)).toBeNull();
    expect(store.messageById(retained.id)).not.toBeNull();
    expect(store.getArtifact(files[0].id)).toBeNull();
    expect(store.presentation(shared.id)).toBeNull();
    expect(store.getArtifact(presented.id)).toBeNull();
    expect(store.skillByRef(sharedSkill)).toBeNull();
    expect(store.skillByRef(archivedVersion)).toBeNull();
  } finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("workspace deletion backs up, revokes agents, hides work and restores it without restoring tokens", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-delete-"));
  const f = createApp(join(root, "fleet.db"), "human", { hubOwner: "owner" });
  const { hub, store, app } = f;
  const req = (method: string, path: string, body?: object, token = "human") => app.request(path, {
    method, headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  try {
    const ws = hub.createWorkspace("Archive me");
    const principal = store.addAgent({ name: "worker", owner: "owner", device: "fixture", skills: [], workspaceId: ws.id });
    const guest = store.addAgent({ name: "guest", owner: "guest", device: "fixture", skills: [] });
    const worker = store.agentById(principal.id)!;
    const task = hub.humanCreateTask({ project: "archive-demo", title: "Open work", workspaceId: ws.id, assignee: worker.name });
    const assigned = hub.humanCreateTask({ project: "archive-demo", title: "Assigned work", workspaceId: ws.id, assignee: worker.name });
    const completed = hub.humanCreateTask({ project: "archive-demo", title: "Completed work", workspaceId: ws.id });
    hub.humanStatus(completed.id, "done");
    hub.claim(worker, task.id);
    const message = hub.say(worker, "room", "Workspace history");
    const request = hub.askHuman(worker, { kind: "decision", text: "Retained request" });
    hub.grant("guest", "archive-demo");
    const knowledge = hub.proposeKnowledge(worker, { kind: "how-to", title: "Retain the note",
      body: "Use the documented service start.", verify: "Check service health", sources: [] });
    hub.humanKnowledge(ws.id, "approve", knowledge.id);
    const addSkill = async (name: string, scope: string[]) => {
      const draft = await (await req("POST", "/api/skills", { name, scope, description: "Fixture skill", body: "# Instructions", owner: "human" })).json();
      return (await req("POST", "/api/skills/" + draft.id + "/publish", {})).json();
    };
    const sole = await addSkill("archive-skill", [ws.id]), shared = await addSkill("shared-skill", [ws.id, "default"]);
    const skillFile = join(root, "data", "skills", "archive-skill.md");
    expect(existsSync(skillFile)).toBe(true);
    hub.createSchedule({ agent: principal.id, everyMinutes: 60 });
    hub.setActivity(worker, "working", "Working", "fixture-turn");
    let stopped = 0;
    const off = hub.onAgentStop(principal.id, () => { stopped++; });
    const path = "/api/workspaces/" + ws.id;
    const preview = await req("GET", path + "/delete-preview");
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ agents: ["worker"], openTasks: 2, pendingRequests: 1, schedules: 1, knowledge: 1, skills: ["archive-skill"], projects: [{ name: "archive-demo", repo: true }] });
    expect((await req("DELETE", path, { name: ws.name }, guest.token)).status).toBe(403);
    expect((await req("DELETE", path, { name: ws.name }, principal.token)).status).toBe(403);
    expect((await req("DELETE", path, { name: "wrong" })).status).toBe(400);
    expect((await req("DELETE", path, { name: ws.name })).status).toBe(200);
    off();
    expect(stopped).toBe(1);
    const backups = readdirSync(join(root, "backups"));
    expect(backups).toHaveLength(1);
    const snapshot = new Database(join(root, "backups", backups[0]), { readonly: true });
    expect(snapshot.query("SELECT revoked FROM agents WHERE id=?").get(principal.id)).toEqual({ revoked: 0 });
    snapshot.close();
    expect((await req("DELETE", path, { name: ws.name })).status).toBe(200);
    expect(readdirSync(join(root, "backups"))).toHaveLength(1);
    expect(store.agentByToken(principal.token)).toBeNull();
    expect(store.getTask(task.id)?.status).toBe("open");
    expect(store.getTask(assigned.id)?.assignee).toBeNull();
    expect(store.getTask(completed.id)?.status).toBe("done");
    expect(store.messageById(message.id)?.text).toBe("Workspace history");
    expect(existsSync(join(root, "data", "repos", "archive-demo.git"))).toBe(true);
    expect(store.getRequest(request.id)?.answer).toBeNull();
    expect(store.db.query("SELECT title FROM knowledge WHERE id=?").get(knowledge.id)).toEqual({ title: "Retain the note" });
    expect(store.skillByRef(sole.id)).toMatchObject({ status: "archived", scope: [] });
    expect(store.skillByRef(shared.id)).toMatchObject({ status: "active", scope: ["default"] });
    expect(existsSync(skillFile)).toBe(false);
    expect(hub.canAccessProject(store.agentById(guest.id)!, "archive-demo")).toBe(false);
    const state = await (await req("GET", "/api/state")).json();
    expect(state.workspaces.some((w: any) => w.id === ws.id)).toBe(false);
    expect(state.tasks.some((t: any) => t.id === task.id)).toBe(false);
    expect(state.requests.some((q: any) => q.id === request.id)).toBe(false);
    expect(state.room.some((m: any) => m.id === message.id)).toBe(false);
    expect((await req("DELETE", "/api/workspaces/default", { name: "Default" })).status).toBe(409);
    expect((await req("POST", path + "/restore")).status).toBe(200);
    expect(store.getWorkspace(ws.id)?.name).toBe(ws.name);
    expect(store.skillByRef(sole.id)).toMatchObject({ status: "active", scope: [ws.id] });
    expect(store.skillByRef(shared.id)).toMatchObject({ status: "active", scope: [ws.id, "default"] });
    expect(existsSync(skillFile)).toBe(true);
    expect(store.listSchedules()).toHaveLength(1);
    expect(hub.canAccessProject(store.agentById(guest.id)!, "archive-demo")).toBe(true);
    expect(store.agentByToken(principal.token)).toBeNull();
  } finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
});


test("a blocked backup or protected manager cannot change workspace state", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-delete-failure-"));
  const { app, hub, store } = createApp(join(root, "fleet.db"), "human", { hubOwner: "owner" });
  try {
    const ws = hub.createWorkspace("Team");
    const manager = store.addAgent({ name: "team-manager", owner: "owner", device: "fixture", skills: [], workspaceId: ws.id });
    const worker = store.addAgent({ name: "team-worker", owner: "owner", device: "fixture", skills: [], workspaceId: ws.id });
    const remove = () => app.request("/api/workspaces/" + ws.id, { method: "DELETE",
      headers: { Authorization: "Bearer human", "content-type": "application/json" }, body: JSON.stringify({ name: ws.name }) });
    const blocked = await remove();
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error).toContain("team-manager");
    expect(store.agentByToken(manager.token)).not.toBeNull();
    hub.removeAgent("team-manager");
    writeFileSync(join(root, "backups"), "a file blocks backup creation");
    expect((await remove()).status).toBe(500);
    expect(store.agentByToken(worker.token)).not.toBeNull();
    expect(store.getWorkspace(ws.id)).not.toBeNull();
    expect(store.db.query("SELECT * FROM workspace_lifecycle").all()).toEqual([]);
  } finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("archiving the initial default leaves a usable fallback and cannot be done to the final workspace", async () => {
  const { app, hub, store } = createApp(":memory:", "human", { hubOwner: "owner" });
  try {
    const other = hub.createWorkspace("Other");
    const remove = (id: string, name: string) => app.request("/api/workspaces/" + id, { method: "DELETE",
      headers: { Authorization: "Bearer human", "content-type": "application/json" }, body: JSON.stringify({ name }) });
    expect((await remove("default", "Default")).status).toBe(200);
    expect(store.defaultWorkspace().id).toBe(other.id);
    const agent = store.addAgent({ name: "new-agent", owner: "owner", device: "fixture", skills: [] });
    expect(store.agentById(agent.id)?.workspaceId).toBe(other.id);
    const task = hub.humanCreateTask({ title: "New project in the remaining workspace", project: "new-project" });
    expect(store.projectWorkspace(task.project)).toBe(other.id);
    expect((await remove(other.id, other.name)).status).toBe(409);
  } finally { store.db.close(); rmSync(hub.dataDir, { recursive: true, force: true }); }
});
