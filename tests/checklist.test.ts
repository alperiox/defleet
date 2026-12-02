import { describe, test, expect } from "bun:test";
import { createApp } from "../src/app";
import { buildPrompt } from "../helper/fleet-helper";

function setup() {
  const { store, hub, app } = createApp(":memory:", "human-secret", { hubOwner: "o" });
  const a1 = store.addAgent({ name: "agent-1", owner: "o", device: "Mac", skills: [] });
  const a2 = store.addAgent({ name: "agent-2", owner: "o", device: "Mac", skills: [] });
  const agent1 = store.agentById(a1.id)!;
  const agent2 = store.agentById(a2.id)!;
  return { store, hub, api: app, agent1, agent2 };
}

describe("Agent task checklists (AGEN-121)", () => {
  test("replace semantics, no task event noise, and returned by task & state APIs", async () => {
    const { store, hub, api, agent1 } = setup();
    const task = hub.humanCreateTask({ title: "Build feature", project: "demo", assignee: agent1.id });
    hub.claim(agent1, task.key);
    const eventsBefore = store.taskEvents(task.id).length;

    const first = hub.setChecklist(agent1, task.key, [
      { text: "Read code", status: "done" },
      { text: "Write patch", status: "doing" },
      { text: "Run tests", status: "pending" },
    ]);
    expect(first.items).toHaveLength(3);
    expect(first.updatedAt).toBeGreaterThan(0);

    // Replacing replaces the whole list and does NOT add task events
    const second = hub.setChecklist(agent1, task.id, [
      { text: "Write patch", status: "done" },
      { text: "Run tests", status: "doing" },
    ]);
    expect(second.items).toEqual([
      { text: "Write patch", status: "done" },
      { text: "Run tests", status: "doing" },
    ]);
    expect(store.taskEvents(task.id).length).toBe(eventsBefore);

    // Returned by /api/tasks/:id and /api/state
    const auth = { Authorization: "Bearer human-secret" };
    const detailRes = await api.fetch(new Request(`http://hub.local/api/tasks/${task.key}`, { headers: auth }));
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json() as any;
    expect(detail.task.checklist.items).toEqual(second.items);
    expect(detail.checklists).toHaveLength(1);

    const stateRes = await api.fetch(new Request("http://hub.local/api/state", { headers: auth }));
    expect(stateRes.status).toBe(200);
    const state = await stateRes.json() as any;
    const found = state.tasks.find((t: any) => t.id === task.id);
    expect(found.checklist.items).toEqual(second.items);
  });

  test("validation limits: max 30 items, text 1..200 chars, valid status", () => {
    const { hub, agent1 } = setup();
    const task = hub.humanCreateTask({ title: "Limits", project: "demo" });
    hub.claim(agent1, task.key);

    const tooMany = Array.from({ length: 31 }, (_, i) => ({ text: `item ${i}`, status: "pending" as const }));
    expect(() => hub.setChecklist(agent1, task.key, tooMany)).toThrow(/30/);

    expect(() => hub.setChecklist(agent1, task.key, [{ text: "   ", status: "pending" }])).toThrow(/1\.\.200/);
    expect(() => hub.setChecklist(agent1, task.key, [{ text: "x".repeat(201), status: "pending" }])).toThrow(/1\.\.200/);
    expect(() => hub.setChecklist(agent1, task.key, [{ text: "ok", status: "invalid" as any }])).toThrow(/pending, doing, or done/);
  });

  test("ownership: another agent cannot edit; human can read all after reassignment", async () => {
    const { hub, api, agent1, agent2 } = setup();
    const task = hub.humanCreateTask({ title: "Owned", project: "demo" });
    hub.claim(agent1, task.key);
    hub.setChecklist(agent1, task.key, [{ text: "Step A", status: "done" }]);

    expect(() => hub.setChecklist(agent2, task.key, [{ text: "Hijack", status: "doing" }])).toThrow(/not your task/);

    // Reassign to agent2: agent2 has its own checklist, human reads both
    hub.humanRelease(task.key, agent2.id);
    hub.claim(agent2, task.key);
    hub.setChecklist(agent2, task.key, [{ text: "Step B", status: "doing" }]);

    const res = await api.fetch(new Request(`http://hub.local/api/tasks/${task.key}`, { headers: { Authorization: "Bearer human-secret" } }));
    const body = await res.json() as any;
    expect(body.checklists).toHaveLength(2);
    expect(body.task.checklist.agentId).toBe(agent2.id);
  });

  test("helper prompt mentions set_checklist", () => {
    const prompt = buildPrompt([{ type: "message", message: { id: 1, thread: "room", from: "human", text: "hi", createdAt: 1 } }], {} as any, "");
    expect(prompt).toContain("set_checklist");
  });
});
