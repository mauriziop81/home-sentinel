const CACHE_NAME = "home-sentinel-v1";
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

self.addEventListener("push", (event) => {
  let payload = { title: "Home Sentinel", body: "Nuovo evento rilevato", data: {} };
  try {
    payload = event.data.json();
  } catch {}

  event.waitUntil(
    self.registration.showNotification(payload.title || "Home Sentinel", {
      body: payload.body || "",
      icon: "/icons/icon.svg",
      badge: "/icons/icon.svg",
      vibrate: [200, 100, 200, 100, 300],
      tag: "home-sentinel-alert",
      renotify: true,
      data: payload.data || {},
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) return client.focus();
      }
      return self.clients.openWindow("/#controller");
    })
  );
});
