// Offline by default; --real is an explicit authorized gpt-4.1-mini proof (max 10 calls).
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
  throw new Error("OPENAI_API_KEY required");
const ledger = process.env.VOICE_PROOF_CALL_LEDGER;
let charged =
  real && ledger && existsSync(ledger)
    ? Number(readFileSync(ledger, "utf8"))
    : 0;
if (!Number.isInteger(charged) || charged < 0)
  throw new Error("Invalid call ledger");
let calls = 0;
const implementation: Brain = real
  ? new CompatibleBrain(
      "https://api.openai.com/v1",
      "gpt-4.1-mini",
      process.env.OPENAI_API_KEY,
    )
  : {
      complete: async (input) => {
        const request = input.messages.findLast(
          (m) => m.role === "user",
        ).content;
        const inbox = request.includes("requests");
        if (input.messages.at(-1).role === "tool")
          return {
            reply: inbox
              ? "In han-test, there are no new requests."
              : "Here is the proposal.",
          };
        return {
          toolCalls: [
            inbox
              ? { name: "read_requests", arguments: { workspace: "han-test" } }
              : {
                  name: "propose_message",
                  arguments: {
                    workspace: "han-test",
                    agent: "claude-laptop",
                    text: "Host the visual page through ngrok and send me the URL.",
                  },
                },
          ],
        };
      },
    };
const brain: Brain = {
  complete: async (input) => {
    if (calls >= 10 || (real && charged >= 10))
      throw new Error("Call budget exceeded");
    calls++;
    if (real) {
      charged++;
      if (ledger) writeFileSync(ledger, String(charged));
    }
    return implementation.complete(input);
  },
};
const dataDir = mkdtempSync(tmpdir() + "/fleet-voice-workspaces-proof-");
const { app, store } = createApp(":memory:", "fixture-human", {
  dataDir,
  voiceAgent: { brain },
});
try {
  store.renameWorkspace("default", "fleet");
  const han = store.addWorkspace("han-test");
  const agent = store.addAgent({
    name: "claude-laptop",
    owner: "fixture",
    device: "fixture",
    skills: [],
    workspaceId: han.id,
  });
  const thread = "dm:" + [agent.id, "human"].sort().join(":");
  const call = async (path: string, body: any) => {
    const r = await app.request("/api/voice/" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer fixture-human",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const result: any = await r.json();
    assert.equal(r.status, 200, JSON.stringify(result));
    return result;
  };
  const utterance =
    "Tell the claude-laptop agent in the han-test workspace to host the visual page through ngrok and send me the URL";
  const first = await call("turn", {
    text: utterance,
    workspaceId: "default",
    save: true,
  });
  assert.equal(
    first.pendingAction?.workspaceName,
    "han-test",
    JSON.stringify(first),
  );
  assert.equal(first.pendingAction.workspaceId, han.id);
  assert.ok(first.reply.includes("han-test"));
  const before = store.messagesSince(thread, 0).length;
  assert.equal(before, 0);
  const route = "actions/" + first.pendingAction.id + "/approve",
    body = {
      sessionId: first.sessionId,
      payloadHash: first.pendingAction.payloadHash,
    };
  await call(route, body);
  await call(route, body);
  const delivered = store.messagesSince(thread, 0);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, first.pendingAction.text);
  const inboxUtterance = "are there new requests in han-test";
  const second = await call("turn", {
    text: inboxUtterance,
    workspaceId: "default",
    sessionId: first.sessionId,
    save: true,
  });
  const lookup = second.toolCalls.find((t: any) => t.name === "read_requests");
  assert.ok(lookup, JSON.stringify(second));
  assert.ok(
    lookup.arguments.workspace === "han-test" ||
      lookup.arguments.workspace === han.id,
  );
  assert.equal(lookup.result.workspace, "han-test");
  assert.ok(second.reply.toLowerCase().includes("han-test"));
  console.log(
    JSON.stringify(
      {
        mode: real ? "real API" : "offline fixture",
        model: real ? "gpt-4.1-mini" : "fake",
        brainCalls: calls,
        sessionWorkspace: "fleet",
        transcript: [
          {
            human: utterance,
            assistant: first.reply,
            pendingAction: first.pendingAction,
            toolCalls: first.toolCalls,
          },
          {
            human: inboxUtterance,
            assistant: second.reply,
            toolCalls: second.toolCalls,
          },
        ],
        messagesBeforeApproval: before,
        messagesAfterRepeatedApproval: delivered.length,
        exactPayloadExecuted: true,
        scope:
          "Disposable in-process hub with fleet/han-test only; no live message, ngrok or deployment.",
      },
      null,
      2,
    ),
  );
} finally {
  store.db.close();
  rmSync(dataDir, { recursive: true, force: true });
}
