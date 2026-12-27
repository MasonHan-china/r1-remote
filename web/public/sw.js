const CACHE_PREFIX = 'r1-remote-';
const CACHE_NAME = `${CACHE_PREFIX}v3`;
const STATIC_SHELL_URLS = [
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // Fetch ./index.html ONCE so the cached HTML and parsed ./assets/* are guaranteed same-version
      const htmlResp = await fetch('./index.html', { cache: 'no-store' });
      if (!htmlResp.ok) {
        throw new Error(`Failed to fetch index.html for precache (${htmlResp.status})`);
      }
      const html = await htmlResp.clone().text();
      const assetMatches = html.match(/(?:href|src)="(\.\/assets\/[^"]+)"/g) || [];
      const assetUrls = Array.from(
        new Set(
          assetMatches
            .map((m) => {
              const hit = m.match(/"(\.\/assets\/[^"]+)"/);
              return hit ? hit[1] : null;
            })
            .filter(Boolean)
        )
      );
      if (assetUrls.length === 0) {
        throw new Error('No built ./assets/* entries found in index.html; refusing precache');
      }

      const subUrls = Array.from(new Set([...STATIC_SHELL_URLS, ...assetUrls]));
      const cache = await caches.open(CACHE_NAME);
      try {
        await cache.addAll(subUrls);
        await cache.put('./index.html', htmlResp.clone());
        await cache.put('./', htmlResp);
      } catch (err) {
        await caches.delete(CACHE_NAME);
        throw err;
      }
    })()
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          // Only prune older caches owned by THIS app (never delete sibling GitHub Pages app caches)
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept bridge API or WebSocket endpoints
  if (url.pathname.includes('/api/') || url.pathname.endsWith('/ws')) return;

  const isHtml =
    request.mode === 'navigate' ||
    (request.headers.get('accept') || '').includes('text/html');

  if (isHtml) {
    // Normalize cache key to './index.html' so query strings like ?token= are NEVER persisted in CacheStorage
    event.respondWith(
      fetch(request)
        .then((resp) => {
          if (resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((c) => c.put('./index.html', copy));
          }
          return resp;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Cache-First for static assets with clean fallback
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((resp) => {
          if (resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((c) => c.put(request, copy));
          }
          return resp;
        })
        .catch(() => new Response('Offline', { status: 503 }));
    })
  );
});
