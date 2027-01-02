const prefix = 'naiwa-coach-shell-';
const shell = prefix + 'a3823ae18d5b58c2';
const files = [
  '/', '/theme.js', '/manifest.webmanifest', '/favicon.ico',
  '/assets/app-icon.png', '/assets/app-icon-192.png', '/assets/mascot-welcome.webp', "/assets/CopyButton-Cll_SwVk.js","/assets/MobilePocketShell-Cd_QmVwV.js","/assets/MobilePocketShell-sWV-x16h.css","/assets/RecallControls-fAy4ltq9.js","/assets/StreamMarkdown-DzLCb4bt.js","/assets/StudyProgressTrack-DZWde89h.js","/assets/_commonjsHelpers-CqkleIqs.js","/assets/antiFakeMastery-DhfBf75u.js","/assets/citationScope-C5du3HUa.js","/assets/codeHighlight-DahPJLZp.js","/assets/createLucideIcon-BYSmTbfI.js","/assets/icons-desk-DSWUJNQL.js","/assets/icons-pocket-vry198xh.js","/assets/index-BEPmc_wX.css","/assets/index-BXObovU0.js","/assets/katex-C5jXJg4s.js","/assets/lock-keyhole-wdOX4xbo.js","/assets/react-vendor-BcusnXAI.js","/vendor/katex/katex.min.css","/vendor/katex/fonts/KaTeX_AMS-Regular.woff2","/vendor/katex/fonts/KaTeX_Caligraphic-Bold.woff2","/vendor/katex/fonts/KaTeX_Caligraphic-Regular.woff2","/vendor/katex/fonts/KaTeX_Fraktur-Bold.woff2","/vendor/katex/fonts/KaTeX_Fraktur-Regular.woff2","/vendor/katex/fonts/KaTeX_Main-Bold.woff2","/vendor/katex/fonts/KaTeX_Main-BoldItalic.woff2","/vendor/katex/fonts/KaTeX_Main-Italic.woff2","/vendor/katex/fonts/KaTeX_Main-Regular.woff2","/vendor/katex/fonts/KaTeX_Math-BoldItalic.woff2","/vendor/katex/fonts/KaTeX_Math-Italic.woff2","/vendor/katex/fonts/KaTeX_SansSerif-Bold.woff2","/vendor/katex/fonts/KaTeX_SansSerif-Italic.woff2","/vendor/katex/fonts/KaTeX_SansSerif-Regular.woff2","/vendor/katex/fonts/KaTeX_Script-Regular.woff2","/vendor/katex/fonts/KaTeX_Size1-Regular.woff2","/vendor/katex/fonts/KaTeX_Size2-Regular.woff2","/vendor/katex/fonts/KaTeX_Size3-Regular.woff2","/vendor/katex/fonts/KaTeX_Size4-Regular.woff2","/vendor/katex/fonts/KaTeX_Typewriter-Regular.woff2"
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
