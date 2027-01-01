// Service worker do Tradutor Retrô: deixa o app abrir sem internet e sem servidor.
// Guarda SÓ o app (HTML, worker, motor, ícones). Os pacotes de idioma ficam em outro cache
// (retro-tradutor-packs-v1) que este arquivo nunca toca. Atualização só quando o usuário toca.
const VERSION = '0.5.1';
const APP_CACHE = 'retro-tradutor-app-' + VERSION;
const SHELL = [
  './', './index.html', './worker-retro.js', './bergamot-translator-worker.js',
  './bergamot-translator-worker.wasm', './manifest.webmanifest',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png', './favicon.png'
];

self.addEventListener('install', e => {
  // sem skipWaiting aqui: a versão nova espera o toque em NOVA VERSÃO
  e.waitUntil(caches.open(APP_CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('retro-tradutor-app-') && k !== APP_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => { if (e.data === 'skip-waiting') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const path = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
  if (url.pathname.includes('/packs/') || url.pathname.includes('/models/')) return;   // pacotes: direto da rede
  e.respondWith((async () => {
    const c = await caches.open(APP_CACHE);
    const hit = await c.match(req, { ignoreSearch: true });      // ?lang=en e afins usam a mesma página
    if (hit) return hit;
    if (req.mode === 'navigate') { const home = await c.match('./index.html'); if (home) return home; }
    try { return await fetch(req); }
    catch (err) { return new Response('', { status: 504, statusText: 'offline' }); }
  })());
});
