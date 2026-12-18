'use strict';

const shellCache = 'sakura-photos-shell-v219';
const root = new URL(self.registration.scope);
const shellUrl = root.href;
const pageNames = ['home', 'wishlist', 'add', 'trade', 'messages', 'settings'];
const resolve = path => new URL(path, root).href;
/* precache は2段に分ける（監査 #24）。
   install ではシェル（index と初期 JS/CSS、ブランドアイコン）だけを入れる。
   遅延読み込みの画面 JS をここで全部入れると、遅延読み込みの通信量削減が消えるため。
   軽い画面 JS は、app.js が省データ・低速回線でないと判定したときだけ
   'warm-routes' メッセージで後から温める（SW 側では navigator.connection が
   使えない環境があるため、判定は app.js 側で行う）。
   重い画面 JS（add / trade / trade-import / qrcode / jsqr / photo-scan）と
   opencv.js・顔カスケード XML は precache せず、必要時に取得して
   下の fetch ハンドラ（版数付き資産は cache-first）でキャッシュする。
   未取得のままオフラインでその画面へ行くと、app.js が既存の通信エラー表示を出す。
   版数は app.js の routeScripts とそろえること。 */
const shellIcon = 'assets/brand/sakuraphoto-icon-90.png';
/* 止まった接続（切断ではなく無応答）では fetch が失敗にもならず、
   再訪時に保存済みのシェルがあるのに真っ白のまま待ち続ける。
   画面遷移は上限を超えたら保存済みを出し、通信自体は裏で続けて
   届いたらキャッシュを更新する。保存済みが無ければ従来どおり待つ。
   先読み（warm）は上限で打ち切り、次回の機会に任せる。 */
const NAV_TIMEOUT_MS = 8000;
const WARM_TIMEOUT_MS = 20000;
function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}
async function fetchOrCached(request, cached, onFresh) {
  const fresh = fetch(request).then(async response => {
    if (onFresh) await onFresh(response);
    return response;
  });
  // 保存済みを出したあとに通信が失敗しても、未処理の拒否にしない。
  fresh.catch(() => {});
  let timer;
  const waited = await Promise.race([
    fresh.then(response => ({ response }), error => ({ error })),
    new Promise(resolve => { timer = setTimeout(() => resolve({ timeout: true }), NAV_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (waited.timeout) {
    if (cached) return cached;
    return fresh;
  }
  if (waited.error) {
    if (cached) return cached;
    throw waited.error;
  }
  if (waited.response.status >= 500 && cached) return cached;
  return waited.response;
}
const routeWarmAssets = [
  'assets/home.js?v=20261218-5',
  'assets/wishlist.js?v=20261218-1',
  'assets/settings.js?v=20261218-1',
  'assets/lp.js?v=20261214-13',
];

async function warmAssets(urls) {
  const cache = await caches.open(shellCache);
  await Promise.allSettled(urls.map(async url => {
    // 版数付き資産は内容が不変なので、旧キャッシュにあれば再取得しない。
    // 無い場合も immutable 配信の HTTP キャッシュを使い、表示で読んだ分を二重に取らない。
    const versioned = new URL(url).searchParams.has('v');
    if (versioned) {
      const cached = await caches.match(url);
      if (cached) { await cache.put(url, cached); return; }
    }
    const asset = await fetchWithTimeout(url, { cache: versioned ? 'default' : 'reload', priority: 'low' }, WARM_TIMEOUT_MS);
    if (asset.ok) await cache.put(url, asset);
  }));
}

async function warmShell() {
  const cache = await caches.open(shellCache);
  const response = await fetchWithTimeout(shellUrl, { cache: 'reload' }, WARM_TIMEOUT_MS);
  if (!response.ok) throw new Error('offline shell unavailable');
  const html = await response.clone().text();
  const assets = new Set([resolve(shellIcon)]);
  const dependencies = html.matchAll(/(?:href|src)="(assets\/[^"]+\.(?:js|css|woff2)(?:\?[^"]*)?)"/g);
  for (const match of dependencies) assets.add(resolve(match[1]));
  await cache.put(shellUrl, response);
  await warmAssets([...assets]);
}
self.addEventListener('install', event => event.waitUntil(warmShell().then(() => self.skipWaiting())));

/* 軽い画面 JS の先読み。送るかどうか（省データ・低速回線でないか）は app.js が判定する。
   複数タブや再送で二重に取得しないよう、進行中の温めに相乗りする。 */
let routeWarmPromise = null;
self.addEventListener('message', event => {
  if (event.data?.type !== 'warm-routes') return;
  routeWarmPromise ||= warmAssets(routeWarmAssets.map(resolve))
    .finally(() => { routeWarmPromise = null; });
  event.waitUntil(routeWarmPromise);
});
/* メッセージの通知。中身はサーバーが RFC 8291 で暗号化して送り、ブラウザが復号したもの。
   本文（メッセージそのもの）は含まれず、「〇〇さんから」と開く先だけが入っている。 */
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data?.json() || {}; } catch {}
  const target = typeof data.url === 'string' ? new URL(data.url, root) : root;
  const url = target.origin === root.origin && target.pathname.startsWith(root.pathname) ? target.href : root.href;
  event.waitUntil(self.registration.showNotification('櫻フォト', {
    body: String(data.body || 'メッセージが届きました').slice(0, 120),
    tag: String(data.tag || 'sakura-photos').slice(0, 40),
    renotify: true,
    icon: resolve('assets/icons/icon-192.png'),
    badge: resolve(shellIcon),
    data: { url },
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = event.notification.data?.url || root.href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find(client => client.url.startsWith(root.href));
    if (open) {
      await open.focus().catch(() => {});
      if (open.navigate) return open.navigate(url).catch(() => self.clients.openWindow(url));
    }
    return self.clients.openWindow(url);
  })());
});

self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith('sakura-photos-shell-') && key !== shellCache) await caches.delete(key);
  }
  await self.clients.claim();
})()));

function isAppNavigation(url, request) {
  if (request.mode !== 'navigate') return false;
  const path = url.pathname.slice(root.pathname.length).replace(/\/$/, '');
  if (path === '' || path === 'index.html') return true;
  return pageNames.includes(path.replace(/\.html$/, ''));
}

async function networkFirst(request, cacheKey) {
  const cache = await caches.open(shellCache);
  const cached = await cache.match(cacheKey);
  return fetchOrCached(request, cached, async response => {
    if (response.ok && !response.redirected) {
      await cache.put(cacheKey, response.clone()).catch(() => {});
    }
  });
}

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return;
  const path = url.pathname.slice(root.pathname.length);
  if (isAppNavigation(url, event.request)) {
    const isShell = path === '' || path === 'index.html';
    event.respondWith((async () => {
      const cache = await caches.open(shellCache);
      const cached = await cache.match(shellUrl);
      return fetchOrCached(event.request, cached, async response => {
        if (isShell && response.ok && !response.redirected) {
          await cache.put(shellUrl, response.clone()).catch(() => {});
        }
      });
    })());
    return;
  }
  // xml は顔カスケード（版数付き）。初回取得時にキャッシュし、2回目以降と
  // オフライン再訪で約930KBの再取得を避ける。precache はしない。
  // ファイル名の途中の「.」も許す（vendor/qrcodejs/qrcode.min.js がキャッシュされず、
  // 電波の無い会場でトレード画面の JS がそろわず開けなかった）。
  const isAsset = /^assets\/(?:[a-z0-9_-]+\/)*[a-z0-9_-][a-z0-9_.-]*\.(?:js|css|png|xml|woff2)$/i.test(path);
  if (!isAsset) return;
  // 版数付き資産は URL 自体が版なので、キャッシュ優先で再検証の往復を消す。
  if (url.searchParams.has('v')) {
    event.respondWith((async () => {
      const cache = await caches.open(shellCache);
      const cached = await cache.match(event.request);
      if (cached) return cached;
      const response = await fetch(event.request);
      if (response.ok) await cache.put(event.request, response.clone()).catch(() => {});
      return response;
    })());
    return;
  }
  event.respondWith(networkFirst(event.request, event.request));
});
