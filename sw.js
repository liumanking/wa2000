/* Service Worker：離線快取
 * - 核心檔案預先快取 → 加到主畫面後完全離線可用
 * - Tesseract OCR 的 CDN 資源採「用過就存」→ 第一次辨識需要網路，之後離線也能辨識
 */
const CACHE_NAME = "vocab-reader-v1";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.webmanifest",
  "./data/themes-a.js",
  "./data/themes-b.js",
  "./data/themes-c.js",
  "./data/themes-d.js",
  "./data/themes-pics.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(CORE_ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(hit => {
      if (hit) return hit;
      return fetch(req).then(res => {
        // 同源檔案與 OCR CDN 資源都存起來，之後離線可用
        const url = new URL(req.url);
        const cacheable = res.ok && (url.origin === location.origin || /jsdelivr\.net|unpkg\.com|tessdata/.test(url.href));
        if (cacheable) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, clone));
        }
        return res;
      });
    })
  );
});
