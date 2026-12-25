/* sw.js — 健身訓練追蹤 App 的離線快取。
 *
 * 兩個獨立的快取，版本號也分開（這點很重要，之前踩過雷見下方）：
 *  - App 本體（index.html、Chart.js、動作分析核心程式）：install 時就快取好，版本號寫在 SHELL_VERSION，
 *    幾乎每次發布都會動到，所以也幾乎每次都要往上加一版。
 *  - MediaPipe（vendor/mediapipe/**，約 23MB）：故意不在 install 時下載，只在使用者第一次
 *    真的進入「分析」分頁並觸發動態載入時，第一次 fetch 到才快取起來。版本號寫在 MEDIAPIPE_VERSION，
 *    這組檔案幾乎不會變動（是原封不動 vendor 進來的），所以幾乎永遠不用動——
 *    **絕對不要跟著 SHELL_VERSION 一起亂加**，不然使用者每次更新都要重新下載 23MB，
 *    這正是我們踩過的雷：曾經兩個版本號共用同一個 CACHE_VERSION，導致每次 app 本體有改動
 *    （幾乎每次發布都有），使用者就得重新下載一次整組 MediaPipe 模型，體感是「怎麼每次都要等那麼久」。
 *
 * 改版時只要有動到 SHELL_FILES 任何一個檔案的內容，就要把 SHELL_VERSION 往上加一版，
 * 不然使用者會一直拿到舊版的 index.html（這點也寫在 CLAUDE.md，避免之後忘記）。
 * MEDIAPIPE_VERSION 只有在真的替換 vendor/mediapipe/** 底下的檔案內容時才需要往上加一版。
 */
const SHELL_VERSION = 'v6';
const MEDIAPIPE_VERSION = 'v1';
const SHELL_CACHE = `fitness-shell-${SHELL_VERSION}`;
const MEDIAPIPE_CACHE = `fitness-mediapipe-${MEDIAPIPE_VERSION}`;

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
