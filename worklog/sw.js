/* Work Log helper: keeps the app itself on the phone so it opens fast. Your log always comes fresh from your sheet. */
const VERSION = "wl-2026.12.12-2";
const FILES = ["./", "index.html", "config.js", "manifest.webmanifest", "fonts/fonts.css",
  "fonts/barlow-condensed-latin-700-normal.woff2", "fonts/barlow-latin-400-normal.woff2", "fonts/barlow-latin-500-normal.woff2", "fonts/barlow-latin-600-normal.woff2",
  "icons/icon-192.png", "icons/icon-512.png", "icons/icon-maskable-512.png", "icons/apple-touch-icon.png"];
self.addEventListener("install", e => e.waitUntil((async () => {
  const c = await caches.open(VERSION);
  await c.addAll(FILES.map(f => new Request(f, { cache: "reload" })));
  await self.skipWaiting();
})()));
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith("wl-") && k !== VERSION) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;   // your sheet always goes to the web
  const scope = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scope)) return;
  // Network first, so changes to the app show up; the saved copy covers no signal.
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    try {
      const res = await fetch(req, { cache: "no-store" });
      if (res.ok) c.put(req.mode === "navigate" ? "index.html" : req, res.clone());
      return res;
    } catch (err) {
      return (await c.match(req.mode === "navigate" ? "index.html" : req, { ignoreSearch: true })) || Response.error();
    }
  })());
});
