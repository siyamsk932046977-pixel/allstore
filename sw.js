// Everything service worker v14 (instant start) — works offline.
// v2 behaviour kept (network-first pages, cached shell, push notifications) and added:
//  - the Supabase script + Bengali font are cached, so the app starts offline
//  - file images/thumbnails are cached when seen once, so they show offline
//  - Supabase login / database / downloads are never touched
const VER = 'sajesson-v14';
const IMG = 'sajesson-img-v1';
const SHELL = ['./', 'index.html', 'manifest.json', 'icon-192.png', 'icon-512.png', 'maskable-512.png'];
// outside files the page needs to start (same URLs as in index.html)
const LIBS = [
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4',
  'https://fonts.googleapis.com/css2?family=Hind+Siliguri:wght@400;500;600;700&display=swap',
  'https://fonts.googleapis.com/css2?family=Noto+Serif+Bengali:wght@400;500&display=swap'
];
const CDN_HOSTS = ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const IMG_MAX_ITEMS = 600;            // keep at most this many images
const IMG_MAX_BYTES = 8 * 1024 * 1024;   // skip single images bigger than this

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(VER).then(c => Promise.all([
      ...SHELL.map(u => c.add(u).catch(() => {})),
      ...LIBS.map(u => c.add(new Request(u, { mode: 'cors' })).catch(() => {}))
    ])).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== VER && k !== IMG).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function trimImages(cache) {
  const ks = await cache.keys();
  if (ks.length > IMG_MAX_ITEMS) await Promise.all(ks.slice(0, ks.length - IMG_MAX_ITEMS).map(k => cache.delete(k)));
}

// File pictures from Supabase storage. Cached by path (the changing ?token= is ignored),
// so a picture seen once is still there offline even after its link expired.
// One canonical key per picture, whatever way the path was encoded.
function imgKey(url) {
  let p = url.pathname;
  try { p = encodeURI(decodeURI(p)); } catch (_) {}
  return new Request(url.origin + p);
}

async function imageHandler(ev, req, url) {
  const cache = await caches.open(IMG);
  const key = imgKey(url);
  const hit = (await cache.match(key)) || (await cache.match(new Request(url.origin + url.pathname)));
  if (hit) return hit;
  let res;
  try { res = await fetch(url.href, { mode: 'cors', credentials: 'omit' }); }
  catch (_) { return fetch(req); }
  if (res && res.ok) {
    const type = res.headers.get('content-type') || '';
    const len = Number(res.headers.get('content-length') || 0);
    if (/^image\//.test(type) && (!len || len <= IMG_MAX_BYTES)) {
      ev.waitUntil(cache.put(key, res.clone()).then(() => trimImages(cache)).catch(() => {}));
    }
  }
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Supabase: only plain pictures are cached. Login, database, downloads and everything else go straight to the network.
  if (url.origin !== self.location.origin) {
    if (url.hostname.endsWith('.supabase.co')) {
      if (req.destination === 'image' && !req.headers.get('range') &&
          /\/storage\/v1\/object\/(sign|public)\//.test(url.pathname)) {
        e.respondWith(imageHandler(e, req, url));
      }
      return;
    }
    // Script + font files the page needs: from cache first, refreshed in the background.
    if (CDN_HOSTS.includes(url.hostname)) {
      e.respondWith((async () => {
        const cache = await caches.open(VER);
        const hit = await cache.match(req, { ignoreVary: true });
        const net = fetch(req).then(res => {
          if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
          return res;
        }).catch(() => null);
        if (hit) { e.waitUntil(net); return hit; }
        return (await net) || Response.error();
      })());
    }
    return;
  }

  // Admin page and its copy of index.html always come fresh from the network.
  if (url.pathname.endsWith('/admin.html') || url.searchParams.has('sbadmin')) return;

  // Pages: the saved page opens INSTANTLY (fast start), and a fresh copy is fetched in the background
  // for the next open. Login redirects (?code= / access_token) and first-ever visits use the network.
  if (req.mode === 'navigate') {
    // Only the app's home page uses the saved-page logic below. Other pages
    // (about.html, privacy.html, contact.html) must load normally from the network,
    // otherwise they would show the home page and overwrite the saved copy of it.
    if (!(url.pathname.endsWith('/') || url.pathname.endsWith('/index.html'))) return;
    e.respondWith((async () => {
      const cache = await caches.open(VER);
      const isAuth = /[?&](code|error)=/.test(url.search) || /access_token=|error=/.test(url.hash);
      const saved = () => cache.match('index.html').then(r => r || cache.match('./'));
      const fetchFresh = () => fetch(req).then(res => {
        if (res && res.ok && !isAuth) cache.put('index.html', res.clone());
        return res;
      });
      if (isAuth) {
        try { return await fetchFresh(); } catch (_) { const r = await saved(); if (r) return r; throw _; }
      }
      const hit = await saved();
      if (hit) { e.waitUntil(fetchFresh().catch(() => {})); return hit; }
      return fetchFresh();
    })());
    return;
  }

  // Static files (animation, icons, manifest): instant from cache, refresh in background.
  e.respondWith(
    caches.match(req).then(hit => {
      const net = fetch(req).then(res => {
        if (res && res.ok) { const copy = res.clone(); caches.open(VER).then(c => c.put(req, copy)); }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

// The page asks us to save all pictures of an opened multi-page file, so they open offline later.
async function precache(urls) {
  const cache = await caches.open(IMG);
  const list = (urls || []).slice(0, 200);
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const href = list[i++];
      try {
        const u = new URL(href);
        if (!u.hostname.endsWith('.supabase.co') || !/\/storage\/v1\/object\/(sign|public)\//.test(u.pathname)) continue;
        const key = imgKey(u);
        if (await cache.match(key)) continue;
        const res = await fetch(u.href, { mode: 'cors', credentials: 'omit' });
        if (!res || !res.ok) continue;
        const len = Number(res.headers.get('content-length') || 0);
        if (!/^image\//.test(res.headers.get('content-type') || '') || (len && len > IMG_MAX_BYTES)) continue;
        await cache.put(key, res);
      } catch (_) {}
    }
  }
  await Promise.all([worker(), worker()]);
  await trimImages(cache);
}
self.addEventListener('message', e => {
  const d = e.data;
  if (d && d.type === 'precache-images' && Array.isArray(d.urls)) e.waitUntil(precache(d.urls));
});

// Push notifications: show a notification when the server sends one.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) {}
  e.waitUntil(self.registration.showNotification(String(d.title || 'Everything').slice(0, 80), {
    body: String(d.body || 'নতুন ফাইল যোগ হয়েছে').slice(0, 160),
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: 'new-file',
    renotify: true,
    data: { url: './' }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = new URL('./', self.location.href).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) {
        if (c.url.startsWith(self.location.origin) && 'focus' in c) return c.focus();
      }
      return self.clients.openWindow(target);
    })
  );
});
