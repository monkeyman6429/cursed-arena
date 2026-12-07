// Network-first service worker: always tries the live site so every GitHub Pages
// update reaches the headset at once, and falls back to the cache when offline.
const CACHE = 'cursed-arena';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  // Same-origin files skip the browser's HTTP cache (GitHub Pages sends max-age=600),
  // revalidating with ETags so an update shows up on the next launch, not 10 minutes later.
  const sameOrigin = new URL(req.url).origin === location.origin;
  e.respondWith(
    fetch(sameOrigin ? new Request(req, { cache: 'no-cache' }) : req)
      .then((res) => {
        if (res.ok && new URL(req.url).origin === location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req)),
  );
});
