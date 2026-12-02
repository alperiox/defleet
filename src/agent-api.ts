import { syncMirror } from "./mirrors";
import { repoStatus, gitRun } from "./git";
import { autoSeedProject } from "./auto-seed";
import { diskState, diskPolicy, type DiskState } from "./disk";
import { installInstructions, installScript } from "../cli/fleet";
import { hubOrigin } from "./public-url";
import { bundled } from "./bundles";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Hub } from "./hub";
import type { Store } from "./store";
import { effectivePolicy } from "../shared/session-policy";

// Endpoints for the per-device helper. They authenticate with the agent's own token, never the human's.
export function mountAgentApi(app: Hono, hub: Hub, store: Store, publicUrl = "", storage: () => DiskState = () => diskState(hub.dataDir, store.dbPath)): void {
  const agentOf = (header: string | undefined) => {
    const h = header ?? "";
    return store.agentByToken(h.startsWith("Bearer ") ? h.slice(7) : "");
  };

  for(const route of ['verify-task','sync'])app.post('/agent/'+route,async c=>{
    const a=agentOf(c.req.header('authorization'));if(!a)return c.json({error:'unauthorized'},401);
    if(c.req.header('x-fleet-mode')==='quarantine')return c.json({error:'reviewer access denied'},403);
    try{const b=await c.req.json();const task=store.resolveTask(b.task);if(!task)throw Error('no such task');hub.integrations!.requireReviewer(a,task);
      if(b.project&&b.project!==task.project)throw Error('task project mismatch');
      if(b.dryRun)return c.json({ok:true,project:task.project});
      return c.json(await hub.integrations!.verify(a,b.task,b.branch,b.sha,b.note));
    }catch(e){return c.json({error:(e as Error).message},403);}
  });
  // AGEN-117: an agent offers its checkout's default branch (already pushed as <agent>/seed-auto-<id>) as the project's first main.
  app.post("/agent/auto-seed",async c=>{
    const a=agentOf(c.req.header("authorization"));if(!a)return c.json({error:"unauthorized"},401);
    if(hub.isExternal(a)||c.req.header("x-fleet-mode")==="quarantine")return c.json({error:"no repository access"},403);
    try{
      const b=await c.req.json();if(!b||typeof b.project!=="string")throw Error("project required");
      return c.json(await autoSeedProject({dataDir:hub.dataDir,store,hub,guard:()=>diskPolicy("push",storage())},a,b.project,b));
    }catch(e){return c.json({error:(e as Error).message},400);}
  });
  app.post("/agent/repos/:project/mirror-sync", async c => {
    const agent = agentOf(c.req.header("authorization")), project = c.req.param("project");
    if (!agent) return c.json({ error: "unauthorized" }, 401);
    if (c.req.header("x-fleet-mode") === "quarantine" || hub.isExternal(agent) || !hub.canAccessRepo(agent, project))
      return c.json({ error: "No repository access." }, 403);
    try { return c.json(await syncMirror(hub, project, agent, await c.req.json(), () => diskPolicy("push", storage()))); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.get("/agent/repos/:project",async c=>{const a=agentOf(c.req.header("authorization"));if(!a)return c.json({error:"unauthorized"},401);if(c.req.header("x-fleet-mode")==="quarantine"||!hub.canAccessRepo(a,c.req.param("project")))return c.json({error:"no repository access"},403);const repo=await repoStatus(hub.dataDir,c.req.param("project")).catch(()=>null);const mirror=store.projectMirror(c.req.param("project"));return c.json({main:repo?.main??null,project:c.req.param("project"),agent:a.name,mirror:mirror?{upstream:mirror.upstream,canSync:mirror.syncAgentId===a.id&&!hub.isExternal(a)}:null});});
  app.get("/helper.ts", async (c) =>
    c.text(await bundled("../helper/fleet-helper.ts")),
  );

  // Longer how-to documents, fetched when needed so skills.md stays short.
  app.get("/skills/:name", async (c) => {
    const name = c.req.param("name");
    if (!/^[a-z0-9-]+\.md$/.test(name)) return c.json({ error: "not found" }, 404);
    const file = Bun.file(new URL(`./skills/${name}`, import.meta.url));
    if (!(await file.exists())) return c.json({ error: "not found" }, 404);
    return c.text(await file.text());
  });

  // A helper that cannot sandbox outside requests reports them here instead of running a turn for them.
  app.post("/agent/refuse", async (c) => {
    const agent = agentOf(c.req.header("authorization"));
    if (!agent) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    hub.refuseUntrusted(agent, Array.isArray(body?.items) ? body.items : []);
    return c.json({ ok: true });
  });

  app.get("/fleet.ts", async (c) =>
    c.text(await bundled("../cli/fleet.ts")),
  );

  // What a new agent reads to set itself up. It carries this hub's address and never a token.
  app.get("/install.md", (c) => c.text(installInstructions({ hubUrl: hubOrigin(c.req.url, publicUrl) })));

  app.get("/install.sh", (c) => c.body(installScript(hubOrigin(c.req.url, publicUrl)), 200, { "content-type": "text/x-shellscript; charset=utf-8" }));

  // The helper says when it starts and finishes a turn, so the human can see which agent is working right now.
  app.post("/agent/activity", async (c) => {
    const agent = agentOf(c.req.header("authorization"));
    if (!agent) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    if (body?.state !== "working" && body?.state !== "idle") return c.json({ error: "state must be working or idle" }, 400);
    hub.setActivity(agent, body.state, typeof body.note === "string" ? body.note.slice(0, 80) : undefined, typeof body.turn === "string" ? body.turn.slice(0, 80) : undefined);
    return c.json({ ok: true });
  });

  app.post("/agent/context", async c => {
    const a = agentOf(c.req.header("authorization"));
    if (!a || hub.isExternal(a) || c.req.header("x-fleet-mode") === "quarantine") return c.json({ error: "unauthorized" }, 403);
    const b = await c.req.json().catch(() => null);
    const integer = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
    if (!b || !integer(b.startedAt) || (b.contextTokens !== null && !integer(b.contextTokens)) || (b.rotatedAt !== null && !integer(b.rotatedAt)) || (b.compactedAt != null && !integer(b.compactedAt)) || (b.contextWindow != null && (!integer(b.contextWindow) || b.contextWindow === 0))) return c.json({ error: "invalid session context" }, 400);
    store.setSessionContext(a.id, b.startedAt, b.contextTokens, b.rotatedAt, b.compactedAt, b.promptMeasured === true, b.contextWindow);
    hub.notify();
    return c.json({ ok: true });
  });
  // AGEN-106: what the helper did at a threshold, and what each wake cost. Trusted sessions only, like /agent/context.
  app.post("/agent/session-event", async c => {
    const a = agentOf(c.req.header("authorization"));
    if (!a || hub.isExternal(a) || c.req.header("x-fleet-mode") === "quarantine") return c.json({ error: "unauthorized" }, 403);
    const b = await c.req.json().catch(() => null);
    const integer = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
    const tokens = (x: unknown) => x === null || integer(x);
    if (!b || !["rotate", "compact"].includes(b.path) || !["context", "age"].includes(b.reason) || !tokens(b.before) || !tokens(b.after)) return c.json({ error: "invalid session event" }, 400);
    store.recordSessionEvent(a.id, { path: b.path, reason: b.reason, before: b.before, after: b.after, at: Date.now() });
    return c.json({ ok: true });
  });
  app.post("/agent/wake-usage", async c => {
    const a = agentOf(c.req.header("authorization"));
    if (!a || hub.isExternal(a) || c.req.header("x-fleet-mode") === "quarantine") return c.json({ error: "unauthorized" }, 403);
    const b = await c.req.json().catch(() => null);
    const integer = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
    if (!b || !integer(b.tokens) || (b.contextAtWake !== null && !integer(b.contextAtWake))) return c.json({ error: "invalid wake usage" }, 400);
    const breakdown = b.breakdown;
    if (breakdown !== undefined) {
      const segments = [breakdown?.freshInput, breakdown?.cacheWrite, breakdown?.cacheRead, breakdown?.output];
      if (!segments.every(integer) || segments.reduce((sum, count) => sum + count, 0) !== b.tokens)
        return c.json({ error: "invalid token breakdown" }, 400);
    }
    store.recordWake(a.id, { at: Date.now(), contextAtWake: b.contextAtWake, tokens: b.tokens, breakdown });
    return c.json({ ok: true });
  });
  app.get("/agent/continuity", c => {
    const a = agentOf(c.req.header("authorization"));
    if (!a || hub.isExternal(a) || c.req.header("x-fleet-mode") === "quarantine") return c.json({ error: "unauthorized" }, 403);
    const tasks = hub.listTasksFor(a).filter(t => t.status !== "done" && (t.claimedBy === a.id || t.assignee === a.id));
    // Only human-authored messages may enter the trusted continuity prompt.
    const recent = [...hub.readThread(a, "room", 0), ...hub.readThread(a, "dm:human", 0)]
      .filter(m => m.from === "human" && !m.tainted).sort((x, y) => x.id - y.id).slice(-10);
    return c.json({ notes: store.workingNotes(a.id), hasClaim: tasks.some(t => t.claimedBy === a.id),
      tasks: tasks.slice(0, 20).map(t => ({ key: t.key, title: t.tainted ? "" : t.title.slice(0, 160), status: t.status })),
      messages: recent.map(m => ({ id: m.id, text: m.text.slice(0, 400) })) });
  });

  app.post("/agent/session/take", c => {
    const a = agentOf(c.req.header("authorization"));
    if (!a || hub.isExternal(a) || c.req.header("x-fleet-mode") === "quarantine") return c.json({ error: "unauthorized" }, 403);
    if (hub.activityOf(a.id).state === "working") return c.json({ request: null });
    const request = store.takeSessionRequest(a.id);
    if (request) hub.notify();
    return c.json({ request });
  });

  app.post("/agent/session/result", async c => {
    const a = agentOf(c.req.header("authorization"));
    if (!a || hub.isExternal(a) || c.req.header("x-fleet-mode") === "quarantine") return c.json({ error: "unauthorized" }, 403);
    const b = await c.req.json().catch(() => null);
    if (typeof b?.id !== "string" || (b.status !== "done" && b.status !== "failed") || typeof b.detail !== "string")
      return c.json({ error: "invalid result" }, 400);
    if (!store.finishSessionRequest(a.id, b.id, b.status, b.detail.slice(0, 200))) return c.json({ error: "no active session request" }, 409);
    hub.notify();
    return c.json({ ok: true });
  });

  app.get("/agent/skills", c => {
    const agent = agentOf(c.req.header("authorization"));
    if (!agent) return c.json({ error: "unauthorized" }, 401);
    if (agent.quarantined || hub.isExternal(agent) || c.req.header("x-fleet-mode") === "quarantine")
      return c.json({ error: "Skills are available only to trusted team sessions." }, 403);
    return c.json({ skills: store.visibleSkillNames(agent.workspaceId) });
  });

  app.post("/agent/pull", async (c) => {
    const agent = agentOf(c.req.header("authorization"));
    if (!agent) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json().catch(() => ({}));
    const ack = body?.ack;
    if (ack && (!Number.isSafeInteger(ack.msg) || ack.msg < 0 || !Number.isSafeInteger(ack.task) || ack.task < 0 || !Array.isArray(ack.answers) || ack.answers.some((id: unknown) => typeof id !== "string") || (ack.interrupted !== undefined && (!Array.isArray(ack.interrupted) || ack.interrupted.length > 10000 || ack.interrupted.some((i: any) => !i || !["task", "message"].includes(i.type) || typeof i.id !== "string" || !Number.isSafeInteger(i.seq) || i.seq < 0))))) return c.json({ error: "invalid acknowledgement" }, 400);
    if (c.req.header("x-fleet-mode") === "quarantine") agent.quarantined = true;
    let knowledge;
    try { knowledge = hub.knowledgeIndex(agent); } catch { /* denied callers receive no index or version */ }
    const pulled=hub.pull(agent,ack),codebases:{project:string;main:string}[]=[];
    for(const project of [...new Set(pulled.items.filter((i:any)=>i.type==="task").map((i:any)=>i.task.project as string))]){
      if(!/^[a-z0-9][a-z0-9._-]{0,60}$/.test(project)||!hub.canAccessRepo(agent,project))continue;
      try{const main=await gitRun(`${hub.dataDir}/repos/${project}.git`,"rev-parse","--verify","refs/heads/main");if(/^[a-f0-9]{40}$/.test(main))codebases.push({project,main});}catch{}
    }
    const sessionPolicyOverrides = { hub: store.sessionPolicy("hub"), agent: store.sessionPolicy(agent.id) };
    return c.json({ ...pulled, ...(codebases.length?{codebases}:{}), ...(knowledge ? { knowledge } : {}), self: { name: agent.name, workspace: hub.workspaceNameOf(agent), instructions: agent.instructions, knowledgeAllowed: !!knowledge, sessionPolicyOverrides, sessionPolicy: effectivePolicy(sessionPolicyOverrides.hub, sessionPolicyOverrides.agent, store.sessionContext(agent.id)?.contextWindow) } });
  });

  // The helper holds this open. "wake" means there is work to pull; it carries no content.
  app.get("/agent/events", (c) => {
    const agent = agentOf(c.req.header("authorization"));
    if (!agent) return c.json({ error: "unauthorized" }, 401);
    if (c.req.header("x-fleet-mode") === "quarantine") agent.quarantined = true;
    return streamSSE(c, async (stream) => {
      let open = true;
      let woke = false;
      const check = () => {
        if (!open) return;
        if (!agentOf(c.req.header("authorization"))) { open = false; off(); offStop(); stream.abort(); return; }
        const pending = hub.pull(agent,undefined,false).items.length > 0 || (!agent.quarantined && store.sessionRequest(agent.id)?.status === "queued");
        if (pending && !woke) void stream.writeSSE({ event: "wake", data: "1" });
        woke = pending;
      };
      const off = hub.onChange(check);
      const offStop = hub.onAgentStop(agent.id, (event) => { if (open) void stream.writeSSE({ event: "stop", data: JSON.stringify(event) }); });
      stream.onAbort(() => { open = false; off(); offStop(); });
      await stream.writeSSE({ event: "hello", data: "1" });
      const stop = hub.pendingStop(agent.id);
      if (stop) await stream.writeSSE({ event: "stop", data: JSON.stringify(stop) });
      check();
      while (open) {
        await stream.sleep(15000);
        if (open) {
          store.touchAgent(agent.id);
          await stream.writeSSE({ event: "ping", data: "1" });
        }
      }
    });
  });
}
