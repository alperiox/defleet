// When a long-lived agent session is rotated or compacted (AGEN-103, tuned for cost in AGEN-106). One definition for the hub and the helper.

export const DEFAULT_CONTEXT_MAX = 200_000;
export const MODEL_CONTEXT_FRACTION = 0.8;
export const CONTEXT_MAX_RANGE = [10_000, 1_000_000] as const;

export interface SessionPolicy { contextMax: number }
/** A stored override: a missing field means "inherit". */
export type PolicyOverride = Partial<SessionPolicy>;
export const DEFAULT_POLICY: SessionPolicy = { contextMax: DEFAULT_CONTEXT_MAX };

const validOverride = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v)
  && v >= CONTEXT_MAX_RANGE[0] && v <= CONTEXT_MAX_RANGE[1];

/** Agent override beats hub setting, then the reported model window, then the default. */
export function effectivePolicy(hub?: PolicyOverride | null, agent?: PolicyOverride | null, contextWindow?: number | null): SessionPolicy {
  const modelLimit = typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0
    ? Math.max(1, Math.floor(contextWindow * MODEL_CONTEXT_FRACTION)) : DEFAULT_CONTEXT_MAX;
  return { contextMax: [agent?.contextMax, hub?.contextMax].find(validOverride) ?? modelLimit };
}

/** Ignore legacy age settings. Null clears the context override. */
export function parseOverride(body: any): { contextMax?: number | null } {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("expected an object");
  if (!("contextMax" in body)) return {};
  const v = body.contextMax;
  if (v === null || validOverride(v)) return { contextMax: v };
  throw new Error(`contextMax must be an integer from ${CONTEXT_MAX_RANGE[0]} to ${CONTEXT_MAX_RANGE[1]} tokens, or null to inherit`);
}

export function sessionDue(contextTokens: number | null | undefined, policy: SessionPolicy): "context" | null {
  return contextTokens != null && contextTokens > policy.contextMax ? "context" : null;
}

export type SessionPath = "rotate" | "compact";
export type SessionReason = "context" | "age";
/** Which action to take at the threshold. A claimed task without fresh notes compacts but never rotates (it must keep its session). */
export function choosePath(h: { hasClaim: boolean; notesFresh: boolean }): { first: SessionPath; fallbackRotate: boolean } {
  if (!h.hasClaim && h.notesFresh) return { first: "rotate", fallbackRotate: false };       // cheapest: drops old tool output, the notes carry the state
  return { first: "compact", fallbackRotate: !h.hasClaim || h.notesFresh };                  // keeps working state; rotation only when it is safe
}

export interface TokenBreakdown {
  freshInput: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}
