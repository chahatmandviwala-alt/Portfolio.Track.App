/* Track — Offline-First Service Worker (Cache-First App Shell + Logos, Network-First API Fallback) */
'use strict';

const CACHE_VERSION = 'track-pwa-v1';
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const RUNTIME_CACHE = `${CACHE_VERSION}-runtime`;
const API_CACHE = `${CACHE_VERSION}-api`;

const APP_SHELL_URLS = [
  '/',
  '/manifest.json',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/static/styles.css?v=21',
  '/static/theme.css?v=37',
  '/static/logo.css?v=2',
  '/static/app.js?v=41',
];

const LOGO_URLS = [
  '/static/logos/AAK.png',
  '/static/logos/ABBN.png',
  '/static/logos/ABT.png',
  '/static/logos/ACLN.png',
  '/static/logos/ALFA.png',
  '/static/logos/AVGO.png',
  '/static/logos/BE.png',
  '/static/logos/BHARTIARTL.png',
  '/static/logos/CRM.png',
  '/static/logos/CSU.png',
  '/static/logos/DIXON.png',
  '/static/logos/EGLN.png',
  '/static/logos/GEV.png',
  '/static/logos/HCLTECH.png',
  '/static/logos/HDFCSMALLCAP.png',
  '/static/logos/HITACHI.png',
  '/static/logos/ITC.png',
  '/static/logos/JPM.png',
  '/static/logos/JUPITER.png',
  '/static/logos/KEE.png',
  '/static/logos/KFin.png',
  '/static/logos/LANS.png',
  '/static/logos/LIN.png',
  '/static/logos/MA.png',
  '/static/logos/MBGL.png',
  '/static/logos/MIELY.png',
  '/static/logos/MIH.png',
  '/static/logos/MSCI.png',
  '/static/logos/MUFG.png',
  '/static/logos/MUV2.png',
  '/static/logos/NEL.png',
  '/static/logos/NOW.png',
  '/static/logos/NVDA.png',
  '/static/logos/Narayana.png',
  '/static/logos/PAVE.png',
  '/static/logos/PERSISTENT.png',
  '/static/logos/PLUG.png',
  '/static/logos/PRIOR.jpeg',
  '/static/logos/RDDT.png',
  '/static/logos/SDGR.png',
  '/static/logos/SEB.png',
  '/static/logos/SHAILY.png',
  '/static/logos/SIE.png',
  '/static/logos/SMSN.png',
  '/static/logos/SPGI.png',
  '/static/logos/SU.png',
  '/static/logos/SYK.png',
  '/static/logos/TSM.png',
  '/static/logos/V.png',
  '/static/logos/adyen.png',
  '/static/logos/affle.png',
  '/static/logos/allianz.png',
  '/static/logos/aplapollo.png',
  '/static/logos/askauto.png',
  '/static/logos/axp.png',
  '/static/logos/azn.png',
  '/static/logos/bajajfin.png',
  '/static/logos/bonesupport.png',
  '/static/logos/caplin.png',
  '/static/logos/ccl.png',
  '/static/logos/copart.png',
  '/static/logos/dynavox.png',
  '/static/logos/edelweiss-mutual-fund.png',
  '/static/logos/g24.png',
  '/static/logos/galaxy.png',
  '/static/logos/googl.png',
  '/static/logos/hermes.png',
  '/static/logos/hscl.png',
  '/static/logos/icici-prudential.png',
  '/static/logos/icra.png',
  '/static/logos/inoxindia.png',
  '/static/logos/inventurus-knowledge-solutions.png',
  '/static/logos/invisio.png',
  '/static/logos/ishares.png',
  '/static/logos/kalyan.png',
  '/static/logos/kovai.png',
  '/static/logos/kpcl.png',
  '/static/logos/logo.png',
  '/static/logos/meli.PNG',
  '/static/logos/meta.png',
  '/static/logos/microsoft.png',
  '/static/logos/pareto-asset-management.png',
  '/static/logos/polycab.png',
  '/static/logos/polymed.png',
  '/static/logos/raysearch.png',
  '/static/logos/sap.png',
  '/static/logos/spiltan-fonder.png',
  '/static/logos/storebrand.png',
  '/static/logos/vitec.png',
  '/static/logos/wartsila.png',
  '/static/logos/wkl.png',
];

const EXTERNAL_PRECACHE = [
  'https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      await shell.addAll(APP_SHELL_URLS);
      // Precache logos in small batches so install never stalls or aborts on a single transient miss
      const BATCH = 12;
      for (let i = 0; i < LOGO_URLS.length; i += BATCH) {
        await Promise.allSettled(
          LOGO_URLS.slice(i, i + BATCH).map((u) => shell.add(u)),
        );
      }
      const runtime = await caches.open(RUNTIME_CACHE);
      await Promise.allSettled(
        EXTERNAL_PRECACHE.map((u) =>
          fetch(u, { mode: 'cors' })
            .then((res) => {
              if (res && res.ok) return runtime.put(u, res);
            })
            .catch(() => {}),
        ),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([SHELL_CACHE, RUNTIME_CACHE, API_CACHE]);
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => !keep.has(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_API_CACHE') {
    event.waitUntil(caches.delete(API_CACHE));
  }
});

function isCacheableApiGet(url) {
  if (!url.pathname.startsWith('/api/')) return false;
  if (url.pathname.startsWith('/api/export/')) return false;
  return true;
}

function isStaticPath(pathname) {
  return (
    pathname === '/' ||
    pathname === '/manifest.json' ||
    pathname.startsWith('/static/') ||
    pathname.startsWith('/icons/')
  );
}

function isCdnAsset(url) {
  return (
    url.hostname === 'cdn.jsdelivr.net' ||
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com'
  );
}

async function cacheFirst(request, cacheName, fallbackUrl, silentOffline = false) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (res && (res.ok || res.type === 'opaque')) {
      const cache = await caches.open(cacheName);
      cache.put(request, res.clone()).catch(() => {});
    }
    return res;
  } catch (err) {
    if (fallbackUrl) {
      const fb = await caches.match(fallbackUrl);
      if (fb) return fb;
    }
    if (silentOffline) {
      const ct = request.destination === 'style' ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
      return new Response('', { status: 200, headers: { 'Content-Type': ct } });
    }
    throw err;
  }
}

async function networkFirstApi(request) {
  const cache = await caches.open(API_CACHE);
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      cache.put(request, res.clone()).catch(() => {});
    }
    return res;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Never intercept or cache non-GET requests (POST/PUT/DELETE mutations)
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Navigation requests -> serve cached app shell immediately if offline, otherwise network/cache
  if (request.mode === 'navigate' && url.origin === self.location.origin) {
    if (url.pathname.startsWith('/auth/')) return;
    event.respondWith(cacheFirst(request, SHELL_CACHE, '/'));
    return;
  }

  // Same-origin read-only API GETs -> Network-First with Cache Fallback
  if (url.origin === self.location.origin && isCacheableApiGet(url)) {
    event.respondWith(networkFirstApi(request));
    return;
  }

  // Same-origin static assets & logos -> Cache-First
  if (url.origin === self.location.origin && isStaticPath(url.pathname)) {
    event.respondWith(cacheFirst(request, SHELL_CACHE));
    return;
  }

  // ECharts & Google Fonts -> Cache-First runtime cache for offline charts & typography
  if (isCdnAsset(url)) {
    event.respondWith(cacheFirst(request, RUNTIME_CACHE, null, true));
  }
});
