/* sw.js — 健身訓練追蹤 App 的離線快取。
 *
 * 兩個獨立的快取：
 *  - App 本體（index.html、Chart.js、動作分析核心程式）：install 時就快取好，版本號寫在 CACHE_VERSION。
 *  - MediaPipe（vendor/mediapipe/**，約 23MB）：故意不在 install 時下載，只在使用者第一次
 *    真的進入「分析」分頁並觸發動態載入時，第一次 fetch 到才快取起來。
 *
 * 改版時只要有動到上面任何一個快取的檔案內容，就要把 CACHE_VERSION 往上加一版，
 * 不然使用者會一直拿到舊版的 index.html（這點也寫在 CLAUDE.md，避免之後忘記）。
 */
const CACHE_VERSION = 'v5';
const SHELL_CACHE = `fitness-shell-${CACHE_VERSION}`;
const MEDIAPIPE_CACHE = `fitness-mediapipe-${CACHE_VERSION}`;

const SHELL_FILES = [
  './',
  './index.html',
  './vendor/chart.umd.js',
  './lib/lift-analysis.js',
  './lib/pose-runner.mjs',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => (k.startsWith('fitness-shell-') || k.startsWith('fitness-mediapipe-')) && k !== SHELL_CACHE && k !== MEDIAPIPE_CACHE)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // 不快取非 GET，例如 Gemini API 的 POST

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 跨來源一律不攔截，交給瀏覽器直接處理（AI 建議功能需要這樣）

  if (url.pathname.includes('/vendor/mediapipe/')) {
    event.respondWith(
      caches.open(MEDIAPIPE_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      })
    );
    return;
  }

  event.respondWith(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      if (cached) return cached;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })
  );
});
