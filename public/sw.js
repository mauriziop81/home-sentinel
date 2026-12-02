const CACHE_NAME = "home-sentinel-v2";
const MEDIA_CACHE = "home-sentinel-media-v1";
const SHELL_ASSETS = ["/", "/index.html", "/css/style.css", "/manifest.webmanifest", "/icons/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Cache viewed & notified alert photos locally on the user's phone (keyed by pathname without auth query)
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || !url.pathname.startsWith("/media/")) return;

  const cacheKey = new Request(`${url.origin}${url.pathname}`);
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp && resp.ok && !url.pathname.endsWith(".mp4") && !url.pathname.endsWith(".webm")) {
          const clone = resp.clone();
          caches.open(MEDIA_CACHE).then((c) => c.put(cacheKey, clone)).catch(() => {});
        }
        return resp;
      })
      .catch(async () => {
        const cached = await caches.match(cacheKey);
        if (cached) return cached;
        return new Response("", { status: 404 });
      })
  );
});

self.addEventListener("push", (event) => {
  let payload = { title: "Home Sentinel", body: "Nuovo evento rilevato", image: null, data: {} };
  try {
    payload = event.data.json();
  } catch {}

  const imageUrl = payload.image || null;

  event.waitUntil(
    (async () => {
      // Immediately cache alert photo locally on the phone so it's viewable offline too
      if (imageUrl) {
        try {
          const fullUrl = new URL(imageUrl, self.location.origin);
          const resp = await fetch(fullUrl.toString());
          if (resp.ok) {
            const cache = await caches.open(MEDIA_CACHE);
            await cache.put(new Request(`${fullUrl.origin}${fullUrl.pathname}`), resp.clone());
          }
        } catch {}
      }

      const opts = {
        body: payload.body || "",
        icon: "/icons/icon.svg",
        badge: "/icons/icon.svg",
        vibrate: [200, 100, 200, 100, 300],
        tag: payload.data?.eventId ? `hs-${payload.data.eventId}` : "home-sentinel-alert",
        renotify: true,
        data: { ...(payload.data || {}), image: imageUrl },
      };
      if (imageUrl) {
        opts.image = new URL(imageUrl, self.location.origin).toString();
      }
      await self.registration.showNotification(payload.title || "Home Sentinel", opts);
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = "/?tab=events#controller";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          client.postMessage({ type: "open_events" });
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
