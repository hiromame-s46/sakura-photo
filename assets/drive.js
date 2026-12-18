'use strict';

const driveEndpoint = 'api/drive.php?action=';
let driveOwner;
let driveConnected = false;
let driveDialog;
let driveDialogResolve;
let stopDriveAuthorization;

function hasPhotoDrive() { return driveConnected && driveOwner === state.user?.id && !photosOffline; }

function setPhotoDriveConnected(connected) {
  driveOwner = state.user?.id;
  driveConnected = connected;
  driveStatusKnown = true;
  photoDriveStatus();
  document.dispatchEvent(new Event('photo-drive-change'));
}

let driveStatusKnown = false;
let driveBackupAt = null;
function photoDriveStatus() {
  const node = $('#st-drive-state');
  if (node) node.textContent = driveStatusKnown ? (hasPhotoDrive() ? '接続済み' : '未接続') : '確認中…';
  const button = $('#st-drive-disconnect');
  if (button) button.classList.toggle('hidden', !hasPhotoDrive());
  const backup = $('#st-backup');
  if (backup) backup.classList.toggle('hidden', !hasPhotoDrive());
  $('#st-backup-note')?.classList.toggle('hidden', !hasPhotoDrive());
  const backupState = $('#st-backup-state');
  if (backupState) backupState.textContent = driveBackupAt ? formatBackupTime(driveBackupAt) : '未作成';
}

function formatBackupTime(at) {
  const date = new Date(at * 1000);
  if (Number.isNaN(date.getTime())) return '未作成';
  const today = new Date();
  const time = date.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === today.toDateString()) return '今日 ' + time;
  return date.toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }) + ' ' + time;
}

/* 所持枚数の自動バックアップ（Google Drive の 櫻フォト/所持枚数 に CSV を保存）。
   連携済みの利用者だけ、起動時と所持枚数を変えた後に少し待って依頼する。
   同じ内容は保存せず、間隔もサーバーが決める（retry_after 秒後にもう一度だけ依頼）。
   失敗しても使い勝手には関わらないため、知らせずに次の機会を待つ。 */
let driveBackupTimer = 0;
let driveBackupRunning = false;
let driveBackupAgain = false;
function schedulePhotoBackup(delay = 20000) {
  if (!hasPhotoDrive()) return;
  clearTimeout(driveBackupTimer);
  driveBackupTimer = setTimeout(() => { runPhotoBackup().catch(() => {}); }, Math.max(1000, delay));
}
async function runPhotoBackup(force = false) {
  if (!hasPhotoDrive()) return { status: 'not_connected' };
  if (driveBackupRunning && !force) { driveBackupAgain = true; return { status: 'busy' }; }
  const uid = state.user?.id;
  driveBackupRunning = true;
  try {
    // post()/api() はキャッシュを捨てるため、ここでは直接送る（一覧を取り直させない）
    const result = await fetchApi(driveEndpoint + 'backup', {
      method: 'POST', body: JSON.stringify({ force }), timeout: 60000,
    });
    if (uid !== state.user?.id) return result;
    if (result.at) { driveBackupAt = result.at; photoDriveStatus(); }
    if (result.status === 'pending' && result.retry_after > 0 && !force) {
      schedulePhotoBackup(result.retry_after * 1000 + 2000);
    }
    return result;
  } catch (err) {
    if (err?.data?.error === 'drive_required' && uid === state.user?.id) setPhotoDriveConnected(false);
    throw err;
  } finally {
    driveBackupRunning = false;
    if (driveBackupAgain) { driveBackupAgain = false; schedulePhotoBackup(); }
  }
}

async function getPhotoDriveStatus() {
  const uid = state.user?.id;
  const status = await api(driveEndpoint + 'status', { signal: AbortSignal.timeout(16000) });
  if (uid === state.user?.id) {
    driveBackupAt = status.backup_at || null;
    if (hasPhotoDrive() !== status.connected) setPhotoDriveConnected(status.connected);
    else photoDriveStatus();
  }
  return status;
}

async function connectDriveFromDialog() {
  const button = $('#drive-connect');
  const status = $('#drive-message');
  const popup = window.open('about:blank', '_blank', 'popup,width=520,height=680');
  if (!popup) {
    status.textContent = 'ポップアップを許可してから、もう一度接続してください。';
    return;
  }
  button.disabled = true;
  status.textContent = 'Googleの許可画面で接続してください。';
  const uid = state.user?.id;
  let oauthState;
  let verifying = false;
  let timer;
  let timeout;
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('sakura-photos-drive') : null;
  function stop() {
    clearInterval(timer);
    clearTimeout(timeout);
    window.removeEventListener('message', onMessage);
    channel?.close();
    if (stopDriveAuthorization === stop) stopDriveAuthorization = null;
  }
  function fail(message) {
    stop();
    if (!driveDialog.open) return;
    status.textContent = message;
    button.disabled = false;
  }
  async function verify(final = false) {
    if (verifying || stopDriveAuthorization !== stop || uid !== state.user?.id) return;
    verifying = true;
    try {
      const data = await getPhotoDriveStatus();
      if (stopDriveAuthorization !== stop || uid !== state.user?.id) return;
      if (!data.connected) {
        if (final) fail('Googleの許可画面が閉じられました。もう一度接続してください。');
        return;
      }
      stop();
      try { popup.close(); } catch {}
      driveDialog.close('connected');
      toast('Google Driveに接続しました', 'success');
    } catch {
      /* 通常の確認は次回で回復できる。許可画面が閉じた後の最後の確認で
         失敗した場合は、待ち続けずに再試行できる形で知らせる。 */
      if (final) fail('接続を確認できませんでした。もう一度お試しください。');
    }
    finally { verifying = false; }
  }
  function onMessage(event) {
    if (event.source === popup && event.origin === location.origin) handleResult(event.data);
  }
  function handleResult(result) {
    if (!oauthState || result?.type !== 'sakura-photos-drive' || result.state !== oauthState) return;
    if (result.connected) verify();
    else fail('接続を完了できませんでした。もう一度お試しください。');
  }
  stopDriveAuthorization = stop;
  window.addEventListener('message', onMessage);
  if (channel) channel.onmessage = event => handleResult(event.data);
  try {
    const { url } = await api(driveEndpoint + 'start', {
      method: 'POST', body: '{}', signal: AbortSignal.timeout(12000),
    });
    if (stopDriveAuthorization !== stop) { popup.close(); return; }
    oauthState = new URL(url).searchParams.get('state');
    popup.location.replace(url);
    timer = setInterval(() => {
      if (popup.closed) { if (!verifying) { clearInterval(timer); verify(true); } }
      else verify();
    }, 3000);
    timeout = setTimeout(() => fail('接続を確認できませんでした。もう一度お試しください。'), 180000);
  } catch (err) {
    popup.close();
    fail(friendlyError(err));
  }
}

function showPhotoDrivePrompt(required = false) {
  if (!driveDialog) {
    driveDialog = document.createElement('dialog');
    driveDialog.className = 'drive-popup';
    driveDialog.setAttribute('tabindex', '-1');
    driveDialog.setAttribute('aria-labelledby', 'drive-title');
    driveDialog.innerHTML = `
      <button type="button" class="dialog-close-x" id="drive-close-x" aria-label="閉じる"><svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
      <h2 id="drive-title">Google Driveに接続</h2>
      <p id="drive-explanation"></p>
      <p id="drive-message" class="muted" role="status"></p>
      <div class="drive-popup-actions">
        <button type="button" class="btn primary" id="drive-connect" title="Google Driveに接続する" disabled>
          <span class="drive-connect-icon"><img src="assets/brand/google-drive.png" alt="" width="20" height="20" decoding="async"></span>
          Google Driveに接続する
        </button>
        <button type="button" class="btn" id="drive-skip">あとで</button>
      </div>`;
    document.body.append(driveDialog);
    $('#drive-connect').addEventListener('click', connectDriveFromDialog);
    $('#drive-skip').addEventListener('click', () => driveDialog.close('skip'));
    $('#drive-close-x').addEventListener('click', () => driveDialog.close('skip'));
    driveDialog.addEventListener('close', () => {
      stopDriveAuthorization?.();
      const connected = driveDialog.returnValue === 'connected';
      if (!connected) {
        try { sessionStorage.setItem('pv_drive_dismissed_' + state.user.id, '1'); } catch {}
      }
      driveDialogResolve?.(connected);
      driveDialogResolve = null;
    });
  }
  if (driveDialog.open) return Promise.resolve(false);
  $('#drive-explanation').textContent = required
    ? '画像を保存するにはGoogle Driveへの接続が必要です。接続後はこの画面から登録を続けられます。'
    : '生写真の画像を自分のGoogle Driveに保存できます。一度接続すると、次回からも利用できます。';
  $('#drive-skip').textContent = required ? '保存画面に戻る' : '接続せずに続ける';
  const button = $('#drive-connect');
  const message = $('#drive-message');
  message.textContent = '接続を準備しています…';
  button.disabled = true;
  driveDialog.returnValue = '';
  driveDialog.showModal();
  driveDialog.focus({ preventScroll: true });
  getPhotoDriveStatus().then(({ configured, connected }) => {
    if (!driveDialog.open) return;
    if (connected) { driveDialog.close('connected'); return; }
    message.textContent = configured ? '' : '現在、Google Drive接続を利用できません。';
    button.disabled = !configured;
  }).catch(error => { if (driveDialog.open) message.textContent = friendlyError(error); });
  return new Promise(resolve => { driveDialogResolve = resolve; });
}

async function initPhotoDrive(canPrompt) {
  const uid = state.user.id;
  try {
    sessionStorage.removeItem('pv_drive_token_' + uid);
    sessionStorage.removeItem('pv_drive_folder_' + uid);
  } catch {}
  try {
    const { connected } = await getPhotoDriveStatus();
    if (uid !== state.user?.id) return;
    driveStatusKnown = true;
    if (hasPhotoDrive() !== connected) setPhotoDriveConnected(connected);
    else photoDriveStatus();
    // 接続案内は、画像保存が必要な場面か設定画面からだけ出す。
    if (connected) schedulePhotoBackup(8000);
  } catch {
    const node = $('#st-drive-state');
    if (node && uid === state.user?.id) node.textContent = '確認できません';
  }
}

async function requirePhotoDrive() {
  if (hasPhotoDrive()) return true;
  return showPhotoDrivePrompt(true);
}

async function disconnectPhotoDrive() {
  const uid = state.user?.id;
  await post(driveEndpoint + 'disconnect', {});
  if (uid !== state.user?.id) return;
  driveBackupAt = null;
  clearTimeout(driveBackupTimer);
  setPhotoDriveConnected(false);
  try { sessionStorage.setItem('pv_drive_dismissed_' + state.user.id, '1'); } catch {}
}

async function reserveDrivePhoto() {
  const { id } = await post(driveEndpoint + 'reserve', {});
  return id;
}

async function uploadDrivePhoto(id, blob, filename) {
  const body = new FormData();
  body.set('id', id);
  body.set('filename', filename);
  body.set('image', blob, 'photo');
  await api(driveEndpoint + 'upload', { method: 'POST', headers: { 'X-Photos-Drive-Upload': '1' }, body });
}

async function fetchDrivePhoto(id, size) {
  const uid = state.user?.id;
  // Image bytes never change for a given Drive file ID, so let the HTTP
  // cache keep them (the endpoint answers Cache-Control: private, immutable).
  // size === 'thumb' asks the endpoint for a small rendition for list views,
  // so list scrolling on mobile does not download every full-size original.
  const query = 'image&id=' + encodeURIComponent(id) + (size === 'thumb' ? '&size=thumb' : '');
  const response = await fetch(driveEndpoint + query, { signal: AbortSignal.timeout(size === 'thumb' ? 20000 : 60000) });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (data.error === 'drive_required' && uid === state.user?.id) setPhotoDriveConnected(false);
    throw new Error(data.error || 'drive_unavailable');
  }
  return response.blob();
}

/* 一覧サムネイルの共有キャッシュ。
   一覧は画面を開くたびに作り直すため、画面ごとに URL を捨てると、戻るたびに
   全サムネイルを取り直して少しずつ表示し直すことになる。画面をまたいで blob URL を
   保持し、戻ったときは即座に表示する。同じ画像の同時取得は1回にまとめる。
   古いものから解放して上限を保ち（512px の WebP で1件 30KB 前後）、
   利用者が替わったら全て捨てる。 */
const PHOTO_THUMB_LIMIT = 240;
const photoThumbs = { owner: undefined, urls: new Map(), pending: new Map() };
function photoThumbStore() {
  const owner = state.user?.id;
  if (photoThumbs.owner !== owner) {
    clearPhotoThumbs();
    photoThumbs.owner = owner;
  }
  return photoThumbs;
}
function clearPhotoThumbs() {
  for (const url of photoThumbs.urls.values()) URL.revokeObjectURL(url);
  photoThumbs.urls.clear();
  photoThumbs.pending.clear();
}
function cachedPhotoThumb(id) {
  const { urls } = photoThumbStore();
  const url = urls.get(id);
  if (!url) return null;
  urls.delete(id); // 最近使った順に並べ直す
  urls.set(id, url);
  return url;
}
function loadPhotoThumb(id) {
  const hit = cachedPhotoThumb(id);
  if (hit) return Promise.resolve(hit);
  const store = photoThumbStore();
  const owner = store.owner;
  let pending = store.pending.get(id);
  if (!pending) {
    // 電波が一瞬切れただけなら、少し待ってもう1回だけ取り直す（一覧の写真が欠けたままにならないように）
    pending = fetchDrivePhoto(id, 'thumb').catch(err => {
      if (!isTransientFetchError(err) || photoThumbs.owner !== owner) throw err;
      return retryPause(2).then(() => fetchDrivePhoto(id, 'thumb'));
    }).then(blob => {
      if (photoThumbs.owner !== owner) throw new Error('account_changed');
      const url = URL.createObjectURL(blob);
      store.urls.set(id, url);
      for (const [oldId, oldUrl] of store.urls) {
        if (store.urls.size <= PHOTO_THUMB_LIMIT) break;
        URL.revokeObjectURL(oldUrl);
        store.urls.delete(oldId);
      }
      return url;
    }).finally(() => {
      if (store.pending.get(id) === pending) store.pending.delete(id);
    });
    store.pending.set(id, pending);
  }
  return pending;
}
/* 表示できなかった URL は捨て、次の描画で取り直せるようにする */
function forgetPhotoThumb(id, url) {
  const { urls } = photoThumbStore();
  if (urls.get(id) !== url) return;
  URL.revokeObjectURL(url);
  urls.delete(id);
}
