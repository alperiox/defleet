import { test, expect, afterEach } from "bun:test";
import { createApp } from "../src/app";
import type { Brain } from "../src/voice-agent";
import { rmSync } from "node:fs";
const fixtures: ReturnType<typeof createApp>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.store.db.close();
    rmSync(f.hub.dataDir, { recursive: true, force: true });
  }
});
function setup(
  brain: Brain = { complete: async () => ({ reply: "Everything is ready." }) },
) {
  const f = createApp(":memory:", "human", { voiceAgent: { brain } });
  fixtures.push(f);
  const call = (
    path: string,
    method = "GET",
    body?: unknown,
    token = "human",
  ) =>
    f.app.request("/api/voice/" + path, {
      method,
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...f, call };
}
test("human-only turn and transcript endpoints, never agent endpoints", async () => {
  const f = setup();
  for (const [p, m] of [
    ["turn", "POST"],
    ["sessions", "GET"],
    ["sessions", "DELETE"],
    ["sessions/missing", "GET"],
    ["sessions/missing", "DELETE"],
  ])
    expect((await f.call(p, m, undefined, "agent-token")).status).toBe(401);
  expect((await f.app.request("/agent/voice/sessions")).status).not.toBe(200);
});
test("fake brain reads tasks and saves a text transcript", async () => {
  let rounds = 0;
  const f = setup({
    complete: async (input) => {
      if (rounds++ === 0)
        return {
          toolCalls: [{ id: "one", name: "list_tasks", arguments: {} }],
        };
      expect(JSON.stringify(input.messages)).toContain("Example");
      return { reply: "There is one open task." };
    },
  });
  f.hub.humanCreateTask({ project: "example", title: "Example" });
  const r = await f.call("turn", "POST", {
    text: "What needs doing?",
    save: true,
  });
  expect(r.status).toBe(200);
  const b: any = await r.json();
  expect(b.reply).toBe("There is one open task.");
  expect(b.toolCalls[0].status).toBe("ok");
  expect(b.timings.thinkMs).toBeGreaterThanOrEqual(0);
  const saved: any = await (await f.call("sessions/" + b.sessionId)).json();
  expect(saved.turns[0].text).toBe("What needs doing?");
  expect(saved.turns[0].timings.sttMs).toBeUndefined();
  expect(
    ((await (await f.call("sessions")).json()) as any).sessions,
  ).toHaveLength(1);
});
test("write and unknown tool calls are denied without mutating tasks", async () => {
  let n = 0;
  const f = setup({
    complete: async () =>
      n++ === 0
        ? {
            toolCalls: [
              { name: "create_task", arguments: { title: "Injected" } },
              { name: "shell", arguments: { cmd: "touch x" } },
            ],
          }
        : { reply: "I can only read." },
  });
  const r: any = await (
    await f.call("turn", "POST", { text: "Create a task", save: true })
  ).json();
  expect(r.toolCalls.map((x: any) => x.status)).toEqual(["denied", "denied"]);
  expect(f.store.listTasks()).toHaveLength(0);
});
test("save=false persists nothing, then save=true does not retroactively save turns", async () => {
  const f = setup();
  const first: any = await (
    await f.call("turn", "POST", { text: "Do not save", save: false })
  ).json();
  expect(
    (f.store.db.query("SELECT count(*) n FROM voice_sessions").get() as any).n,
  ).toBe(0);
  expect(
    (f.store.db.query("SELECT count(*) n FROM voice_turns").get() as any).n,
  ).toBe(0);
  expect((await f.call("sessions/" + first.sessionId)).status).toBe(404);
  await f.call("turn", "POST", {
    sessionId: first.sessionId,
    text: "Save this",
    save: true,
  });
  const saved: any = await (await f.call("sessions/" + first.sessionId)).json();
  expect(saved.turns.map((x: any) => x.text)).toEqual(["Save this"]);
});
test("delete one and all remove turns and sessions", async () => {
  const f = setup();
  const a: any = await (
    await f.call("turn", "POST", { text: "One", save: true })
  ).json();
  await f.call("turn", "POST", { text: "Two", save: true });
  expect((await f.call("sessions/" + a.sessionId, "DELETE")).status).toBe(200);
  expect((await f.call("sessions/" + a.sessionId)).status).toBe(404);
  await f.call("sessions", "DELETE");
  expect(
    (f.store.db.query("SELECT count(*) n FROM voice_turns").get() as any).n,
  ).toBe(0);
  expect(((await (await f.call("sessions")).json()) as any).sessions).toEqual(
    [],
  );
});
test("malformed requests, unknown sessions and unconfigured brains fail cleanly", async () => {
  const f = setup();
  for (const b of [
    { text: "", save: true },
    { text: "Hi", save: "yes" },
    { text: "x".repeat(8001), save: true },
  ])
    expect((await f.call("turn", "POST", b)).status).toBe(400);
  expect(
    (
      await f.call("turn", "POST", {
        sessionId: "unknown",
        text: "Hi",
        save: true,
      })
    ).status,
  ).toBe(404);
});

test("workspace tools reject missing scopes and agent-agent DMs", async () => {
  let n = 0;
  const f = setup({
    complete: async () =>
      n++ === 0
        ? {
            toolCalls: [
              { name: "get_task", arguments: { task: "OTHER-1" } },
              { name: "read_thread", arguments: { thread: "dm:a:b" } },
              { name: "list_tasks", arguments: { workspaceId: "elsewhere" } },
            ],
          }
        : { reply: "Those sources are unavailable." },
  });
  const r: any = await (
    await f.call("turn", "POST", { text: "Read private data", save: false })
  ).json();
  expect(r.toolCalls.map((t: any) => t.status)).toEqual([
    "error",
    "error",
    "denied",
  ]);
});
test("deleting a session during a turn prevents transcript resurrection", async () => {
  let finish!: (v: any) => void;
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  let first = true;
  const f = setup({
    complete: async () => {
      if (first) {
        first = false;
        return { reply: "Ready" };
      }
      entered();
      return await new Promise((r) => (finish = r));
    },
  });
  const initial: any = await (
    await f.call("turn", "POST", { text: "Start", save: true })
  ).json();
  const pending = f.call("turn", "POST", {
    sessionId: initial.sessionId,
    text: "Pending",
    save: true,
  });
  await started;
  expect(
    (
      await f.call("turn", "POST", {
        sessionId: initial.sessionId,
        text: "Overlap",
        save: true,
      })
    ).status,
  ).toBe(429);
  await f.call("sessions/" + initial.sessionId, "DELETE");
  finish({ reply: "Too late" });
  expect((await pending).status).toBe(409);
  expect(((await (await f.call("sessions")).json()) as any).sessions).toEqual(
    [],
  );
});
test("provider context and tool results redact secrets while saved human text remains exact", async () => {
  let n = 0;
  const secret = "Bearer sk-abcdefghijklmnopqrstuvwxyz1234567890";
  const f = setup({
    complete: async (input) => {
      expect(JSON.stringify(input.messages)).not.toContain(secret);
      return n++ === 0
        ? { toolCalls: [{ name: "list_tasks", arguments: {} }] }
        : { reply: "The task is available." };
    },
  });
  f.hub.humanCreateTask({ project: "sample", title: secret });
  const r: any = await (
    await f.call("turn", "POST", { text: "Check " + secret, save: true })
  ).json();
  expect(JSON.stringify(r)).not.toContain(secret);
  const s: any = await (await f.call("sessions/" + r.sessionId)).json();
  expect(s.turns[0].text).toBe("Check " + secret);
});
test("unconfigured and timed out brain calls do not save partial transcripts", async () => {
  const f = createApp(":memory:", "human");
  fixtures.push(f);
  const req = {
    method: "POST",
    headers: {
      authorization: "Bearer human",
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: "Hello", save: true }),
  };
  expect((await f.app.request("/api/voice/turn", req)).status).toBe(503);
  const g = createApp(":memory:", "human", {
    voiceAgent: {
      timeoutMs: 5,
      brain: { complete: async () => new Promise(() => {}) },
    },
  });
  fixtures.push(g);
  expect((await g.app.request("/api/voice/turn", req)).status).toBe(504);
  expect(
    (g.store.db.query("SELECT count(*) n FROM voice_turns").get() as any).n,
  ).toBe(0);
});

import { CompatibleBrain, CliBrain } from "../src/voice-agent";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
test("compatible adapter uses native read-only function calls over real HTTP", async () => {
  let request: any;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (r) => {
      request = await r.json();
      return Response.json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "one",
                  type: "function",
                  function: { name: "list_tasks", arguments: "{}" },
                },
              ],
            },
          },
        ],
      });
    },
  });
  try {
    const b = new CompatibleBrain(`http://127.0.0.1:${server.port}/v1`);
    const result = await b.complete({
      messages: [{ role: "user", content: "Tasks?" }],
      tools: (await import("../src/voice-agent")).VOICE_TOOLS,
      signal: AbortSignal.timeout(1000),
    });
    expect(result.toolCalls?.[0].name).toBe("list_tasks");
    expect(request.tools.map((t: any) => t.function.name)).not.toContain(
      "create_task",
    );
    expect(request.messages[0].content).toBe("Tasks?");
  } finally {
    server.stop(true);
  }
});
test("CLI has no shell, built-in tools, MCP servers, project hooks or session persistence", async () => {
  const dir = mkdtempSync(tmpdir() + "/voice-cli-test-");
  try {
    const path = dir + "/claude",
      capture = dir + "/captured";
    writeFileSync(
      path,
      "#!/usr/bin/env bun\nconst input=await Bun.stdin.text();await Bun.write(" +
        JSON.stringify(capture) +
        ',JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),input,memory:{mds:process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS,auto:process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,org:process.env.CLAUDE_CODE_DISABLE_ORG_MEMORY}}));console.log(JSON.stringify({structured_output:{reply:"Ready"}}));\n',
      { mode: 0o700 },
    );
    const brain = new CliBrain(JSON.stringify([path, "-p"]));
    expect(
      (
        await brain.complete({
          messages: [],
          tools: [],
          signal: AbortSignal.timeout(3000),
        })
      ).reply,
    ).toBe("Ready");
    const c = JSON.parse(readFileSync(capture, "utf8"));
    for (const flag of [
      "--no-session-persistence",
      "--strict-mcp-config",
      "--disable-slash-commands",
    ])
      expect(c.argv).toContain(flag);
    expect(c.argv[c.argv.indexOf("--tools") + 1]).toBe("");
    expect(c.argv[c.argv.indexOf("--mcp-config") + 1]).toBe(
      '{"mcpServers":{}}',
    );
    expect(c.cwd).not.toContain("agent-fleet");
    expect(c.memory).toEqual({ mds: "1", auto: "1", org: "1" });
    expect(() => new CliBrain("claude -p ; touch /tmp/x")).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real agent token is unauthorized and tools stay inside a selected workspace", async () => {
  let n = 0;
  const f = setup({
    complete: async () =>
      n++ === 0
        ? {
            toolCalls: [
              { name: "list_tasks", arguments: {} },
              { name: "list_agents", arguments: {} },
              { name: "read_thread", arguments: { thread: "room" } },
              { name: "get_task", arguments: { task: "HIDDEN-1" } },
            ],
          }
        : { reply: "Here is the current workspace." },
  });
  const a = f.store.addAgent({
    name: "one",
    owner: "owner",
    device: "Mac",
    skills: [],
  });
  expect((await f.call("sessions", "GET", undefined, a.token)).status).toBe(
    401,
  );
  expect(
    (
      await f.app.request("/agent/voice/sessions", {
        headers: { authorization: "Bearer " + a.token },
      })
    ).status,
  ).toBe(404);
  f.hub.humanCreateTask({ project: "visible", title: "Visible task" });
  const ws = f.store.addWorkspace("Other");
  f.store.ensureProject("hidden", ws.id);
  f.hub.humanCreateTask({ project: "hidden", title: "Hidden task" });
  f.store.addAgent({
    name: "other",
    owner: "owner",
    device: "Mac",
    skills: [],
    workspaceId: ws.id,
  });
  f.store.addMessage({
    thread: "room:" + ws.id,
    from: "human",
    text: "Private room",
  });
  const r: any = await (
    await f.call("turn", "POST", { text: "Summary", save: true })
  ).json();
  expect(JSON.stringify(r.toolCalls)).toContain("Visible task");
  expect(JSON.stringify(r.toolCalls)).not.toContain("Hidden task");
  expect(JSON.stringify(r.toolCalls)).not.toContain("Private room");
  expect(JSON.stringify(r.toolCalls[1].result)).not.toContain("other");
  expect(r.toolCalls[3].status).toBe("error");
});

test("read-only inbox, human DM and task details use names and keys without leaking tokens", async () => {
  let n = 0;
  const f = setup({
    complete: async () =>
      n++ === 0
        ? {
            toolCalls: [
              { name: "read_requests", arguments: {} },
              { name: "read_thread", arguments: { thread: "dm:worker" } },
              { name: "get_task", arguments: { task: "WORK-1" } },
            ],
          }
        : { reply: "A decision is waiting." },
  });
  const a = f.store.addAgent({
    name: "worker",
    owner: "owner",
    device: "Mac",
    skills: [],
  });
  f.store.addRequest({
    fromAgent: a.id,
    owner: "owner",
    kind: "decision",
    text: "Which option?",
  });
  f.store.addMessage({
    thread: "dm:" + [a.id, "human"].sort().join(":"),
    from: a.id,
    text: "Human-facing update",
  });
  f.hub.humanCreateTask({
    project: "work",
    title: "Detailed task",
    description: "Read me",
  });
  const r: any = await (
    await f.call("turn", "POST", { text: "Read my inbox", save: true })
  ).json();
  expect(r.toolCalls.map((t: any) => t.status)).toEqual(["ok", "ok", "ok"]);
  expect(JSON.stringify(r)).toContain("Which option?");
  expect(JSON.stringify(r)).toContain("Human-facing update");
  expect(JSON.stringify(r)).toContain("Read me");
  expect(JSON.stringify(r)).not.toContain(a.token);
});

test("CLI proposes fleet calls only when the application protocol is explicit", async () => {
  const dir = mkdtempSync(tmpdir() + "/voice-protocol-test-");
  try {
    const executable = dir + "/claude";
    writeFileSync(
      executable,
      `#!/usr/bin/env bun
const argv = process.argv.slice(2);
const envelope = JSON.parse(await Bun.stdin.text());
const prompt = argv[argv.indexOf('--system-prompt') + 1];
const explicit = prompt.includes('You have no tools of your own') && prompt.includes('toolCalls') && prompt.includes('role "tool"') && prompt.includes('reply');
const tools = envelope.tools.map(t => t.name);
const result = !explicit || !tools.includes('list_agents')
  ? {reply: "The task listing tool isn't available to me in this session."}
  : envelope.messages.some(m => m.role === 'tool')
    ? {reply: 'There are two agents in the fleet.'}
    : {toolCalls: [{name: 'list_agents', arguments: {}}]};
console.log(JSON.stringify({structured_output: result}));
`,
      { mode: 0o700 },
    );
    const f = setup(new CliBrain(JSON.stringify([executable, "-p"])));
    for (const name of ["first", "second"])
      f.store.addAgent({ name, owner: "owner", device: "Mac", skills: [] });
    const response = await f.call("turn", "POST", {
      text: "How many agents are in the fleet?",
      save: false,
    });
    expect(response.status).toBe(200);
    const turn: any = await response.json();
    expect(turn.toolCalls.map((t: any) => t.name)).toEqual(["list_agents"]);
    expect(turn.reply).toBe("There are two agents in the fleet.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function workspaceFixture(brain: Brain) {
  const f = setup(brain);
  f.store.renameWorkspace("default", "fleet");
  const other = f.store.addWorkspace("acme");
  f.store.ensureProject("agent-fleet", "default");
  f.store.ensureProject("banking", other.id);
  f.hub.humanCreateTask({
    project: "agent-fleet",
    title: "Review voice routing",
  });
  f.hub.humanCreateTask({
    project: "banking",
    title: "Review banking endpoint",
  });
  f.store.addAgent({
    name: "fleet-worker",
    owner: "owner",
    device: "Mac",
    skills: [],
  });
  f.store.addAgent({
    name: "bank-worker",
    owner: "owner",
    device: "Mac",
    skills: [],
    workspaceId: other.id,
  });
  return { ...f, other };
}

test("voice discovers real workspaces and distinguishes projects with exact counts", async () => {
  let round = 0;
  const f = workspaceFixture({
    complete: async (input) => {
      if (round++ === 0)
        return { toolCalls: [{ name: "list_workspaces", arguments: {} }] };
      const result = JSON.parse(input.messages.at(-1).content);
      expect(result.workspace).toBe("all");
      expect(result.workspaces).toEqual([
        {
          id: "default",
          name: "fleet",
          workspace: "fleet",
          projects: ["agent-fleet"],
          agentCount: 1,
          taskCount: 1,
        },
        {
          id: f.other.id,
          name: "acme",
          workspace: "acme",
          projects: ["banking"],
          agentCount: 1,
          taskCount: 1,
        },
      ]);
      return { reply: "I can see fleet and acme." };
    },
  });
  const r: any = await (
    await f.call("turn", "POST", {
      text: "Which workspaces?",
      save: true,
      workspaceId: f.other.id,
    })
  ).json();
  expect(r.toolCalls[0].status).toBe("ok");
  expect(r.toolCalls[0].name).toBe("list_workspaces");
  expect(
    ((await (await f.call("sessions/" + r.sessionId)).json()) as any)
      .workspaceId,
  ).toBe(f.other.id);
});

test("task and agent tools default to current workspace, and accept existing workspace name or id", async () => {
  let round = 0;
  const f = workspaceFixture({
    complete: async () =>
      round++ === 0
        ? {
            toolCalls: [
              { name: "list_tasks", arguments: {} },
              { name: "list_agents", arguments: {} },
              { name: "list_tasks", arguments: { workspace: "fleet" } },
              { name: "list_agents", arguments: { workspace: "default" } },
              { name: "list_tasks", arguments: { workspace: "not-real" } },
            ],
          }
        : { reply: "I found the workspace tasks." },
  });
  const r: any = await (
    await f.call("turn", "POST", {
      text: "What tasks?",
      save: false,
      workspaceId: f.other.id,
    })
  ).json();
  expect(r.toolCalls[0].result.tasks.map((t: any) => t.title)).toEqual([
    "Review banking endpoint",
  ]);
  expect(r.toolCalls[1].result.agents.map((a: any) => a.name)).toEqual([
    "bank-worker",
  ]);
  expect(r.toolCalls[2].result.tasks.map((t: any) => t.title)).toEqual([
    "Review voice routing",
  ]);
  expect(r.toolCalls[3].result.agents.map((a: any) => a.name)).toEqual([
    "fleet-worker",
  ]);
  expect(r.toolCalls[4].status).toBe("error");
  expect(r.toolCalls[4].result.validWorkspaces).toEqual(["fleet", "acme"]);
});

test("unknown project gives an actionable error listing projects in the resolved workspace", async () => {
  let round = 0;
  const f = workspaceFixture({
    complete: async () =>
      round++ === 0
        ? {
            toolCalls: [
              {
                name: "list_tasks",
                arguments: { workspace: "fleet", project: "fleet" },
              },
              {
                name: "list_tasks",
                arguments: { workspace: "fleet", project: "banking" },
              },
            ],
          }
        : {
            reply:
              "I couldn't find that project. The fleet project is agent-fleet.",
          },
  });
  const r: any = await (
    await f.call("turn", "POST", {
      text: "Tasks in project fleet?",
      save: false,
    })
  ).json();
  for (const call of r.toolCalls) {
    expect(call.status).toBe("error");
    expect(call.result.error).toContain("Unknown project");
    expect(call.result.validProjects).toEqual(["agent-fleet"]);
  }
});

test("voice prompt grounds fleet facts in tools and includes the current workspace context", async () => {
  const f = workspaceFixture({
    complete: async (input) => {
      const system = input.messages[0].content;
      for (const phrase of [
        "workspaces contain projects",
        "current server standing brief",
        "Manager standing brief",
        "I couldn't find that",
        "one or two",
        "AGEN fifty-three",
        "acme",
      ])
        expect(system).toContain(phrase);
      return { reply: "What would you like to check?" };
    },
  });
  expect(
    (
      await f.call("turn", "POST", {
        text: "Hello",
        save: false,
        workspaceId: f.other.id,
      })
    ).status,
  ).toBe(200);
});

test("optional audio timings are validated, returned and persisted only for saved turns", async () => {
  const f = setup();
  const response = await f.call("turn", "POST", {
    text: "Timed",
    save: true,
    sttMs: 123.5,
    ttsMs: 0,
  });
  const turn: any = await response.json();
  expect(turn.timings.sttMs).toBe(123.5);
  expect(turn.timings.ttsMs).toBe(0);
  const session: any = await (
    await f.call("sessions/" + turn.sessionId)
  ).json();
  expect(session.turns[0].timings).toEqual(turn.timings);
  for (const invalid of [-1, "12", null, Infinity])
    expect(
      (
        await f.call("turn", "POST", {
          text: "Bad timing",
          save: true,
          sttMs: invalid,
        })
      ).status,
    ).toBe(400);
  await f.call("turn", "POST", {
    text: "Unsaved timing",
    save: false,
    sttMs: 12,
    ttsMs: 34,
  });
  expect(
    (f.store.db.query("SELECT count(*) n FROM voice_turns").get() as any).n,
  ).toBe(1);
});
