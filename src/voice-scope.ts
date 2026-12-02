import type { Store } from "./store";
/** Scope errors contain only human-authorized workspace/target choices, never provider diagnostics. */
export class VoiceScopeError extends Error {
  constructor(public result: Record<string, unknown>) {
    super(String(result.error));
  }
}
export function voiceWorkspace(
  store: Store,
  requested: unknown,
  fallback: string,
) {
  const validWorkspaces = store.listWorkspaces().map((w) => w.name);
  if (
    requested !== undefined &&
    (typeof requested !== "string" ||
      !requested.trim() ||
      requested.length > 200)
  )
    throw new VoiceScopeError({
      error: "Expected an existing workspace name or ID",
      workspace: null,
      validWorkspaces,
    });
  const ref = requested === undefined ? fallback : (requested as string);
  const w = store.getWorkspace(ref) ?? store.workspaceByName(ref);
  if (!w)
    throw new VoiceScopeError({
      error: "Unknown workspace",
      workspace: null,
      requestedWorkspace: ref,
      validWorkspaces,
    });
  return w;
}

/** Recognized validation/permission refusal, rather than an unavailable read target. */
export class VoiceDeniedError extends VoiceScopeError {}
