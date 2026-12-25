/* Extreme Tune Studio service worker — offline app shell + runtime cache.
 * Registered as sw.js?v=<build id>; a new deploy changes the URL, so the new worker
 * installs, takes over and drops the previous build's cache. */
const VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
const CACHE = `ets-${VERSION}`;
const SCOPE = new URL(self.registration.scope);
const SHELL = new URL('./', SCOPE).href;
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];
// loaded lazily (after connecting / on a page visit) but needed for the app to work offline
const MAIN_INI = 'vemsTune-v3-1.2.34.ini'; // under config/, same as lib/config.ts
const CORE = [
  'config/ini-index.json', // firmware → INI choice; a real ECU's own INI tree is cached on first connect
  'config/ConfigCriteria.xml',
  'config/outputchannels.json',
  'config/gauges.json',
  'config/graphcolors.xml',
  'config/configlets/index.json',
  'config/fw_layout/index.json',
  'config/fw_layout/1.2.32.json', // demo ECU (fw 1.2.34) layout; real ECUs' layouts are cached on first use
  'config/defaultfirmwareconfigs/index.json',
  'config/defaultfirmwareconfigs/config_1.2.34.vemscfg',
  'help/index.json',
];

// Precache the shell and the hashed bundles index.html references.
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      const res = await fetch(SHELL, { cache: 'no-cache' });
      const html = await res.clone().text();
      await cache.put(SHELL, res);
      const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
        .map((m) => new URL(m[1], SHELL))
        .filter((u) => u.origin === SCOPE.origin && u.pathname.startsWith(SCOPE.pathname))
        .map((u) => u.href);
      await cache.addAll([...new Set(refs)]);
      // brand fonts: stylesheet + latin / latin-ext (Turkish) / greek (λ) woff2 subsets
      const fonts = [...html.matchAll(/href="(https:\/\/fonts\.googleapis\.com\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
      await Promise.allSettled(
        fonts.map(async (f) => {
          const res = await fetch(f);
          if (!res.ok) return;
          const css = await res.clone().text();
          await cache.put(f, res);
          const files = [...css.matchAll(/\/\* (latin|latin-ext|greek) \*\/[^}]*?url\((https:[^)]+\.woff2)\)/g)].map((m) => m[2]);
          await Promise.allSettled([...new Set(files)].map((w) => cache.add(w)));
        }),
      );
      // the INI set: main file + transitive #includes, resolved like lib/config.ts (no race with page load)
      const iniBase = new URL('config/', SCOPE);
      const queue = [MAIN_INI];
      const seen = new Set();
      while (queue.length) {
        const batch = queue.splice(0).filter((f) => !seen.has(f));
        batch.forEach((f) => seen.add(f));
        await Promise.allSettled(
          batch.map(async (f) => {
            const url = new URL(f, iniBase).href;
            const res = await fetch(url);
            if (!res.ok) return;
            const text = await res.clone().text();
            await cache.put(url, res);
            for (const m of text.matchAll(/#\s*include\s+"([^"]+)"/g)) queue.push(m[1]);
          }),
        );
      }
      // best effort: a missing optional file must not block the install
      await Promise.allSettled(CORE.map((p) => cache.add(new URL(p, SCOPE).href)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith('ets-') && key !== CACHE) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

// The page posts the URLs it already loaded before this worker controlled it (INI, config…).
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'cache-urls') return;
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      Promise.all(
        event.data.urls.map(async (url) => {
          if (await cache.match(url)) return;
          try {
            const res = await fetch(url);
            if (res.ok) await cache.put(url, res);
          } catch {
            /* offline or gone: skip */
          }
        }),
      ),
    ),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const own = url.origin === SCOPE.origin && url.pathname.startsWith(SCOPE.pathname);
  if (!own && !FONT_HOSTS.includes(url.hostname)) return;

  // Pages: network first so a deploy shows up at once; cached shell when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          if (res.ok) (await caches.open(CACHE)).put(SHELL, res.clone());
          return res;
        } catch {
          return (await caches.match(SHELL)) || Response.error();
        }
      })(),
    );
    return;
  }

  // Everything else: cached copy at once, refreshed in the background.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      const net = fetch(req)
        .then((res) => {
          if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
          return res;
        })
        .catch(() => undefined);
      if (hit) {
        event.waitUntil(net);
        return hit;
      }
      return (await net) || Response.error();
    })(),
  );
});
