// Reading an agent's runner log from the Fleet UI (AGEN-95). The device reads and redacts the log; the hub redacts again before it
// shows anything, and never stores it. Logs can hold prompt text and secrets, so redaction errs on the side of removing too much.

export const LOG_LINES = 200;
export const LOG_MAX_BYTES = 64 * 1024;

const REDACTED = "[redacted]";

const SENSITIVE_KEY = "authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|passwd|passphrase|client[-_]?secret|session[-_]?id|sessionid|session[-_]?token|sid|credential";

/** Replaces token-like strings, Authorization headers, cookies, secret-looking key/value pairs (quoted values whole, however many words) and any `secrets` the caller knows. */
export function redactLog(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 6) out = out.split(s).join(REDACTED);
  return out
    // whole header lines: everything after the colon, whatever the scheme (Bearer, Basic, Token, Digest, ...)
    .replace(/\b((?:proxy-)?authorization|set-cookie|cookie)(["']?\s*:\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]*)/gi, `$1$2${REDACTED}`)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{6,}/gi, `$1 ${REDACTED}`)
    // key=value or "key": "value": a quoted value is removed whole, an unquoted one up to the next separator
    .replace(new RegExp(`\\b([\\w.-]*(?:${SENSITIVE_KEY}))(["']?\\s*[:=]\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|"[^\\r\\n]*|'[^\\r\\n]*|(?!\\[redacted\\])[^\\s"',;&}]{4,})`, "gi"), `$1$2${REDACTED}`)
    .replace(/\b(sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[abprs]|AKIA|ASIA|AIza)[-_A-Za-z0-9]{12,}/g, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED);          // a JWT
}

/** Values of environment variables whose names look secret (or were passed via FLEET_PASS_ENV): they are removed wherever they appear in the log. */
export function secretsFromEnv(env: Record<string, string | undefined>): string[] {
  const pass = new Set((env.FLEET_PASS_ENV ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  return Object.entries(env)
    .filter(([k, v]) => (pass.has(k) || /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE/i.test(k)) && typeof v === "string" && v.length >= 6)
    .map(([, v]) => v!);
}

/** The last `lines` lines of `raw`, at most `maxBytes` of UTF-8 (bytes, not characters), cut on a character boundary and then a line boundary. */
export function tailLines(raw: string, lines = LOG_LINES, maxBytes = LOG_MAX_BYTES): { text: string; truncated: boolean } {
  let all = raw.split("\n");
  if (all.length && all[all.length - 1] === "") all.pop();
  let truncated = all.length > lines;
  all = all.slice(-lines);
  let text = all.join("\n");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > maxBytes) {
    let start = bytes.length - maxBytes;
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;       // never start inside a multi-byte character
    text = bytes.subarray(start).toString("utf8");
    const nl = text.indexOf("\n"); if (nl >= 0) text = text.slice(nl + 1);
    truncated = true;
  }
  return { text, truncated };
}

export interface LogHint { code: "login-expired" | "out-of-credit" | "hub-unreachable" | "failing-turns" | "not-running"; message: string }

const ERROR_LINE = /\b(error|failed|failure|exception|fatal|unauthorized|denied|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN)\b/i;

/** The most useful single line (the last one that looks like an error) and, when the cause is recognisable, a plain-language hint. */
export function analyzeLog(text: string, running: boolean): { errorLine: string | null; errorIndex: number; hint: LogHint | null } {
  const lines = text.split("\n");
  const last = (re: RegExp, from = 0) => { for (let i = lines.length - 1; i >= from; i--) if (re.test(lines[i])) return i; return -1; };
  // Only what happened after the last successful turn can be a current diagnosis: an agent that has recovered must not keep its old error.
  const lastOk = last(TURN_OK), scopeStart = Math.max(lastOk + 1, lines.length - 40);
  const lastHubOk = last(/^\[\d{2}:\d{2}:\d{2}\] hub pull ok$/);
  // A verified pull shows connectivity recovered. Turn failures and account errors still need a successful turn.
  const currentLine = (line: string, index: number) => index > lastHubOk || LOGIN_EXPIRED.test(line) || OUT_OF_CREDIT.test(line)
    || !(UNREACHABLE.test(line) || /^\[\d{2}:\d{2}:\d{2}\] (?:drain error: |events failed: )/.test(line));
  const recent = lines.slice(scopeStart).filter((line, i) => currentLine(line, i + scopeStart)).join("\n");
  const failures = failedTurnsInARow(lines);
  let hint: LogHint | null = null, cause: RegExp | null = null;
  if (LOGIN_EXPIRED.test(recent)) { hint = { code: "login-expired", message: "The agent's login looks expired. Sign in again on its machine (for Claude: run `claude` and /login), then restart the agent." }; cause = LOGIN_EXPIRED; }
  else if (OUT_OF_CREDIT.test(recent)) { hint = { code: "out-of-credit", message: "The API account is out of credit (\"Credit balance is too low\"). Top it up or switch the agent to another key, then restart the agent." }; cause = OUT_OF_CREDIT; }
  else if (UNREACHABLE.test(recent)) { hint = { code: "hub-unreachable", message: "The agent cannot reach the hub (DNS or network error). Check the machine's network, VPN or DNS, then restart the agent." }; cause = UNREACHABLE; }
  else if (failures >= FAILING_TURNS) {
    // Turns that all fail on one unsupported model (a model setting the harness cannot use) get that said in plain words, with the model's name.
    const models = recent.split("\n").flatMap((line) => { const m = modelNotSupported(line); return m ? [m] : []; });
    const model = models.length >= FAILING_TURNS && new Set(models).size === 1 ? models[0] : null;
    hint = { code: "failing-turns", message: model ? `Model ${model} is not supported by this harness; check the agent's model setting. The last ${failures} turns in a row failed on it.` : `The last ${failures} turns in a row failed. Read the error line below; restarting alone will not help until its cause is fixed.` };
    cause = model ? MODEL_UNSUPPORTED : FAILED_TURN;
  }
  else if (!running) hint = { code: "not-running", message: "The agent's runner is not running on its machine. Restart it from here." };
  // The line that names the cause beats a later generic "failed, retrying" line.
  let errorIndex = cause ? lines.findLastIndex((line, i) => i >= scopeStart && currentLine(line, i) && cause!.test(line)) : -1;
  if (errorIndex < 0) errorIndex = lines.findLastIndex((line, i) => i >= scopeStart && currentLine(line, i) && ERROR_LINE.test(line));
  return { errorLine: errorIndex >= 0 ? lines[errorIndex] : null, errorIndex, hint };
}
const MODEL_UNSUPPORTED = /['"]([^'"\n]+)['"] model is not supported/i;
/** The model name in a "The 'X' model is not supported ..." line, or null. */
export function modelNotSupported(line: string): string | null { return MODEL_UNSUPPORTED.exec(line)?.[1] ?? null; }
const LOGIN_EXPIRED = /Failed to authenticate|authentication_error|invalid[_ ]api[_ ]key|OAuth (token|session)[^\n]*(expired|revoked)|please (run )?\/?login|not logged in|credentials? (have )?expired|401 Unauthorized/i;
const OUT_OF_CREDIT = /Credit balance is too low|insufficient[_ ](quota|credits?|funds)|out of (api )?credits?|billing[_ ]hard[_ ]limit|exceeded your current quota|payment required/i;
const UNREACHABLE = /ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED|ETIMEDOUT|fetch failed|Unable to connect|network is unreachable|no route to host/i;
// The runner's own turn records, exactly as the helper writes them: `[<timestamp>] <mode> turn ok` and `[<timestamp>] <mode> turn failed (...)`, mode trusted or
// quarantine. Anchored to the start of the line, so the same words inside tool or model output ("model output: how turn ok is logged") are not records.
const RECORD = "^(?:\\[[^\\]]*\\]\\s+)?(?:trusted|quarantine) turn ";
const FAILED_TURN = new RegExp(RECORD + "failed\\b"), TURN_OK = new RegExp(RECORD + "ok\\b");
export const FAILING_TURNS = 3;
/** Consecutive failed turns since the last successful one. Only the runner's own turn records count (`<mode> turn failed (...)` and `<mode> turn ok`): output of tools or the model in between neither adds to nor resets the streak. */
export function failedTurnsInARow(lines: string[]): number {
  let n = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (TURN_OK.test(lines[i])) break;
    if (FAILED_TURN.test(lines[i])) n++;
  }
  return n;
}

/** The facts the device reports for each agent: small, and never more log text than one redacted error line. */
export interface AgentFacts { name: string; running: boolean; lastActivity: number | null; errorLine: string | null; cause: LogHint["code"] | null; failedTurns: number }
export function factsFromLog(name: string, text: string, running: boolean, lastActivity: number | null): AgentFacts {
  const a = analyzeLog(text, running), lines = text.split("\n");
  return { name, running, lastActivity, errorLine: a.errorLine ? redactLog(a.errorLine.slice(0, 4000)).slice(0, 240) : null, cause: a.hint?.code ?? null, failedTurns: failedTurnsInARow(lines) };
}
