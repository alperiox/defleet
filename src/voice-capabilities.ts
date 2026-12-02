import type { Store } from "./store";
import type { Hub } from "./hub";
import type { DiskState } from "./disk";
import { redact } from "./voice-safety";
import { VoiceScopeError, VoiceDeniedError } from "./voice-scope";
import { createHash } from "node:crypto";
export type VoiceTier = 0 | 1 | 2;
export interface VoiceContext {
  store: Store;
  hub?: Hub;
  workspaceId: string;
  workspaceName: string;
  sessionId?: string;
  now: number;
  storage?: () => DiskState;
  binding?: any;
}
export interface VoiceCapability {
  name: string;
  description: string;
  tier: VoiceTier;
  schema: any;
  warning?: string;
  version?: number;
  kind?: "message" | "task";
  validate: (args: any, ctx: VoiceContext) => any;
  summary: (args: any, ctx: VoiceContext) => string;
  execute: (args: any, ctx: VoiceContext) => unknown;
}
export const text = (maxLength = 200, extra: any = {}) => ({
  type: "string",
  maxLength,
  ...extra,
});
export const boolean = (value?: boolean) => ({
  type: "boolean",
  ...(value === undefined ? {} : { default: value }),
});
export const integer = (
  minimum = 0,
  maximum = Number.MAX_SAFE_INTEGER,
  extra: any = {},
) => ({ type: "integer", minimum, maximum, ...extra });
export const schema = (
  properties: Record<string, any>,
  required: string[] = [],
) => ({ type: "object", properties, required, additionalProperties: false });
export const fail = (
  error: string,
  details: Record<string, unknown> = {},
): never => {
  throw new VoiceScopeError({ error, ...details });
};
export function canonical(value: any): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export const digest = (value: any) =>
  createHash("sha256").update(canonical(value)).digest("hex");
export const deny = (
  error: string,
  details: Record<string, unknown> = {},
): never => {
  throw new VoiceDeniedError({ error, ...details });
};
export function normaliseArgs(def: any, input: any, path = "args"): any {
  if (def.type === "object") {
    if (!input || typeof input !== "object" || Array.isArray(input))
      return deny(path + " must be an object");
    if (Object.keys(input).some((k) => !Object.hasOwn(def.properties, k)))
      return deny(path + " contains unsupported fields", {
        validFields: Object.keys(def.properties),
      });
    const out: any = {};
    for (const key of Object.keys(def.properties)) {
      let value = input[key];
      const d = def.properties[key];
      if (value === undefined && Object.hasOwn(d, "default")) value = d.default;
      if (value === undefined) {
        if (def.required?.includes(key))
          return deny(path + "." + key + " is required");
        continue;
      }
      out[key] = normaliseArgs(d, value, path + "." + key);
    }
    return out;
  }
  if (def.type === "string") {
    if (typeof input !== "string" || input.length > (def.maxLength ?? 200))
      return deny(path + " must be bounded text");
    const value = redact(
      input
        .normalize("NFC")
        .replace(/\r\n?/g, "\n")
        .replace(
          /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,
          "",
        )
        .trim(),
    );
    if (!value || (def.enum && !def.enum.includes(value)))
      return deny(
        path + " has an unsupported value",
        def.enum ? { validValues: def.enum } : {},
      );
    return value;
  }
  if (def.type === "boolean") {
    if (typeof input !== "boolean") return deny(path + " must be boolean");
    return input;
  }
  if (def.type === "integer") {
    if (
      !Number.isSafeInteger(input) ||
      input < (def.minimum ?? 0) ||
      input > (def.maximum ?? Number.MAX_SAFE_INTEGER)
    )
      return deny(path + " must be an integer in range");
    return input;
  }
  return deny("Unsupported capability schema");
}
export const provenance = "Sent by you via voice";
export const withProvenance = (s: string) => s + "\n\n[" + provenance + "]";
export function human(ctx: VoiceContext): Hub {
  return ctx.hub ?? fail("Human hub context unavailable");
}
export function activeAgent(ctx: VoiceContext, ref: string) {
  const agents = ctx.store
    .listAgents()
    .filter(
      (a) =>
        a.workspaceId === ctx.workspaceId &&
        (a.expiresAt === null || a.expiresAt > ctx.now),
    );
  const a = agents.find((a) => a.id === ref || a.name === ref);
  if (!a)
    return fail("Active agent not found in target workspace", {
      workspace: ctx.workspaceName,
      validAgents: agents.map((a) => a.name),
    });
  return a;
}
export function scopedTask(ctx: VoiceContext, ref: string) {
  const t = ctx.store.resolveTask(ref);
  if (!t || ctx.store.projectWorkspace(t.project) !== ctx.workspaceId)
    return fail("Task not found in target workspace", {
      workspace: ctx.workspaceName,
      validTasks: ctx.store
        .listTasks()
        .filter(
          (t) => ctx.store.projectWorkspace(t.project) === ctx.workspaceId,
        )
        .slice(0, 50)
        .map((t) => t.key),
    });
  return t;
}
export function taskBinding(ctx: VoiceContext, ref: string) {
  const t = scopedTask(ctx, ref);
  return {
    taskId: t.id,
    key: t.key,
    title: t.title,
    status: t.status,
    assignee: t.assignee,
    claimedBy: t.claimedBy,
    ownerName:
      (t.claimedBy ?? t.assignee) === "human"
        ? "human"
        : (t.claimedBy ?? t.assignee)
          ? (ctx.store.agentById((t.claimedBy ?? t.assignee)!)?.name ??
            "removed")
          : "unassigned",
    project: t.project,
  };
}
export function agentBinding(ctx: VoiceContext, ref: string) {
  const a = activeAgent(ctx, ref);
  return { agentId: a.id, agent: a.name };
}
