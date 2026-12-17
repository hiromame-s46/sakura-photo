'use strict';

const offlineLeaseKey = 'pv_offline_account';
const offlineLifetime = 24 * 60 * 60 * 1000;
let photosOffline = false;

function offlineAccount() {
  try { return JSON.parse(localStorage.getItem(offlineLeaseKey) || 'null'); }
  catch { return null; }
}
function canKeepOffline() {
  const account = offlineAccount();
  return Boolean(state.user && account?.id === state.user.id && account.until > Date.now());
}
function updateOfflineAuthentication() {
  const saved = offlineAccount();
  if (!saved) return;
  if (state.user?.id === saved.id) {
    try { localStorage.setItem(offlineLeaseKey, JSON.stringify({ ...saved, until: Date.now() + offlineLifetime })); } catch {}
  } else discardOfflineCollection(saved.id);
}
async function discardOfflineCollection(id) {
  try {
    if (offlineAccount()?.id === id) localStorage.removeItem(offlineLeaseKey);
  } catch {}
  await Promise.allSettled(['holdings', 'wishlist'].map(key => idbDelete('offline:' + id + ':' + key)));
}
async function cachePhotoList(key, items, force = false) {
  if (!canKeepOffline() || (photosOffline && !force)) return;
  const accountId = state.user.id;
  const data = items.map(({ id, catalog_id, member_name, kind_name, pose, quantity, personal }) =>
    ({ id, catalog_id, member_name, kind_name, pose, quantity, ...(personal ? { personal } : {}) }));
  try { await idbSet('offline:' + accountId + ':' + key, { data, saved: Date.now() }); }
  catch { /* The online list remains available if browser storage is full. */ }
}
async function readOfflinePhotoList(key) {
  if (!canKeepOffline()) return null;
  try {
    const snapshot = await idbGet('offline:' + state.user.id + ':' + key);
    return snapshot?.saved > Date.now() - offlineLifetime ? snapshot : null;
  } catch { return null; }
}
function openOfflinePhotos(active, error) {
  // 通信の上限（止まった接続）で打ち切った場合も、つながらないのと同じに扱う
  const network = error instanceof TypeError || error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.status >= 500;
  if (!['home', 'wishlist', 'add', 'trade'].includes(active) || !network) return false;
  const account = offlineAccount();
  if (!account || account.until <= Date.now()) return false;
  state.user = { id: account.id, display_name: 'オフライン' };
  photosOffline = true;
  return true;
}
let offlineSnapshotSaved = null;
let connectionDropped = false;
let connectionBack = false;
function renderOfflineNotice() {
  const notice = $('#photo-offline-notice');
  if (!notice) return;
  if (photosOffline && connectionBack) {
    // 入力途中の内容を勝手に消さないよう、再読み込みは利用者の操作に任せる。
    const text = document.createElement('span');
    text.textContent = '通信が戻りました。再読み込みすると最新を表示できます。';
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.className = 'btn ghost photo-offline-reload';
    reload.textContent = '再読み込み';
    reload.addEventListener('click', () => location.reload());
    notice.replaceChildren(text, reload);
    return;
  }
  if (photosOffline) {
    notice.textContent = offlineSnapshotSaved
      ? 'オフライン表示（' + new Intl.DateTimeFormat('ja-JP', {
          timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
        }).format(offlineSnapshotSaved) + ' 保存）。更新には再接続が必要です。'
      : 'オフライン表示。更新・登録には再接続が必要です。';
    return;
  }
  notice.textContent = 'オフラインです。通信が戻るまで、更新・登録はできません。';
}
function ensureOfflineNotice() {
  if ($('#photo-offline-notice')) { renderOfflineNotice(); return; }
  const notice = document.createElement('p');
  notice.id = 'photo-offline-notice';
  notice.className = 'photo-offline-notice';
  notice.setAttribute('role', 'status');
  $('main')?.prepend(notice);
  renderOfflineNotice();
}
function markPhotosOffline() { ensureOfflineNotice(); }
function showOfflineSnapshotTime(saved) {
  offlineSnapshotSaved = saved;
  ensureOfflineNotice();
}
/* 途中で通信が切れた／戻った場合も、表示が実態から離れないようにする。
   オフライン表示で開いた画面は、戻っても保存済み表示のままなので再読み込みを案内する。 */
window.addEventListener('offline', () => {
  connectionBack = false;
  if (photosOffline) { ensureOfflineNotice(); return; }
  if (!state.user) return;
  connectionDropped = true;
  ensureOfflineNotice();
});
window.addEventListener('online', () => {
  if (photosOffline) { connectionBack = true; ensureOfflineNotice(); return; }
  if (!connectionDropped) return;
  connectionDropped = false;
  $('#photo-offline-notice')?.remove();
  toast('通信が戻りました。');
});

async function waitForOfflineWorker() {
  let timer;
  try {
    await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('オフライン表示の準備が完了しませんでした。')), 15000); }),
    ]);
  } finally { clearTimeout(timer); }
}
async function enableOfflinePhotos() {
  if (!('serviceWorker' in navigator)) throw new Error('このブラウザではオフライン保存を利用できません。');
  await navigator.serviceWorker.register('offline-worker.js', { scope: './' });
  await waitForOfflineWorker();
  const [owned, wanted] = await Promise.all([api('api/holdings.php?action=list'), api('api/wishlist.php')]);
  if (!storageSet(offlineLeaseKey, JSON.stringify({ id: state.user.id, until: Date.now() + offlineLifetime }))) {
    storageRemove(offlineLeaseKey);
    throw new Error('この端末に保存できないため、オフライン保存を利用できません。');
  }
  await Promise.all([cachePhotoList('holdings', owned.holdings), cachePhotoList('wishlist', wanted.items)]);
  if (!await readOfflinePhotoList('holdings') || !await readOfflinePhotoList('wishlist')) {
    await discardOfflineCollection(state.user.id);
    throw new Error('端末に所持・欲しい写真を保存できませんでした。');
  }
}

/* ============ 送信待ち（オフライン編集） ============
   会場で電波が不安定でも枚数を直せるよう、ポーズ単位の枚数変更を端末に積み、
   つながった時点で順に送る。同じポーズへの変更は 1 件にまとめ、最初の
   expected_quantity を保つ（サーバー側の競合検出をそのまま使う）。 */
const outboxEvents = new EventTarget();
let outboxCount = 0;
let outboxFlushing = null;
function outboxKey() { return 'outbox:' + (state.user?.id ?? offlineAccount()?.id ?? 'guest'); }
async function readOutbox() {
  try { return (await idbGet(outboxKey())) || []; } catch { return []; }
}
async function writeOutbox(list) {
  outboxCount = list.length;
  try { list.length ? await idbSet(outboxKey(), list) : await idbDelete(outboxKey()); } catch {}
  renderSyncPill();
}
function renderSyncPill() {
  const pill = document.getElementById('sync-pill');
  if (!pill) return;
  pill.classList.toggle('hidden', !outboxCount);
  pill.querySelector('b').textContent = outboxCount;
}
async function refreshOutboxCount() {
  outboxCount = (await readOutbox()).length;
  renderSyncPill();
  return outboxCount;
}
async function queuePoseQuantity({ member_name, kind_name, pose, quantity, expected_quantity }) {
  const list = await readOutbox();
  const at = list.findIndex(op => op.member_name === member_name && op.kind_name === kind_name && op.pose === pose);
  if (at >= 0) {
    list[at].quantity = quantity;
    if (list[at].expected_quantity === quantity) list.splice(at, 1); // 元に戻したので送る必要がない
  } else list.push({ member_name, kind_name, pose, quantity, expected_quantity, at: Date.now() });
  await writeOutbox(list);
}
/** 送れるだけ送る。通信できなければそこで止め、残りは次回に回す。 */
function flushOutbox() {
  if (outboxFlushing) return outboxFlushing;
  outboxFlushing = (async () => {
    let list = await readOutbox();
    const result = { sent: 0, conflicts: 0, pending: list.length };
    while (list.length && navigator.onLine !== false) {
      const op = list[0];
      try {
        await api('api/holdings.php', { method: 'POST', body: JSON.stringify({
          action: 'update_pose', member_name: op.member_name, kind_name: op.kind_name,
          pose: op.pose, quantity: op.quantity, expected_quantity: op.expected_quantity,
        }) });
        result.sent++;
      } catch (error) {
        if (error.data?.error === 'quantity_changed') result.conflicts++; // 別端末で変わっていた。上書きせず破棄して最新を見せる
        else if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) result.conflicts++;
        else break; // 通信不良・サーバー不調: 残して後で再送
      }
      list = list.slice(1);
      await writeOutbox(list);
    }
    result.pending = list.length;
    if (result.sent || result.conflicts) outboxEvents.dispatchEvent(new CustomEvent('flushed', { detail: result }));
    return result;
  })().finally(() => { outboxFlushing = null; });
  return outboxFlushing;
}
async function syncOutboxNow(manual = false) {
  if (!state.user || !(await refreshOutboxCount())) return;
  if (navigator.onLine === false) { if (manual) toast('オフラインです。電波が戻ったら自動で送信します。'); return; }
  const result = await flushOutbox();
  if (result.sent && !result.conflicts) toast(result.sent + '件の変更を同期しました', 'success');
  else if (result.conflicts) toast('別の端末で変更があった' + result.conflicts + '件は反映せず、最新の枚数を表示します。', 'error');
  else if (manual && result.pending) toast('まだ送れませんでした。電波の良い場所でもう一度お試しください。', 'error');
}
window.addEventListener('online', () => syncOutboxNow());
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncOutboxNow(); });
