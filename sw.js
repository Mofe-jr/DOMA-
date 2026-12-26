/**
 * DOMA.ng service worker: makes the site installable, keeps it usable offline,
 * and shows chat notifications.
 *
 * - Pages, scripts and styles: network first, always checked with the server
 *   (never a stale browser copy, so a page and its scripts stay the same
 *   version), the saved copy when offline.
 * - Images and icons: the saved copy at once, refreshed in the background.
 * - Versioned libraries from CDNs: saved once (their URLs never change).
 * - Supabase (listings, chat, sign-in) is never stored: always live.
 */
const VERSION = 'doma-2026-12-26b';
const CACHE = `doma-${VERSION}`;
const SHELL = [
  './',
  './index.html',
  './listings.html',
  './listing.html',
  './messages.html',
  './auth.html',
  './dashboard.html',
  './offline.html',
  './index.css',
  './ui.js',
  './config.js',
  './app.js',
  './listing.js',
  './messages.js',
  './payment.html',
  './payment.js',
  './icons.svg',
  './manifest.webmanifest',
  './assets/icons/icon-192.png',
  './assets/icons/badge-96.png'
];
const IMMUTABLE_HOSTS = ['cdn.jsdelivr.net', 'unpkg.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // One missing file must not stop the app from installing.
    await Promise.all(SHELL.map(url => cache.add(url).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith('doma-') && name !== CACHE).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

// Asks the server every time (a quick "not changed" when nothing changed)
// instead of trusting the browser's 10-minute copy.
function fetchFresh(request) {
  return fetch(request, { cache: 'no-cache' }).catch(() => fetch(request));
}

async function networkFirst(request, fallbackUrl) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetchFresh(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (error) {
    // ?id=… on pages and ?v=… on scripts: any saved copy of the file will do offline.
    const saved = await cache.match(request) || await cache.match(request, { ignoreSearch: true });
    if (saved) return saved;
    if (fallbackUrl) {
      const fallback = await cache.match(fallbackUrl);
      if (fallback) return fallback;
    }
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok || response.type === 'opaque') cache.put(request, response.clone());
  return response;
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(request);
  const fresh = fetch(request).then(response => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  }).catch(() => saved);
  return saved || fresh;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (url.origin === self.location.origin) {
    if (request.mode === 'navigate') {
      event.respondWith(networkFirst(request, './offline.html'));
    } else if (/\.(?:js|css|html|webmanifest|json|sql)$/i.test(url.pathname)) {
      event.respondWith(networkFirst(request));
    } else if (/\.(?:png|jpe?g|webp|gif|svg|ico|woff2?)$/i.test(url.pathname)) {
      event.respondWith(staleWhileRevalidate(request));
    }
    return;
  }
  if (IMMUTABLE_HOSTS.includes(url.hostname)) {
    event.respondWith(cacheFirst(request));
  }
  // Everything else (Supabase, map tiles, Cloudinary) goes straight to the network.
});

// ---- Chat notifications (sent by the chat-push Edge Function) ----------------
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'New message on DOMA';
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || 'You have a new message.',
    icon: 'assets/icons/icon-192.png',
    badge: 'assets/icons/badge-96.png',
    tag: data.tag || 'doma-chat',
    renotify: true,
    timestamp: data.timestamp || Date.now(),
    data: { url: data.url || 'messages.html' }
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || 'messages.html', self.registration.scope).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
        await client.focus();
        if ('navigate' in client) await client.navigate(target).catch(() => {});
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
