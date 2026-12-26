const prefix = 'naiwa-coach-shell-';
const shell = prefix + 'SHELL_VERSION';
const files = [
  '/', '/theme.js', '/manifest.webmanifest', '/favicon.ico',
  '/assets/app-icon.png', '/assets/app-icon-192.png', '/assets/mascot-welcome.webp', /* chunks */
];

self.addEventListener('install', event => {
  // Install atomically. Never claim an existing tab until its old build closes.
  event.waitUntil((async () => {
    const cache = await caches.open(shell);
    try {
      await cache.addAll(files);
    } catch (error) {
      // Incomplete installations cannot activate. Leave the active version's
      // cache and clients untouched, and allow a later registration to retry.
      await caches.delete(shell);
      throw error;
    }
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if ((key.startsWith(prefix) && key !== shell) || key.startsWith('cram-coach-shell-')
          || key === 'cram-coach-snapshots-v1') await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

async function cacheFirst(path) {
  const cache = await caches.open(shell);
  const cached = await cache.match(path);
  if (cached) return cached;
  const response = await fetch(path);
  if (response.ok) await cache.put(path, response.clone()).catch(() => {});
  return response;
}

// One private storage boundary. Course snapshots live only in IndexedDB, where
// rename, removal and restore can atomically invalidate them with local drafts.
// No API responses, media, pairing cookies or linked files enter Cache Storage.
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname === '/api/mobile/courses' && !url.search) {
    // A freshly launched PWA can report online while the LAN is unreachable.
    // Signal transport loss explicitly. Never cache or replace server replies
    // (including authorization errors) and never intercept score submissions.
    event.respondWith(fetch(request).catch(() => new Response(null, {
      status: 204, headers: { 'X-NaiWa-Offline': '1', 'Cache-Control': 'no-store' },
    })));
  } else if (url.pathname === '/' || url.pathname === '/index.html') {
    // A desktop navigation needs the server's current index: desktop chunks
    // are intentionally not precached. Paired phones always use one complete
    // shell, even if an update failed or has not taken control yet.
    const desktop = request.mode === 'navigate' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    event.respondWith(desktop ? fetch(request).catch(() => cacheFirst('/')) : cacheFirst('/'));
  } else if (!url.search && files.includes(url.pathname)) {
    event.respondWith(cacheFirst(url.pathname));
  }
});
