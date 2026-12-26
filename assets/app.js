'use strict';

const appRoutes = {
  home: { title: '一覧', mount: 'mountHome' },
  wishlist: { title: '欲しい写真', mount: 'mountWishlist' },
  add: { title: '追加', mount: 'mountAdd' },
  trade: { title: 'トレード', mount: 'mountTrade' },
  // メッセージはトレード画面の仕組み（暗号化・交換予定）をそのまま使い、一覧の部分だけを隠して出す
  messages: { title: 'メッセージ', mount: 'mountTrade', template: 'trade' },
  settings: { title: '設定', mount: 'mountSettings' },
};
/* ルート別遅延読み込み: 画面ごとの JS は遷移時に読む。版数はここが正で、
   offline-worker.js の routeWarmAssets（軽い画面だけ）とそろえること。 */
const photoScanScript = 'assets/photo-scan.js?v=20261217-2';
const routeScripts = {
  home: ['assets/home.js?v=20261227-1'],
  wishlist: ['assets/wishlist.js?v=20261218-1'],
  add: [photoScanScript, 'assets/trade-import.js?v=20261216-9', 'assets/add.js?v=20261218-2'],
  // QR の読み取り部品（jsQR、約250KB）は、カメラで読み取るときだけ ensureJsQr() で読む
  trade: ['assets/trade-import.js?v=20261216-9', 'assets/vendor/qrcodejs/qrcode.min.js?v=20261210-1', 'assets/chat-crypto.js?v=20261214-14', 'assets/trade.js?v=20261227-1'],
  settings: ['assets/settings.js?v=20261218-1'],
};
routeScripts.messages = routeScripts.trade;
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
  if (window.lucide) lucide.createIcons();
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
    chatKeyCache = null;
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

function guideSeenKey() { return 'pv_guide_seen_' + state.user.id; }

// Decorative scenes share the print and flower symbols defined in the guide.
function guideScene(scene) {
  const print = (x, angle, color, motion) =>
    `<g transform="translate(${x} 76) rotate(${angle})"><g class="guide-print ${motion}" color="${color}"><use href="#guide-print"/></g></g>`;
  const pink = '#ed83ac', mint = '#62bcb6', violet = '#ab95df';
  const badge = '<g class="guide-badge"><circle r="18" fill="#d4477d" stroke="white" stroke-width="3"/><path d="M-7 0l5 5 9-10" fill="none" stroke="white" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></g>';
  const art = {
    collection: print(108,-16,mint,'fan-left') + print(212,16,violet,'fan-right') + print(160,0,pink,'rise'),
    scan: print(160,0,mint,'rise') + `
      <g fill="none" stroke="#975889" stroke-linecap="round" stroke-width="3">
        <path d="M111 32V18h14m70 0h14v14m0 86v14h-14m-70 0h-14v-14"/>
        <path class="guide-scan" d="M105 75h110" stroke="#d4477d"/>
      </g><g transform="translate(207 113)">${badge}</g>`,
    sharing: print(95,-8,pink,'rise') + print(226,8,pink,'rise') + `
      <path d="M144 75h32m-8-8 8 8-8 8" stroke="#d4477d" fill="none" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
      <g class="guide-transfer" color="${pink}"><use href="#guide-print" transform="scale(.46)"/></g>
      <g transform="translate(253 110)">${badge}</g>`,
    privacy: `<g class="guide-print rise">
      <path d="M160 18q24 15 47 17v34q0 39-47 61-47-22-47-61V35q23-2 47-17Z" fill="white"/>
      <path d="M160 27q20 12 39 15v27q0 33-39 52-39-19-39-52V42q19-3 39-15Z" fill="#8874ca"/>
      <path d="M147 68V56a13 13 0 0 1 26 0v12" stroke="white" stroke-width="6" fill="none"/>
      <rect x="138" y="63" width="44" height="33" rx="8" fill="white"/>
      <circle cx="160" cy="78" r="5" fill="#8874ca"/></g><g transform="translate(201 102)">${badge}</g>`,
    drive: print(122,-12,pink,'fan-left') + `<g class="guide-print rise">
      <rect x="153" y="36" width="86" height="86" rx="23" fill="white"/>
      <image href="assets/brand/google-drive.png" x="170" y="53" width="52" height="52"/></g>`,
    trade: print(86,-8,pink,'fan-right') + print(234,8,mint,'fan-left') + `
      <g class="guide-arrows" stroke="#d4477d" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" fill="none">
      <path d="M141 65h38l-9-9m9 29h-38l9 9"/></g>`,
    safety: `<g class="guide-print rise"><path d="M105 30h110q15 0 15 15v44q0 15-15 15h-72l-24 18v-18h-14q-15 0-15-15V45q0-15 15-15" fill="white"/>
      <g fill="#df6696"><circle cx="135" cy="67" r="6"/><circle cx="160" cy="67" r="6"/><circle cx="185" cy="67" r="6"/></g></g><g transform="translate(222 98)">${badge}</g>`,
    ios: `<g class="guide-print rise"><rect x="122" y="10" width="76" height="130" rx="17" fill="#453955"/>
      <rect x="126" y="14" width="68" height="122" rx="14" fill="#fff6f9"/>
      <path d="M150 21h20m-20 108h20" stroke="#453955" stroke-width="4" stroke-linecap="round"/>
      <image href="assets/brand/sakuraphoto-icon-90.png" x="138" y="51" width="44" height="44"/></g><g transform="translate(200 95)">${badge}</g>`,
  };
  return `<svg viewBox="0 0 320 150" aria-hidden="true">
    <g class="guide-glints"><use href="#guide-star" x="53" y="39"/><use href="#guide-star" x="269" y="99"/>
    <use href="#guide-bloom" transform="translate(257 30) scale(.42)" fill="#ed94b6"/>
    <use href="#guide-bloom" transform="translate(61 119) scale(.3)" fill="#ab95df"/></g>
    ${art[scene]}</svg>`;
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
    const icon = appNav.querySelector('[data-tab="' + (button.dataset.layout === 'collection' ? 'wishlist' : 'trade') + '"] svg');
    button.prepend(icon.cloneNode(true));
    button.onclick = () => {
      if (!storageSet(layoutKey(), button.dataset.layout)) toast('この端末では設定を保存できません');
      updateLayout(currentView.name);
      onChange?.();
    };
  }
  updateLayout(currentView.name);
}

function openPhotoGuide() {
  const dialog = $('#photo-guide');
  if (dialog.open || !state.user) return;
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const allSteps = [
    ['collection', '櫻フォトへようこそ', 'どちらをよく使いますか？',
      '下のタブに表示する項目を選べます。',
      'あとから「設定」で切り替えられます。所持を登録しても募集は公開されません。'],
    ['scan', '写真の追加', '撮って、枚数を入力',
      '「追加」で生写真を撮ると、名前や衣装を読み取ります。結果を確認して、ポーズごとに枚数を入力します。',
      '撮影なしでも大丈夫。「カタログから選ぶ」で枚数だけ登録できます。'],
    ['trade', 'トレード', '交換相手を探そう',
      '譲る写真と欲しい写真を選んで募集します。3枚あるなら、1枚残して2枚だけ譲れます。',
      '相手と「メッセージ」で相談し、会場ではQRコードで交換。最後にお互いの写真と枚数を確認します。'],
    ['drive', '画像の保存', '画像も一緒に残そう',
      'Google Driveに接続すると、撮った画像を自分のDriveに保存できます。',
      '枚数だけなら接続は不要です。あとから「設定」でも接続できます。'],
    ['sharing', '画像の共有', '共有するとどうなる？',
      '「画像を掲載」を押すと、あなたのDriveから譲る写真を募集に表示します。募集を開いた人はその画像を見られます。',
      'QR交換後、相手は「受け取った画像を保存」で自分のDriveにコピーできます。元の画像はあなたのDriveに残ります。'],
    ['privacy', 'プライバシー', '画像の保存と読み取り',
      '枚数は櫻フォトに、画像は自分のDriveに保存します。募集に載せても、櫻フォトに画像は残りません。',
      '画像を暗号化してサーバーに送り、そこで元に戻して文字を読み取ります。'],
    ['safety', '安全な交換', '安心して交換するために',
      '募集に住所や電話番号は書かず、誰に見えるか確認しましょう。手渡しは人目のある場所で。',
      '不安なときはやり取りをやめましょう。チャット右上の「⋯」から通報やブロックができます。'],
  ];
  if (ios) allSteps.push(['ios', 'iPhone・iPad', installed ? 'ホーム画面に追加済みです' : 'ホーム画面に追加しよう',
    installed ? '次回もホーム画面のアイコンから開けます。'
      : 'アプリのように開けるので、ホーム画面への追加（PWA）がおすすめです。',
    installed ? '通知は「設定」→「メッセージの通知」でオンにできます。'
      : 'Safariで「共有」→「ホーム画面に追加」を選びます。「ウェブアプリとして開く」があればオンにして「追加」をタップ。']);
  const guideSteps = () => allSteps.filter(([scene]) => !collectionLayout() || !['trade', 'sharing', 'safety'].includes(scene));
  let steps = guideSteps();
  mountLayoutChoice($('#guide-layout'), () => {
    steps = guideSteps();
    draw();
  });
  const prev = $('#guide-prev');
  const next = $('#guide-next');
  const drive = $('#guide-drive');
  const body = $('.guide-body');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let index = 0;
  function draw(direction = 0) {
    const [scene, label, title, copy, tip] = steps[index];
    const connected = scene === 'drive' && hasPhotoDrive();
    $('#guide-layout').hidden = index !== 0;
    $('#guide-progress').max = steps.length;
    $('#guide-progress').value = index + 1;
    $('.guide-step').textContent = (index + 1) + ' / ' + steps.length + '　' + label;
    $('.guide-art').innerHTML = guideScene(scene);
    $('#guide-title').textContent = connected ? 'Google Driveに接続済みです' : title;
    $('#guide-copy').textContent = connected ? '自分のGoogle Driveに画像を保存できます。' : copy;
    $('#guide-tip').textContent = connected ? '接続の確認や解除は「設定」→「Google Drive」から。' : tip;
    $('#guide-privacy').classList.toggle('hidden', scene !== 'privacy');
    const offerDrive = scene === 'drive' && !connected && !photosOffline;
    drive.classList.toggle('hidden', !offerDrive);
    next.classList.toggle('primary', !offerDrive);
    $('#guide-swipe').classList.toggle('hidden', index !== 0);
    dialog.dataset.scene = scene;
    prev.classList.toggle('hidden', index === 0);
    next.textContent = index === steps.length - 1 ? '完了' : offerDrive ? 'あとで' : '次へ';
    body.scrollTop = 0;
    if (direction && !reduced.matches) {
      body.animate([{ opacity: .25, transform: 'translateX(' + direction * 18 + 'px)' }, { opacity: 1, transform: 'none' }], { duration: 250, easing: 'ease-out' });
    }
    if (direction && dialog.open) $('#guide-title').focus({ preventScroll: true });
  }
  $('#guide-close').onclick = () => dialog.close();
  function move(delta) {
    if (index + delta < 0 || index + delta >= steps.length) return;
    index += delta;
    draw(delta);
  }
  prev.onclick = () => move(-1);
  next.onclick = () => index === steps.length - 1 ? dialog.close() : move(1);

  // Keep vertical scrolling and pinch zoom native. Swiping never closes the guide.
  let start;
  function resetSwipe() {
    start = null;
    body.style.removeProperty('transform');
  }
  body.onpointerdown = event => {
    resetSwipe();
    if (!event.isPrimary || event.button !== 0 || event.target.closest('a, button')) return;
    start = { id: event.pointerId, x: event.clientX, y: event.clientY };
    body.setPointerCapture(event.pointerId);
  };
  body.onpointermove = event => {
    if (event.pointerId !== start?.id) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) return resetSwipe();
    if (!reduced.matches && Math.abs(dx) > 8) {
      body.style.transform = 'translateX(' + Math.max(-42, Math.min(42, dx * .3)) + 'px)';
    }
  };
  body.onpointerup = event => {
    if (event.pointerId !== start?.id) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    resetSwipe();
    if (Math.abs(dx) >= 45 && Math.abs(dx) > Math.abs(dy) * 1.5) move(dx < 0 ? 1 : -1);
  };
  body.onpointercancel = body.onlostpointercapture = resetSwipe;
  drive.onclick = async () => {
    await showPhotoDrivePrompt();
    if (dialog.open && steps[index][0] === 'drive') draw();
  };
  const updateDrive = () => { if (steps[index][0] === 'drive' && !driveDialog?.open) draw(); };
  document.addEventListener('photo-drive-change', updateDrive);
  dialog.addEventListener('close', () => {
    resetSwipe();
    document.removeEventListener('photo-drive-change', updateDrive);
  }, { once: true });
  draw();
  dialog.showModal();
  $('#guide-title').focus({ preventScroll: true });
  storageSet(guideSeenKey(), '1');
}

function maybeShowPhotoGuide() {
  if (photosOffline || !state.user || document.querySelector('dialog[open]')) return;
  if (!storageGet(guideSeenKey()) && !storageGet('pv_lp_seen')) openPhotoGuide();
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

function showAppChrome(name, { guest = false, offline = false } = {}) {
  if (!guest) {
    updateLayout(name);
    if (name === 'settings' && $('#settings-layout')) mountLayoutChoice($('#settings-layout'));
  }
  appHeader.classList.remove('hidden');
  appHeader.querySelector('.brand').href = guest ? './' : 'home';
  appHeader.querySelector('.acct-btn').classList.toggle('hidden', guest);
  appNav.classList.toggle('hidden', guest);
  document.body.classList.toggle('has-tabbar', !guest);
  initMobileKeyboard();
  document.body.classList.remove('gated');
  if (!guest && !offline) renderAccountIcon();
  if (!guest) syncOutboxNow(); // 端末に積んだ変更の件数表示と、通信できていれば送信
}

document.addEventListener('click', event => {
  if (event.target.closest('#sync-pill')) syncOutboxNow(true);
});

async function renderAppRoute(url, { discard = false, restore = false } = {}) {
  // 以前の通知・リンク（trade?thread=）は、メッセージタブの会話へ読み替える
  if (photoRoute(url) === 'trade' && url.searchParams.has('thread')) {
    const thread = url.searchParams.get('thread');
    url = new URL('messages', appBase);
    url.searchParams.set('thread', thread);
    history.replaceState(history.state, '', url);
  }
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
    if (!shared) refreshTradeUnread();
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
  const entry = url.pathname === appBase.pathname ? url.searchParams.get('view') : null;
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
  await loadPhotoScript('assets/lp.js?v=20261214-13');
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
