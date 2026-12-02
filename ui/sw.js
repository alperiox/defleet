// Fleet Service Worker (PWA & Push Notifications)
const CACHE_NAME = "fleet-shell-v1";
const STATIC_ASSETS = [
  "/",
  "/keys.js",
  "/mention.js",
  "/markdown.js",
  "/rich.js",
  "/thread-run.js",
  "/workspaces.js",
  "/palette.js",
  "/onboarding.js",
  "/harnesses.js",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png"
];

const OFFLINE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Offline · Fleet</title>
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="default">
  <meta name="apple-mobile-web-app-title" content="Fleet">
  <meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
  <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0c0c0c">
  <style>
    :root {
      --safe-top: env(safe-area-inset-top, 0px);
      --safe-right: env(safe-area-inset-right, 0px);
      --safe-bottom: env(safe-area-inset-bottom, 0px);
      --safe-left: env(safe-area-inset-left, 0px);
      --bg: #ffffff;
      --panel: #fbfbfa;
      --fg: #111110;
      --muted: #6e6d68;
      --border: #d8d7d4;
      --border-strong: #111110;
      --btn-bg: #111110;
      --btn-fg: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0c0c0c;
        --panel: #161616;
        --fg: #eeeeee;
        --muted: #888888;
        --border: #2e2e2e;
        --border-strong: #eeeeee;
        --btn-bg: #eeeeee;
        --btn-fg: #0c0c0c;
      }
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      background: var(--bg);
      color: var(--fg);
      font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      min-height: 100dvh;
      padding: calc(24px + var(--safe-top)) calc(24px + var(--safe-right)) calc(24px + var(--safe-bottom)) calc(24px + var(--safe-left));
      -webkit-font-smoothing: antialiased;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 0;
      padding: 32px 24px;
      max-width: 360px;
      width: 100%;
      text-align: center;
    }
    .tag {
      display: inline-block;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 3px 6px;
      border: 1px solid var(--border);
      color: var(--muted);
      margin-bottom: 16px;
    }
    h1 {
      font-size: 14px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      margin-bottom: 12px;
      color: var(--fg);
    }
    p {
      color: var(--muted);
      font-size: 13px;
      line-height: 1.5;
      margin-bottom: 24px;
    }
    button {
      display: block;
      width: 100%;
      background: var(--btn-bg);
      color: var(--btn-fg);
      border: 1px solid var(--border-strong);
      border-radius: 0;
      font-family: inherit;
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      padding: 12px 20px;
      min-height: 44px;
      cursor: pointer;
    }
    button:hover {
      opacity: 0.85;
    }
    button:active {
      opacity: 0.7;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="tag">OFFLINE</div>
    <h1>Fleet Hub Unreachable</h1>
    <p>You are offline; the hub is unreachable.</p>
    <button onclick="location.reload()">Retry Connection</button>
  </div>
</body>
</html>`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS).catch(() => {
        // Continue even if some optional assets fail during install
      });
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((k) => {
          if (k !== CACHE_NAME) return caches.delete(k);
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Never cache dynamic API, agent, git, device, mcp, or artifact routes
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/agent/") ||
    url.pathname.startsWith("/mcp/") ||
    url.pathname.startsWith("/device/") ||
    url.pathname.startsWith("/git/") ||
    url.pathname.startsWith("/artifacts/")
  ) {
    return;
  }

  // Handle HTML navigation
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((networkRes) => {
          if (networkRes.ok) {
            const clone = networkRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return networkRes;
        })
        .catch(() => {
          return caches.match(event.request).then((cached) => {
            if (cached) return cached;
            return new Response(OFFLINE_HTML, {
              status: 503,
              headers: { "Content-Type": "text/html; charset=utf-8" }
            });
          });
        })
    );
    return;
  }

  // Handle static assets
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const fetchPromise = fetch(event.request).then((networkRes) => {
        if (networkRes.ok) {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return networkRes;
      }).catch(() => cached);

      return cached || fetchPromise;
    })
  );
});

// Real Web Push notification handler
self.addEventListener("push", (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      data = { title: "Fleet", body: event.data.text() };
    }
  }

  const title = data.title || "Fleet";
  const options = {
    body: data.body || "",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: data.tag || "fleet-alert",
    data: data.data || {},
    renotify: true
  };

  // A group replaces everything the phone is still showing from Fleet: one banner with the real count, not a stack (AGEN-109).
  event.waitUntil((async () => {
    if (options.tag === "fleet-notification-burst") {
      try {
        for (const n of await self.registration.getNotifications()) if (n.tag !== options.tag && n.data && n.data.kind) n.close();
      } catch {}
    }
    return self.registration.showNotification(title, options);
  })());
});

// A loading or older client might not have a message listener yet. Fall back to the full URL.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const { url, workspaceId } = event.notification.data || {};
    let target = new URL("/", self.location.origin);
    try {
      const requested = new URL(url || "/", target);
      if (requested.origin === target.origin) target = requested;
    } catch {}
    if (typeof workspaceId === "string" && workspaceId) target.searchParams.set("ws", workspaceId);
    const destination = target.pathname + target.search + target.hash;
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = clients.find(client => typeof client.focus === "function");
    if (client) {
      const accepted = await new Promise(resolve => {
        const channel = new MessageChannel();
        const finish = value => { clearTimeout(timer); channel.port1.close(); resolve(value); };
        const timer = setTimeout(() => finish(false), 600);
        channel.port1.onmessage = event => finish(event.data === "accepted");
        try { client.postMessage({ type: "navigate-push", url: destination, workspaceId }, [channel.port2]); }
        catch { finish(false); }
      });
      if (accepted) return client.focus();
      if (typeof client.navigate === "function") {
        try { const navigated = await client.navigate(destination); if (navigated) return navigated.focus(); }
        catch {}
      }
    }
    return self.clients.openWindow?.(destination);
  })());
});
