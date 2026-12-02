// Offline by default. --real uses only OPENAI_API_KEY and gpt-4.1-mini (at most ten short calls).
import { createApp } from "../src/app";
import { CompatibleBrain, type Brain } from "../src/voice-agent";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const real = process.argv.includes("--real");
if (real && !process.env.OPENAI_API_KEY)
  throw new Error("OPENAI_API_KEY is required for --real");
const implementation: Brain = real
  ? new CompatibleBrain(
      "https://api.openai.com/v1",
      "gpt-4.1-mini",
      process.env.OPENAI_API_KEY,
    )
  : {
      complete: async (input) =>
        input.messages.at(-1).role === "tool"
          ? { reply: "Here is the proposal." }
          : {
              toolCalls: [
                {
                  name: "propose_message",
                  arguments: {
                    agent: "claude-laptop",
                    text: "Please host the visual explainer through ngrok and share the URL.",
                  },
                },
              ],
            },
    };
const ledger = process.env.VOICE_PROOF_CALL_LEDGER;
let charged =
  real && ledger && existsSync(ledger)
    ? Number(readFileSync(ledger, "utf8"))
    : 0;
if (!Number.isInteger(charged) || charged < 0)
  throw new Error("Invalid proof call ledger");
let calls = 0;
const brain: Brain = {
  complete: async (input) => {
    if (calls >= 10 || (real && charged >= 10))
      throw new Error("Proof call budget exceeded");
    calls++;
    if (real) {
      charged++;
      if (ledger) writeFileSync(ledger, String(charged));
    }
    return implementation.complete(input);
  },
};
const dataDir = mkdtempSync(tmpdir() + "/fleet-voice-actions-proof-");
const { app, store, hub } = createApp(":memory:", "fixture-human-token", {
  dataDir,
  voiceAgent: { brain },
});
try {
  const agent = store.addAgent({
    name: "claude-laptop",
    owner: "fixture",
    device: "fixture",
    skills: [],
  });
  const thread = "dm:" + [agent.id, "human"].sort().join(":");
  const call = (path: string, body: any) =>
    app.request("/api/voice/" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer fixture-human-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const utterance =
    "tell claude-laptop to host the visual explainer through ngrok";
  const response = await call("turn", { text: utterance, save: true });
  assert.equal(response.status, 200);
  const turn: any = await response.json();
  assert.equal(
    turn.pendingAction?.kind,
    "message",
    JSON.stringify({ brainCalls: calls, turn }),
  );
  const before = store.messagesSince(thread, 0);
  assert.equal(before.length, 0);
  assert.ok(turn.reply.includes(turn.pendingAction.text));
  const body = {
    sessionId: turn.sessionId,
    payloadHash: turn.pendingAction.payloadHash,
  };
  const route = "actions/" + turn.pendingAction.id + "/approve";
  const approvedResponse = await call(route, body);
  assert.equal(approvedResponse.status, 200);
  const approved: any = await approvedResponse.json();
  const messages = store.messagesSince(thread, 0);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, turn.pendingAction.text);
  const duplicateResponse = await call(route, body);
  assert.equal(duplicateResponse.status, 200);
  const duplicate: any = await duplicateResponse.json();
  assert.deepEqual(duplicate.result, approved.result);
  assert.equal(store.messagesSince(thread, 0).length, 1);
  console.log(
    JSON.stringify(
      {
        mode: real ? "real API" : "offline fixture",
        model: real ? "gpt-4.1-mini" : "fake",
        brainCalls: calls,
        utterance,
        toolCalls: turn.toolCalls.map((t: any) => ({
          name: t.name,
          status: t.status,
        })),
        reply: turn.reply,
        pendingAction: turn.pendingAction,
        messagesBeforeApprove: before.length,
        approvalStatus: approved.action.status,
        messagesAfterApprove: messages.length,
        exactStoredPayloadExecuted:
          messages[0].text === turn.pendingAction.text,
        repeatApprovalSameResult:
          JSON.stringify(duplicate.result) === JSON.stringify(approved.result),
        messagesAfterRepeat: store.messagesSince(thread, 0).length,
        scope:
          "Disposable in-memory hub; no live fleet message, no ngrok, no deployment.",
      },
      null,
      2,
    ),
  );
} finally {
  store.db.close();
  rmSync(dataDir, { recursive: true, force: true });
}
