// Lets the app open without a connection. Tasks themselves are kept by app.js, never cached here.
const CACHE = 'daybreak-shell';
const SHELL = ['/', '/style.css', '/app.js', '/icon.svg', '/icon.png', '/icon-touch.png', '/app.webmanifest'];
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !SHELL.includes(url.pathname)) return;
  // Newest version when the network is quick, saved copy when it's slow or missing.
  const fresh = fetch(e.request).then(async (res) => {
    if (!res.ok) throw new Error('bad response');
    await (await caches.open(CACHE)).put(url.pathname, res.clone());
    return res;
  });
  const kept = () => caches.open(CACHE).then((c) => c.match(url.pathname));
  const slow = new Promise((r) => { setTimeout(r, 2500); }).then(kept).then((r) => r ?? fresh);
  e.respondWith(Promise.race([fresh, slow]).catch(async () => (await kept()) ?? Response.error()));
  e.waitUntil(fresh.catch(() => {}));
});
