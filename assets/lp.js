'use strict';
/* ログイン後はコレクションかログイン前の画面へ戻る。 */
function showLP(mode, inviteOnly = false) {
  document.body.classList.remove('gated');
  $('#lp-login').classList.toggle('hidden', mode !== 'guest');
  $('#lp-register').classList.toggle('hidden', mode !== 'guest');
  if (mode === 'guest' && !inviteOnly) loadTradePreview();
  $('#lp-invite').classList.toggle('hidden', !inviteOnly);
  $('#lp-back').classList.toggle('hidden', mode !== 'about');
  $('#lp-top-login').classList.toggle('hidden', mode !== 'guest');
  $('#lp-top-open').classList.toggle('hidden', mode === 'guest');
  window.scrollTo({ top: 0 });
  refreshIcons();
}
/* ログイン前に、いま募集中のトレードを少しだけ見せる（連絡先などはサーバーが伏せて返す） */
let previewLoaded = false;
async function loadTradePreview() {
  if (previewLoaded) return;
  previewLoaded = true;
  try {
    const board = await api('api/trade.php');
    const listings = (board.listings || []).slice(0, 3);
    if (!listings.length) return;
    const list = $('#lp-preview-list');
    const el = (tag, text, className) => {
      const node = document.createElement(tag);
      if (text) node.textContent = text;
      if (className) node.className = className;
      return node;
    };
    const members = cards => {
      const names = [...new Set(cards.map(card => card.member_name))];
      return names.slice(0, 2).join('・') + (names.length > 2 ? ` ほか${names.length - 2}人` : '');
    };
    for (const listing of listings) {
      const row = el('li', '', 'lp-preview-item');
      const avatar = el('span', '', 'lp-preview-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      renderAvatar(avatar, (listing.alias || '？').trim(), listing.icon);
      const body = el('div', '', 'lp-preview-body');
      const modes = (listing.modes?.length ? listing.modes : [listing.mode]).map(mode => mode === 'live' ? '手渡し' : '郵送');
      const head = el('p', '', 'lp-preview-head');
      head.append(el('strong', listing.alias), el('span', [...new Set(modes)].join('・') + (listing.event ? ' ・ ' + listing.event : '')));
      body.append(head);
      for (const [label, cards, cls] of [['譲', listing.give, 'give'], ['求', listing.want, 'want']]) {
        if (!cards?.length) continue;
        const line = el('p', '', 'lp-preview-line');
        line.append(el('span', label, 'lp-preview-badge ' + cls), el('span', members(cards) + ` ・ ${cards.length}種`));
        body.append(line);
      }
      row.append(avatar, body);
      list.append(row);
    }
    $('#lp-preview-count').textContent = board.total ? '全' + board.total + '件' : '';
    $('#lp-preview').classList.remove('hidden');
    refreshIcons();
  } catch { /* 一覧が読めなくても LP の他の部分はそのまま使える */ }
}
let loginOpener = null;
let loginSubmitting = false;
function openLoginModal() {
  const modal = $('#login-modal');
  loginOpener = document.activeElement;
  if (!modal.open) modal.showModal();
  refreshIcons();
  $('#login-user').focus({ preventScroll: true });
}
function closeLoginModal() {
  if (loginSubmitting) return;
  const modal = $('#login-modal');
  if (modal.open) modal.close();
}
function refreshIcons() { if (window.lucide) lucide.createIcons(); }
function nextDestination() { return photoEntryHref(takePvNext() || 'home'); }
refreshIcons();
window.addEventListener('load', refreshIcons);
$('#lp-login').addEventListener('click', openLoginModal);
$('#lp-top-login').addEventListener('click', openLoginModal);
$('#lp-top-open').addEventListener('click', () => { location.href = nextDestination(); });
$('#login-close').addEventListener('click', closeLoginModal);
$('#login-modal').addEventListener('click', e => { if (e.target.id === 'login-modal') closeLoginModal(); });
$('#login-modal').addEventListener('cancel', e => { if (loginSubmitting) e.preventDefault(); });
for (const id of ['#login-user', '#login-pass']) {
  $(id).addEventListener('input', () => {
    $(id).removeAttribute('aria-invalid');
    $('#login-error').textContent = '';
  });
}
$('#login-modal').addEventListener('close', () => {
  if (loginOpener && loginOpener.isConnected) loginOpener.focus({ preventScroll: true });
  loginOpener = null;
});
$('#lp-back').addEventListener('click', () => { location.href = nextDestination(); });

async function onLoggedIn() {
  try {
    await fetchMe();
    // 送信中は閉じない作りなので、ログインが通ったここでは送信中の印を外してから閉じる
    loginSubmitting = false;
    $('#login-close').disabled = false;
    closeLoginModal();
    location.href = nextDestination();
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}
// login-bridge.js（パスキー・Google）は window に投げるので window で受ける
window.addEventListener('account:login', e => {
  if (e.defaultPrevented) return; // bridge がリロードを止めた場合のみこちらで遷移
  onLoggedIn();
});
/* 本番は Buddies Account の共通ログイン（../account/access.js と同じ API）。
   login-bridge.js が fetch を包んでいるので、2段階認証（メール・パスキー）はその場でダイアログが出て、
   通れば ok として返ってくる。プロフィール未作成の人は bridge が Account の画面へ移す。 */
async function accountLogin(username, password) {
  let json;
  try {
    const response = await fetch('../account/api.php?action=auth_login', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, return: location.href }),
    });
    json = await response.json();
  } catch {
    throw Object.assign(new Error('通信できませんでした。入力内容は残っています。もう一度お試しください。'), { network: true });
  }
  if (json.ok && json.data?.registration_pending) { location.assign(json.data.account_url); await new Promise(() => {}); }
  if (!json.ok) throw Object.assign(new Error(json.error || 'ログインできませんでした。'), { status: 401, accountMessage: true });
}
$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  $('#login-error').textContent = '';
  const btn = $('#login-submit');
  loginSubmitting = true;
  $('#login-close').disabled = true;
  setBtnLoading(btn, true);
  try {
    if (state.accountMode) await accountLogin($('#login-user').value.trim(), $('#login-pass').value);
    else await post('api/auth.php', {
      action: 'login',
      username: $('#login-user').value, password: $('#login-pass').value,
    });
    await onLoggedIn();
  } catch (err) {
    const credentialError = err.status === 400 || err.status === 401 || err.status === 403;
    $('#login-error').textContent = err.accountMessage || err.network ? err.message
      : credentialError ? 'ログインに失敗しました。ユーザー名とパスワードを確認してください。'
      : 'ログインできませんでした。' + friendlyError(err);
    if (credentialError) {
      $('#login-pass').setAttribute('aria-invalid', 'true');
      $('#login-pass').setAttribute('aria-describedby', 'login-error');
      $('#login-pass').focus();
    }
  } finally {
    loginSubmitting = false;
    $('#login-close').disabled = false;
    setBtnLoading(btn, false);
  }
});

(async () => {
  try {
    const me = await fetchMe();
    const params = new URLSearchParams(location.search);
    if (!state.user) {
      showLP('guest', me.invite_only);
      if (params.get('login') === '1') openLoginModal();
      if (me.account_mode) $('#login-hint').textContent = 'Buddies アカウントでログインします。パスキー / Google ログインも利用できます。';
      return;
    }
    if (params.get('about') === '1') { showLP('about'); return; }
    location.href = nextDestination();
  } catch (err) {
    showLP('guest');
    toast(friendlyError(err), 'error');
  }
})();
