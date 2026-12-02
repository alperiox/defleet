import { test, expect, afterEach } from "bun:test";
import { rmSync, mkdirSync } from "node:fs";
import { managerFixture } from "./fixtures/voice-manager-fixture";
import { VoiceActionRegistry } from "../src/voice-action-registry";
const fixtures: ReturnType<typeof managerFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.store.db.close();
    rmSync(f.hub.dataDir, { recursive: true, force: true });
  }
});
const fixture = (action: string, args: (f: any) => any, options: any = {}) => {
  let f: any;
  f = managerFixture(
    {
      complete: async (input) =>
        input.messages.at(-1).role === "tool"
          ? { reply: "It is done." }
          : {
              toolCalls: [
                {
                  name: "propose_action",
                  arguments: { action, args: args(f) },
                },
              ],
            },
    },
    options,
  );
  fixtures.push(f);
  return f;
};
const cases: [string, (f: any) => any, (f: any, r: any, t: any) => void][] = [
  [
    "send_message",
    () => ({ agent: "worker-1", text: "Review the page" }),
    (f, r, t) => expect(f.messages().at(-1).text).toBe(t.pendingAction.text),
  ],
  [
    "send_room_message",
    () => ({ text: "The review is ready" }),
    (f, r, t) =>
      expect(f.messages().at(-1).text).toContain("The review is ready"),
  ],
  [
    "create_task",
    () => ({
      project: "fleet-project",
      title: "New review",
      description: "Review changes",
      acceptance: "Tests pass",
      assignee: "worker-2",
    }),
    (f, r) =>
      expect(f.store.getTask(r.result.taskId)!.assignee).toBe(f.second.id),
  ],
  [
    "assign_task",
    (f) => ({ task: f.task.key, agent: "worker-2" }),
    (f) => expect(f.store.getTask(f.task.id).assignee).toBe(f.second.id),
  ],
  [
    "release_task",
    (f) => ({ task: f.task.key }),
    (f) => expect(f.store.getTask(f.task.id).assignee).toBeNull(),
  ],
  [
    "request_outcome",
    (f) => ({ task: f.task.key }),
    (f) => expect(f.store.getTask(f.task.id).outcomeRequired).toBe(true),
  ],
  [
    "ask_owner",
    (f) => ({ task: f.task.key, question: "What remains?" }),
    (f) => expect(f.messages().at(-1).text).toContain("What remains?"),
  ],
  [
    "answer_request",
    (f) => ({ request: f.request.id, answer: "yes" }),
    (f) => expect(f.store.getRequest(f.request.id).answer).toBe("yes"),
  ],
  [
    "decide_request",
    (f) => ({ request: f.handoff.id, approve: true }),
    (f) => expect(f.store.getTask(f.task.id).assignee).toBe(f.second.id),
  ],
  [
    "stop_agent",
    () => ({ agent: "worker-1", question: "What is the blocker?" }),
    (f) => {
      expect(f.stopped()).toBe(1);
      expect(f.messages().at(-1).text).toContain("What is the blocker?");
    },
  ],
  [
    "create_schedule",
    () => ({ agent: "worker-2", everyMinutes: 15, message: "Report progress" }),
    (f, r) =>
      expect(f.store.scheduleById(r.result.scheduleId).everyMinutes).toBe(15),
  ],
  [
    "pause_schedule",
    (f) => ({ schedule: f.schedule.id }),
    (f) => expect(f.store.scheduleById(f.schedule.id).active).toBe(false),
  ],
  [
    "resume_schedule",
    (f) => ({ schedule: f.schedule.id }),
    (f) => expect(f.store.scheduleById(f.schedule.id).active).toBe(true),
  ],
  [
    "delete_schedule",
    (f) => ({ schedule: f.schedule.id }),
    (f) => expect(f.store.scheduleById(f.schedule.id)).toBeNull(),
  ],
  [
    "decide_knowledge",
    (f) => ({ entry: f.knowledge.id, decision: "approve" }),
    (f) =>
      expect(
        f.hub.humanKnowledge("default", "get", f.knowledge.id).status,
      ).toBe("approved"),
  ],
  [
    "launch_agent",
    (f) => ({
      device: f.device.id,
      name: "new-agent",
      harness: "codex",
      rootIndex: 0,
    }),
    (f, r) => {
      expect(f.store.listDeviceRequests()).toHaveLength(1);
      expect(f.store.agentById(r.result.agentId).workspaceId).toBe("default");
      expect(JSON.stringify(r)).not.toContain(
        f.store.getDeviceRequest(r.result.requestId).payload.token,
      );
    },
  ],
  [
    "set_preview_required",
    (f) => ({ task: f.task.key, required: true }),
    (f) => expect(f.store.getTask(f.task.id).previewRequired).toBe(true),
  ],
];
for (const [name, args, check] of cases)
  test(
    name +
      " proposes only, reads back exact content, executes once through human path",
    async () => {
      const f = fixture(name, args);
      if (name === "resume_schedule")
        f.hub.updateSchedule(f.schedule.id, { active: false });
      const before = f.state();
      const t = await f.turn();
      expect(t.pendingAction.action).toBe(name);
      expect(t.pendingAction.tier).toBe(1);
      expect(t.pendingAction.requiresButton).toBe(false);
      expect(t.reply).toContain(t.pendingAction.summary);
      expect(t.pendingAction.summary).toContain("fleet");
      expect(f.state()).toEqual(before);
      const response = await f.approve(t);
      expect(response.status).toBe(200);
      const r: any = await response.json();
      check(f, r, t);
      const after = f.state();
      const repeat: any = await (await f.approve(t)).json();
      expect(repeat.result).toEqual(r.result);
      expect(f.state()).toEqual(after);
    },
  );
for (const [name, args] of cases)
  test(
    name +
      " rejects a wrong workspace or unknown workspace for global resources",
    async () => {
      const f = fixture(name, args);
      const wrapped = {
        complete: async (input: any) =>
          input.messages.at(-1).role === "tool"
            ? { reply: "Unavailable" }
            : {
                toolCalls: [
                  {
                    name: "propose_action",
                    arguments: {
                      action: name,
                      args: args(f),
                      workspace: [
                        "send_room_message",
                        "create_schedule",
                        "launch_agent",
                      ].includes(name)
                        ? "unknown-workspace"
                        : "acme",
                    },
                  },
                ],
              },
      };
      const { VoiceAgent } = await import("../src/voice-agent");
      const { VoiceActions } = await import("../src/voice-actions");
      const actions = new VoiceActions(f.store, f.hub);
      const voice = new VoiceAgent(f.store, {
        brain: wrapped,
        actions,
        hub: f.hub,
      });
      const before = f.state();
      const t: any = await voice.turn({
        text: "Do it",
        workspaceId: "default",
        save: true,
      });
      expect(t.pendingAction).toBeUndefined();
      expect(t.toolCalls[0].result.error).toBeDefined();
      expect(f.state()).toEqual(before);
    },
  );
test("Backlog creation, cross-workspace task, handoff refusal and knowledge rejection use existing semantics", async () => {
  for (const scenario of ["backlog", "foreign", "handoff", "knowledge"]) {
    const action =
      scenario === "handoff"
        ? "decide_request"
        : scenario === "knowledge"
          ? "decide_knowledge"
          : "create_task";
    const f = fixture(action, (f) =>
      scenario === "handoff"
        ? { request: f.handoff.id, approve: false }
        : scenario === "knowledge"
          ? { entry: f.knowledge.id, decision: "reject" }
          : {
              project: "fleet-project",
              title: "Queued work",
              description: "Plan",
              acceptance: "Ready",
              backlog: true,
            },
    );
    const t = await f.turn();
    const r: any = await (await f.approve(t)).json();
    if (action === "create_task")
      expect(f.store.getTask(r.result.taskId).status).toBe("backlog");
    else if (action === "decide_request")
      expect(f.store.getRequest(f.handoff.id).answer).toContain("Declined");
    else
      expect(
        f.hub.humanKnowledge("default", "get", f.knowledge.id).status,
      ).toBe("archived");
  }
});
test("tier 2 is button-only, warns, and no real tier-2 or tier-3 action is registered", async () => {
  let executed = 0;
  const registry = new VoiceActionRegistry([
    {
      name: "dummy_sensitive",
      description: "Test only",
      tier: 2,
      schema: { type: "object", properties: {}, additionalProperties: false },
      warning: "Test-only sensitive action",
      validate: () => ({}),
      summary: (_a: any, c: any) =>
        "Test sensitive operation in " + c.workspaceName,
      execute: () => ({ executed: ++executed }),
    },
  ]);
  const f = fixture("dummy_sensitive", () => ({}), {
    voiceActions: { registry },
  });
  const t = await f.turn();
  expect(t.pendingAction.requiresButton).toBe(true);
  expect(t.pendingAction.warning).toContain("Test-only");
  expect((await f.approve(t)).status).toBe(403);
  expect((await f.approve(t, { via: "spoken" })).status).toBe(403);
  expect(executed).toBe(0);
  expect((await f.approve(t, { via: "button" })).status).toBe(200);
  expect(executed).toBe(1);
  expect((await f.approve(t, { via: "button" })).status).toBe(200);
  expect(executed).toBe(1);
  expect(
    new VoiceActionRegistry().definitions().some((d: any) => d.tier >= 2),
  ).toBe(false);
});
for (const action of [
  "read_secret",
  "set_token",
  "spend_money",
  "publish_public",
  "change_voice_policy",
  "integrate_main",
  "approve_action",
])
  test("forbidden/unregistered " + action + " cannot be proposed", async () => {
    const f = fixture(action, () => ({}));
    const before = f.state();
    const t = await f.turn();
    expect(t.pendingAction).toBeUndefined();
    expect(t.toolCalls[0].result.validActions).toContain("send_message");
    expect(f.state()).toEqual(before);
  });
test("manager standing brief and tier-0 reads expose useful scoped data without credentials or writes", async () => {
  const f = managerFixture();
  fixtures.push(f);
  const { VoiceAgent } = await import("../src/voice-agent");
  const voice = new VoiceAgent(f.store, {
    hub: f.hub,
    storage: () => ({ free: 100, db: 2, repos: 3, artifacts: 4 }),
  });
  const before = f.state();
  expect(voice.instructions("default", true)).toContain(
    "Manager standing brief",
  );
  expect(voice.instructions("default", true)).toContain("acme-project");
  expect(voice.instructions("default", true)).toContain("opencode");
  for (const name of [
    "get_task",
    "list_agents",
    "read_requests",
    "read_schedules",
    "read_knowledge",
    "get_integration_status",
    "read_devices",
    "read_usage",
    "whats_new",
  ]) {
    const args = name === "get_task" ? { task: f.task.key } : {};
    const result: any = voice.executeTool(name, args, "default").result;
    expect(result.workspace).toBeDefined();
    expect(result.error).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(f.worker.token);
    expect(JSON.stringify(result)).not.toContain(f.device.token);
  }
  expect(f.state()).toEqual(before);
});
test("stop signals and DMs do not escape a failed execution-result transaction", async () => {
  const f = fixture("stop_agent", () => ({
    agent: "worker-1",
    question: "Explain the blocker",
  }));
  const t = await f.turn();
  let notifications = 0;
  f.hub.onChange(() => notifications++);
  const before = f.messages();
  f.store.db.run(
    "CREATE TRIGGER reject_result BEFORE UPDATE OF result_json ON voice_actions WHEN NEW.result_json IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture persistence failure'); END",
  );
  expect((await f.approve(t)).status).toBe(409);
  expect(f.stopped()).toBe(0);
  expect(f.hub.activityOf(f.worker.id).stopRequested).not.toBe(true);
  expect(f.messages()).toEqual(before);
  expect(notifications).toBe(0);
  expect((await f.approve(t)).status).toBe(409);
});
test("a new worker turn invalidates a stale stop proposal", async () => {
  const f = fixture("stop_agent", () => ({ agent: "worker-1" }));
  const t = await f.turn();
  f.hub.setActivity(f.worker, "working", "new task", "new-turn");
  expect((await f.approve(t)).status).toBe(409);
  expect(f.stopped()).toBe(0);
});
test("generic action cross-workspace creation and room delivery preserve the source session", async () => {
  const f = managerFixture();
  fixtures.push(f);
  const { VoiceAgent } = await import("../src/voice-agent");
  const { VoiceActions } = await import("../src/voice-actions");
  for (const action of ["create_task", "send_room_message"]) {
    const args =
      action === "create_task"
        ? {
            project: "acme-project",
            title: "Review API",
            description: "Check payments",
            acceptance: "Tests pass",
            assignee: "opencode",
          }
        : { text: "The review is ready" };
    const voice = new VoiceAgent(f.store, {
      hub: f.hub,
      actions: new VoiceActions(f.store, f.hub),
      brain: {
        complete: async (input) =>
          input.messages.at(-1).role === "tool"
            ? { reply: "Readback" }
            : {
                toolCalls: [
                  {
                    name: "propose_action",
                    arguments: { action, args, workspace: "acme" },
                  },
                ],
              },
      },
    });
    const t: any = await voice.turn({
      text: "Do this in acme",
      workspaceId: "default",
      save: true,
    });
    expect(t.pendingAction.workspaceName).toBe("acme");
    const r: any = await (await f.approve(t)).json();
    if (action === "create_task")
      expect(f.store.getTask(r.result.taskId)!.assignee).toBe(f.foreign.id);
    else
      expect(
        f.store.messagesSince("room:" + f.other.id, 0).at(-1)!.text,
      ).toContain(args.text!);
    expect(
      (
        f.store.db
          .query("SELECT workspace_id FROM voice_sessions WHERE id=?")
          .get(t.sessionId) as any
      ).workspace_id,
    ).toBe("default");
  }
});
for (const kind of ["message", "task"])
  test(
    "legacy " + kind + " pending rows remain readable and execute once",
    async () => {
      const f = managerFixture();
      fixtures.push(f);
      const t = await f.turn();
      const payload =
        kind === "message"
          ? {
              agent: "worker-1",
              agentId: f.worker.id,
              text: "Legacy approved text\n\n[Sent by you via voice]",
              workspaceName: "fleet",
              sessionWorkspaceId: "default",
            }
          : {
              project: "fleet-project",
              title: "Legacy task",
              description: "Old description",
              acceptance: "Old acceptance",
              assignee: "worker-2",
              assigneeId: f.second.id,
              note: "Sent by you via voice",
              workspaceName: "fleet",
              sessionWorkspaceId: "default",
            };
      const { canonical } = await import("../src/voice-capabilities");
      const { createHash } = await import("node:crypto");
      const id = crypto.randomUUID(),
        hash = createHash("sha256")
          .update(
            canonical({
              kind,
              workspaceId: "default",
              sessionId: t.sessionId,
              payload,
            }),
          )
          .digest("hex"),
        now = Date.now();
      f.store.db
        .query("INSERT INTO voice_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(
          id,
          kind,
          JSON.stringify(payload),
          hash,
          "default",
          t.sessionId,
          now,
          now + 600000,
          "pending",
          JSON.stringify([{ status: "pending", at: now }]),
          null,
          1,
        );
      const body = { sessionId: t.sessionId, payloadHash: hash };
      const r: any = await (
        await f.call("actions/" + id + "/approve", body)
      ).json();
      expect(r.action.tier).toBe(1);
      expect(r.action.requiresButton).toBe(false);
      if (kind === "message")
        expect(f.messages().at(-1)!.text).toBe(payload.text!);
      else expect(f.store.getTask(r.result.taskId)!.note).toBe(payload.note!);
      const state = f.state();
      expect((await f.call("actions/" + id + "/approve", body)).status).toBe(
        200,
      );
      expect(f.state()).toEqual(state);
    },
  );
test("tier-0 code reads preserve public commit SHA but never invalidate pending verification", async () => {
  const f = managerFixture();
  fixtures.push(f);
  const repo = f.hub.dataDir + "/repos/fleet-project.git";
  mkdirSync(f.hub.dataDir + "/repos", { recursive: true });
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { stdin: Buffer.alloc(0) });
    expect(p.exitCode).toBe(0);
    return p.stdout.toString().trim();
  };
  git("init", "--bare", repo);
  const tree = git("-C", repo, "mktree");
  const sha = git(
    "-C",
    repo,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit-tree",
    tree,
    "-m",
    "Fixture",
  );
  git("-C", repo, "update-ref", "refs/heads/main", sha);
  f.store.db
    .query(
      "INSERT INTO task_code(task_id,branch,author,updated_at) VALUES(?,?,?,?)",
    )
    .run(f.task.id, "worker-1/missing", f.worker.id, Date.now());
  f.store.db
    .query(
      "INSERT INTO task_verifications(task_id,branch,sha,reviewer,reviewer_name,note,state,reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      f.task.id,
      "worker-1/missing",
      sha,
      "human",
      "human",
      "fixture",
      "waiting",
      "",
      Date.now(),
      Date.now(),
    );
  const { VoiceAgent } = await import("../src/voice-agent");
  const result: any = new VoiceAgent(f.store, { hub: f.hub }).executeTool(
    "get_integration_status",
    {},
    "default",
  ).result;
  expect(result.workspaces[0].projects[0].mainSha).toBe(sha);
  expect(result.workspaces[0].pending[0].sha).toBe(sha);
  expect(
    (f.store.db.query("SELECT state FROM task_verifications").get() as any)
      .state,
  ).toBe("waiting");
});
test("human UI thread coverage resolves both named participants inside the selected workspace", async () => {
  const f = managerFixture();
  fixtures.push(f);
  const thread = "dm:" + [f.worker.id, f.second.id].sort().join(":");
  f.store.addMessage({
    thread,
    from: f.worker.id,
    text: "Review is ready; token=sk-fixture-private",
  });
  const { VoiceAgent } = await import("../src/voice-agent");
  const voice = new VoiceAgent(f.store, { hub: f.hub });
  const r: any = voice.executeTool(
    "read_thread",
    { thread: "agents:worker-1:worker-2" },
    "default",
  ).result;
  expect(r.workspace).toBe("fleet");
  expect(r.messages[0].text).toContain("Review is ready");
  expect(r.messages[0].text).not.toContain("sk-fixture-private");
  expect(
    voice.executeTool(
      "read_thread",
      { thread: "agents:worker-1:worker-2", workspace: "acme" },
      "default",
    ).status,
  ).toBe("error");
});
test("unsafe launch controls and injected tier-3 definitions are refused", async () => {
  for (const field of [
    "token",
    "instructions",
    "permissions",
    "runCmd",
    "asAgent",
  ]) {
    const f = fixture("launch_agent", (f) => ({
      device: f.device.id,
      name: "new-agent",
      harness: "codex",
      rootIndex: 0,
      [field]: "unsafe",
    }));
    const t = await f.turn();
    expect(t.pendingAction).toBeUndefined();
    expect(f.store.listDeviceRequests()).toHaveLength(0);
  }
  expect(
    () =>
      new VoiceActionRegistry([
        {
          name: "forbidden",
          tier: 3,
          description: "forbidden",
          schema: { type: "object", properties: {} },
          validate: () => ({}),
          summary: () => "",
          execute: () => ({}),
        } as any,
      ]),
  ).toThrow();
});
test("tier-2 readback warns, rejects invalid approval origins, and exposes generic tool definitions", async () => {
  const registry = new VoiceActionRegistry([
    {
      name: "dummy_warning",
      description: "Test only",
      tier: 2,
      schema: { type: "object", properties: {}, additionalProperties: false },
      warning: "Sensitive test operation",
      validate: () => ({}),
      summary: (_a, c) => "Test in " + c.workspaceName,
      execute: () => ({ ok: true }),
    },
  ]);
  const f = fixture("dummy_warning", () => ({}), {
    voiceActions: { registry },
  });
  const t = await f.turn();
  expect(t.reply).toContain("Warning: Sensitive test operation");
  expect(t.reply).toContain("spoken approval is disabled");
  expect((await f.approve(t, { via: "robot" })).status).toBe(400);
  const { VoiceAgent } = await import("../src/voice-agent");
  expect(
    new VoiceAgent(f.store)
      .toolDefinitions()
      .some((t) => t.name === "propose_action"),
  ).toBe(true);
});
test("public commit branding cannot restore an untrusted credential-shaped string", async () => {
  const { clean, publicVoiceCommit } = await import("../src/voice-safety");
  const sha = "a".repeat(40);
  const r: any = clean({
    mainSha: publicVoiceCommit(sha),
    untrusted: sha,
    credentials: { value: "fixture-secret" },
  });
  expect(r.mainSha).toBe(sha);
  expect(r.untrusted).toBe("[redacted]");
  expect(r.credentials).toBeUndefined();
});
test("answer proposals show the full bounded request rather than silently losing its tail", async () => {
  const f = fixture("answer_request", (f) => ({
    request: f.request.id,
    answer: "Proceed with review",
  }));
  const text = "Context ".repeat(180) + "The final question must be shown.";
  f.store.db
    .query("UPDATE requests SET text=? WHERE id=?")
    .run(text, f.request.id);
  const t = await f.turn();
  expect(t.pendingAction.summary).toContain(text);
  expect(f.store.getRequest(f.request.id)!.answer).toBeNull();
});
test("request_outcome preserves the human API for an unassigned task without inventing a recipient", async () => {
  const f = fixture("request_outcome", (f) => ({ task: f.task.key }));
  f.hub.humanRelease(f.task.id);
  const before = f.messages();
  const t = await f.turn();
  expect(t.pendingAction.action).toBe("request_outcome");
  expect((await f.approve(t)).status).toBe(200);
  expect(f.store.getTask(f.task.id)!.outcomeRequired).toBe(true);
  expect(f.messages()).toEqual(before);
});

test("list_tasks puts unfinished work first, filters by status and reports totals", () => {
  const f = managerFixture();
  fixtures.push(f);
  for (let i = 0; i < 60; i++) {
    const t = f.hub.humanCreateTask({ project: "fleet-project", title: "old done " + i });
    f.store.setStatus(t.id, "done");
  }
  f.hub.humanCreateTask({ project: "fleet-project", title: "still open task" });
  const registry = new VoiceActionRegistry();
  const ctx: any = { store: f.store, hub: f.hub, workspaceId: "default", workspaceName: "fleet", now: Date.now() };
  const active: any = registry.read("list_tasks", { status: "active" }, ctx);
  expect(active.tasks.map((t: any) => t.title)).toContain("still open task");
  expect(active.tasks.every((t: any) => t.status !== "done")).toBe(true);
  expect(active.total).toBeGreaterThan(60);
  expect(active.statusCounts.done).toBeGreaterThanOrEqual(60);
  const all: any = registry.read("list_tasks", {}, ctx);
  expect(all.tasks.length).toBeLessThanOrEqual(50);
  expect(all.tasks.some((t: any) => t.title === "still open task")).toBe(true);
  expect(all.truncated).toBe(true);
  const done: any = registry.read("list_tasks", { status: "done" }, ctx);
  expect(done.tasks.every((t: any) => t.status === "done")).toBe(true);
});
