import { test, expect, afterEach } from "bun:test";
import { createApp } from "../src/app";
import type { Brain, ToolCall } from "../src/voice-agent";
import { VoiceAgent } from "../src/voice-agent";
import { rmSync } from "node:fs";
const fixtures: ReturnType<typeof createApp>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.store.db.close();
    rmSync(f.hub.dataDir, { recursive: true, force: true });
  }
});
function setup(calls: ToolCall[]) {
  const brain: Brain = {
    complete: async (input) =>
      input.messages.at(-1).role === "tool"
        ? { reply: "Looked it up." }
        : { toolCalls: calls },
  };
  const f = createApp(":memory:", "human", { voiceAgent: { brain } });
  fixtures.push(f);
  const fleet = f.store.addWorkspace("fleet"),
    han = f.store.addWorkspace("han-test");
  const a = f.store.addAgent({
    name: "claude-laptop",
    owner: "fixture",
    device: "fixture",
    skills: [],
  });
  f.store.setAgentWorkspace(a.id, han.id);
  const local = f.store.addAgent({
    name: "local-agent",
    owner: "fixture",
    device: "fixture",
    skills: [],
  });
  f.store.setAgentWorkspace(local.id, fleet.id);
  const call = (path: string, body: any) =>
    f.app.request("/api/voice/" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer human",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const turn = async () =>
    (await (
      await call("turn", {
        text: "Tell claude-laptop in han-test to host the page",
        workspaceId: fleet.id,
        save: true,
      })
    ).json()) as any;
  const decide = (t: any) =>
    call("actions/" + t.pendingAction.id + "/approve", {
      sessionId: t.sessionId,
      payloadHash: t.pendingAction.payloadHash,
    });
  return { ...f, fleet, han, a, local, call, turn, decide };
}
test("cross-workspace message card/readback/hash approve the stored target exactly once", async () => {
  const f = setup([
    {
      name: "propose_message",
      arguments: {
        workspace: "HAN-TEST",
        agent: "claude-laptop",
        text: "Host the visual page through ngrok and send me the URL.",
      },
    },
  ]);
  const t = await f.turn();
  expect(t.pendingAction.workspaceId).toBe(f.han.id);
  expect(t.pendingAction.workspaceName).toBe("han-test");
  expect(t.reply).toContain("Message to claude-laptop in han-test:");
  expect(
    f.store.messagesSince("dm:" + [f.a.id, "human"].sort().join(":"), 0),
  ).toHaveLength(0);
  expect((await f.decide(t)).status).toBe(200);
  expect((await f.decide(t)).status).toBe(200);
  const messages = f.store.messagesSince(
    "dm:" + [f.a.id, "human"].sort().join(":"),
    0,
  );
  expect(messages).toHaveLength(1);
  expect(messages[0].text).toBe(t.pendingAction.text);
});
test("cross-workspace task uses the target project and assignee while approval stays session-bound", async () => {
  const f = setup([
    {
      name: "propose_task",
      arguments: {
        workspace: "han-test",
        project: "han-project",
        title: "Host page",
        description: "Use ngrok",
        acceptance: "Return URL",
        assignee: "claude-laptop",
      },
    },
  ]);
  f.store.ensureProject("han-project", f.han.id);
  const t = await f.turn();
  expect(t.pendingAction.workspaceName).toBe("han-test");
  expect(t.reply).toContain("han-test");
  expect(
    (
      await f.call("actions/" + t.pendingAction.id + "/approve", {
        sessionId: "wrong",
        payloadHash: t.pendingAction.payloadHash,
      })
    ).status,
  ).toBe(409);
  const response: any = await (await f.decide(t)).json();
  const task = f.store.getTask(response.result.taskId)!;
  expect(f.store.projectWorkspace(task.project)).toBe(f.han.id);
  expect(task.assignee).toBe(f.a.id);
});
test("missing workspace and wrong-workspace agents return actionable model-visible scope errors", async () => {
  const f = setup([
    {
      name: "propose_message",
      arguments: {
        workspace: "missing",
        agent: "claude-laptop",
        text: "Host page",
      },
    },
    {
      name: "propose_message",
      arguments: {
        workspace: "fleet",
        agent: "claude-laptop",
        text: "Host page",
      },
    },
  ]);
  const t = await f.turn();
  expect(t.pendingAction).toBeUndefined();
  expect(t.toolCalls[0].result.validWorkspaces).toContain("han-test");
  expect(t.toolCalls[0].result.error).toContain("Unknown workspace");
  expect(t.toolCalls[1].result.workspace).toBe("fleet");
  expect(t.toolCalls[1].result.validAgents).toEqual(["local-agent"]);
});
test("read requests/thread honor workspace and every read result labels actual scope", async () => {
  const f = setup([]);
  f.store.addRequest({
    fromAgent: f.a.id,
    owner: "fixture",
    kind: "decision",
    text: "Foreign request",
  });
  f.store.addRequest({
    fromAgent: f.local.id,
    owner: "fixture",
    kind: "decision",
    text: "Local request",
  });
  f.store.addMessage({
    thread: "room:" + f.han.id,
    from: f.a.id,
    text: "Foreign room",
  });
  f.store.addMessage({
    thread: "room:" + f.fleet.id,
    from: f.local.id,
    text: "Local room",
  });
  const task = f.hub.humanCreateTask({
    project: "han-project",
    title: "Foreign task",
    workspaceId: f.han.id,
  });
  const voice = new VoiceAgent(f.store);
  for (const name of [
    "list_tasks",
    "list_agents",
    "read_requests",
    "read_thread",
    "get_task",
  ]) {
    const args: any = {
      workspace: "han-test",
      ...(name === "read_thread" ? { thread: "room" } : {}),
      ...(name === "get_task" ? { task: task.key } : {}),
    };
    const result: any = voice.executeTool(name, args, f.fleet.id).result;
    expect(result.workspace).toBe("han-test");
    if (name === "read_requests")
      expect(result.requests.map((r: any) => r.text)).toEqual([
        "Foreign request",
      ]);
    if (name === "read_thread")
      expect(result.messages.map((m: any) => m.text)).toEqual(["Foreign room"]);
  }
  const local: any = voice.executeTool("read_requests", {}, f.fleet.id).result;
  expect(local.workspace).toBe("fleet");
  expect(local.requests.map((r: any) => r.text)).toEqual(["Local request"]);
  const index: any = voice.executeTool(
    "list_workspaces",
    {},
    f.fleet.id,
  ).result;
  expect(index.workspace).toBe("all");
  expect(index.workspaces.every((w: any) => w.workspace === w.name)).toBe(true);
});
test("omitting workspace preserves session targeting and target moves before approval still fail", async () => {
  const f = setup([
    {
      name: "propose_message",
      arguments: { agent: "local-agent", text: "Host page" },
    },
  ]);
  const t = await f.turn();
  expect(t.pendingAction.workspaceId).toBe(f.fleet.id);
  expect(t.pendingAction.workspaceName).toBe("fleet");
  f.store.setAgentWorkspace(f.local.id, f.han.id);
  expect((await f.decide(t)).status).toBe(409);
});
test("workspace labels survive bounded read truncation and renamed targets require a fresh card", async () => {
  const f = setup([
    {
      name: "propose_message",
      arguments: {
        workspace: "han-test",
        agent: "claude-laptop",
        text: "Host page",
      },
    },
  ]);
  f.store.addRequest({
    fromAgent: f.a.id,
    owner: "fixture",
    kind: "decision",
    text: "large ".repeat(4000),
  });
  const result: any = new VoiceAgent(f.store).executeTool(
    "read_requests",
    { workspace: "han-test" },
    f.fleet.id,
  ).result;
  expect(result.workspace).toBe("han-test");
  expect(result.truncated).toBe(true);
  const t = await f.turn();
  f.store.renameWorkspace(f.han.id, "renamed");
  expect((await f.decide(t)).status).toBe(409);
});
