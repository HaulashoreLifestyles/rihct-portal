// Offline support: always try the network first so updates show straight away;
// fall back to the saved copy when there is no signal.
const CACHE = 'rihct-v49';
const SHELL = ['./', 'index.html', 'app.js', 'logic.js', 'tides.js', 'cancels.js', 'security.js', 'vendor-supabase.js', 'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  // patchy reception: if the network hasn't answered in 3 seconds, use the saved copy
  const net = fetch(e.request, { cache: 'no-cache' })
    .then(r => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); } return r; });
  const saved = () => caches.match(e.request, { ignoreSearch: true });
  e.respondWith(new Promise(resolve => {
    let done = false;
    const finish = r => { if (!done && r) { done = true; resolve(r); } };
    const t = setTimeout(() => saved().then(finish), 3000);
    net.then(r => { clearTimeout(t); finish(r); })
      .catch(() => { clearTimeout(t); saved().then(r => { finish(r); if (!done) { done = true; resolve(Response.error()); } }); });
  }));
});

// Phone alerts from the daily check
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch { d = { title: 'RIHCT Portal', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'RIHCT Portal', { body: d.body || '', icon: 'icon-192.png', badge: 'icon-192.png', data: { url: d.url || './' }, tag: 'rihct-changes' }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    for (const w of ws) if (w.url.startsWith(self.registration.scope)) { w.navigate(url); return w.focus(); }
    return clients.openWindow(url);
  }));
});
