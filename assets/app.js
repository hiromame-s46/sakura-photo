'use strict';

const appRoutes = {
  home: { title: '一覧', mount: 'mountHome' },
  wishlist: { title: '欲しい写真', mount: 'mountWishlist' },
  add: { title: '追加', mount: 'mountAdd' },
  trade: { title: 'トレード', mount: 'mountTrade' },
  settings: { title: '設定', mount: 'mountSettings' },
};
/* ルート別遅延読み込み: 画面ごとの JS は遷移時に読む。版数はここが正で、
   offline-worker.js の routeWarmAssets（軽い画面だけ）とそろえること。 */
const photoScanScript = 'assets/photo-scan.js?v=20261217-2';
const routeScripts = {
  home: ['assets/home.js?v=20261228-1'],
  wishlist: ['assets/wishlist.js?v=20261228-1'],
  add: [photoScanScript, 'assets/trade-import.js?v=20261216-9', 'assets/add.js?v=20261228-1'],
  // QR の読み取り部品（jsQR、約250KB）は、カメラで読み取るときだけ ensureJsQr() で読む
  trade: ['assets/trade-import.js?v=20261216-9', 'assets/vendor/qrcodejs/qrcode.min.js?v=20261210-1', 'assets/trade.js?v=20261228-1'],
  settings: ['assets/settings.js?v=20261228-1'],
};
const appOutlet = $('#app-view');
const appHeader = $('.app-header');
const appNav = $('.bottom-tabbar');
const navActions = $('#photo-nav-actions');
const navPrimary = $('#photo-action-primary');
const navCancel = $('#photo-action-cancel');
const appBase = new URL('.', location.href);
const addViews = new Map();
let currentView;
let routeSequence = 0;
let authRequest;
let driveAccount;
let appAccount;
const scrollPositions = new Map();
let currentActions;

function setAppActions(actions) {
  currentActions = actions;
  navActions.hidden = !actions;
  appNav.toggleAttribute('data-contextual', Boolean(actions));
  appNav.setAttribute('aria-label', actions ? '写真の追加操作' : 'メイン');
  appNav.querySelectorAll('.tab-btn').forEach(tab => { tab.inert = Boolean(actions); });
  if (!actions) return;
  navPrimary.querySelector('span').textContent = actions.label;
  navPrimary.disabled = actions.disabled;
  navPrimary.classList.toggle('photo-nav-save', Boolean(actions.save));
  navCancel.setAttribute('aria-label', actions.cancelLabel);
}

navCancel.addEventListener('click', () => currentActions?.cancel());
navPrimary.addEventListener('click', () => currentActions?.primary());

function photoRoute(url) {
  const path = url.pathname.slice(appBase.pathname.length).replace(/\.html$/, '');
  if (url.origin === appBase.origin && url.pathname.startsWith(appBase.pathname) && path === 'messages') return 'trade';
  return url.origin === appBase.origin && url.pathname.startsWith(appBase.pathname) && Object.hasOwn(appRoutes, path)
    ? path : null;
}

// The entry URL also works while an older server rewrite is still serving legacy paths.
function photoEntryHref(destination) {
  const url = new URL(destination, appBase);
  const name = photoRoute(url);
  if (!name || url.origin !== appBase.origin) return destination;
  const entry = new URL(appBase);
  entry.search = url.search;
  entry.searchParams.set('view', name);
  entry.hash = url.hash;
  return entry.href;
}

function refreshPhotoIcons() {
  photoIcons.refresh();
}

const loadedPhotoScripts = new Map();
function loadPhotoScript(src) {
  if (!loadedPhotoScripts.has(src)) {
    loadedPhotoScripts.set(src, new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = false; // 依存順に実行する
      script.onload = resolve;
      script.onerror = () => { loadedPhotoScripts.delete(src); reject(new Error('script_load_failed')); };
      document.head.append(script);
    }));
  }
  const loading = loadedPhotoScripts.get(src);
  // 止まった接続では load/error のどちらも来ないため、待ちに上限を付ける。
  // 上限を超えても元の読み込みは捨てない（遅れて届いた script を再試行で
  // 二重に実行しないため）。届いていれば次の呼び出しですぐ使える。
  let timer;
  return Promise.race([
    loading,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('script_load_failed')), 30000);
    }),
  ]).finally(() => clearTimeout(timer));
}
function loadRouteScripts(name) {
  return Promise.all((routeScripts[name] || []).map(loadPhotoScript));
}
/* home / trade は画像変換のときだけ photo-scan が要るので、その場で読む */
function ensurePhotoScan() {
  return loadPhotoScript(photoScanScript);
}
/* QR の読み取り部品。BarcodeDetector の無いブラウザ（iPhone の Safari など）で、
   アプリ内のカメラで櫻コードを読むときだけ使う。トレード画面の初回表示からは外し、
   読み取りを開いた時点で読む。 */
const jsQrScript = 'assets/vendor/jsqr/jsQR.js?v=20261214-1';
function ensureJsQr() {
  return loadPhotoScript(jsQrScript);
}
/* 会場では電波が弱く、その場で読み込めないことがある。トレード画面が落ち着いたあと、
   必要なブラウザでだけ低優先で取得して SW のキャッシュに入れておく（実行はしない）。
   link rel=prefetch は Safari が対応していないため fetch で取る。省データ・低速回線では取らない。 */
let jsQrWarmed = false;
function warmJsQr() {
  if (jsQrWarmed || 'BarcodeDetector' in window || connectionIsConstrained()) return;
  jsQrWarmed = true;
  const run = () => fetch(jsQrScript, { priority: 'low' }).catch(() => { jsQrWarmed = false; });
  setTimeout(() => {
    if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 5000 });
    else run();
  }, 4000);
}
/* 省データ設定や低速回線か。SW の precache 範囲と画面 JS の先読みの両方で使う。
   navigator.connection が無い環境（Safari 等）では判定できないため通常扱いにする。 */
function connectionIsConstrained() {
  const connection = navigator.connection;
  return Boolean(connection && (connection.saveData || /(^|-)2g$/.test(connection.effectiveType || '')));
}
/* 初回表示が落ち着いたら、軽い画面だけを低優先で先読みして遷移の待ちを消す。
   重い画面（add / trade）と photo-scan は先読みせず、タブに触れた時点の
   読み込み（warmRoute）か遷移時の取得で足りる。取得後は SW がキャッシュする。
   省データ設定や低速回線では先読みしない。 */
const lightRouteScripts = [routeScripts.home, routeScripts.wishlist, routeScripts.settings];
let routePrefetchDone = false;
function prefetchRouteScripts() {
  if (routePrefetchDone) return;
  routePrefetchDone = true;
  if (connectionIsConstrained()) return;
  const run = () => {
    for (const scripts of lightRouteScripts) {
      for (const src of scripts) {
        if (loadedPhotoScripts.has(src)) continue;
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = 'script';
        link.href = src;
        document.head.append(link);
      }
    }
  };
  setTimeout(() => {
    if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 4000 });
    else run();
  }, 6000);
}

let authCheckedAt = 0;
/* 前回ログインしていた端末では、ログイン確認・画面 JS の読み込みと同時に一覧の取得も始める
   （直列だった「確認 → JS → 一覧」の往復を1回分に縮める）。取得は api() の共有キャッシュに入り、
   画面側の同じ取得はそれを待つだけになる。ログインが切れていれば 401 で捨てられる。 */
const routeData = {
  home: ['api/holdings.php?action=list'],
  wishlist: ['api/wishlist.php'],
  trade: ['api/trade.php', 'api/holdings.php?action=list', 'api/wishlist.php', 'api/trade.php?action=plans'],
};
function prefetchRouteData(name, shared) {
  if (shared || !routeData[name] || connectionIsConstrained() && !navigator.onLine) return;
  let signedIn = false;
  try { signedIn = localStorage.getItem('pv_signed_in') === '1'; } catch {}
  if (!signedIn && !state.user) return;
  for (const path of routeData[name]) api(path).catch(() => {});
}

function checkAppSession(force = false) {
  // タブ切替のたびに認証確認を直列で待たないよう、30秒だけ結果を使い回す
  if (!force && !authRequest && Date.now() - authCheckedAt < 30000) return Promise.resolve();
  authRequest ||= fetchMe()
    .then(me => { state.inviteOnly = !!me.invite_only; authCheckedAt = Date.now(); return me; })
    .finally(() => { authRequest = null; });
  return authRequest;
}

function updateAppAccount(id) {
  if (appAccount !== undefined && appAccount !== id) {
    for (const view of addViews.values()) view.dispose();
    driveConnected = false;
    driveOwner = undefined;
    driveAccount = null;
  }
  appAccount = id;
}

function createAppView(name, url, key) {
  const root = document.createElement('div');
  root.className = 'photos-view';
  root.append($('#page-' + (appRoutes[name].template || name)).content.cloneNode(true));
  const lifetime = new AbortController();
  const view = {
    name, key, root,
    params: url.searchParams,
    signal: lifetime.signal,
    $: selector => $(selector, root),
    $$: selector => $$(selector, root),
    active: () => view === currentView,
    toast: (...args) => { if (view.active()) toast(...args); },
    showError: msg => { if (view.active()) showPageError(msg); },
    setActions: actions => { if (view.active()) setAppActions(actions); },
    navigate: (destination, options) => { if (view.active()) navigatePhotos(destination, options); },
    dispose: () => {
      lifetime.abort();
      if (addViews.get(key) === view) addViews.delete(key);
    },
  };
  return view;
}

function leaveAppView(discard) {
  if (!currentView) return;
  const view = currentView;
  scrollPositions.set(view.entry, window.scrollY);
  view.leave?.();
  view.$$('dialog[open]').forEach(dialog => dialog.close());
  if (discard || addViews.get(view.key) !== view) view.dispose();
  currentView = null;
  setAppActions(null);
  closeConfirm(false);
  hideFullLoading();
  $('#tenkey').classList.add('hidden');
  tenkeyCb = null;
  if (driveDialog?.open) driveDialog.close('navigation');
  if ($('#photo-guide').open) $('#photo-guide').close();
  document.body.classList.remove('keyboard-open', 'collection-readonly');
  document.body.style.overflow = '';
}

function layoutKey() { return 'pv_layout_' + state.user.id; }
function collectionLayout() { return state.user && storageGet(layoutKey()) === 'collection'; }

function updateLayout(name) {
  const collection = collectionLayout() && name !== 'trade';
  appNav.querySelector('[data-tab="wishlist"]').hidden = !collection;
  appNav.querySelector('[data-tab="trade"]').hidden = collection;
  selectAppTab(name);
  for (const button of document.querySelectorAll('.layout-choice button')) {
    button.setAttribute('aria-pressed', String((button.dataset.layout === 'collection') === Boolean(collectionLayout())));
  }
}

function mountLayoutChoice(host, onChange) {
  host.replaceChildren($('#layout-choice').content.cloneNode(true));
  for (const button of host.querySelectorAll('button')) {
    button.prepend(photoIcons.create(button.dataset.layout === 'collection' ? 'heart' : 'arrow-left-right'));
    button.onclick = () => {
      if (!storageSet(layoutKey(), button.dataset.layout)) toast('この端末では設定を保存できません');
      updateLayout(currentView.name);
      onChange?.();
    };
  }
  updateLayout(currentView.name);
}

function showAppChrome(name, { guest = false, offline = false } = {}) {
  appHeader.classList.remove('hidden');
  appHeader.querySelector('.brand').href = guest ? './' : 'home';
  appHeader.querySelector('.acct-btn').classList.toggle('hidden', guest);
  appNav.classList.toggle('hidden', guest);
  document.body.classList.toggle('has-tabbar', !guest);
  initMobileKeyboard();
  document.body.classList.remove('gated');
  if (!guest && !offline) renderAccountIcon();
  if (!guest) {
    updateLayout(name);
    if (name === 'settings' && $('#settings-layout')) mountLayoutChoice($('#settings-layout'));
  }
  if (!guest) syncOutboxNow(); // 端末に積んだ変更の件数表示と、通信できていれば送信
}

document.addEventListener('click', event => {
  if (event.target.closest('#sync-pill')) syncOutboxNow(true);
});

async function renderAppRoute(url, { discard = false, restore = false } = {}) {
  const name = photoRoute(url);
  if (!name) return;
  const version = ++routeSequence;
  const entry = history.state?.photoEntry;
  const key = url.pathname + url.search;
  // 共有された募集と、櫻コードから開いた交換は、ログイン前でも見られる
  const shared = name === 'trade' && (url.searchParams.has('listing') || url.searchParams.has('exchange'));
  const keepAdd = name === 'add' && !url.searchParams.has('attach');
  leaveAppView(discard);
  document.title = appRoutes[name].title + ' | 櫻フォト';
  selectAppTab(name);
  const loading = document.createElement('main');
  loading.setAttribute('aria-busy', 'true');
  loading.innerHTML = '<div class="route-loading" role="status"><div class="fl-spinner"></div><p>読み込み中…</p></div>';
  appOutlet.replaceChildren(loading);
  window.scrollTo(0, 0);
  const scriptsReady = loadRouteScripts(name).then(() => null, err => err);
  prefetchRouteData(name, shared);
  try {
    await checkAppSession(name === 'settings');
    if (version !== routeSequence) return;
    photosOffline = false;
    updateAppAccount(state.user?.id ?? null);
    if (!state.user && (!shared || state.inviteOnly)) {
      rememberPvNext();
      location.replace('./?login=1');
      return;
    }
  } catch (err) {
    if (version !== routeSequence) return;
    if (shared) {
      state.user = null;
      photosOffline = false;
    } else if (!openOfflinePhotos(name, err)) {
      loading.replaceChildren();
      loading.removeAttribute('aria-busy');
      showAppChrome(name, { guest: !state.user, offline: true });
      if (!navigator.onLine) markPhotosOffline();
      showPageError(friendlyError(err));
      return;
    } else updateAppAccount(state.user.id);
  }
  const existing = keepAdd ? addViews.get(key) : null;
  const view = existing || createAppView(name, url, key);
  if (keepAdd) addViews.set(key, view);
  view.entry = entry;
  currentView = view;
  if (!existing) {
    view.root.setAttribute('aria-busy', 'true');
    view.root.inert = true;
  }
  appOutlet.replaceChildren(view.root);
  showAppChrome(name, { guest: !state.user, offline: photosOffline });
  initIosChrome(view);
  if (photosOffline) markPhotosOffline();
  const heading = view.$('h1') || view.$('h2');
  if (heading && !restore && appNav.contains(document.activeElement)) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  refreshPhotoIcons();
  if (state.user && !photosOffline && !shared && driveAccount !== state.user.id) {
    driveAccount = state.user.id;
    photoUploads.resume();
    initPhotoDrive(() => currentView && !(currentView.name === 'trade' && currentView.params.has('listing')));
  }
  try {
    if (!view.active()) return;
    const scriptError = await scriptsReady;
    if (scriptError) throw scriptError;
    if (!view.active()) return;
    if (existing) view.resume?.();
    else if (name === 'settings' && view.params.has('uploads')) await photoUploads.mount(view);
    else await globalThis[appRoutes[name].mount](view);
    if (view.active()) {
      view.root.removeAttribute('aria-busy');
      view.root.inert = false;
      initIosChrome(view);
      if (name === 'home' && !url.search) maybeShowPhotoGuide();
    }
    prefetchRouteScripts();
    if (view.active() && restore) window.scrollTo(0, scrollPositions.get(entry) || 0);
  } catch (err) {
    view.root.removeAttribute('aria-busy');
    view.root.inert = false;
    view.showError(friendlyError(err));
  }
}

/* iOS 形式のクローム: ラージタイトルが画面外に出たらナビバー中央に通常タイトルを出し、
   検索欄にはフォーカス／入力中に「キャンセル」を添える。 */
let navTitleObserver;
let navTitleMutationObserver;
let navScrollWired = false;
function visibleViewHeading(view) {
  return view.$$('.page-heading h1, h1').find(heading =>
    heading.getClientRects().length && getComputedStyle(heading).visibility !== 'hidden') || null;
}
function initIosChrome(view) {
  const titleEl = document.getElementById('nav-title');
  const syncTitle = () => {
    const heading = visibleViewHeading(view);
    navTitleObserver?.disconnect();
    appHeader.classList.remove('has-nav-title');
    if (titleEl) titleEl.textContent = heading ? heading.textContent.trim() : '';
    if (heading && titleEl && 'IntersectionObserver' in window) {
      navTitleObserver = new IntersectionObserver(entries => {
        appHeader.classList.toggle('has-nav-title', !entries[0].isIntersecting);
      }, { rootMargin: '-60px 0px 0px 0px' });
      navTitleObserver.observe(heading);
    }
  };
  syncTitle();
  navTitleMutationObserver?.disconnect();
  if ('MutationObserver' in window) {
    let queued = false;
    navTitleMutationObserver = new MutationObserver(() => {
      if (queued || !view.active()) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; if (view.active()) syncTitle(); });
    });
    navTitleMutationObserver.observe(view.root, {
      attributes: true, attributeFilter: ['class', 'hidden'], childList: true, characterData: true, subtree: true,
    });
  }
  if (!navScrollWired) {
    navScrollWired = true;
    let navScrolled = null;
    window.addEventListener('scroll', () => {
      const scrolled = window.scrollY > 8;
      if (scrolled === navScrolled) return;
      navScrolled = scrolled;
      appHeader.classList.toggle('is-scrolled', scrolled);
    }, { passive: true });
  }
  view.$$('.search-field').forEach(field => {
    if (field.dataset.cancelWired) return;
    field.dataset.cancelWired = '1';
    const input = field.querySelector('input');
    if (!input || !field.parentNode) return;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'search-cancel hidden';
    cancel.textContent = 'キャンセル';
    field.parentNode.insertBefore(cancel, field.nextSibling);
    const sync = () => cancel.classList.toggle('hidden', document.activeElement !== input && !input.value);
    input.addEventListener('focus', sync);
    input.addEventListener('input', sync);
    input.addEventListener('blur', () => setTimeout(sync, 0));
    cancel.addEventListener('click', () => {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.blur();
      sync();
    });
  });
}

function navigatePhotos(destination, { replace = false, discard = false } = {}) {
  const url = new URL(destination, location.href);
  if (!photoRoute(url)) { location.assign(url); return; }
  if (url.pathname === location.pathname && url.search === location.search && !discard && currentView) return;
  if (replace) history.replaceState({ photoEntry: uuid() }, '', url);
  else history.pushState({ photoEntry: uuid() }, '', url);
  renderAppRoute(url, { discard });
}

async function bootPhotos() {
  let url = new URL(location.href);
  const viewName = url.pathname === appBase.pathname ? url.searchParams.get('view') : null;
  const entry = viewName === 'messages' ? 'trade' : viewName;
  if (Object.hasOwn(appRoutes, entry)) {
    const requested = new URL(entry, appBase);
    url.searchParams.delete('view');
    requested.search = url.search;
    requested.hash = url.hash;
    history.replaceState(history.state, '', requested);
    url = requested;
  }
  if (photoRoute(url)) {
    if (!history.state?.photoEntry) history.replaceState({ photoEntry: uuid() }, '');
    history.scrollRestoration = 'manual';
    document.addEventListener('click', event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest('a[href]');
      if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
      const next = new URL(link.href);
      if (!photoRoute(next) || next.hash) return;
      event.preventDefault();
      navigatePhotos(next);
    });
    window.addEventListener('popstate', () => renderAppRoute(new URL(location.href), { restore: true }));
    // タブやリンクに触れた時点で遷移先の JS を読み始め、タップ完了までの待ちを減らす
    const warmRoute = event => {
      const link = event.target.closest?.('a[href]');
      if (!link) return;
      const name = photoRoute(new URL(link.href));
      if (name) loadRouteScripts(name).catch(() => {});
    };
    document.addEventListener('pointerover', warmRoute, { passive: true });
    document.addEventListener('pointerdown', warmRoute, { passive: true });
    document.addEventListener('focusin', warmRoute);
    await renderAppRoute(url);
    return;
  }

  appOutlet.append($('#page-welcome').content.cloneNode(true));
  await loadPhotoScript('../account/login-bridge.js?v=20261123-1').catch(() => {});
  await loadPhotoScript('assets/lp.js?v=20261228-1');
  refreshPhotoIcons();
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    /* 登録 URL は continuity.js の enableOfflinePhotos と同じ素の形にそろえる。
       クエリで省データを渡すと、登録のたびに別ワーカーとして install が走り直すため、
       判定結果は postMessage で渡す。install 側はシェルだけを入れるので、
       省データ・低速回線ではメッセージを送らなければ画面 JS は precache されない。
       オフライン保存を明示的に有効化済みの利用者は、その意思を優先して温める。 */
    navigator.serviceWorker.register('offline-worker.js', { scope: './' }).then(registration => {
      if (!registration) return;
      const offlineOptedIn = typeof offlineAccount === 'function' && (offlineAccount()?.until || 0) > Date.now();
      if (connectionIsConstrained() && !offlineOptedIn) return;
      const warm = worker => worker?.postMessage({ type: 'warm-routes' });
      const send = () => warm(registration.active || registration.waiting || registration.installing);
      if ('requestIdleCallback' in window) requestIdleCallback(send, { timeout: 4000 });
      else setTimeout(send, 0);
      // 新しいワーカーへ切り替わったら、新キャッシュ側でも軽い画面を温め直す
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        worker?.addEventListener('statechange', () => {
          if (worker.state === 'activated') warm(worker);
        });
      });
    }).catch(() => {});
  });
}
bootPhotos().catch(err => {
  document.body.classList.remove('gated');
  showPageError(friendlyError(err));
});
