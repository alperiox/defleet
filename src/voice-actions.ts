import { voiceWorkspace, VoiceScopeError } from "./voice-scope";
import type { Store } from "./store";
import type { Hub } from "./hub";
import { createHash } from "node:crypto";
import { VoiceError, VOICE_ACTION_SAVING_REQUIRED } from "./voice-safety";
import {
  VoiceActionRegistry,
  type PreparedVoiceAction,
} from "./voice-action-registry";
import { canonical, type VoiceContext } from "./voice-capabilities";
export interface VoiceActionsOptions {
  now?: () => number;
  registry?: VoiceActionRegistry;
}
type Row = {
  id: string;
  kind: "message" | "task" | "action";
  payload_json: string;
  payload_hash: string;
  workspace_id: string;
  session_id: string;
  created_at: number;
  expires_at: number;
  status: string;
  events_json: string;
  result_json: string | null;
  ready: number;
};
function hash(
  r: Pick<Row, "kind" | "workspace_id" | "session_id">,
  payload: any,
) {
  return createHash("sha256")
    .update(
      canonical({
        kind: r.kind,
        workspaceId: r.workspace_id,
        sessionId: r.session_id,
        payload,
      }),
    )
    .digest("hex");
}
export class VoiceDuplicateActionError extends VoiceError {
  constructor(readonly outcome: {code: string; actionId: string; executedAt: number; summary: string; message: string}) { super(outcome.message, 409); }
}
export class VoiceActions {
  private now: () => number;
  readonly registry: VoiceActionRegistry;
  constructor(
    private store: Store,
    private hub: Hub,
    opts: VoiceActionsOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.registry = opts.registry ?? new VoiceActionRegistry();
    store.db.run("DROP TABLE IF EXISTS voice_action_usage");
    store.db.run(
      `CREATE TABLE IF NOT EXISTS voice_actions(id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL,workspace_id TEXT NOT NULL,session_id TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,status TEXT NOT NULL,events_json TEXT NOT NULL,result_json TEXT,ready INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS voice_action_session ON voice_actions(session_id,status);`,
    );
  }
  private row(id: string) {
    return this.store.db
      .query("SELECT * FROM voice_actions WHERE id=?")
      .get(id) as Row | null;
  }
  private transition(r: Row, status: string) {
    r.status = status;
    const events = JSON.parse(r.events_json);
    events.push({ status, at: this.now() });
    r.events_json = JSON.stringify(events);
    this.store.db
      .query("UPDATE voice_actions SET status=?,events_json=? WHERE id=?")
      .run(status, r.events_json, r.id);
  }
  private prepared(p: any): PreparedVoiceAction {
    const {
      action,
      args,
      binding,
      summary,
      tier,
      requiresButton,
      warning,
      signature,
    } = p;
    return {
      action,
      args,
      binding,
      summary,
      tier,
      requiresButton,
      ...(warning ? { warning } : {}),
      signature,
    };
  }
  private context(
    r: Pick<Row, "workspace_id" | "session_id">,
    p: any,
  ): VoiceContext {
    return {
      store: this.store,
      hub: this.hub,
      workspaceId: r.workspace_id,
      workspaceName:
        p.workspaceName ??
        this.store.getWorkspace(r.workspace_id)?.name ??
        "unavailable",
      sessionId: r.session_id,
      now: this.now(),
    };
  }
  private view(r: Row): any {
    const p = JSON.parse(r.payload_json),
      base = {
        id: r.id,
        sessionId: r.session_id,
        workspaceId: r.workspace_id,
        workspaceName:
          p.workspaceName ?? this.store.getWorkspace(r.workspace_id)?.name,
        kind: r.kind,
        payloadHash: r.payload_hash,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        status: r.status,
      };
    if (!p.action) {
      const { agentId, assigneeId, sessionWorkspaceId, ...visible } = p;
      const a = {
        ...base,
        ...visible,
        target: p.agent ?? p.project,
        action: r.kind === "message" ? "send_message" : "create_task",
        tier: 1,
        requiresButton: false,
      };
      return { ...a, summary: this.legacySummary(a) };
    }
    const b = p.binding,
      args = p.args;
    return {
      ...base,
      action: p.action,
      args,
      summary: p.summary,
      tier: p.tier,
      requiresButton: p.requiresButton,
      ...(p.warning ? { warning: p.warning } : {}),
      ...([
        "send_message",
        "send_room_message",
        "ask_owner",
        "stop_agent",
      ].includes(p.action) && b.text
        ? { text: b.text }
        : {}),
      target:
        b.agent ??
        b.key ??
        b.device ??
        b.title ??
        args.project ??
        base.workspaceName,
      ...(r.kind === "message" ? { agent: b.agent, text: b.text } : {}),
      ...(r.kind === "task"
        ? {
            project: args.project,
            title: args.title,
            description: args.description,
            acceptance: args.acceptance,
            assignee: b.assignee,
            note: b.note,
            backlog: args.backlog,
            needsPreview: args.needsPreview,
          }
        : {}),
    };
  }
  private legacySummary(a: any) {
    return a.kind === "message"
      ? `Message to ${a.target} in ${a.workspaceName}: ${a.text}`
      : `Create task in ${a.project} in ${a.workspaceName}${a.assignee ? " assigned to " + a.assignee : ""}: ${a.title}\nDescription: ${a.description}\nAcceptance: ${a.acceptance}\n${a.note}`;
  }
  readback(action: any) {
    return `${action.requiresButton ? `Warning: ${action.warning}. Use the confirmation button; spoken approval is disabled.\n` : ""}${action.summary}\n${action.kind === "action" ? "Shall I proceed?" : "Shall I send it?"}`;
  }
  pending(sessionId: string, includeDraft = false) {
    const r = this.store.db
      .query(
        "SELECT * FROM voice_actions WHERE session_id=? AND status='pending' AND (ready=1 OR ?=1) ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionId, includeDraft ? 1 : 0) as Row | null;
    if (!r) return undefined;
    if (r.expires_at <= this.now()) {
      this.transition(r, "expired");
      return undefined;
    }
    return this.view(r);
  }
  history(sessionId: string) {
    return (
      this.store.db
        .query(
          "SELECT * FROM voice_actions WHERE session_id=? AND ready=1 ORDER BY rowid",
        )
        .all(sessionId) as Row[]
    ).map((r) => ({
      ...this.view(r),
      events: JSON.parse(r.events_json),
      result: r.result_json ? JSON.parse(r.result_json) : undefined,
    }));
  }
  propose(
    name: string,
    outer: Record<string, unknown>,
    sourceWorkspaceId: string,
    sessionId: string,
    save: boolean,
  ) {
    if (!save) throw new VoiceError(VOICE_ACTION_SAVING_REQUIRED, 409);
    if (!outer || typeof outer !== "object" || Array.isArray(outer))
      throw new VoiceError("Proposal object required", 400);
    let action: string, args: any;
    if (name === "propose_action") {
      if (
        Object.keys(outer).some(
          (k) => !["action", "args", "workspace"].includes(k),
        ) ||
        typeof outer.action !== "string"
      )
        throw new VoiceError(
          "Expected action, args and optional workspace",
          400,
        );
      action = outer.action;
      args = outer.args;
    } else if (name === "propose_message" || name === "propose_task") {
      action = name === "propose_message" ? "send_message" : "create_task";
      const { workspace, ...rest } = outer;
      args = rest;
    } else throw new VoiceError("Unknown proposal", 400);
    const w = voiceWorkspace(this.store, outer.workspace, sourceWorkspaceId),
      now = this.now();
    const row: Row = {
      id: crypto.randomUUID(),
      kind: "action",
      payload_json: "",
      payload_hash: "",
      workspace_id: w.id,
      session_id: sessionId,
      created_at: now,
      expires_at: now + 600000,
      status: "pending",
      events_json: JSON.stringify([{ status: "pending", at: now }]),
      result_json: null,
      ready: 0,
    };
    const p = {
      ...this.registry.prepare(action, args, {
        store: this.store,
        hub: this.hub,
        workspaceId: w.id,
        workspaceName: w.name,
        sessionId,
        now,
      }),
      workspaceName: w.name,
      sessionWorkspaceId: sourceWorkspaceId,
    };
    row.kind =
      this.registry.definitions().find((d) => d.name === action)!.kind ??
      "action";
    row.payload_json = JSON.stringify(p);
    row.payload_hash = hash(row, p);
    this.store.db
      .transaction(() => {
        const executed = this.store.db.query("SELECT * FROM voice_actions WHERE session_id=? AND payload_hash=? AND status='executed' AND json_extract(events_json,'$[#-1].at')>=? ORDER BY json_extract(events_json,'$[#-1].at') DESC LIMIT 1").get(sessionId, row.payload_hash, now - 120000) as Row | null;
        if (executed) {
          const at = JSON.parse(executed.events_json).at(-1).at;
          const time = new Date(at).toISOString().slice(11,16) + " UTC";
          const message = `${action === "send_message" || action === "send_room_message" ? "Already sent" : "Already executed"} at ${time}. I did not create another proposal or execute it again.`;
          throw new VoiceDuplicateActionError({code:"already_executed",actionId:executed.id,executedAt:at,summary:this.view(executed).summary,message});
        }
        for (const old of this.store.db
          .query(
            "SELECT * FROM voice_actions WHERE session_id=? AND status='pending'",
          )
          .all(sessionId) as Row[])
          this.transition(old, "superseded");
        this.store.db
          .query("INSERT INTO voice_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(
            row.id,
            row.kind,
            row.payload_json,
            row.payload_hash,
            row.workspace_id,
            row.session_id,
            row.created_at,
            row.expires_at,
            row.status,
            row.events_json,
            null,
            0,
          );
      })
      .immediate();
    const pendingAction = this.view(row);
    return {
      pendingActionId: row.id,
      pendingAction,
      summary: this.readback(pendingAction),
      requiresHumanApproval: true,
      instruction:
        "Read the exact summary, show the pending card and ask for explicit approval. Nothing has executed.",
    };
  }
  publish(ids: string[]) {
    for (const id of ids)
      this.store.db
        .query("UPDATE voice_actions SET ready=1 WHERE id=?")
        .run(id);
  }
  discard(ids: string[]) {
    for (const id of ids)
      this.store.db.query("DELETE FROM voice_actions WHERE id=?").run(id);
  }
  remove(sessionId?: string) {
    if (sessionId)
      this.store.db
        .query("DELETE FROM voice_actions WHERE session_id=?")
        .run(sessionId);
    else this.store.db.run("DELETE FROM voice_actions");
  }
  recent(sessionId: string) {
    this.pending(sessionId); // Materialize expiry before reporting current state.
    return (this.store.db.query("SELECT * FROM voice_actions WHERE session_id=? AND ready=1 ORDER BY rowid DESC LIMIT 12").all(sessionId) as Row[]).map(r => {
      const events = JSON.parse(r.events_json), at = events.at(-1).at;
      return {id:r.id, summary:this.view(r).summary.slice(0,400), status:r.status, at, time:new Date(at).toISOString()};
    });
  }
  private validateLegacy(r: Row, p: any) {
    const workspace = this.store.getWorkspace(r.workspace_id);
    if (!workspace || (p.workspaceName && p.workspaceName !== workspace.name))
      throw new Error("Workspace changed");
    const agent = (name: string, id: string) => {
      if (
        !this.store
          .listAgents()
          .some(
            (a) =>
              a.id === id &&
              a.name === name &&
              a.workspaceId === r.workspace_id,
          )
      )
        throw new Error("Agent changed");
    };
    if (r.kind === "message") agent(p.agent, p.agentId);
    else {
      if (this.store.projectWorkspace(p.project) !== r.workspace_id)
        throw new Error("Project changed");
      if (p.assignee) agent(p.assignee, p.assigneeId);
    }
  }
  private executeLegacy(r: Row, p: any) {
    if (r.kind === "message")
      return { messageId: this.hub.humanDm(p.agentId, p.text).id };
    const t = this.hub.humanCreateTask({
      project: p.project,
      title: p.title,
      description: p.description,
      acceptance: p.acceptance,
      assignee: p.assigneeId,
      workspaceId: r.workspace_id,
      note: p.note,
    });
    return { taskId: t.id, taskKey: t.key };
  }
  decide(id: string, decision: "approve" | "cancel", body: any) {
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some(
        (k) => !["sessionId", "payloadHash", "via"].includes(k),
      ) ||
      typeof body.sessionId !== "string" ||
      typeof body.payloadHash !== "string" ||
      (body.via !== undefined && !["button", "spoken"].includes(body.via))
    )
      throw new VoiceError(
        "Expected sessionId, payloadHash and optional via (button or spoken)",
        400,
      );
    let flush = () => {};
    const outcome = this.store.db
      .transaction(() => {
        const r = this.row(id);
        if (!r) return { error: new VoiceError("Action not found", 404) };
        if (!r.ready)
          return { error: new VoiceError("Action turn has not finished", 409) };
        if (
          r.session_id !== body.sessionId ||
          r.payload_hash !== body.payloadHash
        )
          return {
            error: new VoiceError(
              "Action session or payload hash mismatch",
              409,
            ),
          };
        const session = this.store.db
          .query("SELECT workspace_id FROM voice_sessions WHERE id=?")
          .get(r.session_id) as { workspace_id: string } | null;
        if (!session)
          return { error: new VoiceError("Saved session not found", 409) };
        let p: any;
        try {
          p = JSON.parse(r.payload_json);
          if (hash(r, p) !== r.payload_hash) throw new Error();
        } catch {
          this.transition(r, "failed");
          return {
            error: new VoiceError("Stored payload integrity check failed", 409),
          };
        }
        if (session.workspace_id !== (p.sessionWorkspaceId ?? r.workspace_id))
          return {
            error: new VoiceError("Saved session workspace changed", 409),
          };
        if (
          decision === "approve" &&
          (p.tier === 2 || p.requiresButton) &&
          body.via !== "button"
        )
          return {
            error: new VoiceError(
              "This action requires the human confirmation button",
              403,
            ),
          };
        if (r.status === "executed" && decision === "approve")
          return { action: this.view(r), result: JSON.parse(r.result_json!) };
        if (r.status === "cancelled" && decision === "cancel")
          return { action: this.view(r) };
        if (r.status !== "pending")
          return { error: new VoiceError("Action is " + r.status, 409) };
        if (r.expires_at <= this.now()) {
          this.transition(r, "expired");
          return { error: new VoiceError("Action expired", 409) };
        }
        if (decision === "cancel") {
          this.transition(r, "cancelled");
          return { action: this.view(r) };
        }
        try {
          if (
            this.store.getWorkspace(r.workspace_id)?.name !== p.workspaceName &&
            p.workspaceName
          )
            throw new Error();
          if (p.action)
            this.registry.revalidate(this.prepared(p), this.context(r, p));
          else this.validateLegacy(r, p);
        } catch {
          this.transition(r, "failed");
          return {
            error: new VoiceError(
              "Action context changed; request a fresh proposal",
              409,
            ),
          };
        }
        this.transition(r, "approved");
        try {
          const staged = this.hub.stageHumanEffects(() =>
            this.store.db.transaction(() => {
              const result = p.action
                ? this.registry.execute(this.prepared(p), this.context(r, p))
                : this.executeLegacy(r, p);
              r.result_json = JSON.stringify(result);
              this.store.db
                .query("UPDATE voice_actions SET result_json=? WHERE id=?")
                .run(r.result_json, r.id);
              this.transition(r, "executed");
              return { action: this.view(r), result };
            })(),
          );
          flush = staged.commit;
          return staged.value;
        } catch {
          this.transition(this.row(r.id)!, "failed");
          return {
            error: new VoiceError(
              "Voice action failed; it will not be retried",
              409,
            ),
          };
        }
      })
      .immediate();
    if (outcome.error) throw outcome.error;
    flush();
    return outcome;
  }
}
