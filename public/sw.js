const ASSET_CACHE = 'mc-static-assets-v1';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== ASSET_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept or cache API calls
  if (url.pathname.startsWith('/api/')) return;

  // Cache-First for content-hashed Vite bundles and static icons/manifest
  const isImmutableAsset =
    url.pathname.startsWith('/assets/') ||
    /^\/(icon-.*\.png|icon\.svg|manifest\.json)$/.test(url.pathname);

  if (!isImmutableAsset) return;

  event.respondWith(
    caches.open(ASSET_CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      if (cached) return cached;
      const networkRes = await fetch(req);
      if (networkRes && networkRes.ok) {
        cache.put(req, networkRes.clone()).catch(() => {});
      }
      return networkRes;
    })
  );
});
