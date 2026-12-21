// sw.js — offline copy of the app, so it opens in the car without internet.
// Strategy: NETWORK FIRST. With internet you always get the newest files (and the copy is
// refreshed); without internet (or after 4 s of no answer) the saved copy is used.
// Recordings are NOT stored here: they live in the browser's database and are never touched.
// It only handles this app's own files; it sends nothing anywhere.

const VERSION = '1.6.1'; // keep equal to APP_VERSION in js/app.js (a test checks this)
const CACHE = `obd-receiver-v${VERSION}`;
const FILES = [
  './', './index.html', './css/style.css', './manifest.webmanifest', './icon.svg',
  './js/app.js', './js/ble-transport.js', './js/cars.js', './js/coach.js', './js/demo-transport.js',
  './js/discovery.js', './js/dpf-detect.js', './js/elm327.js', './js/export.js', './js/logger.js',
  './js/motion.js', './js/multi-pid.js', './js/obd-parse.js', './js/pids.js', './js/recorder.js',
  './js/safety.js', './js/samples.js', './js/share.js', './js/storage.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // one by one, so a single missing file can't stop the rest from being saved
    await Promise.all(FILES.map((f) => cache.add(new Request(f, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('obd-receiver-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return; // only our own files
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await Promise.race([
        fetch(req),
        new Promise((_, reject) => setTimeout(() => reject(new Error('slow network')), 4000)),
      ]);
      if (res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    } catch {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
      return Response.error();
    }
  })());
});
