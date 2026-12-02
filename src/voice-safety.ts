export const VOICE_ACTION_SAVING_REQUIRED =
  "I can't send things while this session isn't being saved; turn off Don't save and ask again.";
export function redact(text: string) {
  return text
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
      "[redacted]",
    )
    .replace(
      /\b(?:Bearer\s+[^\s"'<>\\]+|(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]+)\b/gi,
      "[redacted]",
    )
    .replace(
      /\b(?:password|token|secret|api[_ -]?key)\s*[:=]\s*["']?[^\s,"'}]+/gi,
      "[redacted]",
    )
    .replace(
      /https?:\/\/[^\s"<>]+|\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\/(?:Users|home|tmp|private|etc|var)\/[^\s"<>]*/g,
      "[redacted]",
    )
    .replace(/\b[A-Za-z0-9_=-]{40,}\b/g, "[redacted]");
}
/** Only trusted code-status reads may brand a public Git commit identifier. */
export class PublicVoiceCommit {
  constructor(readonly value: string) {
    if (!/^[a-f0-9]{40}$/.test(value))
      throw new Error("Invalid public commit SHA");
  }
}
export const publicVoiceCommit = (value: string | null) =>
  value ? new PublicVoiceCommit(value) : null;
function withoutCredentials(
  value: any,
  depth = 0,
  publicIds = new Map<string, string>(),
): any {
  if (value instanceof PublicVoiceCommit) {
    const key = "public:" + crypto.randomUUID();
    publicIds.set(key, value.value);
    return key;
  }
  if (depth > 12) return "[truncated]";
  if (Array.isArray(value))
    return value.map((v) => withoutCredentials(v, depth + 1, publicIds));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            !/^(?:token|secret|password|api[_-]?key|authorization|credentials?)$/i.test(
              key,
            ),
        )
        .map(([k, v]) => [k, withoutCredentials(v, depth + 1, publicIds)]),
    );
  return value;
}
export function clean(value: unknown) {
  const publicIds = new Map<string, string>();
  const text = redact(JSON.stringify(withoutCredentials(value, 0, publicIds)));
  const restore = (v: any): any =>
    typeof v === "string"
      ? (publicIds.get(v) ?? v)
      : Array.isArray(v)
        ? v.map(restore)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v).map(([k, v]) => [k, restore(v)]),
            )
          : v;
  return text.length > 16000
    ? {
        ...(value && typeof value === "object" && "workspace" in value
          ? {
              workspace: JSON.parse(
                redact(JSON.stringify((value as any).workspace ?? null)),
              ),
            }
          : {}),
        truncated: true,
        text: text.slice(0, 16000),
      }
    : restore(JSON.parse(text));
}
export class VoiceError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
