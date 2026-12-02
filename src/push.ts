import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface VapidKeys {
  publicKey: string;  // base64url uncompressed P-256 public key (65 bytes)
  privateKey: string; // base64url 32-byte scalar
}

export interface PushSettings {
  notifyRequests: boolean;
  notifyDms: boolean;
  notifyTasks: boolean;
  notifyTaskDone: boolean;
  notifySchedules: boolean;
  showMessageText: boolean;
  quietHours: {
    enabled: boolean;
    from: string;      // "HH:MM"
    to: string;        // "HH:MM"
    timezone?: string;
  };
}

export const DEFAULT_PUSH_SETTINGS: PushSettings = {
  notifyRequests: true,
  notifyDms: true,
  notifyTasks: true,
  notifyTaskDone: true,
  notifySchedules: true,
  showMessageText: false,
  quietHours: {
    enabled: false,
    from: "22:00",
    to: "08:00"
  }
};

export interface PushNotificationPayload {
  title: string;
  body: string;
  tag: string;
  data: {
    url: string;
    workspaceId: string;
    kind: "request" | "dm" | "task" | "schedule";
    timestamp: number;
  };
}

/**
 * Left-pad a private key buffer to 32 bytes as required by RFC 7518 / JWK for P-256 scalar 'd'.
 * ECDH implementations strip leading zero bytes (~1 in 256 keys), which would break JWK 'd'.
 */
export function padPrivateKey(buf: Buffer): Buffer {
  if (buf.length === 32) return buf;
  if (buf.length > 32) throw new Error("Private key exceeds 32 bytes");
  const padded = Buffer.alloc(32);
  buf.copy(padded, 32 - buf.length);
  return padded;
}

export function padPrivateKeyBase64Url(b64url: string): string {
  const buf = Buffer.from(b64url, "base64url");
  return padPrivateKey(buf).toString("base64url");
}

/**
 * Generate a new P-256 VAPID keypair in base64url format.
 * Always ensures the private scalar is 32-byte left-padded.
 */
export function generateVapidKeys(): VapidKeys {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const privBuf = padPrivateKey(ecdh.getPrivateKey());
  return {
    publicKey: ecdh.getPublicKey().toString("base64url"),
    privateKey: privBuf.toString("base64url")
  };
}

/**
 * Loads VAPID keys from dataDir/vapid.json or generates and saves them with file mode 0600.
 * Never logs or exposes the private key. Ensures 32-byte padding on private key.
 */
export function loadOrCreateVapidKeys(dataDir: string): VapidKeys {
  fs.mkdirSync(dataDir, { recursive: true });
  const keyPath = path.join(dataDir, "vapid.json");

  if (fs.existsSync(keyPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(keyPath, "utf8"));
      if (typeof parsed?.publicKey === "string" && typeof parsed?.privateKey === "string") {
        return {
          publicKey: parsed.publicKey,
          privateKey: padPrivateKeyBase64Url(parsed.privateKey)
        };
      }
    } catch {}
  }

  const keys = generateVapidKeys();
  fs.writeFileSync(keyPath, JSON.stringify(keys, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {}
  return keys;
}

/**
 * Resolves the VAPID contact URI (RFC 8292 'sub' claim).
 * Can be configured via HUB_PUSH_CONTACT (must be mailto: or https:).
 * Defaults to 'mailto:human@fleet.local'.
 */
export function getVapidContact(): string {
  const env = process.env.HUB_PUSH_CONTACT?.trim();
  if (env) {
    if (env.startsWith("mailto:") || env.startsWith("https://")) {
      return env;
    }
    console.warn(`[push] Invalid HUB_PUSH_CONTACT "${env}"; must start with mailto: or https://`);
  }
  return "mailto:human@fleet.local";
}

/**
 * Allowed push service domain suffixes to prevent SSRF attacks.
 */
export const KNOWN_PUSH_SERVICE_SUFFIXES = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.apple.com",
  "notify.windows.com"
] as const;

/**
 * Validates a web push endpoint to protect against SSRF.
 * Must be HTTPS only, default port (443 or omitted), no user credentials,
 * never localhost or an IP literal, and must end with a known push service suffix.
 */
export function validatePushEndpoint(endpoint: string): { valid: boolean; error?: string } {
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    return { valid: false, error: "missing endpoint" };
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { valid: false, error: "invalid url" };
  }
  if (url.protocol !== "https:") {
    return { valid: false, error: "https protocol required" };
  }
  if (url.username || url.password) {
    return { valid: false, error: "credentials not allowed in endpoint" };
  }
  if (url.port && url.port !== "443") {
    return { valid: false, error: "custom port not allowed" };
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    /^[0-9]+(?:\.[0-9]+)*$/.test(host) ||
    host.startsWith("[") ||
    host.endsWith("]") ||
    host.includes(":")
  ) {
    return { valid: false, error: "ip literals and localhost forbidden" };
  }

  const isAllowed = KNOWN_PUSH_SERVICE_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );
  if (!isAllowed) {
    return { valid: false, error: "unknown push service provider" };
  }
  return { valid: true };
}

/**
 * Checks whether a timezone string is a valid IANA timezone name.
 */
export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whitelists known push settings keys, enforces strict types, and validates quiet hours.
 */
export function validateAndApplyPushSettingsPatch(
  current: PushSettings,
  patch: any
): { ok: true; settings: PushSettings } | { ok: false; error: string } {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "settings patch must be an object" };
  }

  const updated: PushSettings = {
    notifyRequests: current.notifyRequests,
    notifyDms: current.notifyDms,
    notifyTasks: current.notifyTasks,
    notifyTaskDone: current.notifyTaskDone ?? true,
    notifySchedules: current.notifySchedules,
    showMessageText: current.showMessageText,
    quietHours: {
      enabled: current.quietHours.enabled,
      from: current.quietHours.from,
      to: current.quietHours.to,
      timezone: current.quietHours.timezone
    }
  };

  const booleanKeys: (keyof Omit<PushSettings, "quietHours">)[] = [
    "notifyRequests",
    "notifyDms",
    "notifyTasks",
    "notifyTaskDone",
    "notifySchedules",
    "showMessageText"
  ];

  for (const key of booleanKeys) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== "boolean") {
        return { ok: false, error: `${key} must be a boolean` };
      }
      updated[key] = patch[key];
    }
  }

  if (patch.quietHours !== undefined) {
    if (typeof patch.quietHours !== "object" || patch.quietHours === null || Array.isArray(patch.quietHours)) {
      return { ok: false, error: "quietHours must be an object" };
    }
    const qh = patch.quietHours;
    if (qh.enabled !== undefined) {
      if (typeof qh.enabled !== "boolean") {
        return { ok: false, error: "quietHours.enabled must be a boolean" };
      }
      updated.quietHours.enabled = qh.enabled;
    }
    const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (qh.from !== undefined) {
      if (typeof qh.from !== "string" || !timeRegex.test(qh.from)) {
        return { ok: false, error: "quietHours.from must be formatted as HH:MM (00:00-23:59)" };
      }
      updated.quietHours.from = qh.from;
    }
    if (qh.to !== undefined) {
      if (typeof qh.to !== "string" || !timeRegex.test(qh.to)) {
        return { ok: false, error: "quietHours.to must be formatted as HH:MM (00:00-23:59)" };
      }
      updated.quietHours.to = qh.to;
    }
    if (qh.timezone !== undefined) {
      if (typeof qh.timezone !== "string" || !isValidTimezone(qh.timezone)) {
        return { ok: false, error: "quietHours.timezone must be a valid IANA timezone" };
      }
      updated.quietHours.timezone = qh.timezone;
    }
  }

  return { ok: true, settings: updated };
}

/**
 * Creates an RFC 8292 VAPID Authorization header (ES256 JWT).
 */
export function createVapidAuthHeader(
  audience: string,
  subject: string,
  vapidKeys: VapidKeys,
  now = Math.floor(Date.now() / 1000)
): string {
  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    aud: audience,
    exp: now + 12 * 3600,
    sub: subject
  })).toString("base64url");
  const unsignedToken = `${header}.${payload}`;

  const pubBuf = Buffer.from(vapidKeys.publicKey, "base64url");
  const x = pubBuf.subarray(1, 33).toString("base64url");
  const y = pubBuf.subarray(33, 65).toString("base64url");

  const privKey = crypto.createPrivateKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", x, y, d: padPrivateKeyBase64Url(vapidKeys.privateKey) }
  });

  const sig = crypto.sign("SHA256", Buffer.from(unsignedToken), {
    key: privKey,
    dsaEncoding: "ieee-p1363"
  });

  const jwt = `${unsignedToken}.${sig.toString("base64url")}`;
  return `vapid t=${jwt}, k=${vapidKeys.publicKey}`;
}

function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, length));
}

/**
 * Encrypts a push payload according to RFC 8291 (aes128gcm content encoding).
 */
export function encryptPushPayload(
  clientPubKeyB64Url: string,
  clientAuthB64Url: string,
  payloadText: string
): Buffer {
  const clientPubKey = Buffer.from(clientPubKeyB64Url, "base64url");
  const clientAuth = Buffer.from(clientAuthB64Url, "base64url");

  const serverEcdh = crypto.createECDH("prime256v1");
  serverEcdh.generateKeys();
  const serverPubKey = serverEcdh.getPublicKey();

  const sharedSecret = serverEcdh.computeSecret(clientPubKey);
  const salt = crypto.randomBytes(16);

  const authInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    clientPubKey,
    serverPubKey
  ]);
  const ikm = hkdf(clientAuth, sharedSecret, authInfo, 32);

  const prk = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12);

  const cipher = crypto.createCipheriv("aes-128-gcm", prk, nonce);
  const plaintext = Buffer.concat([Buffer.from(payloadText, "utf8"), Buffer.from([0x02])]);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);

  return Buffer.concat([
    salt,
    rs,
    Buffer.from([serverPubKey.length]),
    serverPubKey,
    encrypted
  ]);
}

/**
 * Decrypts an RFC 8291 (aes128gcm) payload using the subscriber's ECDH key and auth secret.
 * Used for testing the encryption round-trip.
 */
export function decryptPushPayload(
  clientEcdh: crypto.ECDH,
  clientAuthB64Url: string,
  body: Buffer
): string {
  const clientAuth = Buffer.from(clientAuthB64Url, "base64url");
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idLen = body[20];
  const serverPubKey = body.subarray(21, 21 + idLen);
  const ciphertextAndTag = body.subarray(21 + idLen);

  const ciphertext = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16);
  const authTag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16);

  const sharedSecret = clientEcdh.computeSecret(serverPubKey);
  const clientPubKey = clientEcdh.getPublicKey();

  const authInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    clientPubKey,
    serverPubKey
  ]);
  const ikm = hkdf(clientAuth, sharedSecret, authInfo, 32);

  const prk = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12);

  const decipher = crypto.createDecipheriv("aes-128-gcm", prk, nonce);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  let end = decrypted.length - 1;
  while (end >= 0 && decrypted[end] === 0x00) end--;
  if (end >= 0 && decrypted[end] === 0x02) {
    return decrypted.subarray(0, end).toString("utf8");
  }
  return decrypted.toString("utf8");
}

/**
 * Checks if the given timestamp falls inside quiet hours.
 */
export function isInQuietHours(
  nowMs: number,
  quietHours?: { enabled: boolean; from: string; to: string; timezone?: string }
): boolean {
  if (!quietHours || !quietHours.enabled) return false;
  const { from, to, timezone } = quietHours;
  if (!from || !to) return false;

  const date = new Date(nowMs);
  let timeStr: string;
  try {
    const formatter = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: timezone || undefined
    });
    timeStr = formatter.format(date);
  } catch {
    timeStr = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }

  if (from <= to) {
    return timeStr >= from && timeStr < to;
  } else {
    return timeStr >= from || timeStr < to;
  }
}

/** Group tag: every push that groups reuses it, so a newer group replaces the previous one instead of stacking. */
export const GROUP_PUSH_TAG = "fleet-notification-burst";

/**
 * A single event with nothing else unread keeps its exact link. A burst, or any event that arrives while other items are still unopened
 * (`unopened` counts them, this burst included), becomes one notification with the real unread count that opens the list.
 */
export function groupPushNotifications(items: PushNotificationPayload[], unopened = items.length): PushNotificationPayload | undefined {
  const latest = items.at(-1);
  const count = Math.max(items.length, unopened);
  if (!latest || count <= 1) return latest;
  return { title: `${count} new Fleet notifications`, body: "Open New since you last looked",
    tag: GROUP_PUSH_TAG, data: { ...latest.data, url: "/#/inbox?notifications=1" } };
}

/**
 * Pure function deriving a minimal push notification payload from an event.
 * Re-uses derivation logic on the server; decides whether to alert the phone.
 */
export function derivePushNotification(
  event:
    | { kind: "request"; request: { id: string; fromAgent: string; kind: string; text: string; workspaceId?: string } }
    | { kind: "dm"; message: { id: number; thread: string; from: string; text: string; workspaceId?: string; title?: string } }
    | { kind: "task"; task: { id: string; key: string; title: string; status: string; workspaceId?: string }; previousStatus?: string }
    | { kind: "schedule"; schedule: { id: string; name: string; status: string; error?: string; workspaceId?: string } },
  options: {
    settings?: Partial<PushSettings>;
    agentNames?: Record<string, string>;
    lastHeartbeatAt?: number;
    now?: number;
  } = {}
): PushNotificationPayload | null {
  const now = options.now ?? Date.now();
  const settings: PushSettings = { ...DEFAULT_PUSH_SETTINGS, ...options.settings };

  // 1. Suppress if UI reported itself visible and focused within the last 60 s
  if (options.lastHeartbeatAt && now - options.lastHeartbeatAt < 60_000) {
    return null;
  }

  // 2. Suppress if quiet hours active
  if (isInQuietHours(now, settings.quietHours)) {
    return null;
  }

  const names = options.agentNames || {};

  switch (event.kind) {
    case "request": {
      if (!settings.notifyRequests) return null;
      const agentName = names[event.request.fromAgent] || event.request.fromAgent || "An agent";
      const title = `${agentName} needs you`;
      const body = settings.showMessageText
        ? event.request.text.slice(0, 80)
        : event.request.kind;
      return {
        title,
        body,
        tag: `req:${event.request.id}`,
        data: {
          url: `/#/inbox?request=${encodeURIComponent(event.request.id)}`,
          workspaceId: event.request.workspaceId || "default",
          kind: "request",
          timestamp: now
        }
      };
    }

    case "dm": {
      if (!settings.notifyDms) return null;
      const agentName = names[event.message.from] || event.message.from || "Agent";
      const title = event.message.title ?? `${agentName} replied`;
      const body = settings.showMessageText
        ? (event.message.text || "(attachment)").slice(0, 80)
        : "Direct message";
      return {
        title,
        body,
        tag: `dm:${agentName}`,
        data: {
          url: `/#/dm/${encodeURIComponent(agentName)}?message=${event.message.id}`,
          workspaceId: event.message.workspaceId || "default",
          kind: "dm",
          timestamp: now
        }
      };
    }

    case "task": {
      if (!settings.notifyTasks) return null;
      const { status } = event.task;
      if (status !== "done" && status !== "blocked") return null;
      if (status === "done" && !settings.notifyTaskDone) return null;
      if (event.previousStatus === status) return null;

      const title = `${event.task.key} is ${status}`;
      const body = settings.showMessageText
        ? event.task.title.slice(0, 80)
        : `Task ${status}`;
      return {
        title,
        body,
        tag: `task:${event.task.id}`,
        data: {
          url: `/#/task/${encodeURIComponent(event.task.key)}?notification=1`,
          workspaceId: event.task.workspaceId || "default",
          kind: "task",
          timestamp: now
        }
      };
    }

    case "schedule": {
      if (!settings.notifySchedules) return null;
      const { status } = event.schedule;
      if (status !== "failed" && status !== "missed") return null;

      const title = `Schedule ${event.schedule.name} ${status}`;
      const body = settings.showMessageText
        ? (event.schedule.error || "").slice(0, 80)
        : `Check-in ${status}`;
      return {
        title,
        body,
        tag: `sched:${event.schedule.id}`,
        data: {
          url: `/#/settings?schedule=${encodeURIComponent(event.schedule.id)}`,
          workspaceId: event.schedule.workspaceId || "default",
          kind: "schedule",
          timestamp: now
        }
      };
    }

    default:
      return null;
  }
}

/**
 * Sends a web push notification to a subscription using RFC 8030 / 8291 / 8292.
 * Re-validates the push endpoint before sending to prevent SSRF.
 * Never returns raw upstream response bodies; returns status and a fixed short error code.
 */
export async function sendWebPush(
  sub: { endpoint: string; p256dh: string; auth: string },
  payload: PushNotificationPayload | Record<string, any>,
  vapidKeys: VapidKeys,
  contact = getVapidContact()
): Promise<{ ok: boolean; status: number; gone?: boolean; error?: string }> {
  try {
    const endpointValidation = validatePushEndpoint(sub.endpoint);
    if (!endpointValidation.valid) {
      return { ok: false, status: 400, error: "invalid_endpoint" };
    }

    const payloadStr = JSON.stringify(payload);
    const body = encryptPushPayload(sub.p256dh, sub.auth, payloadStr);
    const url = new URL(sub.endpoint);
    const audience = `${url.protocol}//${url.host}`;
    const authHeader = createVapidAuthHeader(audience, contact, vapidKeys);

    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
        "TTL": "86400",
        "Authorization": authHeader,
        "Urgency": "normal"
      },
      body: new Uint8Array(body),
      redirect: "error"
    });

    if (res.status === 200 || res.status === 201 || res.status === 204) {
      return { ok: true, status: res.status };
    }
    const isGone = res.status === 404 || res.status === 410;
    const errorCode = isGone
      ? "subscription_expired"
      : res.status === 401 || res.status === 403
      ? "auth_rejected"
      : res.status === 429
      ? "rate_limited"
      : "push_rejected";
    return { ok: false, status: res.status, gone: isGone, error: errorCode };
  } catch {
    return { ok: false, status: 0, error: "network_error" };
  }
}
