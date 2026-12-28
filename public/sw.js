// Service worker: makes the app installable and loads its files fast.
// - /api/* is never cached (your data always comes live from the server).
// - Page loads go to the network; with no connection you get /offline.html.
// - CSS, JS and icons: served from cache, refreshed in the background.
// The server stamps BUILD_ID with a hash of public/, so every deploy that changes a
// file installs a fresh cache and drops the old one. No manual version bump needed.
const BUILD_ID = "__BUILD_ID__";
const CACHE = `hub-static-${BUILD_ID}`;

const PRECACHE = [
  "/offline.html",
  "/manifest.webmanifest",
  "/css/app.css",
  "/js/app.js",
  "/js/api.js",
  "/js/icons.js",
  "/js/ui.js",
  "/js/more-view.js",
  "/js/register-sw.js",
  "/js/section-registry.js",
  "/js/login.js",
  "/js/join.js",
  "/js/time-zones.js",
  "/js/offline.js",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/maskable-512.png",
  "/icons/apple-touch-icon.png",
  "/icons/favicon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith("hub-static-") && key !== CACHE)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/healthz") return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() => caches.match("/offline.html"))
    );
    return;
  }

  // Stale-while-revalidate for static files.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request);
    const network = fetch(request).then((response) => {
      if (response.ok && response.type === "basic") cache.put(request, response.clone());
      return response;
    });
    if (cached) {
      event.waitUntil(network.catch(() => null));
      return cached;
    }
    return network;
  })());
});
