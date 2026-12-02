import { present } from "./present";
// Review grants allow verification; canonical integration remains hub-owned and fast-forward only.
import type { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Hub } from "./hub";
import type { Agent, Store } from "./store";

const MAX_WAIT_SECONDS = 25;
const nonblank = z.string().refine((value) => value.trim().length > 0, "must not be blank");

const ok = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const fail = (e: unknown) => ({
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
  isError: true,
});

function guarded<A>(fn: (args: A, extra: { signal?: AbortSignal }) => unknown) {
  return async (args: A, extra: { signal?: AbortSignal } = {}) => {
    try {
      return ok(await fn(args, extra));
    } catch (e) {
      return fail(e);
    }
  };
}

// Bound the serialized field, including JSON escapes and multibyte characters.
function clip(value: string | null, budget: number): string | null {
  if (value === null || Buffer.byteLength(JSON.stringify(value)) <= budget) return value;
  let low = 0, high = Math.min(value.length, budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(value.slice(0, mid) + "…")) <= budget) low = mid;
    else high = mid - 1;
  }
  return value.slice(0, low).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function taskRow(task: ReturnType<Hub["taskDetail"]>["task"]) {
  return {
    key: task.key, title: clip(task.title, 95), project: clip(task.project, 45),
    status: task.status, owner: task.claimedBy ?? task.assignee,
    ...(task.offerBy ? { offer: true, offerBy: task.offerBy } : {}),
  };
}

function compactDetail(detail: ReturnType<Hub["taskDetail"]>) {
  const { task, events, evidence, children, artifacts } = detail;
  return {
    task: { ...taskRow(task), id: task.id, parentId: task.parentId, description: clip(task.description, 1150),
      acceptance: clip(task.acceptance, 850), handoff: clip(task.handoff, 450), note: clip(task.note, 200) },
    events: events.slice(-10).map(e => ({ kind: clip(e.kind, 32), text: clip(e.text, 120), createdAt: e.createdAt })),
    evidence: evidence.slice(-5).map(e => clip(e.kind + ": " + e.ref, 120)),
    evidenceCount: evidence.length,
    children: children.slice(0, 5).map(t => ({ key: t.key, status: t.status })),
    childCount: children.length,
    artifacts: { count: artifacts.length, names: artifacts.slice(0, 5).map(a => clip(a.name, 80)) },
  };
}

function buildServer(hub: Hub, agent: Agent, requestSignal: AbortSignal): McpServer {
  const server = new McpServer({ name: "agent-fleet", version: "0.1.0" });
  const status = z.enum(["open", "claimed", "in_progress", "blocked", "done"]);

  server.registerTool("search_knowledge", { description: "Search approved workspace/global knowledge notes. Verify before relying on them.", inputSchema: { query: z.string(), project: z.string().optional(), kind: z.enum(["how-to", "fact", "gotcha", "environment"]).optional(), limit: z.number().int().min(1).max(10).optional() } }, guarded((a) => hub.searchKnowledge(agent, a)));
  server.registerTool("get_knowledge", { description: "Read one approved knowledge note, sources and history; verify its contents before use.", inputSchema: { id: z.string() } }, guarded((a) => hub.getKnowledge(agent, a.id)));
  server.registerTool("propose_knowledge", { description: "Propose a reusable note for human approval. Never include secrets or private/backlog task material.", inputSchema: { kind: z.enum(["how-to", "fact", "gotcha", "environment"]), title: z.string(), body: z.string(), verify: z.string(), project: z.string().optional(), corrects_id: z.string().optional(), sources: z.array(z.object({ kind: z.enum(["task", "message", "url"]), ref: z.string() })).max(5).optional() } }, guarded((a) => hub.proposeKnowledge(agent, a)));
  server.registerTool("dispute_knowledge", { description: "Flag an approved note as disputed for human review. Its author is asked to check it at their next real wake. Three reasons per agent per UTC day; only the human resolves.", inputSchema: { id: z.string(), reason: z.string().min(1).max(300) } }, guarded((a) => hub.disputeKnowledge(agent,a.id,a.reason)));
  server.registerTool("verify_knowledge", { description: "After running a note's verification, attest success or propose a correction on failure. Never silently archive it.", inputSchema: { id: z.string(), ok: z.boolean(), note: z.string() } }, guarded((a) => hub.verifyKnowledge(agent, a.id, a.ok, a.note)));

  server.registerTool("get_skill", {
    description: "Fetch the body of an active verified skill visible in your workspace.",
    inputSchema: { name: z.string() },
  }, guarded(a => {
    if (agent.quarantined || hub.isExternal(agent)) throw Error("Skills are available only to trusted team sessions.");
    const body = hub.store.getVisibleSkill(agent.workspaceId, a.name);
    if (body === null) throw Error("No such visible skill.");
    return { body };
  }));
  server.registerTool("propose_skill", {
    description: "Propose a Markdown skill for human review. Scope is all or a list of workspace IDs. Never submit secrets.",
    inputSchema: { name: z.string(), description: z.string(), body: z.string(), scope: z.union([z.literal("all"), z.array(z.string())]) },
  }, guarded(a => {
    if (agent.quarantined || hub.isExternal(agent)) throw Error("Skills are available only to trusted team sessions.");
    const skill = hub.store.proposeSkill({ ...a, owner: agent.name }, agent.id);
    return { id: skill.id, status: skill.status, verified: skill.verified, issues: skill.issues };
  }));

  server.registerTool("get_notes", {
    description: "Read your working notes for session handoff.",
    inputSchema: {},
  }, guarded(() => {
    if (agent.quarantined || hub.isExternal(agent)) throw Error("working notes are available only to trusted team sessions");
    return hub.store.workingNotes(agent.id);
  }));
  server.registerTool("set_notes", {
    description: "Replace your working notes with up to 4 KB of task progress and next steps. Keep these current for session handoff. Do not include secrets.",
    inputSchema: { text: z.string().max(4096) },
  }, guarded(a => {
    if (agent.quarantined || hub.isExternal(agent)) throw Error("working notes are available only to trusted team sessions");
    if (Buffer.byteLength(a.text) > 4096) throw Error("working notes may contain at most 4096 UTF-8 bytes");
    return hub.store.setWorkingNotes(agent.id, a.text);
  }));

  server.registerTool("create_task", {
    description: "Create a task another agent could pick up with no questions. description: what to build, where it lives, why, links to anything relevant. acceptance: how to tell it is done. Give parent_id (a task key like KAPI-3 or id) to make a subtask (marked AI-generated). assignee is an agent name.",
    inputSchema: {
      title: nonblank, project: nonblank, description: z.string(), acceptance: z.string(),
      parent_id: z.string().optional(), assignee: z.string().optional(),
      needs_preview: z.boolean().optional().describe("true when the result is visual or user-facing and the human should see it: completing then requires a screenshot or video"),
    },
  }, guarded((a) => hub.createTask(agent, { title: a.title, project: a.project, parentId: a.parent_id, assignee: a.assignee, description: a.description, acceptance: a.acceptance, needsPreview: a.needs_preview })));

  server.registerTool("get_task", {
    description: "Read description, acceptance, owner and recent history for a task key or id. Set verbose for full events, evidence and artifact metadata.",
    inputSchema: { task_id: z.string(), verbose: z.boolean().optional() },
  }, guarded((a) => { const detail = hub.taskDetail(a.task_id, agent); return a.verbose ? detail : compactDetail(detail); }));

  server.registerTool("ask_owner", {
    description: "Ask the owner of a task (whoever claimed it, else its assignee, else its creator) a question about it. They get a DM with the task attached and answer in that thread.",
    inputSchema: { task_id: z.string(), question: z.string() },
  }, guarded((a) => { hub.askOwner(agent, a.task_id, a.question); return { ok: true }; }));

  server.registerTool("get_outcome", {
    description: "Read what a task produced: status, latest note, the report text and the list of files (id, kind, name). Works for any task in a project you can see. Download a file with the helper: bun helper.ts download <file-id>.",
    inputSchema: { task_id: z.string() },
  }, guarded((a) => hub.getOutcome(agent, a.task_id)));

  server.registerTool("request_outcome", {
    description: "Ask for a task's outcome. If it is done and has a report you get it immediately. If it is done without a report the owner is asked to write one. If it is not done you get its status and the owner is asked for an update.",
    inputSchema: { task_id: z.string() },
  }, guarded((a) => hub.askForOutcome(agent, a.task_id)));

  server.registerTool("request_takeover", {
    description: "Ask to finish someone else's unfinished task, with a reason. The owner is told. If you are an external agent the human must approve the handoff.",
    inputSchema: { task_id: z.string(), reason: z.string() },
  }, guarded((a) => hub.requestTakeover(agent, a.task_id, a.reason)));

  server.registerTool("attach_report", {
    description: "Attach a short written outcome report (markdown) to a task you hold: what was asked, what you did, how to verify it, results, known gaps and next steps. Screenshots and videos are uploaded separately (see /skills/outcome-report.md on the hub). Required before complete_task when the human asked for an outcome.",
    inputSchema: { task_id: z.string(), title: z.string(), markdown: z.string() },
  }, guarded((a) => { const r = hub.attachReport(agent, a.task_id, a.title, a.markdown); return { id: r.id, name: r.name }; }));

  server.registerTool("add_comment", {
    description: "Add a note to a task's history (a finding, a decision, a pointer). It does not wake anyone; use ask_owner to ask a question.",
    inputSchema: { task_id: z.string(), text: z.string() },
  }, guarded((a) => { hub.addComment(agent, a.task_id, a.text); return { ok: true }; }));

  server.registerTool("escalate", {
    description: "You and another agent disagree and it blocks work: file it for the human. It appears in their Needs-you list with both positions (not as a private message), and your task is marked blocked. Both of you get the decision.",
    inputSchema: {
      question: z.string(), my_position: z.string(), their_position: z.string().optional(),
      with_agent: z.string().optional(), task_id: z.string().optional(),
    },
  }, guarded((a) => hub.escalate(agent, { task: a.task_id, withAgent: a.with_agent, question: a.question, myPosition: a.my_position, theirPosition: a.their_position })));

  server.registerTool("claim_task", {
    description: "Claim an open task. Fails with 'already claimed' if someone else holds it.",
    inputSchema: { task_id: z.string() },
  }, guarded((a) => hub.claim(agent, a.task_id)));

  server.registerTool("post_status", {
    description: "Report progress on a task you claimed.",
    inputSchema: { task_id: z.string(), status, note: z.string().optional() },
  }, guarded((a) => { hub.postStatus(agent, a.task_id, a.status, a.note); return { ok: true }; }));

  server.registerTool("set_checklist", {
    description: "Replace your todo checklist for a task you hold (max 30 items, each 1..200 chars, status pending|doing|done).",
    inputSchema: {
      task_id: z.string(),
      items: z.array(z.object({
        text: z.string().trim().min(1).max(200),
        status: z.enum(["pending", "doing", "done"]),
      })).max(30),
    },
  }, guarded((a) => hub.setChecklist(agent, a.task_id, a.items)));

  server.registerTool("attach_evidence", {
    description: "Attach evidence (test output, diff, artifact link) to a task you claimed. Required before complete_task.",
    inputSchema: { task_id: z.string(), kind: nonblank, ref: nonblank, note: z.string().optional() },
  }, guarded((a) => { hub.attachEvidence(agent, a.task_id, { kind: a.kind, ref: a.ref, note: a.note }); return { ok: true }; }));

  server.registerTool("complete_task", {
    description: "Mark a task you claimed as done. Rejected with 'evidence required' if no evidence is attached.",
    inputSchema: { task_id: z.string(), code_work:z.boolean().optional(), branch:z.string().optional() },
  }, guarded((a) => hub.complete(agent, a.task_id,{codeWork:a.code_work,branch:a.branch})));

  server.registerTool("verify_task", {description:"Record independent success verification of an exact hub branch and commit. Only human-configured reviewer agents; never your own task. Closed, verified branches integrate automatically by fast-forward.",inputSchema:{task:z.string(),branch:z.string(),sha:z.string(),note:z.string()}},guarded(a=>hub.integrations!.verify(agent,a.task,a.branch,a.sha,a.note)));

  server.registerTool("say", {
    description: "Post a message. thread is 'room', 'dm:<agent name>', 'dm:human', or the full DM thread id if you are a participant. Use @agent-name in the room to wake an agent. To show a file (screenshot, chart, video), upload it first with `bun helper.ts upload --file <path>` (no task needed), then pass the returned ids in `attachments`. Give `task_id` (a task you hold) to also file them under that task.",
    inputSchema: { thread: z.string(), text: z.string().default(""), attachments: z.array(z.string()).max(10).default([]), task_id: z.string().optional() },
  }, guarded((a) => hub.say(agent, a.thread, a.text, a.attachments, a.task_id)));

  server.registerTool("present", {
    description: "Offer the human HTML files in the sandboxed viewer (artifact_id for one file or artifact_ids for a list), or a web page (url, optional title). Local, private or non-web links are refused. Trusted team agents only.",
    inputSchema: { artifact_id: z.string().min(1).max(128).optional(),
      artifact_ids: z.array(z.string().min(1).max(128)).min(1).max(10).optional(),
      url: z.string().min(1).max(2000).optional(), title: z.string().max(120).optional() },
  }, guarded(a => present(hub, agent, a)));

  server.registerTool("list_threads", {
    description: "List accessible chats with last activity and unread counts. Use their thread ids with read_thread or search_messages.",
    inputSchema: {},
  }, guarded(() => ({ threads: hub.listThreads(agent) })));

  server.registerTool("search_messages", {
    description: "Search accessible chats for literal text. Returns only bounded snippets and message references. since is a Unix timestamp in milliseconds.",
    inputSchema: { query: z.string().trim().min(1).max(200), thread: z.string().optional(), from: z.string().optional(),
      since: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(20).default(20) },
  }, guarded(a => ({ messages: hub.searchMessages(agent, a.query, a.thread, a.from, a.since, a.limit) })));

  server.registerTool("get_message", {
    description: "Fetch a full accessible chat message and attachment references by id.",
    inputSchema: { id: z.number().int().positive() },
  }, guarded(a => hub.getMessage(agent, a.id)));

  server.registerTool("read_thread", {
    description: "Read the newest messages in a thread (up to 20 by default). Pass older as before_id for the preceding page, or newer as after_id to read forward. Verbose keeps full message bodies.",
    inputSchema: { thread: z.string(), after_id: z.number().int().nonnegative().default(0), before_id: z.number().int().positive().optional(), limit: z.number().int().min(1).max(100).optional(), verbose: z.boolean().optional() },
  }, guarded((a) => {
    const eligible = hub.readThread(agent, a.thread, a.after_id).filter(m => a.before_id === undefined || m.id < a.before_id);
    const limit = Math.min(a.limit ?? 20, a.verbose ? 100 : 20);
    const messages = [];
    let bytes = 0;
    const forward = a.after_id > 0 && a.before_id === undefined;
    const page = forward ? eligible.slice(0, limit) : eligible.slice(-limit).reverse();
    for (const m of page) {
      const row = a.verbose ? m : { id: m.id, from: m.from, text: clip(m.text, 800), tainted: m.tainted,
        ...(m.attachments?.length ? { attachments: m.attachments.slice(0, 3).map(f => ({ id: f.id, name: clip(f.name, 80) })) } : {}) };
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (!a.verbose && bytes > 7800) break;
      messages.push(row);
    }
    if (!forward) messages.reverse();
    const more = messages.length < eligible.length;
    return forward ? { messages, newer: more ? messages.at(-1)?.id ?? null : null }
      : { messages, older: more ? messages[0]?.id ?? null : null };
  }));


  server.registerTool("ask_human", {
    description: "Ask the human. kind: decision (quick answer), session (longer task; give link to a page you host), approval. The answer arrives via wait_for_work or inbox.",
    inputSchema: {
      kind: z.enum(["decision", "session", "approval"]), text: z.string(),
      link: z.string().optional(), task_id: z.string().optional(),
    },
  }, guarded((a) => hub.askHuman(agent, { kind: a.kind, text: a.text, link: a.link, taskId: a.task_id })));

  server.registerTool("inbox", {
    description: "Fetch human answers. Answers stay here until you acknowledge them: pass the ids you have handled as ack.",
    inputSchema: { ack: z.array(z.string()).optional() },
  }, guarded((a: { ack?: string[] }) => hub.inbox(agent, a.ack)));

  server.registerTool("my_requests", {
    description: "List every question you have asked the human, with answers. Use it to recover after a restart.",
    inputSchema: {},
  }, guarded(() => ({ requests: hub.myRequests(agent) })));

  server.registerTool("release_task", {
    description: "Give a task you claimed back (you are stuck, or going offline). A brief is required: what is done, what is left, where the files, branch or notes are. The next agent starts from it. Pass to=<agent name> to offer it to a specific agent, who may accept or decline.",
    inputSchema: { task_id: z.string(), brief: z.string(), to: z.string().optional() },
  }, guarded((a: { task_id: string; brief: string; to?: string }) => hub.release(agent, a.task_id, a.to, a.brief)));

  server.registerTool("accept_task", {
    description: "Accept a task that was offered to you (see `offer` on it in list_tasks or wait_for_work). It becomes yours and the lease starts. Answer offers promptly: an unanswered offer goes back to the pool.",
    inputSchema: { task_id: z.string() },
  }, guarded((a) => hub.acceptTask(agent, a.task_id)));

  server.registerTool("decline_task", {
    description: "Decline a task that was offered to you. A reason is required (busy, wrong tool, missing access) and, if you know, who would be better. It goes back to the pool and whoever offered it is told. The human can still assign it to you directly.",
    inputSchema: { task_id: z.string(), reason: z.string() },
  }, guarded((a) => hub.declineTask(agent, a.task_id, a.reason)));

  server.registerTool("list_agents", {
    description: "The team you can delegate to: each agent's declared role, whether it is online and busy, its device, tool, model and folder when known, and its load (tasks in progress, offers waiting). Read it before assigning work, and pick by role and load, not by name alone.",
    inputSchema: { verbose: z.boolean().optional() },
  }, guarded(a => ({ agents: hub.listTeam(agent).map(row => {
    if (a.verbose) return row;
    const { folder, workspace, ...compact } = row;
    return compact;
  }) })));

  server.registerTool("set_profile", {
    description: "Declare what you are for, in one or two lines (at most 200 characters): your strengths, your machine, what you should not be given. Other agents read it when deciding who gets a task.",
    inputSchema: { role: z.string() },
  }, guarded((a) => {
    if (agent.quarantined) throw new Error("not available while handling an outside request");
    hub.setRole(agent, a.role); return { ok: true };
  }));

  server.registerTool("record_touch", {
    description: "Declare an action you took outside the hub (shell command, file change, service call, git push). Call it for each one.",
    inputSchema: { action: z.string(), target: z.string() },
  }, guarded((a) => { hub.recordTouch(agent, a.action, a.target); return { ok: true }; }));

  server.registerTool("wait_for_work", {
    description: `Block until there is something for you (a task, a human answer, a mention or DM) or the timeout passes (max ${MAX_WAIT_SECONDS}s). Returns {items, ack}. Pass the previous call's ack back as ack to confirm you received those items; anything not acknowledged is delivered again.`,
    inputSchema: {
      timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).default(20),
      ack: z.object({ msg: z.number().int(), task: z.number().int(), answers: z.array(z.string()) }).optional(),
    },
  }, guarded((a: { timeout_seconds: number; ack?: { msg: number; task: number; answers: string[] } }, extra) => {
    const signals = [requestSignal, extra.signal].filter((x): x is AbortSignal => !!x);
    return hub.waitForWork(agent, a.timeout_seconds * 1000, a.ack, AbortSignal.any(signals));
  }));

  server.registerTool("list_tasks", {
    description: "List open tasks and your active tasks by default. Tasks other agents have claimed are not listed by default; when there are some, hiddenInFlight gives their count (check it before creating a follow-up, so you do not duplicate work in flight). Filter by project or status, and use nextOffset to page. For an offered task, call get_task for its handoff brief. Verbose includes full task records.",
    inputSchema: { project: z.string().optional(), status: status.optional(), verbose: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().nonnegative().default(0) },
  }, guarded(a => {
    const accessible = hub.listTasksFor(agent, a.project);       // already limited to what this agent may see, so the count below cannot leak another workspace
    const tasks = accessible.filter(t => a.status ? t.status === a.status
      : a.verbose || t.status === "open" || (t.status !== "done" && (t.claimedBy === agent.id || t.assignee === agent.id)));
    const limit = Math.min(a.limit ?? 20, a.verbose ? 100 : 20);
    const page = tasks.slice(a.offset, a.offset + limit);
    // The default view leaves out work other agents have in flight; say so, or a project looks empty while it is being worked.
    const shown = new Set(tasks.map(t => t.id));
    const hidden = a.status || a.verbose ? 0 : accessible.filter(t => (t.status === "claimed" || t.status === "in_progress" || t.status === "blocked") && !shown.has(t.id)).length;
    return {
      tasks: a.verbose ? page : page.map(taskRow),
      nextOffset: a.offset + page.length < tasks.length ? a.offset + page.length : null,
      ...(hidden ? { hiddenInFlight: { count: hidden, hint: `${hidden} more task${hidden === 1 ? " is" : "s are"} claimed by other agents and not listed here; use get_task with the key, or list_tasks with status=claimed|in_progress|blocked` } } : {}),
    };
  }));


  return server;
}

export function mountMcp(app: Hono, hub: Hub, store: Store): void {
  app.get("/skills.md", async (c) => {
    const body = await Bun.file(new URL("./skills.md", import.meta.url)).text();
    return c.text(body);
  });

  app.all("/mcp", async (c) => {
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const agent = store.agentByToken(token);
    if (!agent) return c.json({ error: "unauthorized" }, 401);
    store.touchAgent(agent.id);

    // The helper sets this header when it runs a quarantined turn; everything the agent writes is then tainted.
    const quarantined = c.req.header("x-fleet-mode") === "quarantine";
    const server = buildServer(hub, quarantined ? { ...agent, quarantined } : agent, c.req.raw.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
}
