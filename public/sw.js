// Sreenidhi Express — Offline PWA Service Worker (v20)
const CACHE_NAME = 'sreenidhi-express-v20.7.6';
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/pwa-install-capture.js',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/sreenidhi_express_logo.jpg',
  '/app-icon.svg',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const url of PRECACHE_URLS) {
        try {
          await cache.add(url);
        } catch {
          // Precache failure for individual asset is non-fatal
        }
      }
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Strict Bypass: Only intercept GET
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Strict Bypass: Only intercept same-origin requests and never intercept /api/*
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api')) {
    return;
  }

  // Navigation requests: Network-First with cache update, falling back to cached /index.html
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((networkRes) => {
          if (networkRes && networkRes.ok) {
            const resClone = networkRes.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put(req, resClone)).catch(() => {})
            );
          }
          return networkRes;
        })
        .catch(async () => {
          const cached = await caches.match(req);
          if (cached) return cached;
          const indexCached = await caches.match('/index.html');
          if (indexCached) return indexCached;
          return (await caches.match('/')) || Response.error();
        })
    );
    return;
  }

  // Manifest requests: Network-First so app metadata updates cleanly while still working offline
  if (url.pathname.endsWith('.webmanifest') || url.pathname.includes('manifest')) {
    event.respondWith(
      fetch(req)
        .then((networkRes) => {
          if (networkRes && networkRes.ok) {
            const resClone = networkRes.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put(req, resClone)).catch(() => {})
            );
          }
          return networkRes;
        })
        .catch(async () => (await caches.match(req)) || Response.error())
    );
    return;
  }

  // Hashed Vite bundles (/assets/*): immutable Cache-First with runtime caching
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req)
          .then((networkRes) => {
            const ct = networkRes.headers.get('content-type') || '';
            if (networkRes && networkRes.ok && !ct.includes('text/html')) {
              const resClone = networkRes.clone();
              event.waitUntil(
                caches.open(CACHE_NAME).then((cache) => cache.put(req, resClone)).catch(() => {})
              );
            }
            return networkRes;
          })
          .catch(() => cached || Response.error());
      })
    );
    return;
  }

  // Unhashed public static files (icons, pwa scripts, fonts): Network-First so deploys never leave stale assets pinned
  const isPublicAsset =
    url.pathname.endsWith('.svg') ||
    url.pathname.endsWith('.png') ||
    url.pathname.endsWith('.jpg') ||
    url.pathname.endsWith('.jpeg') ||
    url.pathname.endsWith('.woff') ||
    url.pathname.endsWith('.woff2') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.js');

  if (isPublicAsset) {
    event.respondWith(
      fetch(req)
        .then((networkRes) => {
          const ct = networkRes.headers.get('content-type') || '';
          if (networkRes && networkRes.ok && !ct.includes('text/html')) {
            const resClone = networkRes.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put(req, resClone)).catch(() => {})
            );
          }
          return networkRes;
        })
        .catch(async () => (await caches.match(req)) || Response.error())
    );
    return;
  }
});

// Real Lock-Screen Web Push Notifications (VAPID, ₹0)
self.addEventListener('push', (event) => {
  let data = { title: 'Sreenidhi Express', body: 'Campus bus notification', url: '/' };
  try {
    if (event.data) {
      data = Object.assign(data, event.data.json());
    }
  } catch {
    if (event.data) {
      data.body = event.data.text();
    }
  }

  const title = data.title || 'Sreenidhi Express';
  const options = {
    body: data.body || '',
    icon: '/sreenidhi_express_logo.jpg',
    badge: '/pwa-192x192.png',
    data: { url: data.url || '/' }
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        if (client.url && 'focus' in client) {
          await client.focus();
          if ('navigate' in client && typeof targetUrl === 'string' && !client.url.endsWith(targetUrl)) {
            try {
              await client.navigate(targetUrl);
            } catch {
              // Cross-route SPA state handles same-origin window focus cleanly
            }
          }
          return client;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
