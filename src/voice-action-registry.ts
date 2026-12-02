import { redact } from "./voice-safety";
import { writeDefinitions } from "./voice-write-actions";
import { readDefinitions } from "./voice-read-actions";
import {
  type VoiceCapability,
  type VoiceContext,
  normaliseArgs,
  canonical,
  digest,
  fail,
  deny,
} from "./voice-capabilities";
import { voiceWorkspace } from "./voice-scope";
export type { VoiceCapability as VoiceActionDefinition } from "./voice-capabilities";
export interface PreparedVoiceAction {
  action: string;
  args: any;
  binding: any;
  summary: string;
  tier: 1 | 2;
  requiresButton: boolean;
  warning?: string;
  signature: string;
}
export class VoiceActionRegistry {
  private entries = new Map<string, VoiceCapability>();
  constructor(extra: VoiceCapability[] = []) {
    for (const d of [...readDefinitions, ...writeDefinitions, ...extra]) {
      if (
        !/^[a-z][a-z0-9_]{0,60}$/.test(d.name) ||
        this.entries.has(d.name) ||
        ![0, 1, 2].includes(d.tier)
      )
        throw new Error("Invalid or duplicate voice capability");
      if (d.tier === 2 && !d.warning)
        throw new Error("Tier 2 requires a warning");
      if (d.execute.constructor.name === "AsyncFunction")
        throw new Error("Voice capabilities must execute synchronously");
      this.entries.set(d.name, d);
    }
  }
  definitions() {
    return [...this.entries.values()];
  }
  actions() {
    return this.definitions().filter((d) => d.tier > 0);
  }
  signature(d: VoiceCapability) {
    return digest({
      name: d.name,
      tier: d.tier,
      schema: d.schema,
      version: d.version ?? 1,
      warning: d.warning ?? null,
    });
  }
  prepare(name: string, input: any, ctx: VoiceContext): PreparedVoiceAction {
    const d = this.entries.get(name);
    if (!d || d.tier === 0)
      return deny(
        "Unregistered or forbidden voice action; use only listed actions",
        { validActions: this.actions().map((d) => d.name) },
      );
    const args = normaliseArgs(d.schema, input);
    const binding = d.validate(args, ctx);
    const summary = redact(d.summary(args, { ...ctx, binding }));
    if (typeof summary !== "string" || !summary.trim() || summary.length > 4000)
      return fail(
        "Action readback is unavailable or too long; review this item in the human UI",
      );
    return {
      action: name,
      args,
      binding,
      summary,
      tier: d.tier,
      requiresButton: d.tier === 2,
      ...(d.warning ? { warning: d.warning } : {}),
      signature: this.signature(d),
    };
  }
  revalidate(p: PreparedVoiceAction, ctx: VoiceContext) {
    const latest = this.prepare(p.action, p.args, ctx);
    if (canonical(latest) !== canonical(p))
      return fail("Action context changed; request a fresh proposal");
    return latest;
  }
  execute(p: PreparedVoiceAction, ctx: VoiceContext) {
    const d = this.entries.get(p.action);
    if (!d || d.tier === 0) throw new Error("Voice action unavailable");
    return d.execute(p.args, { ...ctx, binding: p.binding });
  }
  read(name: string, input: any, ctx: VoiceContext) {
    const d = this.entries.get(name);
    if (!d || d.tier !== 0)
      return deny(
        "Tool is unavailable as a read; writes require propose_action",
        {
          validReadTools: this.definitions()
            .filter((d) => d.tier === 0)
            .map((d) => d.name),
        },
      );
    const args = normaliseArgs(d.schema, input);
    const workspace = voiceWorkspace(
      ctx.store,
      args.workspace,
      ctx.workspaceId,
    );
    const scoped = {
      ...ctx,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
    };
    d.validate(args, scoped);
    return d.execute(args, scoped);
  }
  tools() {
    const actions = this.actions();
    return [
      ...this.definitions()
        .filter((d) => d.tier === 0)
        .map((d) => ({
          name: d.name,
          description: d.description,
          parameters: d.schema,
        })),
      {
        name: "propose_action",
        description:
          "Create a pending action for the human to review. NEVER executes. Available actions: " +
          actions.map((d) => d.name + ": " + d.description).join("; "),
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: actions.map((d) => d.name) },
            args: {
              anyOf: actions.map((d) => ({
                ...d.schema,
                title: d.name,
                description: d.description,
              })),
            },
            workspace: {
              type: "string",
              maxLength: 200,
              description:
                "Existing target workspace name or ID; omit for session workspace",
            },
          },
          required: ["action", "args"],
          additionalProperties: false,
        },
      },
      ...["propose_message", "propose_task"].map((alias) => {
        const d = this.entries.get(
          alias === "propose_message" ? "send_message" : "create_task",
        )!;
        return {
          name: alias,
          description:
            "Compatibility alias for " +
            d.name +
            "; only proposes, never executes",
          parameters: {
            ...d.schema,
            properties: {
              ...d.schema.properties,
              workspace: { type: "string", maxLength: 200 },
            },
          },
        };
      }),
    ];
  }
  briefCatalogue() {
    return this.actions().map((d) => ({
      name: d.name,
      tier: d.tier,
      description: d.description,
      requiresButton: d.tier === 2,
    }));
  }
}
