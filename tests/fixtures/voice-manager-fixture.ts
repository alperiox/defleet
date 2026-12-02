import { createApp } from "../../src/app";
import type { Brain } from "../../src/voice-agent";
export function managerFixture(brain?: Brain, options: any = {}) {
  const app = createApp(":memory:", "human", {
    hubOwner: "owner",
    ...options,
    voiceAgent: {
      brain: brain ?? {
        complete: async (input) =>
          input.messages.at(-1).role === "tool"
            ? { reply: "Here is the proposal." }
            : { reply: "In fleet, there are two agents." },
      },
      ...options.voiceAgent,
    },
  });
  const { store, hub } = app;
  // Registry effect tests use in-memory projects; canonical Git is tested separately.
  store.projectCreated = () => {};
  store.renameWorkspace("default", "fleet");
  const other = store.addWorkspace("acme");
  const agent = (name: string, workspaceId = "default") => {
    const a = store.addAgent({
      name,
      workspaceId,
      owner: "owner",
      device: "fixture",
      skills: [],
    });
    return { ...store.agentById(a.id)!, token: a.token };
  };
  const worker = agent("worker-1"),
    second = agent("worker-2"),
    foreign = agent("opencode", other.id);
  const task = hub.humanCreateTask({
    project: "fleet-project",
    title: "Review page",
    assignee: worker.id,
  });
  store.ensureProject("acme-project", other.id);
  const request = store.addRequest({
    fromAgent: worker.id,
    owner: "owner",
    kind: "decision",
    text: "Should I continue?",
  });
  const handoff = store.addRequest({
    fromAgent: second.id,
    owner: "owner",
    kind: "handoff",
    text: "May I take over?",
    taskId: task.id,
  });
  const schedule = hub.createSchedule({ agent: worker.name, everyMinutes: 10 });
  const knowledge = hub.proposeKnowledge(worker, {
    kind: "gotcha",
    title: "Fixture note",
    body: "Reusable fixture lesson.",
    verify: "Check fixture",
    project: "fleet-project",
  });
  const device = store.addDevice("Fixture Mac");
  store.touchDevice(device.id, {
    harnesses: [{ id: "codex", label: "Codex", path: "/fixture/codex" }],
    roots: ["/fixture/work"],
    models: { codex: ["fixture-model"] },
  });
  let stopped = 0;
  hub.setActivity(worker, "working", "fixture work", "fixture-turn");
  hub.onAgentStop(worker.id, () => stopped++);
  const call = (path: string, body: any) =>
    app.app.request("/api/voice/" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer human",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const turn = async (
    text = "Please perform the action",
    workspaceId = "default",
  ) =>
    (await (
      await call("turn", { text, workspaceId, save: true })
    ).json()) as any;
  const approve = (t: any, extra: any = {}) =>
    call("actions/" + t.pendingAction.id + "/approve", {
      sessionId: t.sessionId,
      payloadHash: t.pendingAction.payloadHash,
      ...extra,
    });
  const messages = () =>
    [...store.roomMessages(), ...store.dmsWithHuman()].map((m) => ({
      id: m.id,
      thread: m.thread,
      text: m.text,
    }));
  const state = () => ({
    tasks: store.listTasks(),
    requests: store.openRequests(),
    messages: messages(),
    schedules: store.listSchedules(),
    agents: store
      .listAgents()
      .map((a) => ({ id: a.id, name: a.name, workspaceId: a.workspaceId })),
    launches: store
      .listDeviceRequests()
      .map((r) => ({ id: r.id, status: r.status, agentId: r.agentId })),
    knowledge: hub.humanKnowledge("default", "get", knowledge.id),
    stopped,
  });
  return {
    ...app,
    worker,
    second,
    foreign,
    other,
    task,
    request,
    handoff,
    schedule,
    knowledge,
    device,
    call,
    turn,
    approve,
    messages,
    state,
    stopped: () => stopped,
  };
}
