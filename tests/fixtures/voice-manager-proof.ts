// Offline by default. Explicit --real uses gpt-4.1-mini only, capped at 15 short calls.
import { managerFixture } from "./voice-manager-fixture";
import { CompatibleBrain, type Brain } from "../../src/voice-agent";
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
const real = process.argv.includes("--real"),
  ledger = process.env.VOICE_PROOF_CALL_LEDGER;
if (real && !process.env.OPENAI_API_KEY)
  throw new Error("OPENAI_API_KEY required");
let charged =
  real && ledger && existsSync(ledger)
    ? Number(readFileSync(ledger, "utf8"))
    : 0;
if (!Number.isInteger(charged) || charged < 0)
  throw new Error("Invalid call ledger");
const startFlag = process.argv.indexOf("--start");
const start = startFlag < 0 ? 0 : Number(process.argv[startFlag + 1]);
if (!Number.isInteger(start) || start < 0 || start > 4)
  throw new Error("Invalid proof start index");
let calls = 0,
  current = start;
let f: ReturnType<typeof managerFixture>;
const utterances = [
  "what's going on across my workspaces",
  "answer the pending request from worker-1 with yes",
  "create a task for opencode in acme to review the payments API; done when tests pass",
  "stop worker-1",
  "message the room that the review is ready",
];
const implementation: Brain = real
  ? new CompatibleBrain(
      "https://api.openai.com/v1",
      "gpt-4.1-mini",
      process.env.OPENAI_API_KEY,
    )
  : {
      complete: async (input) => {
        if (current === 0)
          return {
            reply:
              "In fleet, two agents have two open requests; acme has opencode and no requests.",
          };
        if (input.messages.at(-1).role === "tool")
          return { reply: "Here is the proposal." };
        const proposals = [
          null,
          {
            action: "answer_request",
            args: { request: f.request.id, answer: "yes" },
          },
          {
            action: "create_task",
            workspace: "acme",
            args: {
              project: "acme-project",
              title: "Review payments API",
              description: "Review the payments API",
              acceptance: "Tests pass",
              assignee: "opencode",
            },
          },
          { action: "stop_agent", args: { agent: "worker-1" } },
          {
            action: "send_room_message",
            args: { text: "The review is ready" },
          },
        ];
        return {
          toolCalls: [
            { name: "propose_action", arguments: proposals[current] as any },
          ],
        };
      },
    };
const brain: Brain = {
  complete: async (input) => {
    if (calls >= 15 || (real && charged >= 15))
      throw new Error("Proof call budget exceeded");
    calls++;
    if (real) {
      charged++;
      if (ledger) writeFileSync(ledger, String(charged));
    }
    return implementation.complete(input);
  },
};
f = managerFixture(brain);
const transcript: any[] = [];
try {
  for (current = start; current < utterances.length; current++) {
    const before = f.state();
    const turn: any = await f.turn(utterances[current]);
    if (turn.error)
      throw new Error(JSON.stringify({ calls, transcript, turn }));
    assert.deepEqual(
      f.state(),
      before,
      "No write may happen before human approval",
    );
    if (current === 0) {
      assert.equal(turn.pendingAction, undefined);
      assert.match(turn.reply, /fleet/i);
      assert.match(turn.reply, /acme/i);
      transcript.push({
        human: utterances[current],
        assistant: turn.reply,
        toolCalls: turn.toolCalls,
        readOnly: true,
      });
      continue;
    }
    const expected = [
      "",
      "answer_request",
      "create_task",
      "stop_agent",
      "send_room_message",
    ][current];
    assert.equal(
      turn.pendingAction?.action,
      expected,
      JSON.stringify({ calls, transcript, turn }),
    );
    assert.equal(turn.pendingAction.tier, 1);
    assert.equal(turn.pendingAction.requiresButton, false);
    if (current === 1) {
      assert.equal(turn.pendingAction.args.request, f.request.id);
      assert.equal(turn.pendingAction.args.answer.toLowerCase(), "yes");
    }
    if (current === 2) {
      assert.equal(turn.pendingAction.workspaceName, "acme");
      assert.equal(turn.pendingAction.args.project, "acme-project");
      assert.equal(turn.pendingAction.args.assignee, "opencode");
    }
    if (current === 3) assert.equal(turn.pendingAction.args.agent, "worker-1");
    if (current === 4) {
      assert.equal(turn.pendingAction.workspaceName, "fleet");
      assert.match(turn.pendingAction.args.text, /review.*ready/i);
    }
    const response = await f.approve(turn, { via: "button" }),
      executed: any = await response.json();
    assert.equal(response.status, 200, JSON.stringify(executed));
    assert.equal(executed.action.status, "executed");
    const after = f.state();
    const duplicate: any = await (
      await f.approve(turn, { via: "button" })
    ).json();
    assert.deepEqual(duplicate.result, executed.result);
    assert.deepEqual(f.state(), after);
    transcript.push({
      human: utterances[current],
      assistant: turn.reply,
      toolCalls: turn.toolCalls,
      pendingAction: turn.pendingAction,
      nothingExecutedBeforeApproval: true,
      executed: executed.result,
      duplicateApprovalSameResult: true,
    });
  }
  if (start <= 1)
    assert.equal(
      f.store.getRequest(f.request.id)!.answer!.toLowerCase(),
      "yes",
    );
  if (start <= 3) assert.equal(f.stopped(), 1);
  console.log(
    JSON.stringify(
      {
        mode: real ? "real API" : "offline fixture",
        model: real ? "gpt-4.1-mini" : "fake",
        brainCalls: calls,
        chargedCalls: real ? charged : null,
        startIndex: start,
        limit: 15,
        transcript,
        scope:
          "Disposable in-process fleet/acme hub. Every write required explicit synthetic human approval; no live agent, device, Cloud credentials, deployment or billing action.",
      },
      null,
      2,
    ),
  );
} catch (e) {
  console.error(
    JSON.stringify({
      brainCalls: calls,
      transcript,
      error: (e as Error).message,
    }),
  );
  throw e;
} finally {
  f.store.db.close();
  rmSync(f.hub.dataDir, { recursive: true, force: true });
}
