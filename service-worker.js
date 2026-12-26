const CACHE_NAME = "fame-app-shell-v19";
const APP_SHELL = ["/", "/manifest.json", "/app-icon.svg", "/favicon.svg", "/fame-og-black-crown-2.jpg", "/fame-app-icon-bold.webp", "/fame-og-black-crown-2.jpg", "/file_00000000e7648210aab9a6b38d605fe2.png", "/fame-theme.css", "/fame-theme.js"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith("fame-app-shell-") && name !== CACHE_NAME).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (url.pathname === "/" && response.ok) {
          const cache = await caches.open(CACHE_NAME);
          cache.put("/", response.clone());
        }
        return response;
      } catch (error) {
        if (url.pathname === "/") {
          const cached = await caches.match("/");
          if (cached) return cached;
        }
        return new Response("You are offline. Please reconnect and try again.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
    })());
    return;
  }

  if (["/manifest.json", "/app-icon.svg", "/file_00000000e7648210aab9a6b38d605fe2.png"].includes(url.pathname)) {
    event.respondWith(caches.match(request).then(cached => cached || fetch(request)));
  }
});
