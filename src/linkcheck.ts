// AGEN-140: a web link opened in the viewer pane. This module decides what may be opened at all
// (classifyLink, pure rules) and what a site says about being framed (probeLink, real requests
// with SSRF guards). Both are conservative: anything unclear falls back to the UI's own timer.

export type LinkKind = "ok" | "local" | "refused";

// Private, loopback and link-local space, IPv4 and IPv6, plus IPv4-mapped IPv6 (in dotted or hex form,
// which the URL parser may canonicalize to).
const V4_LOCAL = /^127\.|^10\.|^0\.|^192\.168\.|^169\.254\./;
const V4_LOCAL_172 = (ip: string) => { const p = ip.split("."); return p[0] === "172" && Number(p[1]) >= 16 && Number(p[1]) <= 31; };
const V6_LOCAL = (ip: string) => { const v = ip.toLowerCase().replace(/^\[|\]$/g, ""); return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb"); };
const V4_IN_V6 = (ip: string): string | null => {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const tail = v.startsWith("::ffff:") ? v.slice(7) : null;
  if (tail === null) return null;
  if (tail.includes(".")) return tail;                                        // ::ffff:127.0.0.1
  const parts = tail.split(":");                                              // ::ffff:7f00:1 -> 127.0.0.1
  if (parts.length !== 2 || !/^[0-9a-f]{1,4}$/.test(parts[0]) || !/^[0-9a-f]{1,4}$/.test(parts[1])) return null;
  const hi = parseInt(parts[0], 16), lo = parseInt(parts[1], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
};

export function isLocalAddress(ip: string): boolean {
  const mapped = V4_IN_V6(ip);
  if (mapped) return V4_LOCAL.test(mapped) || V4_LOCAL_172(mapped) || mapped === "::1";
  return V4_LOCAL.test(ip) || V4_LOCAL_172(ip) || V6_LOCAL(ip);
}

/** Pure URL rules: only plain http(s) web addresses of publicly reachable hosts may ever reach the pane. */
export function classifyLink(raw: string): { kind: LinkKind; url?: string; host?: string; reason?: string } {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2000) return { kind: "refused", reason: "Only an http(s) web address can be shown." };
  const value = raw.trim();
  // WHATWG parsing strips tabs and newlines, which could otherwise hide a broken address ("exa\nmple.com").
  if (/[\s\x00-\x1f]/.test(value)) return { kind: "refused", reason: "Only an http(s) web address can be shown." };
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) return { kind: "refused", reason: "Only an http(s) web address can be shown." };
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { return { kind: "refused", reason: "Only an http(s) web address can be shown." }; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { kind: "refused", reason: "Only an http(s) web address can be shown." };
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes(".") && !host.includes(":")) return { kind: "local", url: parsed.href, host, reason: "This address looks like a machine on the agent's own network." };
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return { kind: "local", url: parsed.href, host, reason: "This address is only reachable from the agent's machine." };
  if (isLocalAddress(host)) return { kind: "local", url: parsed.href, host, reason: "This address is only reachable from the agent's machine." };
  return { kind: "ok", url: parsed.href, host };
}

export interface ProbeResult { frameable: boolean; reason?: string; status?: number }

export interface ProbeOptions {
  /** DNS resolution, injectable for tests; production uses node:dns lookup over every address. */
  resolve?: (host: string) => Promise<{ address: string; family: 4 | 6 }[]>;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  maxRedirects?: number;
  perHopTimeoutMs?: number;
}

const defaultResolve = async (host: string) => {
  const { lookup } = await import("node:dns").then(dns => dns.promises);
  return await lookup(host, { all: true, verbatim: true }) as { address: string; family: 4 | 6 }[];
};

/**
 * GET the page with a short timeout, only to read its framing headers. Follows redirects manually so
 * every hop is re-validated: scheme, and DNS resolution must not be private/loopback/link-local
 * (refused before any request to that hop). The body is never read.
 */
export async function probeLink(raw: string, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const step = classifyLink(raw);
  if (step.kind === "refused") return { frameable: false, reason: step.reason };
  if (step.kind === "local") return { frameable: false, reason: "private address" };
  const resolve = opts.resolve ?? defaultResolve;
  const doFetch = opts.fetch ?? globalThis.fetch;
  const maxRedirects = opts.maxRedirects ?? 3;
  const timeout = opts.perHopTimeoutMs ?? 3000;
  let url = step.url!;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { frameable: false, reason: "only http(s) can be shown" };
    try {
      const addresses = await resolve(parsed.hostname);
      if (!addresses.length || addresses.some(a => isLocalAddress(a.address))) return { frameable: false, reason: "private or unresolvable address" };
    } catch { return { frameable: false, reason: "address does not resolve" }; }
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "GET", redirect: "manual", credentials: "omit",
        signal: AbortSignal.timeout(timeout),
        headers: { "user-agent": "FleetHubLinkCheck/1", accept: "text/html" },
      });
    } catch (e) {
      if ((e as Error).name === "TimeoutError" || (e as Error).name === "AbortError") return { frameable: false, reason: "site did not answer in time" };
      return { frameable: false, reason: "site unreachable from the hub" };
    }
    try { await res.body?.cancel(); } catch {}
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return { frameable: false, reason: "redirect without a target" };
      if (hop === maxRedirects) return { frameable: false, reason: "too many redirects" };
      url = new URL(location, url).href;
      continue;
    }
    const xfo = (res.headers.get("x-frame-options") ?? "").trim().toLowerCase();
    if (xfo === "deny" || xfo === "sameorigin") return { frameable: false, reason: "the site refuses framing (X-Frame-Options)", status: res.status };
    const csp = res.headers.get("content-security-policy") ?? "";
    if (/(?:^|;)\s*frame-ancestors\s+('none'|'self')/.test(csp) || /(?:^|;)\s*frame-ancestors\s+[^;]*'self'/.test(csp))
      return { frameable: false, reason: "the site refuses framing (CSP frame-ancestors)", status: res.status };
    return { frameable: true, status: res.status };
  }
  return { frameable: false, reason: "too many redirects" };
}

/** The hub's answer for the human UI's Show button: same rules, one call. Human-only; agents use present {url}. */
export async function linkCheck(url: string) {
  const step = classifyLink(url);
  if (step.kind === "refused") return { kind: "refused", reason: step.reason };
  if (step.kind === "local") return { kind: "local", reason: step.reason };
  const probe = await probeLink(url);
  return { kind: "ok", frameable: probe.frameable, reason: probe.reason, host: step.host };
}
