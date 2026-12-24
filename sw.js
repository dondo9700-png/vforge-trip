/* 여행비 맞춤 코스 세팅기 (VFORGE) — Service Worker (오프라인 / 홈 화면 설치 요건)
 * 앱 셸(index.html)은 네트워크 우선 → 실패하면 캐시로 오프라인에서도 열린다.
 */
const CACHE = 'vforge-trip-v2';
const SHELL = [
  '/',
  '/index.html',
  '/manifest.json',
  '/privacy.html',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 실시간 최저가 API(/api/*)는 캐시하지 않고 항상 네트워크로 직행
  if (url.pathname.indexOf('/api/') === 0) return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(CACHE);
        cache.put('/index.html', fresh.clone()).catch(() => {});
        return fresh;
      } catch (e) {
        const cached = (await caches.match('/index.html')) || (await caches.match('/'));
        if (cached) return cached;
        return new Response(
          '<!DOCTYPE html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<title>오프라인</title><body style="background:#f7f8fa;color:#191f28;font-family:sans-serif;text-align:center;padding:60px 24px">' +
          '<h1 style="font-size:20px">인터넷에 연결되어 있지 않아요</h1><p style="color:#8b95a1">연결을 확인한 뒤 다시 시도해 주세요.</p>' +
          '<button onclick="location.reload()" style="margin-top:16px;padding:12px 24px;border:0;border-radius:999px;background:#1b64da;color:#fff;font-weight:700">다시 시도</button></body></html>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cached = await caches.match(req);
    if (cached) return cached;
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') {
        const cache = await caches.open(CACHE);
        cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch (e) {
      return new Response('', { status: 504, statusText: 'offline' });
    }
  })());
});
