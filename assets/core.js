'use strict';
/* 生写真管理フロントエンド
 * - OCR: サーバー(PP-OCRv6) → PaddleOCR.js → 手動貼り付け の順にフォールバック
 * - 照合: OCRテキストを /api/match.php でカタログJSON由来DBとあいまい照合
 */

/* ============ 小物 ============ */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const enc = new TextEncoder();
const dec = new TextDecoder();
function b64e(u8) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}
function b64d(s) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
const rand = n => crypto.getRandomValues(new Uint8Array(n));
const uuid = () => crypto.randomUUID();
function photoPoseKey(member, kind, pose) {
  return JSON.stringify([member, kind, pose]);
}
/** 日本語検索用の正規化（異体字・全角/半角・ひらがな/カタカナの揺れを吸収） */
function normalizeJa(s) {
  return (s || '').normalize('NFKC')
    .replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/﨑/g, '崎').replace(/櫻/g, '桜').replace(/髙/g, '高')
    .replace(/澤/g, '沢').replace(/嶋/g, '島').replace(/濱/g, '浜').replace(/瀧/g, '滝')
    .toLowerCase();
}
/* 検索欄: 日本語入力の変換中は途中の文字で検索せず、確定時に一度だけ実行する。
   変換中の input で一覧が跳ねたり、未確定の語で通信したりするのを防ぐ。
   確定直後に同じ値の input が続く環境（Safari）では二重実行を避ける。 */
function bindSearchInput(input, handler) {
  if (!input) return;
  let lastValue = null;
  let lastAt = 0;
  const run = event => {
    const now = Date.now();
    if (input.value === lastValue && now - lastAt < 80) return;
    lastValue = input.value;
    lastAt = now;
    handler(event);
  };
  input.addEventListener('input', event => { if (!event.isComposing) run(event); });
  input.addEventListener('compositionend', run);
}
/* maxlength のある欄の文字数表示。貼り付けで上限を超えた分は無言で
   切り捨てられるため、現在の文字数と上限を常に出す。数え方は
   maxlength の判定と同じ UTF-16 単位（value.length）。プログラムから
   値を入れたとき（下書き復元・OCR 結果）は戻り値の同期関数を呼ぶ。 */
function bindCharCount(input, counter) {
  if (!input || !counter || !(input.maxLength > 0)) return () => {};
  const max = input.maxLength;
  if (counter.id) input.setAttribute('aria-describedby', counter.id);
  const sync = () => {
    const length = input.value.length;
    counter.textContent = length.toLocaleString('ja-JP') + ' / ' + max.toLocaleString('ja-JP') + '文字';
    counter.classList.toggle('is-full', length >= max);
    counter.classList.toggle('is-near', length < max && max - length <= Math.max(10, max / 10));
  };
  input.addEventListener('input', sync);
  sync();
  return sync;
}
/* 長いフォームの入力欄で Enter を押しても送信しない。
   検索欄や「次へ」の欄で Enter を押すと、ブラウザの暗黙送信で
   公開・登録が走ってしまうため。Enter は enterkeyhint の表示どおり、
   「次へ」は次の欄へ移り、それ以外はキーボードを閉じるだけにする。
   日本語入力の変換確定（isComposing）は除く。 */
/* ダイアログを開くと、ブラウザは中の最初のボタン（右上の ✕）にフォーカスを
   置き、Safari などではタップで開いてもフォーカス枠が出てしまう。
   入力欄など明示の autofocus がなければダイアログ自体にフォーカスを置く
   （読み上げは従来どおりダイアログ名から始まり、Tab で中のボタンへ進める）。 */
if (window.HTMLDialogElement && !HTMLDialogElement.prototype.showModal.pvPatched) {
  const nativeShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function showModal() {
    const own = !this.querySelector('[autofocus]');
    if (own) {
      this.setAttribute('autofocus', '');
      if (!this.hasAttribute('tabindex')) this.setAttribute('tabindex', '-1');
    }
    const result = nativeShowModal.call(this);
    /* autofocus を見ずに先頭のボタンへ置くブラウザもあるため、ここで移し直す */
    if (own && document.activeElement !== this && this.contains(document.activeElement)) this.focus({ preventScroll: true });
    return result;
  };
  HTMLDialogElement.prototype.showModal.pvPatched = true;
}
function bindEnterKey(form) {
  if (!form || form.dataset.enterKeyBound) return;
  form.dataset.enterKeyBound = '1';
  form.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    const input = event.target.closest?.('input');
    if (!input || !form.contains(input)) return;
    if (['checkbox', 'radio', 'file', 'submit', 'button', 'date'].includes(input.type)) return;
    event.preventDefault();
    if (input.enterKeyHint === 'next') {
      const fields = [...form.querySelectorAll('input, select, textarea')]
        .filter(el => !el.disabled && el.type !== 'hidden' && el.getClientRects().length);
      const next = fields[fields.indexOf(input) + 1];
      if (next) { next.focus(); return; }
    }
    input.blur();
  });
}
/* 端末保存（localStorage）の読み書き。プライベートブラウズや容量不足、
   保存を止めた設定では例外になるため、そのまま使うと表示切替や遷移まで
   止まる。書けなかった値はこのタブの間だけ覚えて読み戻せるようにし、
   保存できたかどうかは戻り値で返す（必須の保存は呼び出し側で判定する）。 */
const storageFallback = new Map();
// 他タブで更新された募集の下書き・表示設定を古い値で上書きしない。
window.addEventListener('storage', event => {
  if (event.storageArea !== localStorage) return;
  if (event.key === null) storageFallback.clear();
  else storageFallback.delete(event.key);
});
function storageGet(key) {
  if (storageFallback.has(key)) return storageFallback.get(key);
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
  storageFallback.set(key, String(value));
  try { localStorage.setItem(key, value); return true; } catch { return false; }
}
function storageRemove(key) {
  storageFallback.delete(key);
  try { localStorage.removeItem(key); } catch {}
}
function sessionRemove(key) {
  try { sessionStorage.removeItem(key); } catch {}
}
/* 画面間共有キャッシュ。タブ往復や同時取得で同じ一覧を何度も取りに行かない。
   対象は読み取り専用の一覧だけ。書き込み（GET 以外）が始まった時点で全て捨て、
   書き込み前に始まった取得の結果も残さない（世代番号で判定）。
   返却は複製なので、呼び出し側が並び替え等で書き換えてもキャッシュは汚れない。
   明示的に最新が要る場合は opts.cache = 'no-store' で素通りできる。 */
const apiCache = new Map();
let apiCacheGeneration = 0;
function apiCacheTtl(path) {
  if (path === 'api/holdings.php?action=list' || path === 'api/wishlist.php' || path === 'api/trade.php' || path === 'api/trade.php?action=plans') return 15000;
  if (path.startsWith('api/catalog.php?')) return 300000;
  return 0;
}
function cloneApiData(data) {
  return typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data));
}
/** 通信の上限と、画面を離れたとき等の中断 signal を両立させる。 */
function withTimeout(ms, signal) {
  const timeout = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(ms) : null;
  if (!timeout) return signal;
  if (!signal) return timeout;
  return AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal;
}
/* 取り直してよい通信失敗か。fetch の通信失敗は各ブラウザで TypeError になる。
   時間切れ（TimeoutError）はすでに長く待ったので、中断（AbortError）は利用者の操作なので取り直さない。
   端末がオフラインと分かっているときも、保存済みの表示へすぐ切り替えられるよう取り直さない。 */
function isTransientFetchError(err) {
  return err instanceof TypeError && navigator.onLine !== false;
}
/** 取り直す前の待ち（0.5秒→1.2秒＋ゆらぎ）。待っている間に画面を離れたら中断する。 */
function retryPause(attempt, signal) {
  const ms = (attempt === 1 ? 500 : 1200) + Math.random() * 300;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason || new DOMException('Aborted', 'AbortError')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || new DOMException('Aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
/* 書き込みの応答が届かなかった（送れたかどうか分からない）失敗か。
   通信失敗・時間切れ・中継の失敗（502/504）が該当する。呼び出し側はサーバーの状態を確かめてから案内する。 */
function responseLost(err) {
  if (!err) return false;
  if (err.status) return err.status === 502 || err.status === 504;
  return err instanceof TypeError || err.name === 'TimeoutError';
}
async function fetchApi(path, opts, shared = false) {
  // 共有取得では個別の signal で止めない（止めるのは待つ側だけ）。
  // ただし通信自体には上限を付ける。上限がないと、止まった接続で
  // 読み込み表示が終わらないうえ、共有取得の待ちが画面をまたいで残る。
  // 画像を含む大きな送信だけ長めに待つ。呼び出し側の signal は併用する。
  const { signal, timeout, ...rest } = opts;
  const method = (rest.method || 'GET').toUpperCase();
  const largeBody = (typeof FormData !== 'undefined' && rest.body instanceof FormData)
    || (typeof rest.body === 'string' && rest.body.length > 1000000);
  const timeoutMs = timeout || (method === 'GET' ? 20000 : (largeBody ? 180000 : 60000));
  // 読み取り（GET）だけは、電波が一瞬切れた・中継が一時的に失敗した（502/504）ときに
  // 少し待って取り直す。書き込みは二重に反映しないよう自動ではやり直さない。
  const attempts = method === 'GET' ? 3 : 1;
  let res;
  for (let attempt = 1; ; attempt++) {
    const fetchSignal = withTimeout(timeoutMs, shared ? null : signal);
    try {
      res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...rest, ...(fetchSignal ? { signal: fetchSignal } : {}) });
    } catch (err) {
      if (attempt < attempts && isTransientFetchError(err) && !(!shared && signal?.aborted)) {
        await retryPause(attempt, shared ? null : signal);
        continue;
      }
      throw err;
    }
    if (attempt < attempts && (res.status === 502 || res.status === 504) && navigator.onLine !== false && !(!shared && signal?.aborted)) {
      await retryPause(attempt, shared ? null : signal);
      continue;
    }
    break;
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && ['photos_suspended', 'photos_invitation_required'].includes(data.error)) {
    apiCacheGeneration++;
    apiCache.clear();
    storageRemove('pv_signed_in');
    if (typeof offlineAccount === 'function' && offlineAccount()) {
      discardOfflineCollection(offlineAccount().id);
    }
    location.replace(new URL('access.php', document.baseURI));
  }
  if (!res.ok) throw Object.assign(new Error(data.error || ('http_' + res.status)), { data, status: res.status });
  return data;
}
async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    apiCacheGeneration++;
    apiCache.clear();
    try {
      const data = await fetchApi(path, opts);
      // 所持枚数が変わりうる書き込みの後は、Drive のバックアップを少し待って依頼する
      if (/^api\/(holdings|trade)\.php/.test(path)) window.schedulePhotoBackup?.(20000);
      return data;
    } finally {
      apiCacheGeneration++;
      apiCache.clear();
    }
  }
  const ttl = opts.cache === 'no-store' ? 0 : apiCacheTtl(path);
  if (!ttl) return fetchApi(path, opts);
  const generation = apiCacheGeneration;
  let entry = apiCache.get(path);
  if (!entry || entry.generation !== generation || entry.expires <= Date.now()) {
    const promise = fetchApi(path, opts, true).then(data => {
      if (apiCacheGeneration === generation) {
        entry.expires = Date.now() + ttl;
      } else if (apiCache.get(path) === entry) {
        apiCache.delete(path);
      }
      return data;
    }, err => {
      if (apiCache.get(path) === entry) apiCache.delete(path);
      throw err;
    });
    entry = { generation, expires: Infinity, promise };
    apiCache.set(path, entry);
    if (apiCache.size > 60) apiCache.delete(apiCache.keys().next().value);
  }
  const data = await new Promise((resolve, reject) => {
    const signal = opts.signal;
    if (signal?.aborted) { reject(signal.reason || new DOMException('Aborted', 'AbortError')); return; }
    const onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      value => { signal?.removeEventListener('abort', onAbort); resolve(value); },
      err => { signal?.removeEventListener('abort', onAbort); reject(err); });
  });
  return cloneApiData(data);
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
/* 画像を選ぶ部品（.file-picker）の表示同期。テンプレートを複製して使う画面でも
   効くよう、委任で受ける。外すボタンは値を消して change を流すだけなので、
   プレビューや下書きの後始末は各画面の既存ハンドラがそのまま行う。
   下書きから復元した画像は input に入らないため、第2引数で渡して名前を出す。
   外すボタンは change を流すので、復元分の破棄も各画面のハンドラが行う。 */
function syncFilePicker(input, restoredFile = null) {
  const picker = input.closest('.file-picker');
  if (!picker) return;
  const file = input.files?.[0] || restoredFile;
  const name = picker.querySelector('.file-picker-name');
  const action = picker.querySelector('.file-picker-action');
  const clear = picker.querySelector('.file-picker-clear');
  if (name) name.textContent = file ? file.name : '選択されていません';
  if (action) action.textContent = file ? '画像を変更' : '画像を選ぶ';
  if (clear) clear.classList.toggle('hidden', !file);
}
document.addEventListener('change', event => {
  if (event.target.matches?.('.file-picker input[type="file"]')) syncFilePicker(event.target);
});
document.addEventListener('click', event => {
  const clear = event.target.closest?.('.file-picker-clear');
  if (!clear) return;
  const input = clear.closest('.file-picker')?.querySelector('input[type="file"]');
  if (!input || input.disabled) return;
  input.value = '';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  input.focus({ preventScroll: true });
});
document.addEventListener('reset', event => {
  const inputs = event.target.querySelectorAll?.('.file-picker input[type="file"]') || [];
  if (inputs.length) setTimeout(() => inputs.forEach(syncFilePicker), 0);
}, true);
/** API エラーを利用者向けの日本語に変換する */
function friendlyError(err) {
  const code = (err && err.data && err.data.error) || (err && err.message) || '';
  const status = err && err.status;
  if (code === 'image_changed') return '比較後に登録画像が変更されました。画像と枚数は更新していません。';
  if (code === 'photos_suspended') return '櫻フォトの利用が制限されています。詳しい内容は「利用状況」のページで確認できます。';
  if (code === 'chat_key_unavailable') return '暗号鍵を読み込めません。時間をおいてお試しください。';
  if (code === 'chat_too_long') return 'メッセージが長すぎます。内容を分けて送ってください。';
  if (code === 'chat_update_required') return '最新版に更新するため、櫻フォトを開き直してください。';
  if (code === 'collection_busy') return '保存が混み合っています。同じ内容でもう一度お試しください。';
  if (code === 'server_error') return '処理を完了できませんでした。時間をおいてお試しください。';
  if (code === 'collection_batch_changed') return '登録内容が変わりました。一覧で登録済みの枚数を確認してください。';
  if (code === 'invalid_holding') return '登録する写真や枚数を確認してください。';
  if (code === 'personal_catalog_unavailable') return 'カタログにない写真の登録機能を準備中です。';
  if (code === 'script_load_failed') return '画面を読み込めませんでした。通信環境を確認して、もう一度お試しください。';
  if (code === 'drive_required') return 'Google Driveへの接続を確認してください。';
  if (code === 'drive_not_configured') return '現在、Google Drive接続を利用できません。';
  if (code === 'drive_unavailable') return 'Google Driveに接続できません。時間をおいてお試しください。';
  if (code === 'pose_image_exists') return 'このポーズには画像が設定されています。';
  if (code === 'invalid_drive_image') return 'Google Driveに保存した画像を確認できませんでした。';
  if (status === 401 || code === 'http_401') return 'ログインの有効期限が切れました。もう一度ログインしてください。';
  if (status === 413 || code === 'http_413' || code === 'too_large') return '画像が大きすぎます（40MBまで）。';
  if (status === 429 || code === 'http_429') return '試行回数が多すぎます。しばらく待ってください。';
  if (err && err.name === 'TimeoutError') return '通信に時間がかかりすぎたため中断しました。電波の良い場所で、結果を確認してからもう一度お試しください。';
  // fetch の通信失敗は各ブラウザで TypeError になる（Chrome: Failed to fetch / Safari: Load failed / Firefox: NetworkError…）。
  // それ以外の TypeError は画面側の不具合なので、通信エラーと取り違えないよう別の文言にする
  if (/^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?|Network request failed)$/i.test(code)
    || (err instanceof TypeError && typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return '通信できませんでした。電波の良い場所でもう一度お試しください。';
  }
  if ((err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) && !(err.data || err.status)) {
    console.error(err);
    return '画面の処理でエラーが起きました。ページを再読み込みしてもう一度お試しください。';
  }
  return `処理に失敗しました（${code || 'unknown'}）`;
}
function toast(msg, type) {
  const t = $('#toast');
  if (!t) return;
  msg = String(msg ?? '');
  if (msg && !/[。！？…]$/.test(msg)) msg += '。';
  // モーダルdialogの背面に隠れないよう、開いている最前面のdialog内へ移す。
  const dialogs = $$('dialog[open]');
  const host = dialogs.length ? dialogs[dialogs.length - 1] : document.body;
  if (t.parentElement !== host) host.appendChild(t);
  // 同じ文言の連続表示でも読み上げられるよう、一度空にしてから入れ直す。
  const sameMsg = t.textContent === msg && !t.classList.contains('hidden');
  t.textContent = '';
  t.setAttribute('role', type === 'error' ? 'alert' : 'status');
  if (sameMsg) requestAnimationFrame(() => { t.textContent = msg; });
  else t.textContent = msg;
  clearTimeout(t._h); clearTimeout(t._out);
  // 表示中に次が来たら、出し直しのアニメーションでかわったことを見せる
  const replacing = !t.classList.contains('hidden') && !t.classList.contains('is-leaving');
  t.classList.remove('hidden', 'error', 'success', 'is-leaving');
  if (replacing) { t.style.animation = 'none'; void t.offsetWidth; t.style.animation = ''; }
  if (type) t.classList.add(type);
  // 長い文ほど読む時間が要るので、文字数に応じて表示を延ばす（上限あり）。
  const base = type === 'error' ? 5200 : 3200;
  const ms = Math.min(base + Math.max(0, String(msg).length - 20) * 90, type === 'error' ? 10000 : 7000);
  t._h = setTimeout(() => hideToast(t), ms);
  if (!t._tap) {
    t._tap = true;
    t.addEventListener('click', () => hideToast(t));
  }
}
/** 静かに沈めてから隠す（アニメーションを切っている環境でも必ず隠れるよう時間で区切る） */
function hideToast(t) {
  if (t.classList.contains('hidden') || t.classList.contains('is-leaving')) return;
  clearTimeout(t._h);
  t.classList.add('is-leaving');
  t._out = setTimeout(() => t.classList.add('hidden'), 200);
}
/* 起動後に捕まえられなかった失敗を無言にしない。個別に処理された失敗は
   ここへ来ないので、来たものは操作が途中で止まった可能性が高い。
   起動失敗（body.gated）は index.html 側の案内が担当するため除く。
   画面遷移で中断した処理（AbortError）も正常系なので除く。
   連続する失敗で案内が上書きされ続けないよう、10秒に1回までに絞る。 */
let lastUnhandledErrorAt = 0;
function reportUnhandledError(err) {
  if (!err || err.name === 'AbortError') return;
  if (document.body.classList.contains('gated')) return;
  const now = Date.now();
  if (now - lastUnhandledErrorAt < 10000) return;
  lastUnhandledErrorAt = now;
  const isApiError = err.status || err.data || err.name === 'TimeoutError'
    || err.message === 'Failed to fetch' || err.message === 'Load failed'
    || err.message === 'script_load_failed';
  toast(isApiError ? friendlyError(err) : '処理に失敗しました。もう一度お試しください。', 'error');
}
window.addEventListener('unhandledrejection', event => reportUnhandledError(event.reason));
window.addEventListener('error', event => {
  if (!event.error) return; // 画像等の読み込み失敗は各画面の表示に任せる
  if (/ResizeObserver loop/.test(event.message || '')) return;
  if (event.filename && !event.filename.startsWith(location.origin)) return;
  reportUnhandledError(event.error);
});
/** 「動きを減らす」設定では滑らかなスクロールを使わない。 */
function preferredScrollBehavior() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}
/** 画面外に出やすいエラー・案内を、操作した場所から見える位置へ寄せる。 */
function revealFeedback(el) {
  if (!el) return;
  el.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'center' });
}
/** ページ内エラー（文言＋再読み込み）。body.gated で固まらせないための復帰導線。 */
function showPageError(msg) {
  let el = $('#page-error');
  if (!el) {
    el = document.createElement('div');
    el.id = 'page-error';
    el.className = 'page-error card';
    el.setAttribute('role', 'alert');
    el.innerHTML = '<p class="page-error-msg"></p><button class="btn" type="button"><i data-lucide="refresh-cw"></i>再読み込み</button>';
    el.querySelector('button').addEventListener('click', () => location.reload());
    const main = document.querySelector('main');
    (main || document.body).prepend(el);
  }
  el.querySelector('.page-error-msg').textContent = msg;
  el.classList.remove('hidden');
  if (window.lucide) lucide.createIcons();
}
function hidePageError() {
  const el = $('#page-error');
  if (el) el.classList.add('hidden');
}
/** 元のページへ戻すための一時保存（アプリ内ページのみ許可） */
const PV_NEXT_KEY = 'pv_next';
const PV_NEXT_PAGES = ['home', 'add', 'trade', 'settings', 'wishlist'];
function rememberPvNext() {
  try { sessionStorage.setItem(PV_NEXT_KEY, location.pathname + location.search); } catch {}
}
function peekPvNext() {
  let raw;
  try { raw = sessionStorage.getItem(PV_NEXT_KEY); } catch { return null; }
  if (!raw) return null;
  try {
    const u = new URL(raw, location.origin);
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    if (u.origin !== location.origin || !PV_NEXT_PAGES.includes(seg.replace(/\.html$/, ''))) { sessionRemove(PV_NEXT_KEY); return null; }
    return u.pathname + u.search;
  } catch { sessionRemove(PV_NEXT_KEY); return null; }
}
function takePvNext() {
  const v = peekPvNext();
  if (v) sessionRemove(PV_NEXT_KEY);
  return v;
}
/** 共通の確認ダイアログ。OK なら true を返す。
 * ネイティブ dialog で出すため、シートの上からでも操作できる。 */
let activeConfirmFinish = null;
function closeConfirm(result) { activeConfirmFinish?.(result); }
function confirmDialog(message, opts = {}) {
  return new Promise(resolve => {
    const opener = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.id = 'confirm-dialog';
    dialog.className = 'confirm-dialog-native';
    dialog.setAttribute('aria-label', '確認');
    const msg = document.createElement('p');
    msg.className = 'confirm-dialog-msg';
    msg.textContent = message;
    const actions = document.createElement('div');
    actions.className = 'actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn';
    cancel.textContent = opts.cancelLabel || 'キャンセル';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn' + (opts.danger === false ? '' : ' danger');
    ok.textContent = opts.okLabel || '削除する';
    actions.append(cancel, ok);
    dialog.append(msg, actions);
    if (opts.rememberLabel) {
      const label = document.createElement('label');
      label.className = 'check-round';
      const check = document.createElement('input');
      check.type = 'checkbox';
      label.append(check, document.createTextNode(opts.rememberLabel));
      actions.before(label);
      ok.addEventListener('click', () => { if (check.checked) opts.onRemember?.(); });
    }
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      if (activeConfirmFinish === finish) activeConfirmFinish = null;
      if (dialog.open) dialog.close();
      dialog.remove();
      if (opener && opener.isConnected && typeof opener.focus === 'function') {
        opener.focus({ preventScroll: true });
      }
      resolve(result);
    };
    cancel.addEventListener('click', () => finish(false));
    ok.addEventListener('click', () => finish(true));
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
    dialog.addEventListener('click', event => { if (event.target === dialog) finish(false); });
    activeConfirmFinish = finish;
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

/** 3つ以上の選択肢を縦に並べた確認ダイアログ。選んだ choice の value を返す（閉じたら null）。
 * choices: [{ value, label, primary?, danger? }]。最後にキャンセルを自動で足す。 */
function choiceDialog(message, choices, { detail = '', cancelLabel = 'キャンセル' } = {}) {
  return new Promise(resolve => {
    const opener = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.id = 'confirm-dialog';
    dialog.className = 'confirm-dialog-native';
    dialog.setAttribute('aria-label', message);
    const msg = document.createElement('p');
    msg.className = 'confirm-dialog-msg';
    msg.textContent = message;
    dialog.append(msg);
    if (detail) {
      msg.classList.add('has-detail');
      const sub = document.createElement('p');
      sub.className = 'confirm-dialog-detail';
      sub.textContent = detail;
      dialog.append(sub);
    }
    const actions = document.createElement('div');
    actions.className = 'actions is-stacked';
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      if (activeConfirmFinish === finish) activeConfirmFinish = null;
      if (dialog.open) dialog.close();
      dialog.remove();
      if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
      resolve(result);
    };
    for (const choice of [...choices, { value: null, label: cancelLabel, cancel: true }]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn' + (choice.danger ? ' danger' : '') + (choice.primary ? ' is-primary' : '') + (choice.cancel ? ' is-cancel' : '');
      button.textContent = choice.label;
      button.addEventListener('click', () => finish(choice.value));
      actions.append(button);
    }
    dialog.append(actions);
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
    dialog.addEventListener('click', event => { if (event.target === dialog) finish(null); });
    activeConfirmFinish = finish;
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

/** Group by pose before uploading. Only the selected image needs a Drive ID.
 * A null result cancels the entire registration, including quantities. */
async function choosePhotoImages(existing, candidates, signal) {
  const groups = new Map();
  const uploads = new Map();
  for (const candidate of candidates) {
    const key = candidate.key || 'catalog:' + candidate.catalogId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  const comparisons = [];
  const byCatalog = new Map(), byPose = new Map();
  for (const h of existing) {
    if (!h.drive_file_id) continue;
    if (h.catalog_id) byCatalog.set(Number(h.catalog_id), h);
    byPose.set(photoPoseKey(h.member_name, h.kind_name, h.pose), h);
  }
  for (const entries of groups.values()) {
    const first = entries[0];
    const old = byCatalog.get(Number(first.catalogId)) || byPose.get(first.key);
    if (!old && entries.length === 1) uploads.set(first.id, {});
    else comparisons.push({ entries, old });
  }
  for (const [i, { entries, old }] of comparisons.entries()) {
    if (signal.aborted) return null;
    const choice = await comparePhotoImages(entries, old, i + 1, comparisons.length, signal);
    if (choice === null) return null;
    if (choice >= 0) uploads.set(entries[choice].id, old ? { replace_drive_file_id: old.drive_file_id } : {});
  }
  return uploads;
}

function comparePhotoImages(entries, old, index, total, signal) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'drive-popup photo-compare';
    dialog.setAttribute('aria-labelledby', 'compare-title');
    dialog.innerHTML = `
      <h2 id="compare-title">どの画像を残しますか？</h2>
      <p class="compare-name"></p>
      <div class="compare-options"></div>
      <p class="muted">選んだ画像をコレクションに表示します。所持枚数は追加分だけ増えます。</p>
      <p class="muted compare-drive">差し替えても、元のファイルはGoogle Driveに残ります。</p>
      <div class="drive-popup-actions"><button type="button" class="btn ghost">戻る</button>
        <button type="button" class="btn primary" disabled></button></div>`;
    dialog.querySelector('.compare-name').textContent = (total > 1 ? index + '/' + total + '　' : '') + entries[0].label;
    dialog.querySelector('.compare-drive').hidden = !old;
    const options = dialog.querySelector('.compare-options');
    const apply = dialog.querySelector('.primary');
    apply.textContent = index < total ? '次へ' : '選んだ画像で登録';
    const urls = [];
    let closed = false, selected = null;
    const cancel = () => finish(null);
    function finish(value) {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', cancel);
      dialog.close();
      dialog.remove();
      urls.forEach(url => URL.revokeObjectURL(url));
      resolve(value);
    }
    function option(id, title, load) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-pressed', 'false');
      const caption = document.createElement('strong');
      caption.textContent = title;
      const preview = document.createElement('span');
      button.append(caption, preview);
      options.append(button);
      async function render() {
        button.disabled = true;
        preview.textContent = '読み込み中…';
        try {
          const blob = await load();
          if (closed) return;
          const img = new Image();
          img.alt = title;
          img.src = URL.createObjectURL(blob);
          urls.push(img.src);
          await img.decode();
          preview.replaceChildren(img);
        } catch {
          if (closed) return;
          preview.textContent = '画像を表示できません';
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'btn';
          retry.textContent = title + 'を再読み込み';
          retry.onclick = () => { retry.remove(); render(); };
          options.after(retry);
        }
        button.disabled = false;
      }
      button.onclick = () => {
        selected = id;
        for (const entry of options.children) entry.setAttribute('aria-pressed', String(entry === button));
        apply.disabled = false;
      };
      render();
    }
    if (old) option(-1, '登録済み', () => fetchDrivePhoto(old.drive_file_id, 'thumb'));
    entries.forEach((entry, i) => option(i, entries.length === 1 ? '今回の画像' : '今回の画像 ' + (i+1), () => entry.blob));
    dialog.querySelector('.ghost').onclick = cancel;
    apply.onclick = () => finish(selected);
    dialog.oncancel = event => { event.preventDefault(); cancel(); };
    signal.addEventListener('abort', cancel, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** 下書きの扱いを選ぶポップアップ。'save' | 'discard' | 'stay' を返す。
 * ネイティブ dialog で出すため、他のダイアログの上にも重なる。 */
function draftChoiceDialog(message) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'drive-popup draft-choice-popup';
    dialog.setAttribute('aria-label', '下書きの確認');
    const msg = document.createElement('p');
    msg.className = 'draft-choice-msg';
    msg.textContent = message || '入力途中の内容があります。下書きを保存しますか？';
    const actions = document.createElement('div');
    actions.className = 'drive-popup-actions';
    const save = document.createElement('button');
    save.type = 'button'; save.className = 'btn primary'; save.textContent = '保存して閉じる';
    const discard = document.createElement('button');
    discard.type = 'button'; discard.className = 'btn danger'; discard.textContent = '破棄して閉じる';
    const stay = document.createElement('button');
    stay.type = 'button'; stay.className = 'btn'; stay.textContent = '編集を続ける';
    actions.append(save, discard, stay);
    dialog.append(msg, actions);
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(result);
    };
    save.addEventListener('click', () => finish('save'));
    discard.addEventListener('click', () => finish('discard'));
    stay.addEventListener('click', () => finish('stay'));
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish('stay'); });
    dialog.addEventListener('click', event => { if (event.target === dialog) finish('stay'); });
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

/* ============ 下書きドット（下部ナビ「追加」） ============ */
const addDraftKeys = uid => ['add-draft:' + uid, 'add-personal-draft:' + uid, 'add-attach-draft:' + uid];
async function hasAnyAddDraft() {
  if (!state.user) return false;
  try {
    for (const key of addDraftKeys(state.user.id)) {
      const draft = await idbGet(key);
      if (draft && draft.saved > Date.now() - offlineLifetime) return true;
    }
  } catch {}
  return false;
}
/** 追加フローの下書きがあれば、下部ナビ「追加」に通知ドットを出す。 */
async function refreshDraftDot() {
  const link = document.querySelector('.tabbar a[data-tab="add"]');
  if (!link) return;
  let dot = link.querySelector('.pv-tab-dot');
  if (await hasAnyAddDraft()) {
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'pv-tab-dot';
      dot.setAttribute('aria-hidden', 'true');
      link.append(dot);
    }
    dot.classList.remove('hidden');
  } else if (dot) {
    dot.classList.add('hidden');
  }
}

/* ============ ローディング（全画面 / ボタン） ============ */
function showFullLoading(msg) {
  let el = $('#full-loading');
  if (!el) {
    el = document.createElement('div');
    el.id = 'full-loading';
    el.className = 'full-loading hidden';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-busy', 'true');
    el.innerHTML = '<div class="fl-box"><div class="fl-spinner"></div><p class="fl-msg"></p></div>';
    document.body.appendChild(el);
  }
  el.querySelector('.fl-msg').textContent = msg || '処理中…';
  el.classList.remove('hidden');
  const outlet = document.getElementById('app-outlet');
  if (outlet) outlet.inert = true;
}
function hideFullLoading() {
  const el = $('#full-loading');
  if (el) el.classList.add('hidden');
  const outlet = document.getElementById('app-outlet');
  if (outlet) outlet.inert = false;
}
/** ボタンにスピナーを出し、二重押しを防ぐ。off で元に戻す。 */
function setBtnLoading(btn, on) {
  if (!btn) return;
  if (on && !btn.classList.contains('is-loading')) btn.dataset.wasDisabled = btn.disabled ? '1' : '';
  btn.classList.toggle('is-loading', on);
  if (on) btn.setAttribute('aria-busy', 'true');
  else btn.removeAttribute('aria-busy');
  btn.disabled = on || btn.dataset.wasDisabled === '1';
  if (!on) delete btn.dataset.wasDisabled;
}

/* ============ 状態 ============ */
const state = {
  user: null,
};
// 以前の版が端末に残した解錠用の控えを消す
storageRemove('pv_trusted');

/* ============ 端末保存（IndexedDB） ============ */
function idbOpen(name) {
  return new Promise((res, rej) => {
    if (typeof indexedDB === 'undefined') { rej(new Error('このブラウザでは端末保存を利用できません。')); return; }
    let settled = false;
    const fail = err => { if (!settled) { settled = true; clearTimeout(timer); rej(err); } };
    const timer = setTimeout(() => fail(new Error('端末保存を開くのに時間がかかりすぎました。')), 10000);
    let rq;
    try { rq = indexedDB.open(name, 1); } catch (err) { fail(err); return; }
    rq.onupgradeneeded = () => {
      if (!rq.result.objectStoreNames.contains('kv')) rq.result.createObjectStore('kv');
    };
    rq.onblocked = () => fail(new Error('他のタブが端末保存を使っています。そのタブを閉じて、もう一度お試しください。'));
    rq.onsuccess = () => {
      clearTimeout(timer);
      if (settled) { rq.result.close(); return; }
      settled = true;
      res(rq.result);
    };
    rq.onerror = () => fail(rq.error || new Error('端末保存を開けませんでした。'));
  });
}
let idbPromise = null;
function idb() {
  if (!idbPromise) {
    const promise = idbOpen('photoVaultDB').then(db => {
      // 他タブの更新を塞がないよう、版が上がったら接続を閉じて次回開き直す。
      db.onversionchange = () => { db.close(); if (idbPromise === promise) idbPromise = null; };
      db.onclose = () => { if (idbPromise === promise) idbPromise = null; };
      return db;
    });
    idbPromise = promise;
    // 開けなかった場合は覚えず、次回また試せるようにする。
    promise.catch(() => { if (idbPromise === promise) idbPromise = null; });
  }
  return idbPromise;
}
function idbTx(mode, run) {
  return idb().then(db => new Promise((res, rej) => {
    let tx;
    try { tx = db.transaction('kv', mode); } catch (err) { rej(err); return; }
    let result;
    try { result = run(tx.objectStore('kv')); } catch (err) { rej(err); return; }
    tx.oncomplete = () => res(result?.result);
    tx.onerror = () => rej(tx.error || new Error('端末保存に失敗しました。'));
    tx.onabort = () => rej(tx.error || new Error('端末保存が中断されました。'));
  }));
}
function idbSet(k, v) { return idbTx('readwrite', store => { store.put(v, k); }); }
function idbGet(k) { return idbTx('readonly', store => store.get(k)); }
function idbDelete(key) { return idbTx('readwrite', store => { store.delete(key); }); }
/* ============ テンキー ============
   ネイティブ dialog のボトムシート。決定でのみコールバックを呼び、
   ✕・Esc・背景タップは取消として現在値を変えない。 */
let tenkeyCb = null, tenkeyVal = '1', tenkeyMin = 1, tenkeyMaxLen = 3, tenkeyOpener = null;
function renderTenkey() {
  const display = $('#tenkey-display');
  display.textContent = tenkeyVal;
  display.setAttribute('aria-label', `入力中 ${tenkeyVal}枚`);
}
function openTenkey(current, cb, min = 1) {
  const dialog = $('#tenkey');
  tenkeyMin = min;
  // 現在値が3桁を超えていても、その桁数までは編集できるようにして値を壊さない。
  tenkeyVal = String(Math.max(0, parseInt(current ?? min, 10) || 0));
  tenkeyMaxLen = Math.max(3, tenkeyVal.length);
  tenkeyCb = cb;
  if (!dialog.open) tenkeyOpener = document.activeElement;
  renderTenkey();
  dialog.classList.remove('hidden');
  if (!dialog.open) dialog.showModal();
  dialog.focus({ preventScroll: true });
}
function closeTenkey(commit) {
  const dialog = $('#tenkey');
  const cb = tenkeyCb;
  const opener = tenkeyOpener;
  tenkeyCb = null;
  tenkeyOpener = null;
  if (dialog.open) dialog.close();
  dialog.classList.add('hidden');
  if (opener && opener.isConnected && typeof opener.focus === 'function') {
    opener.focus({ preventScroll: true });
  }
  if (commit && cb) cb(Math.max(tenkeyMin, parseInt(tenkeyVal, 10) || 0));
}
function pressTenkey(k) {
  if (k === 'ok') { closeTenkey(true); return; }
  if (k === 'bs') tenkeyVal = tenkeyVal.length > 1 ? tenkeyVal.slice(0, -1) : '0';
  else if (tenkeyVal === '0') tenkeyVal = k;
  else if (tenkeyVal.length < tenkeyMaxLen) tenkeyVal += k;
  renderTenkey();
}
$$('.tenkey-grid button').forEach(btn =>
  btn.addEventListener('click', () => pressTenkey(btn.dataset.k)));
$('#tenkey-close').addEventListener('click', () => closeTenkey(false));
$('#tenkey').addEventListener('cancel', event => {
  event.preventDefault();
  closeTenkey(false);
});
$('#tenkey').addEventListener('click', event => {
  // 背景（シートの外）だけを取消にする。シート内の余白タップでは閉じない。
  if (event.target !== event.currentTarget) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const inside = event.clientX >= rect.left && event.clientX <= rect.right
    && event.clientY >= rect.top && event.clientY <= rect.bottom;
  if (!inside) closeTenkey(false);
});
$('#tenkey').addEventListener('keydown', event => {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  if (/^[0-9]$/.test(event.key)) { event.preventDefault(); pressTenkey(event.key); }
  else if (event.key === 'Backspace') { event.preventDefault(); pressTenkey('bs'); }
  else if (event.key === 'Enter' && event.target === event.currentTarget) {
    event.preventDefault();
    pressTenkey('ok');
  }
});
// 画面遷移側が hidden を付けて閉じる経路（app.js）でも、開いたままの dialog を残さない。
new MutationObserver(() => {
  const dialog = $('#tenkey');
  if (dialog.open && dialog.classList.contains('hidden')) {
    tenkeyCb = null;
    tenkeyOpener = null;
    dialog.close();
  }
}).observe($('#tenkey'), { attributes: true, attributeFilter: ['class'] });


/* ============ 共通クローム（ヘッダー/タブバー）とゲート ============ */
async function fetchMe() {
  // 電波が弱いときに画面が長く白いままにならないよう、ログイン確認は短めに打ち切る
  // （打ち切ったら、端末に残した内容で開ける画面はそれで開く）
  const me = await api('api/auth.php?action=me', { timeout: 8000 });
  state.accountMode = me.account_mode === true;
  state.user = me.logged_in ? me.user : null;
  // 次に開いたとき、ログイン確認の返事を待たずに一覧の取得を始めてよいかの目印（中身は使わない）
  try { state.user ? localStorage.setItem('pv_signed_in', '1') : localStorage.removeItem('pv_signed_in'); } catch {}
  if (typeof updateOfflineAuthentication === 'function') updateOfflineAuthentication();
  refreshDraftDot();
  return me;
}
/* アバター（ヘッダー・設定・トレードの募集カードで共通）。
   まず頭文字を出し、アイコンが実際に読み込めたときだけ写真に差し替える
   （未設定・読込失敗でも空白にしない）。頭文字はコードポイント単位で取る
   （slice(0, 1) だと絵文字等のサロゲートペアが半分に切れる）。 */
function renderAvatar(el, name, iconUrl) {
  if (!el) return;
  el.style.backgroundImage = '';
  el.textContent = [...String(name || '?')][0] || '?';
  el.dataset.avatarIcon = iconUrl || '';
  if (!iconUrl) return;
  const img = new Image();
  img.onload = () => {
    // 読み込み中に別の人の表示へ替わっていたら、古い写真を出さない。
    if (el.dataset.avatarIcon !== iconUrl) return;
    el.style.backgroundImage = 'url(' + JSON.stringify(iconUrl) + ')';
    el.textContent = '';
  };
  img.src = iconUrl;
}
function renderAccountIcon() {
  const el = $('#acct-avatar');
  if (!el || !state.user) return;
  renderAvatar(el, state.user.display_name || state.user.username, state.user.user_icon);
  const vb = $('#acct-verified');
  if (vb) vb.classList.toggle('hidden', !state.user.verified);
}
// キーボード表示中は、画面下の操作帯を通常の配置に戻す。
let keyboardMonitoring = false;
function initMobileKeyboard() {
  const viewport = window.visualViewport;
  if (!viewport || keyboardMonitoring) return;
  keyboardMonitoring = true;
  const update = () => {
    const focused = document.activeElement?.matches('textarea, input:not([type=checkbox]):not([type=file])');
    // 会話中は下のタブを隠しているが、入力欄をキーボードの真上に置くため同じく見張る
    const keyboardVisible = (document.body.classList.contains('has-tabbar') || document.body.classList.contains('msg-thread-open')) && focused && viewport.scale === 1 && window.innerHeight - viewport.height > 150;
    document.body.classList.toggle('keyboard-open', keyboardVisible);
    if (keyboardVisible) {
      document.body.style.setProperty('--photo-keyboard-inset', Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) + 'px');
      document.body.style.setProperty('--photo-visual-height', viewport.height + 'px');
    } else {
      document.body.style.removeProperty('--photo-keyboard-inset');
      document.body.style.removeProperty('--photo-visual-height');
    }
  };
  // scroll は高頻度に来るので、1フレームに1回へ間引く。
  let updateQueued = false;
  const queueUpdate = () => {
    if (updateQueued) return;
    updateQueued = true;
    requestAnimationFrame(() => { updateQueued = false; update(); });
  };
  viewport.addEventListener('resize', queueUpdate);
  viewport.addEventListener('scroll', queueUpdate);
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', () => requestAnimationFrame(update));
}
function selectAppTab(active) {
  const selectedTab = active === 'wishlist' && document.querySelector('.tabbar [data-tab="wishlist"]')?.hidden ? 'trade' : active;
  $$('.tabbar a').forEach(a => {
    const current = (a.dataset.tab || a.getAttribute('href')) === selectedTab;
    a.classList.toggle('active', current);
    if (current) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  if (window.lucide) lucide.createIcons();
}
/* ---- 未読メッセージ（下のタブ「メッセージ」のバッジ） ----
   どの画面からでも新着に気づけるよう、未読の合計だけを軽い API で確かめる。
   トレード・メッセージ画面を開いている間は trade.js が setTradeUnread で直接更新する。 */
let tradeUnreadTimer = null;
let tradeUnreadAt = 0;
function setTradeUnread(count) {
  const tab = document.querySelector('.tabbar a[data-tab="messages"]');
  if (!tab) return;
  let badge = tab.querySelector('.tab-badge');
  if (!count) { badge?.remove(); tab.setAttribute('aria-label', 'メッセージ'); return; }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'tab-badge';
    badge.setAttribute('aria-hidden', 'true');
    tab.append(badge);
  }
  badge.textContent = count > 99 ? '99+' : String(count);
  tab.setAttribute('aria-label', `メッセージ、未読${count}件`);
}
/* ============ メッセージの鍵 ============
   鍵（ECDH P-256）は利用者ごとにサーバーが作り、サーバーの秘密で暗号化して保管している。
   ログインした本人にだけ秘密鍵が渡る（action=chat_private）ので、どの端末でもログインすれば
   同じ鍵で過去の会話まで読める。端末では取り出せない CryptoKey にしてメモリにだけ持つ。
   以前の作りで端末に残した鍵（IndexedDB 'sakura-trade-keys'）があれば、古い会話を読むためにだけ使う。 */
const CHAT_KEY_DB = 'sakura-trade-keys';
function chatKeyStore(mode, fn) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no_idb')); return; }
    const open = indexedDB.open(CHAT_KEY_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('k');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('k', mode);
      const request = fn(tx.objectStore('k'));
      tx.oncomplete = () => { open.result.close(); resolve(request?.result); };
      tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}
const chatB64u = bytes => b64e(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const chatBytes = text => b64d(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
const CHAT_CURVE = { name: 'ECDH', namedCurve: 'P-256' };
async function previousChatKeys(uid) {
  try {
    const [cur, old] = await Promise.all([chatKeyStore('readonly', store => store.get('me:' + uid)), chatKeyStore('readonly', store => store.get('old:' + uid))]);
    return [...(Array.isArray(old) ? old : []), ...(cur ? [cur] : [])].filter(item => item?.priv && item?.pub);
  } catch { return []; }
}
async function resolveChatKey(uid) {
  if (state.user?.id !== uid) throw new Error('chat_account_changed');
  const { pub, pkcs8, user_id } = await api('api/trade.php?action=chat_private', { cache: 'no-store' });
  if (Number(user_id) !== Number(uid) || state.user?.id !== uid) throw new Error('chat_account_changed');
  const raw = chatBytes(pkcs8);
  try {
    const priv = await crypto.subtle.importKey('pkcs8', raw, CHAT_CURVE, false, ['deriveBits']);
    const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    const enc = new TextEncoder();
    const draftKey = await crypto.subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256', salt: enc.encode('sakura-draft:' + uid), info: enc.encode('local-draft-v2'),
    }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const keys = new Map((await previousChatKeys(uid)).map(item => [item.pub, item.priv]));
    keys.set(pub, priv);
    return { priv, pub, draftKey, account: true, keys };
  } finally { raw.fill(0); }
}
let chatKeyQueue = Promise.resolve();
let chatKeyCache = null;
/**
 * 自分の鍵 { priv, pub, keys } を用意する。server は API が返した my_key（{ pub }）。
 * 手元の鍵と同じならそのまま使い、undefined のときはサーバーから取り直す。
 */
function ensureChatKey(server) {
  if (!window.crypto?.subtle || !state.user) return Promise.reject(new Error('chat_unavailable'));
  const uid = state.user.id;
  const cached = chatKeyCache?.uid === uid ? chatKeyCache.key : null;
  if (cached && server !== undefined && (!server || server.pub === cached.pub)) return Promise.resolve(cached);
  const run = chatKeyQueue.then(() => resolveChatKey(uid)).then(key => {
    if (state.user?.id !== uid) throw new Error('chat_account_changed');
    chatKeyCache = { uid, key };
    return key;
  });
  chatKeyQueue = run.catch(() => {});
  return run;
}
/** 確認の間隔。省データ設定や遅い回線では倍にして、会場などの混んだ回線を圧迫しない */
function pollDelay(ms) {
  const connection = navigator.connection;
  const slow = connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType || '');
  return slow ? ms * 2 : ms;
}
async function refreshTradeUnread(force = false) {
  clearTimeout(tradeUnreadTimer);
  if (!state.user || typeof photosOffline !== 'undefined' && photosOffline) return;
  // トレード・メッセージ画面は自分でメッセージを確かめるので、そこでは二重に問い合わせない
  const onTrade = /\/(?:trade|messages)(?:\.html)?$/.test(location.pathname);
  const due = force || (!onTrade && Date.now() - tradeUnreadAt > 110000);
  if (due && !document.hidden && navigator.onLine !== false) {
    tradeUnreadAt = Date.now();
    try {
      const { unread } = await api('api/trade.php?action=unread', { cache: 'no-store' });
      setTradeUnread(unread || 0);
      syncPush().catch(() => {});
    } catch {}
  }
  // 画面を開いている間だけ、1分ごとに確かめる（裏にある間は止める）
  tradeUnreadTimer = setTimeout(refreshTradeUnread, pollDelay(120000));
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshTradeUnread(); });

/* ---- メッセージの通知（Web Push） ----
   通知に載るのは「〇〇さんからメッセージ」だけで、本文は載せない。
   iPhone / iPad はホーム画面に追加した櫻フォトでだけ通知を受け取れる（iOS 16.4 以降）。 */
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const pushNeedsInstall = () => /iP(hone|ad|od)/.test(navigator.userAgent)
  && !matchMedia('(display-mode: standalone)').matches && !navigator.standalone;
const pushKeyBytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function pushSubscription() {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration('./').catch(() => null);
  return registration ? registration.pushManager.getSubscription().catch(() => null) : null;
}
/** 'on' / 'off' / 'denied'（ブラウザで拒否済み）/ 'install'（ホーム画面への追加が必要）/ 'unsupported' */
async function pushState() {
  if (pushNeedsInstall()) return 'install';
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return Notification.permission === 'granted' && await pushSubscription() ? 'on' : 'off';
}
async function enablePush() {
  if (pushNeedsInstall()) throw Object.assign(new Error('push_install'), { code: 'push_install' });
  if (!pushSupported()) throw Object.assign(new Error('push_unsupported'), { code: 'push_unsupported' });
  // 許可の確認は、押した操作の直後に出す必要がある（Safari）ので、通信より先に呼ぶ
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw Object.assign(new Error('push_denied'), { code: 'push_denied' });
  await navigator.serviceWorker.register('offline-worker.js', { scope: './' });
  const registration = await navigator.serviceWorker.ready;
  const { public_key: publicKey } = await api('api/trade.php?action=push_key');
  let subscription = await registration.pushManager.getSubscription();
  // サーバーの鍵が替わっていたら登録し直す
  if (subscription && chatB64u(new Uint8Array(subscription.options.applicationServerKey)) !== publicKey) {
    await subscription.unsubscribe().catch(() => {});
    subscription = null;
  }
  subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pushKeyBytes(publicKey) });
  await post('api/trade.php', { action: 'push_subscribe', ...subscription.toJSON() });
  pushSynced = true;
}
async function disablePush() {
  const subscription = await pushSubscription();
  if (!subscription) return;
  await post('api/trade.php', { action: 'push_unsubscribe', endpoint: subscription.endpoint }).catch(() => {});
  await subscription.unsubscribe().catch(() => {});
}
/** 通知をオンにしている端末は、開くたびに1回だけ登録を送り直す（別の人がログインし直した・サーバー側で消えた場合の回復） */
let pushSynced = false;
async function syncPush() {
  if (pushSynced || !pushSupported() || Notification.permission !== 'granted') return;
  pushSynced = true;
  const subscription = await pushSubscription();
  if (subscription) await post('api/trade.php', { action: 'push_subscribe', ...subscription.toJSON() }).catch(() => {});
}
function pushErrorText(err) {
  return err?.code === 'push_install' ? 'iPhone・iPad では、Safari の共有メニューから「ホーム画面に追加」した櫻フォトで通知をオンにできます。'
    : err?.code === 'push_denied' ? '通知が許可されていません。端末やブラウザの設定で、このサイトの通知を許可してください。'
    : err?.code === 'push_unsupported' ? 'このブラウザは通知に対応していません。'
    : friendlyError(err);
}

async function doLogout() {
  try {
    if (state.user) {
      storageRemove('pv_trade_draft_' + state.user.id);
      storageRemove('pv_plan_draft_' + state.user.id);
    }
  } catch {}
  if (state.user) {
    // ログアウトした端末には、その人の通知を届けない
    await disablePush().catch(() => {});
    for (const key of addDraftKeys(state.user.id)) await idbDelete(key).catch(() => {});
    await idbDelete('trade-cache:' + state.user.id).catch(() => {});
    await idbDelete('pose-add-draft:' + state.user.id).catch(() => {});
    if (typeof discardOfflineCollection === 'function') await discardOfflineCollection(state.user.id);
    // 会話の鍵はログアウトしても端末に残す（利用者ごとに分けて保存している）。
    // 消すと、ほかに鍵を持つ端末が無い人は過去の会話を読めなくなるため。
    chatKeyCache = null;
  }
  try { localStorage.removeItem('pv_signed_in'); } catch {}
  if (state.accountMode) {
    await fetch('../account/api.php?action=auth_logout', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  } else {
    await post('api/auth.php', { action: 'logout' });
  }
  location.href = './';
}
