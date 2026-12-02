'use strict';
// Service worker da Lista do Vôlei.
// Tudo é "rede primeiro": com internet o app sempre pega a versão mais nova;
// sem internet, abre a última versão salva (do app e de cada lista já aberta).

const VERSION = 'v1';
const STATIC_CACHE = `volei-static-${VERSION}`;
const DATA_CACHE = 'volei-data-v1';
const SHELL = ['/', '/app.js', '/style.css', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(STATIC_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([STATIC_CACHE, DATA_CACHE]);
    for (const key of await caches.keys()) if (!keep.has(key)) await caches.delete(key);
    await self.clients.claim();
  })());
});

const LIST_API = /^\/api\/lists\/[A-Za-z0-9]{10}$/;
const LIST_PAGE = /^\/l\/[A-Za-z0-9]{10}\/?$/;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // escritas sempre vão direto para a rede
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Dados de uma lista: guarda a última resposta completa (sem ?since) para ver sem internet
  if (LIST_API.test(url.pathname)) {
    if (url.searchParams.has('since')) return; // atualização automática: offline simplesmente falha
    event.respondWith(networkFirstData(req, url.pathname));
    return;
  }
  if (url.pathname.startsWith('/api/')) return;

  // Páginas: "/" e "/l/:id" são o mesmo index.html
  if (req.mode === 'navigate' || url.pathname === '/' || LIST_PAGE.test(url.pathname)) {
    event.respondWith(networkFirst(req, '/'));
    return;
  }
  event.respondWith(networkFirst(req, url.pathname));
});

async function networkFirst(req, cacheKey) {
  const cache = await caches.open(STATIC_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(cacheKey, res.clone());
    return res;
  } catch (e) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    throw e;
  }
}

async function networkFirstData(req, cacheKey) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(cacheKey, res.clone());
    else if (res.status === 401 || res.status === 404) cache.delete(cacheKey); // senha trocada ou lista sumiu
    return res;
  } catch (e) {
    const cached = await cache.match(cacheKey);
    if (!cached) throw e;
    // Marca a resposta para o app avisar que está mostrando a versão salva
    const headers = new Headers(cached.headers);
    headers.set('X-Offline', '1');
    return new Response(await cached.blob(), { status: 200, headers });
  }
}
