import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import http from "node:http";
import {
  generateVapidKeys,
  loadOrCreateVapidKeys,
  createVapidAuthHeader,
  encryptPushPayload,
  decryptPushPayload,
  isInQuietHours,
  derivePushNotification,
  groupPushNotifications,
  sendWebPush,
  DEFAULT_PUSH_SETTINGS,
  padPrivateKey,
  padPrivateKeyBase64Url,
  getVapidContact,
  validatePushEndpoint,
  validateAndApplyPushSettingsPatch,
  KNOWN_PUSH_SERVICE_SUFFIXES
} from "../src/push";
import { openStore } from "../src/store";

describe("Web Push: VAPID keys", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-vapid-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("generates valid P-256 base64url keys", () => {
    const keys = generateVapidKeys();
    expect(typeof keys.publicKey).toBe("string");
    expect(typeof keys.privateKey).toBe("string");
    const pubBuf = Buffer.from(keys.publicKey, "base64url");
    // Uncompressed P-256 public key is 65 bytes starting with 0x04
    expect(pubBuf.length).toBe(65);
    expect(pubBuf[0]).toBe(0x04);
    const privBuf = Buffer.from(keys.privateKey, "base64url");
    expect(privBuf.length).toBe(32);
  });

  it("stores keys in vapid.json with mode 0600 and reloads them without generating new ones", () => {
    const keys1 = loadOrCreateVapidKeys(tmpDir);
    const keyPath = path.join(tmpDir, "vapid.json");
    expect(fs.existsSync(keyPath)).toBe(true);

    const stat = fs.statSync(keyPath);
    // mode & 0o777 should be 0o600
    expect(stat.mode & 0o777).toBe(0o600);

    // Reloading returns the exact same keys
    const keys2 = loadOrCreateVapidKeys(tmpDir);
    expect(keys2.publicKey).toBe(keys1.publicKey);
    expect(keys2.privateKey).toBe(keys1.privateKey);
  });

  it("left-pads short private keys (< 32 bytes) when generating, loading, and creating JWK", () => {
    // A 31-byte scalar (e.g. leading 0x00 stripped by ECDH)
    const shortBuf = Buffer.alloc(31, 0x7a);
    const padded = padPrivateKey(shortBuf);
    expect(padded.length).toBe(32);
    expect(padded[0]).toBe(0x00);
    expect(padded.subarray(1)).toEqual(shortBuf);

    const b64Short = shortBuf.toString("base64url");
    const b64Padded = padPrivateKeyBase64Url(b64Short);
    expect(Buffer.from(b64Padded, "base64url").length).toBe(32);

    // The public point must belong to the same scalar as d. Bun 1.4.4's OpenSSL validates that
    // on JWK import and rejects an unrelated point ("Invalid JWK EC key"); Bun 1.4.3 did not.
    // Derive the point from the padded short scalar so the fixture is a real, consistent P-256 key.
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(padded);
    const pubB64 = ecdh.getPublicKey().toString("base64url");

    const header = createVapidAuthHeader("https://fcm.googleapis.com", "mailto:test@example.com", {
      publicKey: pubB64,
      privateKey: b64Short // pass unpadded base64url; createVapidAuthHeader pads it internally
    });
    expect(header).toContain("vapid t=");
  });

  it("resolves HUB_PUSH_CONTACT correctly and defaults to mailto:human@fleet.local", () => {
    const orig = process.env.HUB_PUSH_CONTACT;
    try {
      delete process.env.HUB_PUSH_CONTACT;
      expect(getVapidContact()).toBe("mailto:human@fleet.local");

      process.env.HUB_PUSH_CONTACT = "mailto:operator@fleet.org";
      expect(getVapidContact()).toBe("mailto:operator@fleet.org");

      process.env.HUB_PUSH_CONTACT = "https://fleet.example.com/push-contact";
      expect(getVapidContact()).toBe("https://fleet.example.com/push-contact");

      process.env.HUB_PUSH_CONTACT = "invalid-not-mailto-or-https";
      expect(getVapidContact()).toBe("mailto:human@fleet.local");
    } finally {
      if (orig !== undefined) process.env.HUB_PUSH_CONTACT = orig;
      else delete process.env.HUB_PUSH_CONTACT;
    }
  });
});

describe("Web Push: RFC 8291 Encryption and Decryption Round-trip", () => {
  it("encrypts and decrypts payload matching original plaintext", () => {
    // Subscriber generates ECDH keypair and auth secret
    const subscriberEcdh = crypto.createECDH("prime256v1");
    subscriberEcdh.generateKeys();
    const subscriberPubKeyB64Url = subscriberEcdh.getPublicKey().toString("base64url");
    const subscriberAuthB64Url = crypto.randomBytes(16).toString("base64url");

    const payload = JSON.stringify({
      title: "Antigravity needs you",
      body: "permission_request",
      tag: "req:123",
      data: { url: "/#/inbox", workspaceId: "default" }
    });

    const encryptedBody = encryptPushPayload(subscriberPubKeyB64Url, subscriberAuthB64Url, payload);
    expect(encryptedBody).toBeInstanceOf(Buffer);
    expect(encryptedBody.length).toBeGreaterThan(payload.length);

    const decrypted = decryptPushPayload(subscriberEcdh, subscriberAuthB64Url, encryptedBody);
    expect(decrypted).toBe(payload);
  });

  it("handles multi-byte UTF-8 characters properly in encryption round-trip", () => {
    const subscriberEcdh = crypto.createECDH("prime256v1");
    subscriberEcdh.generateKeys();
    const subscriberPubKeyB64Url = subscriberEcdh.getPublicKey().toString("base64url");
    const subscriberAuthB64Url = crypto.randomBytes(16).toString("base64url");

    const payload = JSON.stringify({
      title: "🚀 Görev tamamlandı!",
      body: "Türkçe ve 日本語 テスト 🌟"
    });

    const encrypted = encryptPushPayload(subscriberPubKeyB64Url, subscriberAuthB64Url, payload);
    const decrypted = decryptPushPayload(subscriberEcdh, subscriberAuthB64Url, encrypted);
    expect(decrypted).toBe(payload);
  });
});

describe("Web Push: RFC 8292 VAPID Auth Header", () => {
  it("creates valid VAPID header format", () => {
    const vapid = generateVapidKeys();
    const authHeader = createVapidAuthHeader("https://fcm.googleapis.com", "mailto:admin@example.com", vapid);
    expect(authHeader.startsWith("vapid ")).toBe(true);
    expect(authHeader).toContain(`k=${vapid.publicKey}`);
    expect(authHeader).toContain("t=");

    const tokenMatch = authHeader.match(/t=([^, ]+)/);
    expect(tokenMatch).not.toBeNull();
    const jwt = tokenMatch![1];
    const parts = jwt.split(".");
    expect(parts.length).toBe(3);

    const headerObj = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    expect(headerObj).toEqual({ typ: "JWT", alg: "ES256" });

    const payloadObj = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    expect(payloadObj.aud).toBe("https://fcm.googleapis.com");
    expect(payloadObj.sub).toBe("mailto:admin@example.com");
    expect(typeof payloadObj.exp).toBe("number");
  });
});

describe("Web Push: Quiet Hours", () => {
  it("returns false when disabled or not configured", () => {
    expect(isInQuietHours(Date.now(), undefined)).toBe(false);
    expect(isInQuietHours(Date.now(), { enabled: false, from: "22:00", to: "08:00" })).toBe(false);
  });

  it("checks daytime quiet window (e.g. 13:00 to 15:00 UTC)", () => {
    // 2026-11-07 14:30:00 UTC
    const inWindow = new Date("2026-11-07T14:30:00Z").getTime();
    // 2026-11-07 12:30:00 UTC
    const beforeWindow = new Date("2026-11-07T12:30:00Z").getTime();
    // 2026-11-07 16:30:00 UTC
    const afterWindow = new Date("2026-11-07T16:30:00Z").getTime();

    const qh = { enabled: true, from: "13:00", to: "15:00", timezone: "UTC" };
    expect(isInQuietHours(inWindow, qh)).toBe(true);
    expect(isInQuietHours(beforeWindow, qh)).toBe(false);
    expect(isInQuietHours(afterWindow, qh)).toBe(false);
  });

  it("checks overnight quiet window (e.g. 22:00 to 08:00 UTC)", () => {
    const qh = { enabled: true, from: "22:00", to: "08:00", timezone: "UTC" };

    const nightLate = new Date("2026-11-07T23:30:00Z").getTime();
    const nightEarly = new Date("2026-11-07T03:15:00Z").getTime();
    const dayTime = new Date("2026-11-07T12:00:00Z").getTime();
    const boundaryAtTo = new Date("2026-11-07T08:00:00Z").getTime();

    expect(isInQuietHours(nightLate, qh)).toBe(true);
    expect(isInQuietHours(nightEarly, qh)).toBe(true);
    expect(isInQuietHours(dayTime, qh)).toBe(false);
    expect(isInQuietHours(boundaryAtTo, qh)).toBe(false);
  });
});

describe("Web Push: derivePushNotification", () => {
  const baseTime = 1700000000000;

  it("suppresses push when UI heartbeat is within 60 seconds", () => {
    const res = derivePushNotification(
      {
        kind: "request",
        request: { id: "req-1", fromAgent: "agent-1", kind: "permission", text: "Please allow exec" }
      },
      {
        now: baseTime,
        lastHeartbeatAt: baseTime - 30_000 // 30s ago
      }
    );
    expect(res).toBeNull();
  });

  it("allows push when UI heartbeat is older than 60 seconds", () => {
    const res = derivePushNotification(
      {
        kind: "request",
        request: { id: "req-1", fromAgent: "agent-1", kind: "permission", text: "Please allow exec" }
      },
      {
        now: baseTime,
        lastHeartbeatAt: baseTime - 61_000 // 61s ago
      }
    );
    expect(res).not.toBeNull();
    expect(res?.title).toBe("agent-1 needs you");
  });

  it("suppresses push during quiet hours", () => {
    const res = derivePushNotification(
      {
        kind: "request",
        request: { id: "req-1", fromAgent: "agent-1", kind: "permission", text: "Please allow exec" }
      },
      {
        now: new Date("2026-11-07T23:00:00Z").getTime(),
        settings: {
          quietHours: { enabled: true, from: "22:00", to: "08:00", timezone: "UTC" }
        }
      }
    );
    expect(res).toBeNull();
  });

  it("derives minimal payload for requests by default (no message text)", () => {
    const res = derivePushNotification(
      {
        kind: "request",
        request: {
          id: "req-abc",
          fromAgent: "agent-id-1",
          kind: "review",
          text: "Secret text that should not leak by default",
          workspaceId: "ws-prod"
        }
      },
      {
        agentNames: { "agent-id-1": "Alice" },
        settings: { showMessageText: false }
      }
    );
    expect(res).not.toBeNull();
    expect(res?.title).toBe("Alice needs you");
    expect(res?.body).toBe("review");
    expect(res?.tag).toBe("req:req-abc");
    expect(res?.data.url).toBe("/#/inbox?request=req-abc");
    expect(res?.data.workspaceId).toBe("ws-prod");
  });

  it("includes truncated text when showMessageText is true", () => {
    const longText = "This is a very long text that describes a detailed task requiring human intervention and exceeds eighty characters in total length.";
    const res = derivePushNotification(
      {
        kind: "request",
        request: { id: "req-abc", fromAgent: "Alice", kind: "question", text: longText }
      },
      {
        settings: { showMessageText: true }
      }
    );
    expect(res?.body.length).toBeLessThanOrEqual(80);
    expect(res?.body).toBe(longText.slice(0, 80));
  });

  it("derives payload for human DM", () => {
    const res = derivePushNotification(
      {
        kind: "dm",
        message: { id: 10, thread: "dm:human:agent-1", from: "Bob", text: "Hello human!" }
      },
      {
        settings: { showMessageText: true }
      }
    );
    expect(res?.title).toBe("Bob replied");
    expect(res?.body).toBe("Hello human!");
    expect(res?.tag).toBe("dm:Bob");
    expect(res?.data.url).toBe("/#/dm/Bob?message=10");
  });

  it("derives payload for task done and blocked, ignores others", () => {
    // in_progress should not notify
    const res1 = derivePushNotification({
      kind: "task",
      task: { id: "t-1", key: "AGEN-1", title: "Test task", status: "in_progress" }
    });
    expect(res1).toBeNull();

    // done should notify
    const res2 = derivePushNotification({
      kind: "task",
      task: { id: "t-1", key: "AGEN-1", title: "Test task", status: "done" }
    });
    expect(res2?.title).toBe("AGEN-1 is done");
    expect(res2?.data.url).toBe("/#/task/AGEN-1?notification=1");

    // blocked should notify
    const res3 = derivePushNotification({
      kind: "task",
      task: { id: "t-1", key: "AGEN-1", title: "Test task", status: "blocked" }
    });
    expect(res3?.title).toBe("AGEN-1 is blocked");

    // duplicate status should not notify
    const res4 = derivePushNotification({
      kind: "task",
      task: { id: "t-1", key: "AGEN-1", title: "Test task", status: "done" },
      previousStatus: "done"
    });
    expect(res4).toBeNull();
  });

  it("derives payload for schedule failures/misses, ignores active", () => {
    const res1 = derivePushNotification({
      kind: "schedule",
      schedule: { id: "s-1", name: "Hourly Check", status: "active" }
    });
    expect(res1).toBeNull();

    const res2 = derivePushNotification({
      kind: "schedule",
      schedule: { id: "s-1", name: "Hourly Check", status: "failed", error: "Connection timed out" }
    });
    expect(res2?.title).toBe("Schedule Hourly Check failed");
    expect(res2?.data.url).toBe("/#/settings?schedule=s-1");
  });

  it("respects individual category toggle switches", () => {
    const resReq = derivePushNotification(
      { kind: "request", request: { id: "1", fromAgent: "a", kind: "k", text: "t" } },
      { settings: { notifyRequests: false } }
    );
    expect(resReq).toBeNull();

    const resDm = derivePushNotification(
      { kind: "dm", message: { id: 1, thread: "t", from: "a", text: "t" } },
      { settings: { notifyDms: false } }
    );
    expect(resDm).toBeNull();

    const resTask = derivePushNotification(
      { kind: "task", task: { id: "1", key: "A-1", title: "t", status: "done" } },
      { settings: { notifyTasks: false } }
    );
    expect(resTask).toBeNull();

    const resSched = derivePushNotification(
      { kind: "schedule", schedule: { id: "1", name: "s", status: "failed" } },
      { settings: { notifySchedules: false } }
    );
    expect(resSched).toBeNull();
  });
});

describe("Web Push: Store Subscriptions and Settings", () => {
  let tmpDir: string;
  let store: ReturnType<typeof openStore>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-store-push-"));
    store = openStore(path.join(tmpDir, "fleet.db"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("saves subscription, deduplicates by endpoint, and updates keys/label", () => {
    const sub1 = store.savePushSubscription({
      endpoint: "https://push.example.com/sub/1",
      p256dh: "key-1",
      auth: "auth-1",
      userAgent: "iPhone Safari",
      label: "My iPhone"
    });
    expect(sub1.endpoint).toBe("https://push.example.com/sub/1");
    expect(sub1.label).toBe("My iPhone");

    // Re-saving with same endpoint updates keys/label without creating a new record
    const sub2 = store.savePushSubscription({
      endpoint: "https://push.example.com/sub/1",
      p256dh: "key-updated",
      auth: "auth-updated",
      label: "My Updated iPhone"
    });
    expect(sub2.id).toBe(sub1.id);
    expect(sub2.p256dh).toBe("key-updated");
    expect(sub2.label).toBe("My Updated iPhone");

    const list = store.listPushSubscriptions();
    expect(list.length).toBe(1);
  });

  it("enforces max 10 devices limit by rejecting new devices once 10 are registered", () => {
    for (let i = 1; i <= 10; i++) {
      store.savePushSubscription({
        endpoint: `https://fcm.googleapis.com/fcm/send/device-${i}`,
        p256dh: `key-${i}`,
        auth: `auth-${i}`,
        label: `Device ${i}`
      });
    }

    const list = store.listPushSubscriptions();
    expect(list.length).toBe(10);

    // 11th device should throw
    expect(() => {
      store.savePushSubscription({
        endpoint: "https://fcm.googleapis.com/fcm/send/device-11",
        p256dh: "key-11",
        auth: "auth-11",
        label: "Device 11"
      });
    }).toThrow(/maximum 10/);

    // Updating existing device should succeed
    const updated = store.savePushSubscription({
      endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
      p256dh: "new-key-1",
      auth: "new-auth-1",
      label: "Device 1 Renamed"
    });
    expect(updated.label).toBe("Device 1 Renamed");
    expect(store.listPushSubscriptions().length).toBe(10);
  });

  it("removes subscription and updates success/failure status", () => {
    const sub = store.savePushSubscription({
      endpoint: "https://fcm.googleapis.com/fcm/send/status",
      p256dh: "key",
      auth: "auth"
    });

    store.updatePushSubscriptionStatus(sub.endpoint, false);
    let current = store.listPushSubscriptions().find((s) => s.endpoint === sub.endpoint);
    expect(current?.failureCount).toBe(1);
    expect(current?.lastFailureAt).not.toBeNull();

    store.updatePushSubscriptionStatus(sub.endpoint, true);
    current = store.listPushSubscriptions().find((s) => s.endpoint === sub.endpoint);
    expect(current?.failureCount).toBe(0);
    expect(current?.lastSuccessAt).not.toBeNull();

    const removed = store.removePushSubscription(sub.endpoint);
    expect(removed).toBe(true);
    expect(store.listPushSubscriptions().length).toBe(0);
  });

  it("gets and sets custom push settings", () => {
    expect(store.getPushSettings()).toBeNull();
    const custom = {
      notifyRequests: false,
      notifyDms: true,
      notifyTasks: false,
      notifySchedules: true,
      showMessageText: true,
      quietHours: { enabled: true, from: "23:00", to: "07:00", timezone: "America/New_York" }
    };
    store.setPushSettings(custom);
    expect(store.getPushSettings()).toEqual(custom);
  });
});

describe("Web Push: SSRF Protection & Endpoint Validation", () => {
  it("accepts valid endpoints from known push providers", () => {
    expect(validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc").valid).toBe(true);
    expect(validatePushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/xyz").valid).toBe(true);
    expect(validatePushEndpoint("https://web.push.apple.com/send/v1/apple123").valid).toBe(true);
    expect(validatePushEndpoint("https://wns2.notify.windows.com/w/?token=win123").valid).toBe(true);
  });

  it("rejects http protocol", () => {
    const res = validatePushEndpoint("http://fcm.googleapis.com/send");
    expect(res.valid).toBe(false);
    expect(res.error).toBe("https protocol required");
  });

  it("rejects loopback and local IP literals (127.0.0.1, 10.x, localhost, ::1)", () => {
    expect(validatePushEndpoint("https://127.0.0.1/push").valid).toBe(false);
    expect(validatePushEndpoint("https://10.0.0.1/push").valid).toBe(false);
    expect(validatePushEndpoint("https://192.168.1.1/push").valid).toBe(false);
    expect(validatePushEndpoint("https://localhost/push").valid).toBe(false);
    expect(validatePushEndpoint("https://[::1]/push").valid).toBe(false);
  });

  it("rejects userinfo credentials in url", () => {
    const res = validatePushEndpoint("https://user:password@fcm.googleapis.com/send");
    expect(res.valid).toBe(false);
    expect(res.error).toBe("credentials not allowed in endpoint");
  });

  it("rejects custom ports", () => {
    const res = validatePushEndpoint("https://fcm.googleapis.com:8443/send");
    expect(res.valid).toBe(false);
    expect(res.error).toBe("custom port not allowed");
  });

  it("rejects lookalike attacker domains", () => {
    expect(validatePushEndpoint("https://evilfcm.googleapis.com.attacker.dev/fcm/send").valid).toBe(false);
    expect(validatePushEndpoint("https://fcm.googleapis.com.attacker.dev/send").valid).toBe(false);
    expect(validatePushEndpoint("https://attacker.com/fake/updates.push.services.mozilla.com").valid).toBe(false);
  });

  it("sendWebPush rejects invalid endpoint before sending without fetching", async () => {
    const vapidKeys = generateVapidKeys();
    const res = await sendWebPush(
      {
        endpoint: "https://127.0.0.1:8080/internal/ssrf",
        p256dh: "key",
        auth: "auth"
      },
      { title: "Test" },
      vapidKeys
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    expect(res.error).toBe("invalid_endpoint");
  });
});

describe("Web Push: Settings Patch Validation", () => {
  it("whitelists known keys and drops unknown keys", () => {
    const current = { ...DEFAULT_PUSH_SETTINGS };
    const patch = {
      notifyRequests: false,
      unknownKey: "malicious_payload",
      anotherUnknown: 12345
    };
    const res = validateAndApplyPushSettingsPatch(current, patch);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.settings.notifyRequests).toBe(false);
      expect((res.settings as any).unknownKey).toBeUndefined();
      expect((res.settings as any).anotherUnknown).toBeUndefined();
    }
  });

  it("rejects non-boolean values for toggle flags", () => {
    const current = { ...DEFAULT_PUSH_SETTINGS };
    expect(validateAndApplyPushSettingsPatch(current, { notifyRequests: "true" as any }).ok).toBe(false);
    expect(validateAndApplyPushSettingsPatch(current, { showMessageText: 1 as any }).ok).toBe(false);
  });

  it("validates quiet hours from and to time format (HH:MM)", () => {
    const current = { ...DEFAULT_PUSH_SETTINGS };
    expect(validateAndApplyPushSettingsPatch(current, { quietHours: { from: "23:00", to: "07:30" } }).ok).toBe(true);
    expect(validateAndApplyPushSettingsPatch(current, { quietHours: { from: "25:00" } }).ok).toBe(false);
    expect(validateAndApplyPushSettingsPatch(current, { quietHours: { to: "9:00" } }).ok).toBe(false);
    expect(validateAndApplyPushSettingsPatch(current, { quietHours: { from: "invalid" } }).ok).toBe(false);
  });

  it("validates IANA timezone name via Intl", () => {
    const current = { ...DEFAULT_PUSH_SETTINGS };
    expect(validateAndApplyPushSettingsPatch(current, { quietHours: { timezone: "Europe/London" } }).ok).toBe(true);
    expect(validateAndApplyPushSettingsPatch(current, { quietHours: { timezone: "America/New_York" } }).ok).toBe(true);
    expect(validateAndApplyPushSettingsPatch(current, { quietHours: { timezone: "Mars/Olympus" } }).ok).toBe(false);
    expect(validateAndApplyPushSettingsPatch(current, { quietHours: { timezone: "" } }).ok).toBe(false);
  });
});

describe("Web Push: sendWebPush with Mock Push Service", () => {
  const originalFetch = globalThis.fetch;
  let receivedHeaders: Record<string, string>;
  let receivedBody: Buffer;
  let mockStatus = 201;

  const subscriberEcdh = crypto.createECDH("prime256v1");
  subscriberEcdh.generateKeys();
  const subscriberPubKeyB64Url = subscriberEcdh.getPublicKey().toString("base64url");
  const subscriberAuthB64Url = crypto.randomBytes(16).toString("base64url");
  const vapidKeys = generateVapidKeys();

  beforeEach(() => {
    mockStatus = 201;
    receivedHeaders = {};
    receivedBody = Buffer.alloc(0);

    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === "string" ? input : input?.url ?? "";
      if (urlStr.startsWith("https://fcm.googleapis.com/")) {
        receivedHeaders = init?.headers ?? {};
        if (init?.redirect !== "error") {
          throw new Error("expected redirect: error in fetch init");
        }
        if ([301, 302, 307, 308].includes(mockStatus)) {
          throw new TypeError("fetch redirect error: redirect forbidden");
        }
        if (init?.body) {
          receivedBody = Buffer.from(init.body);
        }
        return new Response(null, { status: mockStatus });
      }
      return originalFetch(input, init);
    }) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends RFC 8291/8292 compliant request that subscriber can decrypt", async () => {
    const payload = {
      title: "Task completed",
      body: "AGEN-46 is done",
      tag: "task:agen-46",
      data: { url: "/#/task/AGEN-46", workspaceId: "default", kind: "task" }
    };

    const res = await sendWebPush(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/subscriber-1",
        p256dh: subscriberPubKeyB64Url,
        auth: subscriberAuthB64Url
      },
      payload,
      vapidKeys
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe(201);
    expect(receivedHeaders["Content-Encoding"]).toBe("aes128gcm");
    expect(receivedHeaders["Authorization"]).toContain("vapid t=");
    expect(receivedHeaders["Authorization"]).toContain(`k=${vapidKeys.publicKey}`);
    expect(receivedHeaders["TTL"]).toBe("86400");

    // Decrypt the received body
    const decryptedJson = decryptPushPayload(subscriberEcdh, subscriberAuthB64Url, receivedBody);
    const parsed = JSON.parse(decryptedJson);
    expect(parsed).toEqual(payload);
  });

  it("identifies expired/unregistered subscription (404 / 410) with fixed error code", async () => {
    mockStatus = 410;

    const res = await sendWebPush(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/expired",
        p256dh: subscriberPubKeyB64Url,
        auth: subscriberAuthB64Url
      },
      { title: "Test" },
      vapidKeys
    );

    expect(res.ok).toBe(false);
    expect(res.status).toBe(410);
    expect(res.gone).toBe(true);
    expect(res.error).toBe("subscription_expired");
  });

  it("enforces redirect: 'error' on fetch to prevent open redirect bounces", async () => {
    mockStatus = 302;

    const res = await sendWebPush(
      {
        endpoint: "https://fcm.googleapis.com/fcm/send/redirect-test",
        p256dh: subscriberPubKeyB64Url,
        auth: subscriberAuthB64Url
      },
      { title: "Test Redirect" },
      vapidKeys
    );

    expect(res.ok).toBe(false);
    expect(res.status).toBe(0);
    expect(res.error).toBe("network_error");
  });
});

describe("Web Push: API and Hub Integration", () => {
  let tmpDir: string;
  let dbPath: string;
  const humanToken = "test-token-human";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-api-push-"));
    dbPath = path.join(tmpDir, "fleet.db");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves manifest.webmanifest, sw.js and icons", async () => {
    const { createApp } = await import("../src/app");
    const { app } = createApp(dbPath, humanToken, { dataDir: path.join(tmpDir, "data") });

    // Manifest
    const manifestRes = await app.request("/manifest.webmanifest");
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
    const manifest = await manifestRes.json();
    expect(manifest.name).toBe("Fleet");
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    // Service Worker
    const swRes = await app.request("/sw.js");
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get("content-type")).toContain("text/javascript");
    const swText = await swRes.text();
    expect(swText).toContain("addEventListener(\"push\"");
    expect(swText).toContain("addEventListener(\"notificationclick\"");
    expect(swText).toContain("offline");

    // Icon
    const iconRes = await app.request("/icon-192.png");
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("content-type")).toContain("image/png");
    const iconBytes = await iconRes.arrayBuffer();
    expect(iconBytes.byteLength).toBeGreaterThan(100);
  });

  it("handles push subscription and settings REST API lifecycle", async () => {
    const { createApp } = await import("../src/app");
    const { app, hub } = createApp(dbPath, humanToken, { dataDir: path.join(tmpDir, "data") });
    const authHeaders = { Authorization: `Bearer ${humanToken}`, "Content-Type": "application/json" };

    // 1. Get VAPID public key
    const vapidRes = await app.request("/api/push/vapid-public-key", { headers: authHeaders });
    expect(vapidRes.status).toBe(200);
    const { publicKey } = await vapidRes.json();
    expect(typeof publicKey).toBe("string");
    expect(publicKey.length).toBeGreaterThan(40);

    // 2. Subscribe endpoint
    const subRes = await app.request("/api/push/subscribe", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "https://fcm.googleapis.com/fcm/send/client-1",
        keys: { p256dh: "client-p256", auth: "client-auth" },
        label: "iPhone 16 Pro"
      })
    });
    expect(subRes.status).toBe(200);
    const subBody = await subRes.json();
    expect(subBody.ok).toBe(true);
    expect(subBody.subscription.label).toBe("iPhone 16 Pro");

    // 3. List subscriptions
    const listRes = await app.request("/api/push/subscriptions", { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.subscriptions.length).toBe(1);
    const listedSub = listBody.subscriptions[0];
    expect(listedSub.endpointHost).toBe("fcm.googleapis.com");
    expect(listedSub.label).toBe("iPhone 16 Pro");
    expect(listedSub.id).toBeDefined();
    expect(listedSub.p256dh).toBeUndefined();
    expect(listedSub.auth).toBeUndefined();
    expect(listedSub.endpoint).toBeUndefined();

    // 4. Heartbeat
    expect(hub.lastHeartbeatAt).toBe(0);
    const hbRes = await app.request("/api/push/heartbeat", { method: "POST", headers: authHeaders });
    expect(hbRes.status).toBe(200);
    expect(hub.lastHeartbeatAt).toBeGreaterThan(0);

    // 5. Settings GET & PATCH
    const getSettingsRes = await app.request("/api/push/settings", { headers: authHeaders });
    expect(getSettingsRes.status).toBe(200);
    const initialSettings = await getSettingsRes.json();
    expect(initialSettings.settings.notifyRequests).toBe(true);

    const patchSettingsRes = await app.request("/api/push/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        notifyRequests: false,
        showMessageText: true,
        quietHours: { enabled: true, from: "23:00", to: "07:00" },
        unknownField: "should_be_dropped"
      })
    });
    expect(patchSettingsRes.status).toBe(200);
    const patched = await patchSettingsRes.json();
    expect(patched.settings.notifyRequests).toBe(false);
    expect(patched.settings.showMessageText).toBe(true);
    expect(patched.settings.quietHours.enabled).toBe(true);
    expect(patched.settings.unknownField).toBeUndefined();

    // 6. Delete subscription
    const delRes = await app.request("/api/push/subscribe", {
      method: "DELETE",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/client-1" })
    });
    expect(delRes.status).toBe(200);
    const delBody = await delRes.json();
    expect(delBody.ok).toBe(true);

    const finalListRes = await app.request("/api/push/subscriptions", { headers: authHeaders });
    const finalList = await finalListRes.json();
    expect(finalList.subscriptions.length).toBe(0);
  });

  it("POST /api/push/subscribe rejects SSRF endpoints and enforces 10 device limit", async () => {
    const { createApp } = await import("../src/app");
    const { app } = createApp(dbPath, humanToken, { dataDir: path.join(tmpDir, "data") });
    const authHeaders = { Authorization: `Bearer ${humanToken}`, "Content-Type": "application/json" };

    // Reject HTTP
    const resHttp = await app.request("/api/push/subscribe", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "http://fcm.googleapis.com/fcm/send/abc",
        keys: { p256dh: "key", auth: "auth" }
      })
    });
    expect(resHttp.status).toBe(400);

    // Reject localhost / IP
    const resIp = await app.request("/api/push/subscribe", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "https://127.0.0.1:8080/push",
        keys: { p256dh: "key", auth: "auth" }
      })
    });
    expect(resIp.status).toBe(400);

    // Reject lookalike domain
    const resLookalike = await app.request("/api/push/subscribe", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "https://evilfcm.googleapis.com.attacker.dev/push",
        keys: { p256dh: "key", auth: "auth" }
      })
    });
    expect(resLookalike.status).toBe(400);

    // Register 10 valid devices
    for (let i = 1; i <= 10; i++) {
      const regRes = await app.request("/api/push/subscribe", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          endpoint: `https://fcm.googleapis.com/fcm/send/dev-${i}`,
          keys: { p256dh: `key-${i}`, auth: `auth-${i}` }
        })
      });
      expect(regRes.status).toBe(200);
    }

    // 11th unique device must be rejected with 400
    const res11 = await app.request("/api/push/subscribe", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "https://fcm.googleapis.com/fcm/send/dev-11",
        keys: { p256dh: "key-11", auth: "auth-11" }
      })
    });
    expect(res11.status).toBe(400);
    const errBody = await res11.json();
    expect(errBody.error).toContain("device limit reached");

    // Updating an existing endpoint is allowed
    const resUpdate = await app.request("/api/push/subscribe", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "https://fcm.googleapis.com/fcm/send/dev-1",
        keys: { p256dh: "new-key-1", auth: "new-auth-1" }
      })
    });
    expect(resUpdate.status).toBe(200);
  });

  it("PATCH /api/push/settings validates fields strictly", async () => {
    const { createApp } = await import("../src/app");
    const { app } = createApp(dbPath, humanToken, { dataDir: path.join(tmpDir, "data") });
    const authHeaders = { Authorization: `Bearer ${humanToken}`, "Content-Type": "application/json" };

    // Reject invalid boolean
    const resBool = await app.request("/api/push/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ notifyRequests: "yes" })
    });
    expect(resBool.status).toBe(400);

    // Reject invalid quiet hours from
    const resQh = await app.request("/api/push/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ quietHours: { from: "26:00" } })
    });
    expect(resQh.status).toBe(400);

    // Reject invalid timezone
    const resTz = await app.request("/api/push/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ quietHours: { timezone: "Atlantis/City" } })
    });
    expect(resTz.status).toBe(400);
  });

  it("GET /api/push and /api/push/subscriptions scrub secrets and return only safe fields", async () => {
    const { createApp } = await import("../src/app");
    const { app } = createApp(dbPath, humanToken, { dataDir: path.join(tmpDir, "data") });
    const authHeaders = { Authorization: `Bearer ${humanToken}`, "Content-Type": "application/json" };

    await app.request("/api/push/subscribe", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "https://updates.push.services.mozilla.com/wpush/v2/testtoken123",
        keys: { p256dh: "secret-p256dh-key", auth: "secret-auth-key" },
        label: "Work Firefox",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15)"
      })
    });

    for (const url of ["/api/push", "/api/push/subscriptions"]) {
      const res = await app.request(url, { headers: authHeaders });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.subscriptions.length).toBe(1);
      const sub = data.subscriptions[0];

      // Safe fields must be present
      expect(typeof sub.id).toBe("string");
      expect(sub.label).toBe("Work Firefox");
      expect(sub.userAgent).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15)");
      expect(typeof sub.createdAt).toBe("number");
      expect(sub.lastSuccessAt).toBeNull();
      expect(sub.lastFailureAt).toBeNull();
      expect(sub.failureCount).toBe(0);
      expect(sub.endpointHost).toBe("updates.push.services.mozilla.com");

      // Secrets and full endpoint must NEVER leak to client
      expect(sub.p256dh).toBeUndefined();
      expect(sub.auth).toBeUndefined();
      expect(sub.endpoint).toBeUndefined();

      // Only the 8 allowed keys
      const keys = Object.keys(sub).sort();
      expect(keys).toEqual([
        "createdAt",
        "endpointHost",
        "failureCount",
        "id",
        "label",
        "lastFailureAt",
        "lastSuccessAt",
        "userAgent"
      ]);
    }

    // Also verify deleting by id works
    const listRes = await app.request("/api/push/subscriptions", { headers: authHeaders });
    const listData = await listRes.json();
    const idToDelete = listData.subscriptions[0].id;

    const delRes = await app.request("/api/push/subscribe", {
      method: "DELETE",
      headers: authHeaders,
      body: JSON.stringify({ id: idToDelete })
    });
    expect(delRes.status).toBe(200);
    const delData = await delRes.json();
    expect(delData.ok).toBe(true);

    const afterDel = await app.request("/api/push/subscriptions", { headers: authHeaders });
    const afterData = await afterDel.json();
    expect(afterData.subscriptions.length).toBe(0);
  });

  it("POST /api/push/test supports delayed test push with fake timers", async () => {
    const { jest } = await import("bun:test");
    const { createApp } = await import("../src/app");
    const { app } = createApp(dbPath, humanToken, { dataDir: path.join(tmpDir, "data") });
    const authHeaders = { Authorization: `Bearer ${humanToken}`, "Content-Type": "application/json" };

    const subEcdh = crypto.createECDH("prime256v1");
    subEcdh.generateKeys();
    const pubKey = subEcdh.getPublicKey().toString("base64url");
    const authSecret = crypto.randomBytes(16).toString("base64url");

    // Register a mock push device
    await app.request("/api/push/subscribe", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "https://fcm.googleapis.com/fcm/send/delayed-device",
        keys: { p256dh: pubKey, auth: authSecret },
        label: "iPhone XR"
      })
    });

    const origFetch = globalThis.fetch;
    let pushCalled = false;
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === "string" ? input : input?.url ?? "";
      if (urlStr.startsWith("https://fcm.googleapis.com/")) {
        pushCalled = true;
        return new Response(null, { status: 201 });
      }
      return origFetch(input, init);
    }) as any;

    try {
      jest.useFakeTimers();

      let resolved = false;
      let responseData: any = null;

      const reqPromise = (async () => {
        const res = await app.request("/api/push/test", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ delaySeconds: 5 })
        });
        resolved = true;
        responseData = { status: res.status, body: await res.json() };
        return responseData;
      })();

      // Let microtasks run so body is read and setTimeout is scheduled
      for (let i = 0; i < 10; i++) await Promise.resolve();

      // At t=0s, request has not resolved and push has not been sent
      expect(resolved).toBe(false);
      expect(pushCalled).toBe(false);

      // Advance by 3s
      jest.advanceTimersByTime(3000);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(resolved).toBe(false);
      expect(pushCalled).toBe(false);

      // Advance by remaining 2s (total 5s)
      jest.advanceTimersByTime(2000);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await reqPromise;

      expect(resolved).toBe(true);
      expect(pushCalled).toBe(true);
      expect(responseData.status).toBe(200);
      expect(responseData.body.ok).toBe(true);
      expect(responseData.body.delaySeconds).toBe(5);
      expect(responseData.body.sent).toBe(1);
      expect(responseData.body.results[0].ok).toBe(true);
      expect(responseData.body.results[0].status).toBe(201);
    } finally {
      jest.useRealTimers();
      globalThis.fetch = origFetch;
    }
  });
});

it("service worker keeps exact warm, cold and loading-client destinations", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = await Bun.file(new URL("../ui/sw.js", import.meta.url)).text();
  for (const mode of ["cold", "warm", "loading"] as const) {
    const handlers = new Map<string, (event: any) => void>();
    let destination = "", focus = 0;
    const client = {
      postMessage(data: { url: string; workspaceId: string }, ports: MessagePort[]) {
        destination = data.url;
        expect(data.workspaceId).toBe("second");
        if (mode === "loading") throw Error("no listener");
        ports[0].postMessage("accepted");
        ports[0].close();
      },
      async focus() { focus++; },
      async navigate(url: string) { destination = url; return client; },
    };
    const self = { location: { origin: "https://fleet.fixture" }, addEventListener: (name: string, fn: (event: any) => void) => handlers.set(name, fn),
      clients: { matchAll: async () => mode === "cold" ? [] : [client], openWindow: async (url: string) => { destination = url; } } };
    runInNewContext(source, { self, URL, MessageChannel, setTimeout, clearTimeout });
    let done: Promise<void> | undefined;
    handlers.get("notificationclick")!({
      notification: { close() {}, data: { url: "/#/dm/worker?message=42", workspaceId: "second" } },
      waitUntil(result: Promise<void>) { done = result; },
    });
    await done;
    expect(destination).toBe("/?ws=second#/dm/worker?message=42");
    expect(focus).toBe(mode === "cold" ? 0 : 1);
  }
});

it("groups a push burst while preserving individual notification links and opened state", async () => {
  const { createApp } = await import("../src/app");
  const { app, hub, store } = createApp(":memory:", "fixture-token");
  const a = store.addAgent({ name: "fixture", owner: "owner", device: "fixture", skills: [] });
  const agent = store.agentById(a.id)!;
  hub.recordHeartbeat();
  const one = hub.askHuman(agent, { kind: "decision", text: "first" });
  const two = hub.askHuman(agent, { kind: "decision", text: "second" });
  const list = store.unopenedNotifications();
  expect(list.map(item => item.url)).toEqual(["/#/inbox?request=" + two.id, "/#/inbox?request=" + one.id]);
  const payloads = [one, two].map(request => derivePushNotification({ kind: "request", request })!);
  expect(groupPushNotifications(payloads.slice(0, 1))?.data.url).toBe("/#/inbox?request=" + one.id);
  expect(groupPushNotifications(payloads)).toMatchObject({ title: "2 new Fleet notifications", data: { url: "/#/inbox?notifications=1" } });
  const body = JSON.stringify({ ids: [list[0].id] });
  const mark = (token: string) => app.request("/api/notifications/open", { method: "POST", headers: { Authorization: "Bearer " + token, "content-type": "application/json" }, body });
  expect((await mark(a.token)).status).toBe(401);
  expect((await mark("fixture-token")).status).toBe(200);
  expect(store.unopenedNotifications().map(item => item.url)).toEqual(["/#/inbox?request=" + one.id]);
});

// AGEN-109 review follow-ups: the group keeps one tag and the real unread count, and the feed cannot grow without bound.
it("a single event keeps its exact link only when nothing else is unread; otherwise one stable-tag group carries the unread count", async () => {
  const { groupPushNotifications, GROUP_PUSH_TAG } = await import("../src/push");
  const one = { title: "t", body: "b", tag: "req:1", data: { url: "/#/inbox?request=1", workspaceId: "w", kind: "request" as const, timestamp: 1 } };
  expect(groupPushNotifications([one], 1)).toBe(one);
  expect(groupPushNotifications([one])).toBe(one);
  const spread = groupPushNotifications([one], 4)!;               // spread-out notifications: older ones still unread
  expect(spread).toMatchObject({ title: "4 new Fleet notifications", tag: GROUP_PUSH_TAG, data: { url: "/#/inbox?notifications=1" } });
  const burst = groupPushNotifications([one, one, one], 2)!;     // the burst itself is never undercounted
  expect(burst.title).toBe("3 new Fleet notifications");
  expect(burst.tag).toBe(spread.tag);
});

it("the notification feed is capped, unread rows included, and unread rows expire after two weeks", async () => {
  const { openStore } = await import("../src/store");
  const store = openStore(":memory:");
  const t0 = 1_800_000_000_000;
  const add = (i: number, at: number) => store.recordNotification({ url: "/#/inbox?request=" + i, workspaceId: "w", title: "n" + i, kind: "request", timestamp: at });
  for (let i = 0; i < 620; i++) add(i, t0 + i);
  expect(store.unopenedCount()).toBeLessThanOrEqual(501);
  expect(store.unopenedCount()).toBeGreaterThan(450);
  expect(store.unopenedNotifications()).toHaveLength(100);        // the list shows the newest hundred
  expect(store.unopenedNotifications()[0].title).toBe("n619");
  add(1000, t0 + 15 * 86_400_000);                                // fifteen days later: everything before it is stale
  expect(store.unopenedCount()).toBe(1);
});

it("service worker: a group closes the other Fleet notifications still showing and keeps one stable tag", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = await Bun.file(new URL("../ui/sw.js", import.meta.url)).text();
  const live: any[] = [];
  const handlers = new Map<string, (event: any) => void>();
  const self = { location: { origin: "https://fleet.fixture" }, addEventListener: (name: string, fn: (event: any) => void) => handlers.set(name, fn),
    registration: {
      getNotifications: async () => [...live],
      showNotification: async (title: string, options: any) => { const n = { title, ...options, close() { live.splice(live.indexOf(this), 1); } }; live.splice(0, live.length, ...live.filter(x => x.tag !== options.tag), n); },
    } };
  runInNewContext(source, { self, URL, MessageChannel, setTimeout, clearTimeout, Promise });
  const push = async (payload: any) => { let done: Promise<unknown> | undefined; handlers.get("push")!({ data: { json: () => payload }, waitUntil(p: Promise<unknown>) { done = p; } }); await done; };
  await push({ title: "Reply", body: "x", tag: "dm:a", data: { url: "/#/dm/a?message=1", kind: "dm" } });
  await push({ title: "Task", body: "x", tag: "task:1", data: { url: "/#/task/T-1?notification=1", kind: "task" } });
  expect(live.map(n => n.tag)).toEqual(["dm:a", "task:1"]);                  // single pushes keep their exact notification
  await push({ title: "3 new Fleet notifications", body: "Open", tag: "fleet-notification-burst", data: { url: "/#/inbox?notifications=1", kind: "request" } });
  expect(live.map(n => n.tag)).toEqual(["fleet-notification-burst"]);
  await push({ title: "4 new Fleet notifications", body: "Open", tag: "fleet-notification-burst", data: { url: "/#/inbox?notifications=1", kind: "dm" } });
  expect(live.map(n => n.title)).toEqual(["4 new Fleet notifications"]);     // replaced in place, not stacked
});

it("clears the entire notification snapshot without answering requests or clearing newly arrived items", async () => {
  const { createApp } = await import("../src/app");
  const { app, hub, store } = createApp(":memory:", "fixture-token");
  const a = store.addAgent({ name: "fixture", owner: "owner", device: "fixture", skills: [] });
  const request = hub.askHuman(store.agentById(a.id)!, { kind: "decision", text: "Keep waiting" });
  for (let i = 0; i < 120; i++) store.recordNotification({ url: "/#/code", workspaceId: "other", title: "Code ready", kind: "code", timestamp: Date.now() });
  const throughId = store.unopenedNotifications()[0].id;
  store.recordNotification({ url: "/#/code", workspaceId: "default", title: "New code", kind: "code", timestamp: Date.now() });
  const clear = (token = "fixture-token", cutoff: unknown = throughId) => app.request("/api/notifications/clear", {
    method: "POST", headers: { Authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ throughId: cutoff }),
  });
  expect((await clear(a.token)).status).toBe(401);
  expect((await clear("fixture-token", -1)).status).toBe(400);
  expect((await clear()).status).toBe(200);
  expect((await clear()).status).toBe(200);
  expect(store.unopenedNotifications().map(item => item.title)).toEqual(["New code"]);
  expect(store.openRequests().map(item => item.id)).toContain(request.id);
  store.db.close();
});

it("persists completion opt-out on the hub and suppresses only done items before push grouping", async () => {
  const { createApp } = await import("../src/app");
  const { app, hub, store } = createApp(":memory:", "fixture-token");
  const a = store.addAgent({ name: "fixture", owner: "owner", device: "fixture", skills: [] });
  const agent = store.agentById(a.id)!;
  const headers = { Authorization: "Bearer fixture-token", "content-type": "application/json" };
  store.setPushSettings({ notifyTasks: true }); // Pre-existing row without the new preference.
  const settings = async () => (await (await app.request("/api/push/settings", { headers })).json()).settings;
  const complete = (status: string, key: string) => ({ kind: "task" as const, task: { id: key, key, title: "Fixture is done · stays blocked", status } });
  expect((await settings()).notifyTaskDone).toBe(true);
  hub.dispatchPush(complete("done", "TEST-1"));
  expect(store.unopenedNotifications()[0]?.title).toStartWith("TEST-1 is done");

  hub.dispatchPush(complete("blocked", "TEST-2"));
  expect((await app.request("/api/push/settings", { method: "PATCH", headers, body: JSON.stringify({ notifyTaskDone: false }) })).status).toBe(200);
  expect((await settings()).notifyTaskDone).toBe(false);
  expect((await (await app.request("/api/state", { headers })).json()).pushSettings.notifyTaskDone).toBe(false);
  hub.dispatchPush(complete("done", "TEST-3"));
  hub.dispatchPush(complete("blocked", "TEST-4"));
  hub.askHuman(agent, { kind: "decision", text: "Choose" });
  hub.say(agent, "dm:human", "Hello");
  hub.dispatchPush({ kind: "schedule", schedule: { id: "s", name: "Check", status: "failed" } });
  store.recordNotification({ url: "/#/code", workspaceId: "default", title: "Verified branch", kind: "code", timestamp: Date.now() });
  expect(store.unopenedNotifications().map(item => item.kind)).toEqual(["code", "schedule", "dm", "request", "task", "task"]);
  const pref = await settings();
  expect(derivePushNotification(complete("done", "TEST-5"), { settings: pref })).toBeNull();
  expect(derivePushNotification(complete("blocked", "TEST-6"), { settings: pref })?.title).toBe("TEST-6 is blocked");
  store.db.close();
});
