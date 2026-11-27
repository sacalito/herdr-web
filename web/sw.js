// herdr-web service worker: what installing to the home screen needs, and Web Push.
// Everything goes to the network (live terminals, nothing worth caching offline).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});

// An agent needs you or is done (server/push.ts): shown even with no herdr-web tab open.
self.addEventListener("push", (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {}
  e.waitUntil(
    self.registration.showNotification(d.title || "herdr-web", {
      body: d.body || "",
      tag: d.tag || "herdr-web",
      renotify: true,
      icon: "/herdr/logo.png",
      data: { space: d.space, tab: d.tab, address: d.address },
    }),
  );
});

// Click: an open herdr-web tab shows that agent's pane (App.tsx listens), else a new one opens on it.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  e.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const tab = all.find((c) => new URL(c.url).origin === self.location.origin);
      if (tab) {
        await tab.focus();
        if (d.address) tab.postMessage({ type: "open", ...d });
        return;
      }
      const q = d.address ? `?open=${encodeURIComponent(JSON.stringify(d))}` : "";
      await self.clients.openWindow(`/${q}`);
    })(),
  );
});
