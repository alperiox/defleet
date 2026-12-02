import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createApp } from "../src/app";
import { startExistingOnDevice, type AgentConfig } from "../cli/fleet";

function fixture() {
  const f = createApp(":memory:", "human-token");
  const d = f.store.addDevice("test-device");
  f.store.touchDevice(d.id, { canStartExisting: true, roots: ["/work"] });
  const a = f.store.addAgent({ name: "sleeper", owner: "owner", device: "test-device", skills: [], deviceId: d.id });
  const agent = () => f.store.agentById(a.id)!;
  const call = (path: string, body: object, token = "human-token") => f.app.request(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const enabled = () => f.store.setAutoStart(a.id, true);
  const starts = () => f.store.agentStartRequests(a.id);
  return { ...f, d, a, agent, call, enabled, starts };
}

test("opt-in defaults off; only human-addressed messages start an offline agent, once", async () => {
  const f = fixture();
  expect(f.agent().autoStart).toBe(false);
  f.hub.humanDm("sleeper", "off"); expect(f.starts()).toHaveLength(0);
  expect((await f.call("/api/agents/sleeper/auto-start", { enabled: true })).status).toBe(200);
  const other = f.store.addAgent({ name: "other", owner: "owner", device: "x", skills: [] });
  f.hub.say(f.store.agentById(other.id)!, "dm:sleeper", "not human"); expect(f.starts()).toHaveLength(0);
  f.hub.humanSay("unaddressed room message"); expect(f.starts()).toHaveLength(0);
  const m = f.hub.humanDm("sleeper", "wake up");
  f.hub.humanDm("sleeper", "second message"); expect(f.starts()).toHaveLength(1);
  expect(f.starts()[0].payload).toEqual({ agentName: "sleeper", backlogConfirmation: false, reuse: true });
  expect(f.store.getCursors(f.a.id).msg).toBe(0);
  expect(f.hub.deliveryFor(m)[0].state).toBe("queued");
  const pulled: any = await (await f.call("/device/pull", {}, f.d.token)).json();
  expect(pulled.requests).toHaveLength(1); expect(pulled.requests[0].kind).toBe("start");
  // A fake local runner records a heartbeat and pulls the still-queued human message. No model is called.
  f.hub.setActivity(f.agent(), "idle");
  const work = await f.hub.waitForWork(f.agent(), 0);
  expect(work.items.some((x: any) => x.type === "message" && x.message.id === m.id)).toBe(true);
  f.hub.humanDm("sleeper", "already online"); expect(f.starts()).toHaveLength(1);
});

test("two attempts per hour; failure keeps the agent's token and message intact", async () => {
  const f = fixture(); f.enabled();
  for (let i = 0; i < 2; i++) {
    f.hub.humanDm("sleeper", "retry " + i);
    const r = f.starts().at(-1)!;
    await f.call(`/device/requests/${r.id}/result`, { status: "failed", message: "missing local config" }, f.d.token);
    expect(f.store.agentByToken(f.a.token)?.name).toBe("sleeper");
  }
  f.hub.humanDm("sleeper", "third"); expect(f.starts()).toHaveLength(2);
  expect(f.hub.autoStartState(f.agent())).toContain("restart limit");
  expect(f.store.getCursors(f.a.id).msg).toBe(0);
  f.store.db.query("UPDATE device_requests SET created_at = created_at - 3600001").run();
  f.hub.humanDm("sleeper", "after hour"); expect(f.starts()).toHaveLength(3);
});

test("offline/old devices cannot silently accept starts; turning opt-in off cancels queued starts", async () => {
  const f = fixture(); f.enabled();
  f.store.db.query("UPDATE devices SET last_seen = 0").run();
  f.hub.humanDm("sleeper", "offline device"); expect(f.starts()).toHaveLength(0);
  expect(f.hub.autoStartState(f.agent())).toContain("device is offline");
  f.store.touchDevice(f.d.id, {}); f.hub.humanDm("sleeper", "old device");
  expect(f.hub.autoStartState(f.agent())).toContain("update the device daemon");
  f.store.touchDevice(f.d.id, { canStartExisting: true });
  f.hub.humanSay("@sleeper start"); expect(f.starts()).toHaveLength(1);
  await f.call("/api/agents/sleeper/auto-start", { enabled: false });
  expect(f.store.openDeviceRequests(f.d.id)).toHaveLength(0);
  expect(f.starts()[0].status).toBe("failed");
});

test("large backlogs require local confirmation and never silently advance the cursor", () => {
  const f = fixture(); f.enabled();
  for (let i = 0; i < 201; i++) f.store.addMessage({ thread: "room", from: "human", text: "backlog" });
  f.hub.humanDm("sleeper", "wake");
  expect(f.starts()[0].needsConfirmation).toBe(true);
  expect(f.starts()[0].payload.backlogConfirmation).toBe(true);
  expect(f.store.getCursors(f.a.id).msg).toBe(0);
});

test("device starts the saved identity; open permissions and backlog need confirmation", () => {
  const root = mkdtempSync(tmpdir() + "/fleet-start-");
  try {
    const cfg = { hubUrl: "https://hub.test", roots: [root] };
    const local: AgentConfig = { name: "sleeper", hubUrl: cfg.hubUrl, workdir: root, token: "unchanged", harness: "claude", permissions: "safe" };
    let starts = 0; const start = () => ++starts;
    const run = (p = {}, c = local, confirmed = false) => startExistingOnDevice(cfg, { agentName: "sleeper", ...p }, c, confirmed, start);
    expect(run().status).toBe("done"); expect(starts).toBe(1);
    expect(run({}, { ...local, permissions: "open" }).status).toBe("awaiting-confirmation");
    expect(run({ backlogConfirmation: true }).status).toBe("awaiting-confirmation"); expect(starts).toBe(1);
    expect(run({}, { ...local, permissions: "open" }, true).status).toBe("done");
    expect(run({ backlogConfirmation: true }, local, true).status).toBe("done");
    expect(run({}, { ...local, hubUrl: "https://other.test" }).status).toBe("failed");
    expect(run({}, { ...local, workdir: "/" }).status).toBe("failed");
    expect(run({ agentName: "../bad" }).status).toBe("failed");
    expect(local.token).toBe("unchanged"); expect(starts).toBe(3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("a just-started runner has a heartbeat grace period; removed agents are never started", async () => {
  const f = fixture(); f.enabled(); f.hub.humanDm("sleeper", "first");
  const r = f.starts()[0];
  await f.call(`/device/requests/${r.id}/result`, { status: "done", message: "spawned" }, f.d.token);
  f.hub.humanDm("sleeper", "during startup"); expect(f.starts()).toHaveLength(1);
  f.store.db.query("UPDATE device_requests SET updated_at = updated_at - 60001").run();
  expect(f.hub.autoStartState(f.agent())).toContain("no recent runner heartbeat");
  f.hub.humanDm("sleeper", "retry after grace"); expect(f.starts()).toHaveLength(2);
  f.hub.removeAgent("sleeper");
  const pulled: any = await (await f.call("/device/pull", {}, f.d.token)).json();
  expect(pulled.requests).toHaveLength(0);
});

test("local confirmation round-trip preserves the queued human message", async () => {
  const f = fixture(); f.enabled();
  for (let i = 0; i < 201; i++) f.store.addMessage({ thread: "room", from: "human", text: "old" });
  const m = f.hub.humanDm("sleeper", "wake after confirmation");
  const r = f.starts()[0];
  await f.call(`/device/requests/${r.id}/result`, { status: "awaiting-confirmation", message: "confirm on device" }, f.d.token);
  expect(f.hub.autoStartState(f.agent())).toContain("Waiting for confirmation");
  expect(f.hub.deliveryFor(m)[0].state).toBe("queued");
  await f.call(`/device/requests/${r.id}/result`, { status: "done", message: "confirmed" }, f.d.token);
  f.hub.setActivity(f.agent(), "idle");
  expect((await f.hub.waitForWork(f.agent(), 0)).items.some((x: any) => x.type === "message" && x.message.id === m.id)).toBe(true);
});


test("the backlog guard is rechecked when the device finally pulls the start", async () => {
  const f = fixture(); f.enabled(); f.hub.humanDm("sleeper", "wake");
  expect(f.starts()[0].payload.backlogConfirmation).toBe(false);
  for (let i = 0; i < 201; i++) f.store.addMessage({ thread: "room", from: "human", text: "arrived while waiting" });
  const pull: any = await (await f.call("/device/pull", {}, f.d.token)).json();
  expect(pull.requests[0].payload.backlogConfirmation).toBe(true);
  expect(pull.requests[0].needsConfirmation).toBe(true);
});
