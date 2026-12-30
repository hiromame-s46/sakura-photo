'use strict';

// Keep private filters in memory only, scoped to this tab and history entry.
const tradeBoardReturns = new Map();

function mountTrade(view) {
  const { $, $$, root, active, signal, toast } = view;

  const tradeApi = 'api/trade.php';
  const tradeParams = view.params;
  const sharedToken = tradeParams.get('listing');
  const sharedView = sharedToken !== null;
  const detailView = sharedView && tradeParams.get('detail') === '1';
  const detailFromBoard = detailView && tradeParams.get('from') === 'board';
  let board = { own: null, listings: [], today: '' };
  let boardLoaded = false;
  // 募集の並び（member: メンバーごと / kind: 衣装ごと）。画面と画像書き出しで共有する
  let tradeViewMode = 'member';
  let stock = new Map();
  let wishes = new Map();
  let draft;
  let tradeEditorBaseline = '';
  let tradeWizardStep = 1;
  let tradeWizardActive = false;
  const tradeWizardMedia = window.matchMedia('(max-width: 899px)');
  const tradeStepNames = ['譲る写真', '求める写真', '受渡し方法', '公開設定'];
  let contactSave = Promise.resolve();
  const draftKey = 'pv_trade_draft_' + state.user?.id;
  const planDraftKey = 'pv_plan_draft_' + state.user?.id;
  function loadPlanDrafts() {
    try { return JSON.parse(storageGet(planDraftKey)) || {}; } catch { return {}; }
  }
  function storePlanDraft(key, data) {
    const all = loadPlanDrafts();
    if (data) all[key] = data;
    else delete all[key];
    storageSet(planDraftKey, JSON.stringify(all));
  }
  const editorFields = ['alias', 'contact', 'mode', 'note', 'date', 'event', 'visibility'];
  // 取引条件（Xの募集文でよく使われる決まり文句）。サーバーの $termKeys と同じ並び
  const TERM_LABELS = { rate: 'レート考慮', oneone: '1:1希望', bulk: 'まとめて交換歓迎', sleeve: 'スリーブ付き', sameday: '同日発送', tracked: '追跡あり発送' };
  const selectedTerms = () => $$('#edit-terms input:checked:not(:disabled)').map(input => input.value);
  const setTerms = terms => $$('#edit-terms input').forEach(input => { input.checked = (terms || []).includes(input.value); });
  const listingTerms = listing => (listing.terms || []).filter(key => TERM_LABELS[key]);
  const syncNoteCount = bindCharCount($('#edit-note'), $('#edit-note-count'));
  const syncImportCount = bindCharCount($('#import-text'), $('#import-text-count'));
  const listingModes = listing => listing.modes || [listing.mode];
  const listingDates = listing => listing.dates || (listing.date ? [listing.date] : []);
  const hasLive = listing => listingModes(listing).includes('live');
  // 公演日は「12/20(日)」の短い形で出す（年が今年と違うときだけ年を付ける）。値は日本時間の YYYY-MM-DD
  const shortDate = day => {
    const [y, m, d] = String(day).split('-').map(Number);
    if (!y || !m || !d) return String(day);
    const week = '日月火水木金土'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    const thisYear = Number((board?.today || '').slice(0, 4)) || new Date().getFullYear();
    return (y === thisYear ? '' : y + '/') + m + '/' + d + '(' + week + ')';
  };
  const dateLabel = listing => listingDates(listing).map(shortDate).join('・');
  const expired = listing => hasLive(listing) && !listingModes(listing).includes('mail') && listingDates(listing).every(day => day < board.today);
  const savedBoard = tradeBoardReturns.get(view.entry);
  const restored = savedBoard?.owner === state.user?.id ? savedBoard : null;
  const expandedListings = new Map(restored?.expanded);
  const filterIds = ['trade-mode', 'trade-date', 'trade-event-search', 'trade-find-give',
    'trade-find-want', 'trade-sort', 'trade-mutual', 'trade-mutual-only'];
  if (restored) {
    tradeViewMode = restored.mode;
    for (const [id, value] of restored.filters) {
      const field = $('#' + id);
      if (field.type === 'checkbox') field.checked = value;
      else field.value = value;
    }
    for (const mode of ['member', 'kind']) {
      $('#trade-view-' + mode).setAttribute('aria-pressed', String(mode === tradeViewMode));
    }
  }
  if (detailView && tradeBoardReturns.has(history.state?.tradeParent)) {
    root.addEventListener('click', event => {
      if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest('a[href]');
      if (!link || link.href !== $('#trade-detail-back').href) return;
      event.preventDefault();
      history.back();
    });
  }
  let wantSearchVersion = 0;
  let wantTimer;
  let loadVersion = 0;
  // 「⋯」ポップアップは外側タップと Esc で閉じる（Twitter と同じ挙動）。登録は一度だけ
  if (!document.__tradeMenuCloser) {
    document.__tradeMenuCloser = true;
    document.addEventListener('pointerdown', event => {
      document.querySelectorAll('.trade-card-menu[open]').forEach(menu => {
        if (!menu.contains(event.target)) menu.open = false;
      });
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      document.querySelectorAll('.trade-card-menu[open]').forEach(menu => {
        const hadFocus = menu.contains(document.activeElement);
        menu.open = false;
        // 閉じたメニュー内の項目にフォーカスが残ると行き先が消えるため、開いたボタンへ戻す
        if (hadFocus) menu.querySelector('summary')?.focus({ preventScroll: true });
      });
    });
    // 開くのは常に1件だけ（キーボードで次々開いて重ならないように）
    document.addEventListener('toggle', event => {
      const menu = event.target;
      if (!menu.classList?.contains('trade-card-menu') || !menu.open) return;
      document.querySelectorAll('.trade-card-menu[open]').forEach(other => { if (other !== menu) other.open = false; });
    }, true);
  }
  // トレード写真の保存操作を抑止する（右クリック・長押し・ドラッグ）。登録は一度だけ
  if (!document.__tradePhotoGuard) {
    document.__tradePhotoGuard = true;
    document.addEventListener('contextmenu', event => {
      if (!event.target.matches('.export-original') && event.target.closest('.trade-matrix-photo-btn, .photo-viewer')) event.preventDefault();
    });
    document.addEventListener('dragstart', event => {
      if (!event.target.matches('.export-original') && event.target.closest('.trade-matrix-photo, .photo-viewer-img')) event.preventDefault();
    });
  }

  function tradeElement(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function tradeButton(label, onClick, className = 'btn', icon) {
    const button = tradeElement('button', '', className);
    if (icon) button.append(photoIcons.create(icon));
    if (label) button.append(document.createTextNode(label));
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }
  function tradeDialogClose(dialog) {
    // ダイアログの閉じる操作は右上の ✕ に統一する
    const button = tradeElement('button', '', 'dialog-close-x');
    button.type = 'button';
    button.setAttribute('aria-label', '閉じる');
    button.append(photoIcons.create('x'));
    dialog.setAttribute('tabindex', '-1');
    button.addEventListener('click', () => dialog.close());
    return button;
  }
  function openPhotoViewer(src, alt, onClose, exported = false) {
    // 写真の拡大表示（サイト内のオーバーレイ。別タブで生画像は開かない）
    const dialog = tradeElement('dialog', '', 'photo-viewer');
    dialog.setAttribute('aria-label', alt || '写真の拡大表示');
    const image = tradeElement('img', '', 'photo-viewer-img');
    image.alt = alt || '';
    if (exported) image.classList.add('export-original');
    else image.draggable = false;
    image.addEventListener('error', () => {
      image.replaceWith(tradeElement('p', '写真を表示できませんでした。', 'photo-viewer-error'));
    }, { once: true });
    image.src = src;
    dialog.append(image, tradeDialogClose(dialog));
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => { dialog.remove(); if (onClose) onClose(); }, { once: true });
    root.append(dialog);
    dialog.showModal();
    dialog.focus({ preventScroll: true });
  }
  function listingImageUrl(listing, catalogId, kind) {
    // 募集画像は署名つき URL でのみ取得する（直リンクは期限切れで使えなくなる）
    const params = { action: 'listing_image', token: listing.token, catalog_id: catalogId, kind };
    if (listing.img_sig) {
      params.exp = listing.img_exp;
      params.sig = listing.img_sig;
    }
    return tradeApi + '?' + new URLSearchParams(params);
  }
  async function openTradePhotoViewer(listing, card) {
    // 拡大表示は blob で開き、DOM に再利用できる直リンクを残さない
    try {
      const response = await fetch(listingImageUrl(listing, card.catalog_id, 'full'), { cache: 'no-store', signal: AbortSignal.timeout(60000) });
      if (!response.ok) throw new Error('photo_view_failed');
      const url = URL.createObjectURL(await response.blob());
      openPhotoViewer(url, photoLabel(card), () => URL.revokeObjectURL(url));
    } catch {
      openPhotoViewer(listingImageUrl(listing, card.catalog_id, 'thumb'), photoLabel(card));
    }
  }
  function tradeLink(label, url, className = 'btn') {
    const link = tradeElement('a', label, className);
    link.href = url;
    return link;
  }
  function externalTradeLink(label, url, className) {
    const link = tradeLink(label, url, className);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }
  function photoLabel(card) {
    return [card.member_name, card.kind_name, card.pose].join(' ・ ');
  }
  function textMatches(text, query) {
    const source = normalizeJa(text).replace(/\s+/g, '');
    return normalizeJa(query).trim().split(/\s+/).every(term => source.includes(term));
  }
  function showTradeMessage(text, retry = false) {
    const feedback = $('#trade-feedback');
    feedback.replaceChildren(document.createTextNode(text));
    feedback.classList.toggle('has-retry', retry);
    if (retry) {
      const button = tradeButton('再試行', () => loadTrade(), 'btn', 'refresh-cw');
      feedback.append(button);
    }
  }
  function showTradeFormError(text, { reveal = true } = {}) {
    const error = $('#trade-form-error');
    error.textContent = text;
    const stepError = $('#trade-step-error');
    const inline = tradeWizardActive && tradeWizardStep !== 4;
    if (stepError) stepError.textContent = inline ? text : '';
    if (text) {
      // 手順の固定バーに出したときは、同じ文言のトーストで表を覆わない
      if (!inline || !stepError) toast(text, 'error');
      if (reveal) revealFeedback(error);
    }
  }
  function tradeError(err) {
    const messages = {
      trade_items_required: '譲または求に生写真を1種以上追加してください。',
      trade_overlap: '同じ生写真を譲と求の両方に入れることはできません。',
      trade_stock: '所持枚数が変わりました。一覧を更新してから譲の枚数を調整してください。',
      trade_changed: '別の画面で募集が変更されました。募集一覧を更新してください。',
      invalid_live: '今日以降の公演日と公演名を入力してください。',
      invalid_trade: '募集内容とXユーザー名を確認してください。',
      invalid_trade_report: '通報理由を入力してください。',
      exchange_unavailable: 'この交換リンクは無効か、期限切れです。',
      exchange_image_no_drive: 'この写真の画像がGoogle Driveに見つかりません。',
      sender_image_unavailable: '相手のGoogle Driveから画像を読み込めませんでした。相手のDrive連携を確認してもらってください。',
      exchange_image_limit: '画像を共有できるのは1人50枚までです。',
      exchange_image_requires_holdings: '画像を付けられる所持記録が見つかりません。',
      exchange_self: '交換相手がこのQRコードを読み取ってください。',
      trade_reserved: '別の交換予定で確定している枚数を除くと、譲れる枚数が足りません。予定の枚数を見直してください。',
      trade_plan_conflict: '交換予定で確定している写真が含まれています。交換予定を見直してください。',
      plan_unavailable: 'この交換予定は使えません。一覧を更新してください。',
      plan_changed: '交換予定が更新されました。開き直して内容を確かめてください。',
      plan_shared_confirm: '共有の交換予定は、交換予定を開いて合意し、受け渡し完了を押すか、郵送の記録で確定してください。',
      plan_already_applied: '発送・到着を記録して所持へ反映済みの予定は、編集・取り消しができません。記録を取り消してから直してください。',
      plan_not_agreed: 'まだ合意がそろっていない提案です。ふたりとも合意してから受け渡し完了を押してください。',
      plan_shared_active: '共有中の交換予定は削除できません。先に取り消してください。',
      plan_peer_stock: '相手の所持枚数が足りないため共有できません。内容を見直してください。',
      trade_report_unavailable: 'この募集は現在通報できません。',
      invalid_trade_review: '評価を確認してください。星を1〜5つから選択します。',
      trade_review_unavailable: 'この交換では評価できません。交換が完了しているか確認してください。',
      trade_review_expired: '評価期間（交換完了から30日）は終了しました。',
      trade_review_exists: 'このトレードはすでに評価済みです。',
      rate_limited: '短時間に続けて操作できません。しばらくしてからもう一度お試しください。',
    };
    return messages[err.data?.error || err.message] || friendlyError(err);
  }

  /* 電波が弱い・つながらないときのため、最後に読めた募集一覧（と所持・欲しい写真）を端末に残す。
     読み込みが遅いときは先にそれを出し、届いたら差し替える。つながらなければそのまま使う。 */
  const tradeCacheKey = () => state.user ? 'trade-cache:' + state.user.id : null;
  function applyTradeData(data, holdingsList, wishItems) {
    board = data;
    boardLoaded = true;
    if (holdingsList) {
      stock = new Map();
      for (const card of holdingsList) {
        if (card.personal) continue;
        const id = Number(card.catalog_id);
        const quantity = (stock.get(id)?.quantity || 0) + Number(card.quantity);
        stock.set(id, { ...card, catalog_id: id, quantity });
      }
    }
    if (wishItems) wishes = new Map(wishItems.map(card => [Number(card.catalog_id), card]));
    $('#trade-compose').disabled = !state.user || !boardLoaded;
    $('#trade-compose span').textContent = board.own ? '募集を編集' : '募集を作る';
    $('#trade-compose svg').replaceWith(photoIcons.create(board.own ? 'pencil' : 'plus'));
    const canMatch = !sharedView && Boolean(board.own || wishes.size || [...stock.values()].some(card => card.quantity > 1));
    $('#trade-mutual').disabled = !canMatch;
    $('#trade-mutual-only').disabled = !canMatch;
    if (!canMatch) $('#trade-mutual').checked = $('#trade-mutual-only').checked = false;
    $('#edit-date').min = board.today;
    renderOwnTrade();
    renderTradeBoard();
    refreshPanelContext();
  }
  async function readTradeCache() {
    const key = tradeCacheKey();
    if (!key || sharedView) return null;
    try {
      const saved = await idbGet(key);
      // 古すぎる一覧は、相手の募集が変わっている可能性が高いので使わない（3日）
      return saved?.board && Date.now() - saved.at < 3 * 86400000 ? saved : null;
    } catch { return null; }
  }
  const cacheClock = at => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(at);

  async function loadTrade(fresh = false) {
    const refresh = $('#trade-refresh');
    // 更新ボタンからは、先読み・短時間の使い回しを通さず最新を取りに行く
    const cache = fresh === true ? 'no-store' : undefined;
    const version = ++loadVersion;
    setBtnLoading(refresh, true);
    showTradeMessage('募集を読み込んでいます…');
    let showedCache = false;
    const cached = readTradeCache();
    const slowTimer = setTimeout(async () => {
      const saved = await cached;
      if (!saved || boardLoaded || !active() || version !== loadVersion) return;
      showedCache = true;
      applyTradeData(saved.board, saved.holdings, saved.wishes);
      showTradeMessage(`通信に時間がかかっています。${cacheClock(saved.at)} 時点の内容を表示中…`);
    }, 350);
    try {
      const requests = [
        api(tradeApi + (sharedView ? '?token=' + encodeURIComponent(sharedToken) : ''), { signal, cache }),
        state.user ? api('api/holdings.php?action=list', { signal, cache }) : { holdings: [] },
        state.user ? api('api/wishlist.php', { signal, cache }) : { items: [] },
      ];
      const [data, holdings, wishlist] = await Promise.allSettled(requests);
      if (!active() || version !== loadVersion) return false;
      if (data.status === 'rejected') throw data.reason;
      const holdingsList = holdings.status === 'fulfilled' ? holdings.value.holdings : null;
      const wishItems = wishlist.status === 'fulfilled' ? wishlist.value.items : null;
      applyTradeData(data.value, holdingsList, wishItems);
      showTradeMessage(holdings.status === 'rejected' || wishlist.status === 'rejected'
        ? '所持・欲しい写真の一部を読み込めませんでした。更新で再試行できます。' : '');
      const key = tradeCacheKey();
      if (key && !sharedView && holdingsList && wishItems) {
        idbSet(key, { board: data.value, holdings: holdingsList, wishes: wishItems, at: Date.now() }).catch(() => {});
      }
      return true;
    } catch (err) {
      const saved = err.status ? null : await cached;
      if (saved && active() && version === loadVersion) {
        // つながらない: 端末に残した一覧で開く（交換や公開など、通信が要る操作はそのときに案内する）
        if (!showedCache) applyTradeData(saved.board, saved.holdings, saved.wishes);
        showTradeMessage(`電波が弱いため、${cacheClock(saved.at)} 時点の内容を表示しています。`, true);
        return true;
      }
      if (!boardLoaded) $('#trade-compose').disabled = true;
      showTradeMessage('募集を読み込めませんでした。' + tradeError(err), true);
      return false;
    } finally {
      clearTimeout(slowTimer);
      if (version === loadVersion) setBtnLoading(refresh, false);
    }
  }

  // 本人だけが編集に使う元枚数を持つ。募集カード、共有文、画像、QR では予定分を除く。
  function availableListing(listing) {
    const result = { ...listing };
    for (const side of ['give', 'want']) {
      result[side] = listing[side].map(({ committed, ...card }) => ({
        ...card, quantity: Number(card.quantity) - Number(committed || 0),
      })).filter(card => card.quantity > 0);
    }
    const ids = new Set(result.give.map(card => Number(card.catalog_id)));
    result.image_ids = (listing.image_ids || []).filter(id => ids.has(Number(id)));
    return result;
  }

  function matchingPhotos(listing) {
    const own = board.own;
    const sameHandoff = own && !own.paused && ((listingModes(own).includes('mail') && listingModes(listing).includes('mail')) ||
      (hasLive(own) && hasLive(listing) && listingDates(own).some(day => listingDates(listing).includes(day)) && textMatches(own.venue, listing.venue) && textMatches(listing.venue, own.venue)));
    const listedWant = new Map((sameHandoff ? own.want : []).map(card => [Number(card.catalog_id), Math.max(0, Number(card.quantity) - Number(card.committed || 0))]));
    const listedGive = new Map((sameHandoff ? own.give : []).map(card => [Number(card.catalog_id), Math.max(0, Number(card.quantity) - Number(card.committed || 0))]));
    const receive = listing.give.map(card => {
      const id = Number(card.catalog_id);
      const available = Math.max(0, Number(card.quantity) - Number(card.committed || 0));
      return { ...card, quantity: Math.min(available, listedWant.get(id) ?? (wishes.get(id)?.quantity || 0)) };
    }).filter(card => card.quantity > 0);
    const offer = listing.want.map(card => {
      const id = Number(card.catalog_id);
      const owned = stock.get(id)?.quantity || 0;
      const explicit = listedGive.get(id);
      return { ...card, quantity: Math.min(card.quantity, owned, explicit ?? Math.max(0, owned - 1)) };
    }).filter(card => card.quantity > 0);
    return { receive, offer };
  }
  /* X に貼る募集文。衣装ごとにポーズをまとめ（例「山下瞳月 ヨリ・ヒキ」）、優先・取引条件・タグを付ける。
     X の上限（全角140字＝重み280）を超えるときは、写真の行を後ろから「ほかN種」に畳み、リンクで全体を見てもらう */
  const POSE_ORDER = ['ヨリ', 'チュウ', '座り', 'ヒキ'];
  function postLines(cards, side) {
    const kinds = new Map();
    const sorted = [...cards].sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)));
    for (const card of sorted) {
      if (!kinds.has(card.kind_name)) kinds.set(card.kind_name, new Map());
      const members = kinds.get(card.kind_name);
      if (!members.has(card.member_name)) members.set(card.member_name, []);
      members.get(card.member_name).push(card);
    }
    const lines = [];
    for (const [kind, members] of kinds) {
      const rows = [...members].map(([member, list]) => {
        list.sort((a, b) => (POSE_ORDER.indexOf(a.pose) + 9) % 9 - (POSE_ORDER.indexOf(b.pose) + 9) % 9);
        const poses = list.map(card => card.pose + (side === 'give' && Number(card.quantity) > 1 ? '×' + card.quantity : '')).join('・');
        const priority = side === 'want' && list.some(card => card.priority) ? '（優先）' : '';
        return member + ' ' + poses + priority;
      });
      lines.push({ kind, rows });
    }
    return lines;
  }
  const xWeight = text => [...text].reduce((sum, ch) => sum + (/[\u0000-\u10FF\u2000-\u200D\u2010-\u201F\u2032-\u2037]/.test(ch) ? 1 : 2), 0);
  function tradeSummary(listing, { forX = false } = {}) {
    const url = listingUrl(listing);
    const head = ['#櫻坂46生写真トレード'];
    const how = hasLive(listing)
      ? [dateLabel(listing), listing.venue, listingModes(listing).includes('mail') ? '郵送可' : '手渡し'].filter(Boolean).join(' ')
      : '郵送';
    head.push(how);
    const sections = [];
    for (const [side, mark] of [['give', '【譲】'], ['want', '【求】']]) {
      if (!listing[side].length) continue;
      sections.push({ mark, groups: postLines(listing[side], side) });
    }
    const terms = listingTerms(listing).map(key => TERM_LABELS[key]).join('／');
    const tail = [terms, listing.note && !forX ? listing.note : '', listing.contact ? '連絡 @' + listing.contact : '', forX ? '' : (listing.rules ? '公演案内 ' + listing.rules : ''), url].filter(Boolean);
    const render = (limitRows) => {
      const lines = [...head];
      let shown = 0; let hidden = 0;
      for (const section of sections) {
        lines.push(section.mark);
        for (const group of section.groups) {
          const rows = group.rows.filter(() => (shown++ < limitRows) || (hidden++, false));
          if (rows.length) lines.push('◇' + group.kind, ...rows);
        }
      }
      if (hidden) lines.push('ほか' + hidden + '件はリンク先へ');
      return [...lines, ...tail].join('\n');
    };
    let text = render(Infinity);
    if (!forX) return text;
    // URL は X 上で23字ぶんに数える
    const weight = value => xWeight(value.replace(url, '')) + 23;
    const total = sections.reduce((sum, section) => sum + section.groups.reduce((n, group) => n + group.rows.length, 0), 0);
    for (let rows = total; rows > 0 && weight(text) > 280; rows--) text = render(rows - 1);
    return text;
  }
  function listingUrl(listing) {
    const url = new URL('trade', location.href);
    url.searchParams.set('listing', listing.token);
    return url.href;
  }
  function listingDetailUrl(listing) {
    const url = new URL(listingUrl(listing));
    url.searchParams.set('detail', '1');
    if (!sharedView) url.searchParams.set('from', 'board');
    return url.href;
  }
  async function copyTradeText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('コピーしました', 'success');
    } catch {
      if (!active()) return;
      const dialog = tradeElement('dialog', '', 'surface-panel trade-copy-dialog');
      const title = tradeElement('h2', 'コピーするテキスト');
      title.id = 'trade-copy-title';
      dialog.setAttribute('aria-labelledby', title.id);
      const hint = tradeElement('p', '自動でコピーできませんでした。選択されている文をコピーしてください。', 'muted trade-hint');
      hint.id = 'trade-copy-hint';
      const field = tradeElement('textarea');
      field.setAttribute('aria-label', 'コピーするテキスト');
      field.setAttribute('aria-describedby', hint.id);
      field.value = text;
      field.readOnly = true;
      dialog.append(title, hint, field, tradeDialogClose(dialog));
      dialog.addEventListener('close', () => dialog.remove(), { once: true });
      root.append(dialog);
      dialog.showModal();
    dialog.focus({ preventScroll: true });
      field.focus();
      field.select();
    }
  }
  function loadTradeImage(url) {
    // 止まった接続で書き出し全体が終わらなくならないよう上限を付ける。
    // 上限を超えた写真は読込失敗と同じ扱い（その写真なしで書き出す）。
    return new Promise(resolve => {
      const image = new Image();
      let done = false;
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => { image.src = ''; finish(null); }, 20000);
      image.crossOrigin = 'anonymous';
      image.addEventListener('load', () => finish(image));
      image.addEventListener('error', () => finish(null));
      image.src = url;
    });
  }
  function chooseListingImageMode(listing) {
    const { dialog, content, status } = exchangeDialog('募集を画像で保存');
    dialog.classList.add('export-dialog');
    const mine = board.own?.token === listing.token;
    const imageIds = new Set((listing.image_ids || []).map(Number));
    const ids = listing.give.map(card => Number(card.catalog_id)).filter(id => imageIds.has(id));
    const options = tradeElement('div', '', 'export-options');
    const frame = tradeElement('div', '', 'export-sample');
    const preview = tradeElement('img');
    preview.alt = '募集画像のプレビュー';
    const page = tradeElement('span');
    page.setAttribute('aria-live', 'polite');
    const prev = tradeButton('', () => show(index - 1), 'btn', 'chevron-left');
    const next = tradeButton('', () => show(index + 1), 'btn', 'chevron-right');
    prev.setAttribute('aria-label', '前の画像');
    next.setAttribute('aria-label', '次の画像');
    const pager = tradeElement('div', '', 'export-pager');
    pager.append(prev, page, next);
    const enlarge = tradeButton('', () => {
      if (urls[index]) openPhotoViewer(urls[index], preview.alt, null, true);
    }, 'export-enlarge', 'zoom-in');
    enlarge.setAttribute('aria-label', '募集画像を拡大');
    preview.className = 'export-original';
    const stage = tradeElement('div', '', 'export-stage');
    stage.append(preview, enlarge);
    frame.append(stage, pager, tradeElement('small', '画像を長押しして保存できます', 'muted'));
    const settings = {};
    function segment(key, label, choices, initial) {
      const row = tradeElement('div', '', 'export-segments');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', label);
      settings[key] = initial;
      for (const [value, title] of choices) {
        const button = tradeButton(title, () => {
          if (settings[key] === value) return;
          settings[key] = value;
          for (const node of row.children) node.setAttribute('aria-pressed', String(node === button));
          build();
        }, 'export-option');
        button.setAttribute('aria-pressed', String(value === initial));
        if (key === 'theme') button.dataset.palette = value;
        row.append(button);
      }
      if (choices.length > 1) options.append(row);
    }
    segment('mode', '並べ方', [['member', 'メンバーごと'], ['kind', '衣装ごと']], tradeViewMode);
    if (listing.give.length && listing.want.length) {
      segment('side', '範囲', [['both', '譲・求'], ['give', '譲のみ'], ['want', '求のみ']], 'both');
    } else settings.side = listing.give.length ? 'give' : 'want';
    segment('theme', '配色', [['sakura', 'さくら'], ['mint', 'ミント'], ['night', '夜桜']], 'sakura');
    const details = tradeElement('details', '', 'export-details');
    details.append(tradeElement('summary', '画像に含める情報・サイズ'));
    function toggle(key, label, checked) {
      const wrap = tradeElement('label', label, 'check-control');
      const input = tradeElement('input');
      input.type = 'checkbox';
      input.checked = settings[key] = checked;
      input.addEventListener('change', () => { settings[key] = input.checked; build(); });
      wrap.append(input);
      details.append(wrap);
      return wrap;
    }
    const photoOption = ids.length ? toggle('images', '掲載中の写真（' + ids.length + '枚）', true) : null;
    if (listing.note) toggle('includeNote', '募集のひとこと', true);
    toggle('includeAccount', '名前・アイコン・Xユーザー名', false);
    if (!listing.paused && !expired(listing)) toggle('qr', '募集URLのQRコード', false);
    toggle('portrait', '縦横比を4:5にそろえる', false);
    details.append(tradeElement('p', '募集のひとことに含まれる名前や連絡先も画像に入ります。募集QRを載せると、受け取った人が募集を開けます。', 'muted'));
    const hint = tradeElement('p', '', 'muted export-hint');
    const bar = tradeElement('div', '', 'export-actions');
    const download = tradeElement('a', '', 'btn primary');
    const share = tradeButton('共有', async () => {
      try { await navigator.share({ files }); }
      catch (err) {
        if (err.name !== 'AbortError') hint.textContent = '共有できませんでした。1枚ずつ保存できます。';
      }
    }, 'btn', 'arrow-up-right');
    const copy = tradeButton('募集文をコピー', () => copyTradeText(tradeSummary(listing, { forX: true })), 'btn ghost', 'link');
    const xNote = tradeElement('p', '', 'muted export-x-note');
    xNote.setAttribute('role', 'status');
    const compose = tradeElement('a', 'Xの投稿画面を開く ↗', 'btn');
    compose.href = 'https://x.com/intent/post';
    compose.target = '_blank';
    compose.rel = 'noopener noreferrer';
    const canSend = items => {
      try { return !!navigator.share && !!navigator.canShare?.({ files: items }); }
      catch { return false; }
    };
    const send = tradeButton('Xに投稿', async () => {
      const file = files[index];
      if (!file) return;
      compose.hidden = true;
      const native = canSend([file]);
      try {
        if (native) {
          await navigator.share({ files: [file] });
          return;
        }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })]);
        xNote.textContent = '画像をコピーしました。Xの投稿欄に貼り付けてください。';
        compose.hidden = false;
      } catch (err) {
        if (err.name !== 'AbortError') {
          xNote.textContent = '画像を長押し、または右クリックしてコピーし、Xの投稿欄に貼り付けてください。';
          compose.hidden = false;
        }
      }
    }, 'btn primary', 'arrow-up-right');
    download.className = 'btn';
    bar.append(download, send);
    content.append(frame, options, details, hint, copy, share, xNote, compose, bar);
    const smallImages = new Map();
    let avatar = null, version = 0, index = 0;
    let files = [], urls = [];
    function clearFiles() {
      for (const url of urls) URL.revokeObjectURL(url);
      urls = [];
      files = [];
      send.disabled = compose.hidden = true;
      xNote.textContent = '';
      enlarge.disabled = true;
      preview.removeAttribute('src');
      download.removeAttribute('href');
      download.setAttribute('aria-disabled', 'true');
      download.replaceChildren('作成中…');
      prev.disabled = next.disabled = true;
      share.hidden = true;
      page.textContent = '';
    }
    function show(n) {
      if (!files.length) return;
      index = Math.min(files.length - 1, Math.max(n, 0));
      enlarge.disabled = false;
      preview.src = urls[index];
      preview.alt = '募集画像 ' + (index + 1) + ' / ' + files.length;
      page.textContent = (index + 1) + ' / ' + files.length;
      prev.disabled = index === 0;
      next.disabled = index + 1 === files.length;
      pager.hidden = files.length < 2;
      download.href = urls[index];
      download.download = files[index].name;
      download.removeAttribute('aria-disabled');
      download.replaceChildren(photoIcons.create('download'), files.length > 1 ? 'この1枚を保存' : 'PNGを保存');
      send.disabled = false;
      compose.hidden = true;
      share.hidden = files.length < 2 || !canSend(files);
      xNote.textContent = canSend([files[index]])
        ? '表示中の1枚を共有します。共有先でXを選んでください。'
        : '表示中の1枚をコピーして、Xに貼り付けられます。';
      send.replaceChildren(photoIcons.create('arrow-up-right'), canSend([files[index]]) ? 'Xに共有' : 'X用にコピー');
      share.replaceChildren(photoIcons.create('arrow-up-right'), files.length > 1 ? '全ページ共有' : '共有');
    }

    async function build() {
      const run = ++version;
      const current = () => run === version && dialog.open && active();
      clearFiles();
      status.textContent = 'プレビューを作成中…';
      hint.textContent = '';
      const useImages = settings.images && settings.side !== 'want';
      if (photoOption) photoOption.hidden = settings.side === 'want';
      try {
        if (document.fonts?.ready) await document.fonts.ready;
        if (!current()) return;
        const queue = useImages ? ids.filter(id => !smallImages.has(id)) : [];
        // 原本を何十枚もメモリに残さない。本人以外は透かし入りの閲覧用画像だけを使う。
        const job = async () => {
          while (current() && queue.length) {
            const id = queue.shift();
            const image = await loadTradeImage(listingImageUrl(listing, id, mine ? 'orig' : 'full'));
            if (!current() || !image) continue;
            const canvas = document.createElement('canvas');
            const ratio = Math.min(1, 400 / Math.max(image.naturalWidth, image.naturalHeight));
            canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
            canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
            canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
            smallImages.set(id, canvas);
          }
        };
        await Promise.all(Array.from({ length: Math.min(3, queue.length) }, job));
        if (!current()) return;
        if (settings.includeAccount && listing.icon && !avatar) avatar = await loadTradeImage(listing.icon);
        if (!current()) return;
        const methods = listingModes(listing).map(mode => mode === 'live' ? '手渡し' : '郵送').join('・');
        const handoff = [methods, hasLive(listing) && dateLabel(listing), listing.event, listing.venue].filter(Boolean).join('　');
        const conditions = listingTerms(listing).map(key => TERM_LABELS[key]).join('　/　');
        const code = settings.qr ? qrMatrix(listingUrl(listing)) : null;
        if (settings.qr && !code) throw new Error('code_failed');
        const pages = tradeExportPages({ listing, photos: useImages ? smallImages : new Map(),
          avatar, handoff, conditions, code, ...settings });
        const built = [];
        for (const [i, render] of pages.entries()) {
          const canvas = render();
          const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
          canvas.width = canvas.height = 0;
          if (!current()) return;
          if (!blob) throw new Error('image_failed');
          built.push(new File([blob], 'sakura-trade-' + settings.side + '-' + (i + 1) + '.png', { type: 'image/png' }));
        }
        files = built;
        urls = built.map(file => URL.createObjectURL(file));
        show(index);
        status.textContent = useImages && smallImages.size < ids.length ? '読み込めなかった写真は枚数のみで表示します。' : '';
        hint.textContent = [settings.includeAccount ? 'プロフィールあり' : 'プロフィールなし', settings.qr ? '募集QRあり' : 'QRなし',
          portraitLabel(), files.length + '枚'].join(' ・ ');
      } catch {
        if (!current()) return;
        status.textContent = '画像を作成できませんでした。設定を変えて再試行してください。';
        download.replaceChildren('保存できません');
      }
    }
    function portraitLabel() { return settings.portrait ? '4:5' : '自動サイズ'; }
    dialog.addEventListener('close', () => {
      version++;
      clearFiles();
      smallImages.clear();
      avatar = null;
    }, { once: true });
    build();
  }


  function openTradeMemo(listing) {
    const dialog = tradeElement('dialog', '', 'surface-panel trade-copy-dialog');
    const title = tradeElement('h2', '当日メモ');
    title.id = 'trade-memo-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const hint = tradeElement('p', '相手と確認した時刻や待ち合わせ場所を追記して、この端末に保存できます。', 'trade-hint muted');
    const field = tradeElement('textarea');
    field.setAttribute('aria-label', '当日メモの内容');
    field.value = tradeSummary(listing) + '\n\n【自分用のメモ】\n待ち合わせ時刻　\n待ち合わせ場所　\n交換する枚数　';
    const save = tradeButton('テキストを保存', () => {
      const blob = new Blob([field.value], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = tradeLink('', url, '');
      link.download = 'sakura-trade-' + (listingDates(listing)[0] || 'mail') + '.txt';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      dialog.close();
    }, 'btn primary', 'download');
    const actions = tradeElement('div', '', 'trade-actions');
    actions.append(save);
    dialog.append(title, hint, field, actions, tradeDialogClose(dialog));
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    root.append(dialog);
    dialog.showModal();
    dialog.focus({ preventScroll: true });
  }
  function renderTradeCard(listing, own, match) {
    const hiddenByPlans = own && [...listing.give, ...listing.want].some(card => card.committed > 0);
    if (own) listing = availableListing(listing);
    const hasCards = listing.give.length || listing.want.length;
    const article = tradeElement('article', '', 'trade-card');
    // Measure restored rows before the router reapplies the saved scroll offset.
    if (restored) article.style.contentVisibility = 'visible';
    const avatar = tradeElement('div', '', 'trade-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    renderAvatar(avatar, (listing.alias || '？').trim(), listing.icon);
    const main = tradeElement('div', '', 'trade-post-main');
    const head = tradeElement('div', '', 'trade-post-head');
    article.append(head, main);
    const isExpired = expired(listing);
    const canShare = hasCards && !isExpired && !listing.paused;
    const meta = tradeElement('div', '', 'trade-card-meta');
    meta.append(tradeElement('span', own ? '自分の募集' : listingModes(listing).map(mode => mode === 'live' ? '手渡し' : '郵送').join('・'), 'trade-tag'));
    if (isExpired) meta.append(tradeElement('span', '公演日終了', 'trade-tag'));
    if (own && listing.paused) meta.append(tradeElement('span', '一時停止中', 'trade-tag'));
    if (own && listing.visibility === 'link') meta.append(tradeElement('span', 'リンク限定', 'trade-tag'));
    if (own && listing.visibility === 'public' && listing.accept_comments === false) meta.append(tradeElement('span', 'コメント受付なし', 'trade-tag'));
    const matchLabel = match?.receive.length && match?.offer.length ? '相互マッチ'
      : match?.receive.length ? '希望が一致'
      : match?.offer.length ? '所持が一致' : '';
    if (matchLabel) meta.append(tradeElement('span', matchLabel, 'trade-tag trade-match'));
    const rating = listing.rating;
    if (Number(rating?.count) > 0) {
      const score = tradeElement('span', `${Number(rating.average).toFixed(1)}・${Number(rating.count)}件`, 'trade-rating');
      score.prepend(photoIcons.create('star'));
      score.setAttribute('aria-label', `完了したトレードの評価、5点満点で${Number(rating.average).toFixed(1)}点、${Number(rating.count)}件`);
      meta.append(score);
    }
    // 他の人の募集には「いつ更新されたか」を最後に添え、動いている募集かを見分けやすくする（札の区切りを崩さないよう末尾に）
    if (!own && listing.updated_at) meta.append(tradeElement('span', freshnessLabel(listing.updated_at), 'trade-fresh'));
    const heading = tradeElement('div', '', 'trade-card-heading');
    const nameLine = tradeElement('div', '', 'trade-post-name');
    const title = tradeElement('h3', listing.alias);
    nameLine.append(title);
    const showDetail = () => {
      const filters = filterIds.map(id => {
        const field = $('#' + id);
        return [id, field.type === 'checkbox' ? field.checked : field.value];
      });
      tradeBoardReturns.set(view.entry, {
        owner: state.user?.id, mode: tradeViewMode, filters, expanded: new Map(expandedListings),
        count: $('#trade-results').querySelectorAll(':scope > .trade-card').length,
      });
      if (tradeBoardReturns.size > 30) tradeBoardReturns.delete(tradeBoardReturns.keys().next().value);
      view.navigate(listingDetailUrl(listing), { tradeParent: view.entry });
    };
    if (!detailView && !board.preview) {
      const open = tradeElement('button', listing.alias, 'trade-title-link');
      open.type = 'button';
      open.setAttribute('aria-label', listing.alias + 'さんの募集詳細を見る');
      open.addEventListener('click', showDetail);
      title.replaceChildren(open);
      head.classList.add('is-navigable');
      head.addEventListener('click', event => {
        if (event.defaultPrevented || event.target.closest('button, a, details, summary')) return;
        showDetail();
      });
    }
    if (listing.contact) {
      const xLink = tradeElement('a', '', 'trade-x-link');
      xLink.append(photoIcons.create('social-x'));
      xLink.href = 'https://x.com/' + listing.contact;
      xLink.target = '_blank';
      xLink.rel = 'noopener';
      xLink.setAttribute('aria-label', 'Xで @' + listing.contact + ' を開く');
      nameLine.append(xLink);
    }
    heading.append(nameLine, meta);
    head.append(avatar, heading);
    if (hasLive(listing)) {
      main.append(tradeElement('p', [dateLabel(listing), listing.event, listing.venue].filter(Boolean).join(' ・ '), 'trade-live-name'));
      if (listing.rules) main.append(externalTradeLink('公式の公演案内・交換場所', listing.rules, 'trade-rules-link'));
    }
    if (hiddenByPlans) main.append(tradeElement('p', hasCards
      ? '交換予定の分を除いて表示しています。'
      : 'すべての写真が交換予定に入ったため、募集を非表示にしています。', 'trade-reflected'));
    const single = !listing.give.length || !listing.want.length;
    const cards = tradeElement('div', '', single ? 'trade-columns trade-single-column' : 'trade-columns');
    for (const [label, type, entries, matches] of [
      ['譲', 'give', listing.give, match?.receive], ['求', 'want', listing.want, match?.offer],
    ]) {
      if (!entries.length) continue;
      const side = tradeElement('section', '', 'trade-card-side trade-' + type);
      const title = tradeElement('h4', label);
      title.setAttribute('aria-label', label + ' ' + entries.length + '種');
      side.append(title);
      const matchedById = new Map((matches || []).map(entry => [Number(entry.catalog_id), entry]));
      // 譲る写真は枚数、求める写真は青い印。必要な枚数は交換時に確認する。
      const renderPose = card => {
        const item = tradeElement('li', '', 'trade-pose');
        if (type === 'give' && canShare && listing.image_ids?.includes(Number(card.catalog_id))) {
          const image = tradeElement('img', '', 'trade-matrix-photo');
          image.alt = '';
          image.loading = 'lazy';
          image.decoding = 'async';
          image.draggable = false;
          image.src = listingImageUrl(listing, card.catalog_id, 'thumb');
          const thumb = tradeElement('button', '', 'trade-matrix-photo-btn');
          thumb.type = 'button';
          thumb.setAttribute('aria-label', photoLabel(card) + 'を拡大表示');
          thumb.append(image);
          // 表示できない写真は、壊れた画像アイコンと押しても開けない拡大ボタンを残さない。
          image.addEventListener('error', () => thumb.remove(), { once: true });
          thumb.addEventListener('click', () => openTradePhotoViewer(listing, card));
          item.append(thumb);
        }
        item.append(tradeElement('span', card.pose));
        if (type === 'want') {
          const dot = tradeElement('i', '', 'trade-wanted-dot');
          dot.setAttribute('role', 'img');
          dot.setAttribute('aria-label', '求めています');
          item.append(dot);
        } else {
          const count = tradeElement('small', String(card.quantity), 'trade-count');
          count.setAttribute('aria-label', card.quantity + '枚');
          item.append(count);
        }
        if (type === 'want' && card.priority) item.append(tradeElement('small', '優先', 'trade-priority'));
        const matched = matchedById.get(Number(card.catalog_id));
        if (matched) {
          item.classList.add('is-match');
          item.append(tradeElement('span', '（一致 ' + matched.quantity + '枚）', 'screen-reader-only'));
        }
        return item;
      };
      const byKind = tradeViewMode === 'kind';
      // 見出し（メンバー／衣装）→ 行（衣装／メンバー）→ ポーズ
      const rowsByHeading = new Map();
      // 一致した写真、優先の写真を先に並べる
      const sorted = [...entries].sort((a, b) => Number(matchedById.has(Number(b.catalog_id))) - Number(matchedById.has(Number(a.catalog_id)))
        || Number(Boolean(b.priority)) - Number(Boolean(a.priority)));
      for (const card of sorted) {
        const [heading, row] = byKind ? [card.kind_name, card.member_name] : [card.member_name, card.kind_name];
        if (!rowsByHeading.has(heading)) rowsByHeading.set(heading, new Map());
        if (!rowsByHeading.get(heading).has(row)) rowsByHeading.get(heading).set(row, []);
        rowsByHeading.get(heading).get(row).push(card);
      }
      const order = ['ヨリ', 'チュウ', '座り', 'ヒキ'];
      const rank = card => order.includes(card.pose) ? order.indexOf(card.pose) : order.length;
      const groups = [...rowsByHeading];
      // 表形式: 行（メンバー・衣装）× 列（ポーズ）。セルには枚数・一致・優先・予定済みを出す
      const renderCell = (cell, card) => {
        const item = renderPose(card);
        const box = tradeElement('div', '', item.className.replace('trade-pose', 'trade-cell'));
        if (item.title) box.title = item.title;
        for (const child of [...item.childNodes]) {
          if (child.nodeName === 'SPAN' && !child.classList.contains('screen-reader-only')) continue; // ポーズ名は列見出しにある
          box.append(child);
        }
        box.prepend(tradeElement('span', photoLabel(card), 'screen-reader-only'));
        cell.append(box);
      };
      const renderGroups = list => {
        const subset = list.flatMap(([, rows]) => [...rows.values()].flat());
        const label = (type === 'give' ? '譲' : '求') + 'の写真';
        return byKind ? tradePhotoTableByKind(subset, label, renderCell) : tradePhotoTable(tradePhotoGroups(subset), label, renderCell);
      };
      // 一覧と詳細は譲・求ごとに折り畳み、展開するまで残りの表を組み立てない。
      const ROW_LIMIT = detailView || sharedView ? 8 : 3;
      const totalRows = groups.reduce((sum, [, rows]) => sum + rows.size, 0);
      const pageSize = 10;
      const key = ROW_LIMIT + ':' + listing.token + ':' + type + ':' + tradeViewMode;
      let visible = Math.min(totalRows, expandedListings.get(key) ?? ROW_LIMIT);
      const renderVisible = () => {
        if (visible === totalRows) return renderGroups(groups);
        const shown = [];
        let left = visible;
        for (const [heading, rows] of groups) {
          if (left <= 0) break;
          shown.push([heading, rows.size <= left ? rows : new Map([...rows].slice(0, left))]);
          left -= rows.size;
        }
        return renderGroups(shown);
      };
      let table = renderVisible();
      side.append(table);
      if (totalRows > ROW_LIMIT) {
        const toggle = tradeElement('button', '', 'trade-more-photos');
        toggle.type = 'button';
        const refresh = () => {
          const remaining = totalRows - visible;
          toggle.textContent = remaining > pageSize ? 'さらに' + pageSize + '行表示（残り' + remaining + '行）'
            : remaining ? '残り' + remaining + '行を表示' : '折りたたむ';
          toggle.setAttribute('aria-expanded', String(!remaining));
        };
        refresh();
        toggle.addEventListener('click', () => {
          const collapse = visible === totalRows;
          visible = collapse ? ROW_LIMIT : Math.min(totalRows, visible + pageSize);
          if (collapse) expandedListings.delete(key);
          else expandedListings.set(key, visible);
          const next = renderVisible();
          table.replaceWith(next);
          table = next;
          refresh();
          if (collapse) toggle.scrollIntoView({ block: 'nearest' });
        });
        side.append(toggle);
      }
      cards.append(side);
    }
    main.append(cards);
    const terms = listingTerms(listing);
    if (terms.length) {
      const chips = tradeElement('ul', '', 'trade-term-chips');
      chips.setAttribute('aria-label', '取引条件');
      for (const key of terms) chips.append(tradeElement('li', TERM_LABELS[key]));
      main.append(chips);
    }
    if (listing.note) main.append(tradeElement('p', listing.note, 'trade-note'));
    const actions = tradeElement('div', '', 'trade-actions');
    const more = tradeElement('details', '', 'trade-card-menu');
    const moreLabel = tradeElement('summary', '', 'btn');
    moreLabel.append(photoIcons.create('more'));
    moreLabel.setAttribute('aria-label', '募集のその他の操作');
    const menu = tradeElement('div', '', 'trade-card-menu-items');
    more.append(moreLabel, menu);
    menu.addEventListener('click', event => {
      if (event.target.closest('button')) more.open = false;
    });

    if (own) {
      const staleStock = listing.give.some(card => (stock.get(Number(card.catalog_id))?.quantity || 0) < card.quantity);
      if (staleStock) main.append(tradeElement('p', '譲の所持枚数が減っています。募集内容を更新してください。', 'error'));
      if (canShare) {
        menu.append(tradeButton('共有リンクをコピー', () => copyTradeText(listingUrl(listing)), 'btn', 'link'));
        menu.append(tradeButton('Xの募集文をコピー', () => copyTradeText(tradeSummary(listing, { forX: true })), 'btn', 'link'));
        menu.append(tradeButton('共有リンクを更新', event => rotateTradeLink(listing, event.currentTarget), 'btn ghost', 'refresh-cw'));
      }
      if (hasCards) menu.append(tradeButton('募集を画像で保存', () => chooseListingImageMode(listing), 'btn', 'download'));
      if (canShare && (listing.give.length || listing.image_ids?.length)) menu.append(tradeButton(listing.image_ids?.length ? '募集の写真画像（掲載中）' : '募集に写真画像を載せる', () => openListingImages(listing), 'btn', 'image'));

      if (!isExpired) menu.append(tradeButton(listing.paused ? '募集を再開' : '一時停止',
        event => toggleTradePause(listing, event.currentTarget), listing.paused ? 'btn' : 'btn danger', listing.paused ? 'play' : 'pause'));
      menu.append(tradeButton('募集を終了', () => closeTrade(listing), 'btn danger', 'trash-2'));
    } else {
      menu.append(tradeButton('共有リンクをコピー', () => copyTradeText(listingUrl(listing)), 'btn', 'link'));
      if (hasCards) menu.append(tradeButton('募集を画像で保存', () => chooseListingImageMode(listing), 'btn', 'download'));
      if (state.user) menu.append(tradeButton('通報する', () => openTradeReport(listing), 'btn', 'flag'));
      const message = ['櫻フォトの募集を見てご連絡しました。'];
      if (match?.offer.length) message.push('【お譲りできます】', ...match.offer.map(card => photoLabel(card) + ' ×' + card.quantity));
      if (match?.receive.length) message.push('【希望】', ...match.receive.map(card => photoLabel(card) + ' ×' + card.quantity));
      message.push(hasLive(listing) ? '受け渡し方法や日時をご相談できますか？' : '郵送での受け渡しをご相談できますか？');
      const hasMatch = Boolean(match?.receive.length || match?.offer.length);
      if (listing.contact) menu.append(externalTradeLink('Xで @' + listing.contact + ' に連絡', 'https://x.com/' + listing.contact, 'btn'));
      if (hasMatch) menu.append(tradeButton('声かけ文をコピー（X用）', () => copyTradeText(message.join('\n')), 'btn', 'link'));
    }
    if (!detailView && !board.preview && canShare && listing.visibility === 'public') {
      actions.append(tradeButton(commentButtonLabel(listing.comment_count),
        event => openComments(listing, event.currentTarget), 'btn primary', 'message-circle'));
    }
    if (!detailView && !board.preview) {
      actions.append(tradeButton('詳細を見る', showDetail, 'btn', 'arrow-up-right'));
    }
    if (hasLive(listing)) menu.append(tradeButton('当日メモを保存', () => openTradeMemo(listing), 'btn', 'bookmark'));
    if (menu.childElementCount) heading.append(more);
    // 相談・連絡のボタンは、写真の表より先に目に入るようカードの上に置く
    if (actions.childElementCount) { if (own) main.append(actions); else main.prepend(actions); }
    return article;
  }

  let inlineComments;
  function renderTradeDetail(listing, match) {
    const page = tradeElement('div', '', 'trade-detail-page');
    const own = board.own?.token === listing.token;
    if (state.user && !own) {
      const summary = tradeElement('section', '', 'trade-detail-match');
      const mutual = Boolean(match.receive.length && match.offer.length);
      const heading = tradeElement('div', '', 'trade-detail-match-heading');
      heading.append(tradeElement('h2', 'あなたとの一致'));
      if (mutual) heading.append(tradeElement('span', '相互マッチ', 'trade-tag trade-match'));
      summary.append(heading);
      summary.append(tradeElement('p', mutual
        ? 'お互いの希望が合っています。枚数や受け渡し条件は、相談して確かめてください。'
        : match.receive.length || match.offer.length
          ? '一致した写真があります。相手の募集条件も確認しましょう。'
          : '一致する写真はまだありません。希望リストや譲れる写真を更新すると候補が見つかりやすくなります。', 'muted trade-hint'));
      const groups = [
        ['相手の「譲」× あなたの希望', match.receive],
        ['相手の「求」× あなたの譲れる写真', match.offer],
      ];
      const list = tradeElement('div', '', 'trade-detail-match-grid');
      for (const [label, cards] of groups) {
        const block = tradeElement('section', '', 'trade-detail-match-side');
        const total = cards.reduce((sum, card) => sum + Number(card.quantity || 0), 0);
        block.append(tradeElement('h3', label));
        block.append(tradeElement('p', cards.length ? `${cards.length}種・${total}枚が一致` : '一致なし', 'trade-detail-match-count'));
        if (cards.length) {
          const rows = tradeElement('ul', '', 'trade-detail-match-items');
          for (const card of cards.slice(0, 4)) rows.append(tradeElement('li', `${photoLabel(card)} ×${card.quantity}`));
          if (cards.length > 4) rows.append(tradeElement('li', `ほか${cards.length - 4}種`, 'muted'));
          block.append(rows);
        }
        list.append(block);
      }
      summary.append(list);
      summary.append(tradeButton('この募集から交換予定を作る', () => openPlanEditor(null, () => showTradePlans(), {
        prefill: { draftKey: listing.token, partner_name: listing.alias, partner_contact: listing.contact,
          give: match.offer, want: match.receive, place: listing.venue || listing.event || '' },
      }), 'btn block', 'calendar-clock'));
      page.append(summary);
    }
    page.append(renderTradeCard(listing, own, own ? { receive: [], offer: [] } : match));
    if (!board.preview && listing.visibility === 'public' && !listing.paused && !expired(listing)) {
      if (!inlineComments) {
        inlineComments = tradeElement('section', '', 'surface-panel comment-dialog comment-inline');
        inlineComments.id = 'listing-comments';
        const heading = tradeElement('h2', '公開コメント');
        const content = tradeElement('div', '', 'trade-fields');
        const status = tradeElement('p', '', 'trade-dialog-status muted');
        status.setAttribute('role', 'status');
        inlineComments.append(heading, content);
        mountComments(listing, { content, status, heading });
      }
      page.append(inlineComments);
    }
    const checklist = tradeElement('section', '', 'trade-detail-checklist');
    checklist.append(tradeElement('h2', '相談・受け渡し前の確認'));
    const checks = tradeElement('ul');
    for (const item of [
      '写真のポーズと実際に交換する枚数',
      '募集に記載された取引条件（レート・スリーブ・追跡など）',
      hasLive(listing) ? '公演日・待ち合わせ場所と時間' : '発送日・梱包方法・追跡の有無',
    ]) checks.append(tradeElement('li', item));
    checklist.append(checks);
    checklist.append(tradeElement('p', '条件が変わったときは、交換を確定する前に内容を確かめましょう。', 'muted trade-hint'));
    page.append(checklist);
    return page;
  }

  function renderOwnTrade() {
    const own = $('#trade-own');
    own.replaceChildren();
    const ownPanel = $('#trade-own-panel');
    const showOwn = !detailView && board.own && (!sharedView || board.own.token === sharedToken);
    ownPanel.classList.toggle('hidden', !showOwn);
    if (showOwn) {
      own.append(renderTradeCard(board.own, true));
    }
  }
  let boardObserver;
  signal.addEventListener('abort', () => boardObserver?.disconnect(), { once: true });
  function renderTradeBoard() {
    boardObserver?.disconnect();
    const title = $('#trade-page-title');
    const back = $('#trade-detail-back');
    title.textContent = detailView ? '募集の詳細' : 'トレード';
    back.classList.toggle('hidden', !detailView);
    back.href = detailFromBoard ? 'trade' : `trade?listing=${encodeURIComponent(sharedToken)}`;
    $('#trade-board-title').textContent = detailView ? '募集の詳細' : sharedView ? '共有された募集' : '募集中のトレード';
    // 見出し（共有された募集）と並びの切り替えは .trade-board-tools の中にあるので、ツールごとは隠さない。
    // 詳細では見出しは h1 と重なるので読み上げ用にだけ残し、絞り込みだけを隠す
    $('#trade-board-title').classList.toggle('screen-reader-only', !sharedView || detailView);
    $('.trade-board-heading h2').textContent = detailView ? '募集内容' : sharedView ? '募集' : '交換相手を探す';
    $('#trade-filters').classList.toggle('hidden', sharedView || detailView);
    // ログインしていない人には、詳細でも「ログインして募集一覧を見る」を残す
    $('#trade-show-all').classList.toggle('hidden', !sharedView || (detailView && Boolean(state.user)));
    const mode = $('#trade-mode').value;
    $('#trade-date-filter').classList.toggle('hidden', mode !== 'live');
    $('#trade-event-filter').classList.toggle('hidden', mode !== 'live');
    $('#trade-today').setAttribute('aria-pressed', mode === 'live' && $('#trade-date').value === board.today && !!board.today);
    const give = $('#trade-find-give').value;
    const want = $('#trade-find-want').value;
    const date = $('#trade-date').value;
    const event = $('#trade-event-search').value;
    const filtering = Boolean(mode || give || want || $('#trade-mutual').checked || $('#trade-mutual-only').checked);
    $('#trade-active-filters').classList.toggle('hidden', !filtering);
    $('#trade-clear').classList.toggle('hidden', !filtering);
    $('#trade-mutual-control').classList.toggle('hidden', $('#trade-mutual').disabled);
    $('#trade-mutual-only-control').classList.toggle('hidden', $('#trade-mutual-only').disabled);
    const matches = board.listings.map(listing => ({ listing, match: matchingPhotos(listing) })).filter(({ listing, match }) => {
      if (!sharedView && board.own && listing.token === board.own.token) return false;
      if (sharedView) return true;
      return (!mode || listingModes(listing).includes(mode))
        && (mode !== 'live' || (!date || listingDates(listing).includes(date)) && textMatches(listing.event + ' ' + listing.venue, event))
        && (!give || listing.give.some(card => textMatches(photoLabel(card), give)))
        && (!want || listing.want.some(card => textMatches(photoLabel(card), want)))
        && (!$('#trade-mutual').checked || match.receive.length || match.offer.length)
        && (!$('#trade-mutual-only').checked || match.receive.length && match.offer.length);
    });
    const score = ({ match }) => Number(match.receive.length > 0) + Number(match.offer.length > 0);
    const sort = $('#trade-sort').value;
    matches.sort((a, b) => {
      const updated = b.listing.updated_at - a.listing.updated_at;
      if (sort === 'recent') return updated;
      if (sort === 'date') return (listingDates(a.listing).find(day => day >= board.today) || '9999').localeCompare(listingDates(b.listing).find(day => day >= board.today) || '9999') || updated;
      return score(b) - score(a) || (b.match.receive.length + b.match.offer.length) - (a.match.receive.length + a.match.offer.length) || updated;
    });
    const results = $('#trade-results');
    const matchToggle = $('#trade-match-toggle');
    matchToggle.hidden = sharedView || detailView || $('#trade-mutual').disabled;
    matchToggle.setAttribute('aria-pressed', String($('#trade-mutual').checked || $('#trade-mutual-only').checked));
    matchToggle.replaceChildren(photoIcons.create('check'), $('#trade-mutual-only').checked ? '双方一致だけ' : '一致候補だけ');
    const shortcuts = $('#trade-shortcuts');
    shortcuts.hidden = sharedView || detailView;
    const method = mode === 'live' && date && date === board.today ? 'today' : mode;
    for (const button of shortcuts.children) {
      button.disabled = button.dataset.method === 'today' && !board.today;
      button.setAttribute('aria-pressed', String(method === button.dataset.method));
    }
    $('#trade-filter-done').textContent = matches.length + '件を見る';
    const visibleCount = results.querySelectorAll(':scope > .trade-card').length;
    results.replaceChildren();
    $('#trade-count').textContent = detailView || sharedView ? '' : (filtering ? '絞り込み中 ' : '') + matches.length + '件';
    if (detailView) {
      const listing = board.listings.find(item => item.token === sharedToken)
        || (board.own?.token === sharedToken ? board.own : null);
      if (listing) {
        const match = matchingPhotos(listing);
        results.append(renderTradeDetail(listing, match));
      }
    } else {
      // 画面に近いカードだけを表に展開する。絞り込みと並び替えは全件で行う。
      const more = tradeButton('続きを表示', appendBatch, 'btn block');
      let cursor = 0;
      function appendBatch() {
        const fragment = document.createDocumentFragment();
        const end = Math.min(cursor ? cursor + 8 : Math.max(8, visibleCount, restored?.count || 0), matches.length);
        while (cursor < end) {
          const { listing, match } = matches[cursor++];
          fragment.append(renderTradeCard(listing, false, match));
        }
        more.before(fragment);
        if (cursor === matches.length) { boardObserver?.disconnect(); more.remove(); }
      }
      results.append(more);
      appendBatch();
      if (cursor < matches.length && 'IntersectionObserver' in window) {
        boardObserver = new IntersectionObserver(entries => {
          if (active() && more.isConnected && entries.some(entry => entry.isIntersecting)) appendBatch();
        }, { rootMargin: '900px' });
        boardObserver.observe(more);
      }
    }
    if (!matches.length && (!sharedView || board.own?.token !== sharedToken)) {
      if (detailView) {
        const empty = tradeElement('div', '', 'empty-panel');
        empty.append(tradeElement('p', 'この募集は終了したか、リンクが無効です。'));
        empty.append(tradeLink('募集一覧へ戻る', back.href, 'btn primary'));
        results.append(empty);
        return;
      }
      const empty = tradeElement('div', '', 'empty-panel');
      empty.append(tradeElement('p', sharedView ? 'この募集は終了したか、リンクが無効です。'
        : filtering ? '条件に合う募集はありません。' : 'まだ募集はありません。'));
      const actions = tradeElement('div', '', 'empty-actions');
      if (sharedView) {
        actions.append(tradeLink('募集一覧を見る', 'trade', 'btn primary'));
      } else if (filtering) {
        actions.append(tradeButton('条件をクリア', () => $('#trade-clear').click(), 'btn primary', 'x'));
      } else if (state.user && !board.own) {
        actions.append(tradeButton('募集を作る', () => openTradeEditor(), 'btn primary', 'plus'));
      }
      if (actions.childElementCount) empty.append(actions);
      results.append(empty);
    }
  }

  function tradePhotoGroups(entries) {
    // メンバー → 衣装 → ポーズの階層にまとめる（メンバーは衣装ごとに繰り返さない）
    const members = new Map();
    for (const card of entries) {
      if (!members.has(card.member_name)) members.set(card.member_name, { name: card.member_name, kinds: new Map() });
      const member = members.get(card.member_name);
      if (!member.kinds.has(card.kind_name)) member.kinds.set(card.kind_name, { kind: card.kind_name, poses: new Map() });
      member.kinds.get(card.kind_name).poses.set(card.pose, card);
    }
    return [...members.values()].map(member => ({ name: member.name, kinds: [...member.kinds.values()] }));
  }
  function tradePhotoTable(groups, label, renderCell) {
    const poses = [...new Set(groups.flatMap(member => member.kinds.flatMap(group => [...group.poses.keys()])))];
    const order = ['ヨリ', 'チュウ', '座り', 'ヒキ'];
    poses.sort((a, b) => (order.includes(a) ? order.indexOf(a) : order.length) -
      (order.includes(b) ? order.indexOf(b) : order.length) || a.localeCompare(b, 'ja'));
    const wrap = tradeElement('div', '', 'trade-matrix-wrap');
    // ポーズが4列までなら、ポーズ列を固定幅にして残りを衣装名（メンバー名）に回す（狭い画面で折り返さないように）
    const table = tradeElement('table', '', poses.length <= 4 ? 'trade-matrix trade-matrix-fit' : 'trade-matrix');
    table.setAttribute('aria-label', label);
    const head = table.createTHead().insertRow();
    for (const title of ['衣装', ...poses]) {
      const column = tradeElement('th', title);
      column.scope = 'col';
      head.append(column);
    }
    const body = table.createTBody();
    for (const member of groups) {
      // 同じメンバーの衣装行は、メンバー見出しの帯を1つに結合してまとめる
      const band = body.insertRow();
      band.className = 'trade-matrix-member-row';
      const bandCell = tradeElement('th', member.name, 'trade-matrix-member');
      bandCell.scope = 'row';
      bandCell.colSpan = poses.length + 1;
      band.append(bandCell);
      for (const group of member.kinds) {
        const row = body.insertRow();
        const name = tradeElement('th', group.kind);
        name.scope = 'row';
        row.append(name);
        for (const pose of poses) {
          const cell = row.insertCell();
          const card = group.poses.get(pose);
          if (card) renderCell(cell, card);
          else cell.textContent = '—';
        }
      }
    }
    wrap.append(table);
    return wrap;
  }
  function tradePhotoTableByKind(entries, label, renderCell) {
    // 衣装を主軸に組み替える: 衣装の帯 → メンバーの行（ポーズ列に写真・枚数を並べる）
    const poses = [...new Set(entries.map(card => card.pose))];
    const order = ['ヨリ', 'チュウ', '座り', 'ヒキ'];
    poses.sort((a, b) => (order.includes(a) ? order.indexOf(a) : order.length) -
      (order.includes(b) ? order.indexOf(b) : order.length) || a.localeCompare(b, 'ja'));
    // 衣装 → メンバー → ポーズの階層にまとめる（衣装は帯として結合し、行ごとに繰り返さない）
    const kinds = new Map();
    for (const card of entries) {
      if (!kinds.has(card.kind_name)) kinds.set(card.kind_name, new Map());
      const members = kinds.get(card.kind_name);
      if (!members.has(card.member_name)) members.set(card.member_name, new Map());
      members.get(card.member_name).set(card.pose, card);
    }
    const wrap = tradeElement('div', '', 'trade-matrix-wrap');
    // ポーズが4列までなら、ポーズ列を固定幅にして残りを衣装名（メンバー名）に回す（狭い画面で折り返さないように）
    const table = tradeElement('table', '', poses.length <= 4 ? 'trade-matrix trade-matrix-fit' : 'trade-matrix');
    table.setAttribute('aria-label', label);
    const head = table.createTHead().insertRow();
    for (const title of ['メンバー', ...poses]) {
      const column = tradeElement('th', title);
      column.scope = 'col';
      head.append(column);
    }
    const body = table.createTBody();
    for (const [kind, members] of kinds) {
      const band = body.insertRow();
      band.className = 'trade-matrix-member-row';
      const bandCell = tradeElement('th', kind, 'trade-matrix-member');
      bandCell.scope = 'row';
      bandCell.colSpan = poses.length + 1;
      band.append(bandCell);
      for (const [memberName, memberPoses] of members) {
        const row = body.insertRow();
        const name = tradeElement('th', memberName);
        name.scope = 'row';
        row.append(name);
        for (const pose of poses) {
          const cell = row.insertCell();
          const card = memberPoses.get(pose);
          if (card) renderCell(cell, card);
          else cell.textContent = '—';
        }
      }
    }
    wrap.append(table);
    return wrap;
  }
  async function confirmLastTradeCopy(card, quantity) {
    if (quantity !== Number(stock.get(Number(card.catalog_id))?.quantity) || quantity <= 0) return true;
    if ($('#trade-skip-last').checked) return true;
    return confirmDialog('最後の1枚まで譲ることになります。譲れる写真に入れますか？', {
      okLabel: '譲れる写真に入れる', danger: false,
      rememberLabel: '今後は表示しない',
      onRemember: () => {
        $('#trade-skip-last').checked = true;
        $('#trade-skip-last').dispatchEvent(new Event('change'));
      },
    });
  }

  // 標準キーボードを開かず、中央の数字に触れたときだけテンキーを重ねる。
  function quantityPicker(label, initial, max, onChange, min = 1) {
    const row = tradeElement('div', '', 'photo-quantity');
    let value;
    const minus = tradeButton('', () => set(value - 1), '', 'minus');
    const number = tradeButton('', () => openTenkey(value, set, min, max, 10), 'photo-quantity-number');
    const plus = tradeButton('', () => set(value + 1), '', 'plus');
    minus.setAttribute('aria-label', label + 'を1枚減らす');
    plus.setAttribute('aria-label', label + 'を1枚増やす');
    number.setAttribute('aria-haspopup', 'dialog');
    function set(n, emit = true) {
      value = Math.max(min, Math.min(max, Number(n) || min));
      number.textContent = value + '枚';
      number.setAttribute('aria-label', label + ' ' + value + '枚。テンキーで入力');
      minus.disabled = value <= min;
      plus.disabled = value >= max;
      if (emit) onChange(value);
    }
    row.append(minus, number, plus);
    set(initial, false);
    return { row, set, get value() { return value; } };
  }

  function chooseGiveQuantity(card) {
    const id = Number(card.catalog_id);
    const current = draft.give.get(id);
    const owned = Number(card.quantity);
    const max = owned;
    const { dialog, content, status } = exchangeDialog('譲る枚数を選択');
    status.textContent = photoLabel(card);
    const summary = tradeElement('p', '', 'give-remainder');
    summary.setAttribute('aria-live', 'polite');
    const refresh = n => { summary.textContent = '所持 ' + owned + '枚　→　手元に残るのは ' + (owned - n) + '枚'; };
    const amount = quantityPicker('譲る枚数', current?.quantity ?? 1, max, refresh);
    amount.row.classList.add('photo-quantity-large');
    refresh(amount.value);
    content.append(amount.row, summary);
    if (owned > 1 && owned - 1 <= max) content.append(tradeButton('1枚残す', () => amount.set(owned - 1), 'btn'));
    const apply = tradeButton(current ? '枚数を変更' : '譲るリストに追加', async () => {
      const quantity = amount.value;
      if (quantity !== current?.quantity && !await confirmLastTradeCopy(card, quantity)) return;
      if (!active() || !dialog.open) return;
      dialog.close();
      if (current) {
        current.quantity = quantity;
        renderPicked('give');
      } else pickTradePhoto('give', card, quantity);
    }, 'btn primary');
    content.append(apply);
  }

  // 名前や長い衣装名の幅を削らず、存在するポーズだけをボタンにする。
  function photoChoices(entries, label, createButton) {
    const box = tradeElement('div', '', 'photo-choices');
    box.setAttribute('aria-label', label);
    box.setAttribute('role', 'group');
    for (const { name, kinds } of tradePhotoGroups(entries)) {
      const section = tradeElement('section', '', 'photo-choices-member');
      section.append(tradeElement('h4', name));
      for (const { kind, poses } of kinds) {
        const group = tradeElement('div', '', 'photo-choices-kind');
        group.append(tradeElement('p', kind));
        const buttons = tradeElement('div', '', 'photo-choices-poses');
        for (const card of poses.values()) buttons.append(createButton(card));
        group.append(buttons);
        section.append(group);
      }
      box.append(section);
    }
    return box;
  }

  function choiceState(button, card, selected, caption = '') {
    button.setAttribute('aria-pressed', String(selected));
    button.setAttribute('aria-label', photoLabel(card) + (caption ? ' ' + caption : '') + (selected ? ' 選択済み' : ''));
    button.replaceChildren(photoIcons.create(selected ? 'check' : 'plus'), tradeElement('span', card.pose));
    if (caption) button.append(tradeElement('small', caption));
  }

  const choiceCells = { give: new Map(), want: new Map() };
  function pickerMatrix(entries, side) {
    choiceCells[side].clear();
    return photoChoices(entries, side === 'give' ? '所持写真の候補' : '求める写真の候補', card => {
      const id = Number(card.catalog_id);
      const button = tradeButton('', async () => {
        if (side === 'give') return chooseGiveQuantity(card);
        if (draft.want.has(id)) {
          draft.want.delete(id);
          renderPicked('want');
        } else pickTradePhoto('want', card);
      }, 'photo-choice');
      button.dataset.tradeChoice = id;
      choiceCells[side].set(id, { button, card });
      return button;
    });
  }

  // 私的なリスト全体を意図せず募集に載せないよう、候補を確かめてから追加する。
  function chooseWantedFrom(entries, title) {
    const seen = new Set();
    const available = entries.filter(card => {
      const id = Number(card.catalog_id);
      if (seen.has(id) || draft.give.has(id) || draft.want.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (!available.length) return toast('新しく追加できる写真はありません');
    const { dialog, content, status } = exchangeDialog(title);
    dialog.classList.add('trade-photo-source');
    const picked = new Map();
    const tools = tradeElement('div', '', 'photo-source-tools');
    const search = tradeElement('input');
    search.type = 'search';
    search.placeholder = 'メンバー・衣装・ポーズ';
    search.setAttribute('aria-label', title + 'の候補を検索');
    const results = tradeElement('div');
    const bulk = tradeButton('', () => {
      const cards = matches();
      if (cards.every(c => picked.has(Number(c.catalog_id)))) {
        for (const c of cards) picked.delete(Number(c.catalog_id));
      } else {
        for (const c of cards) {
          picked.set(Number(c.catalog_id), c);
        }
      }
      draw();
    }, 'btn');
    const apply = tradeButton('', () => {
      for (const [id, card] of picked) {
        const { member_name, kind_name, pose } = card;
        draft.want.set(id, { catalog_id: id, member_name, kind_name, pose, quantity: Number(card.quantity) || 1 });
      }
      dialog.close();
      $('#trade-form-error').textContent = '';
      renderPicked('want');
      toast(picked.size + '種を求めるリストに追加しました', 'success');
    }, 'btn primary photo-source-apply');
    function matches() { return available.filter(c => textMatches(photoLabel(c), search.value)); }
    function sync() {
      const cards = matches();
      bulk.disabled = !cards.length;
      bulk.textContent = cards.length && cards.every(c => picked.has(Number(c.catalog_id))) ? '選択を解除' : '表示中を選択';
      apply.disabled = !picked.size;
      apply.textContent = picked.size ? picked.size + '種を求めるリストに追加' : 'ポーズを選んでください';
      status.textContent = '候補 ' + cards.length + '種　・　選択 ' + picked.size + '種';
    }
    function draw() {
      results.replaceChildren(photoChoices(matches(), title, card => {
        const id = Number(card.catalog_id);
        const button = tradeButton('', () => {
          if (picked.has(id)) picked.delete(id);
          else picked.set(id, card);
          choiceState(button, card, picked.has(id));
          sync();
        }, 'photo-choice');
        choiceState(button, card, picked.has(id));
        return button;
      }));
      if (!results.firstChild.childElementCount) results.textContent = '条件に合う写真がありません。';
      sync();
    }
    search.addEventListener('input', draw);
    tools.append(search, bulk);
    content.append(tools, results, apply);
    draw();
  }

  $('#want-add-wishlist').addEventListener('click', () => {
    if (!wishes.size) return toast('欲しい写真リストにはまだ写真がありません');
    chooseWantedFrom([...wishes.values()], '欲しい写真から追加');
  });
  function visibleGiveCards() {
    const duplicates = $('#give-duplicates').checked;
    const query = $('#give-query').value;
    return [...stock.values()].filter(card =>
      (!duplicates || card.quantity > 1) && textMatches(photoLabel(card), query));
  }

  $('#give-add-duplicates').addEventListener('click', () => {
    const cards = visibleGiveCards().filter(card => card.quantity > 1 && !draft.want.has(Number(card.catalog_id)));
    for (const card of cards) {
      const id = Number(card.catalog_id);
      const current = draft.give.get(id);
      const desired = Number(card.quantity) - 1;
      if (current) current.quantity = Math.max(Number(current.quantity), desired);
      else draft.give.set(id, { ...card, catalog_id: id, quantity: desired });
    }
    renderPicked('give');
    $('#trade-form-error').textContent = '';
  });

  /* 「寄せ」: 1枚以上持っている衣装で、まだ無いポーズを求に入れる。コンプ間近（残り少ない）衣装から順に */
  $('#want-add-comp').addEventListener('click', async () => {
    const button = $('#want-add-comp');
    const owned = new Map();
    for (const card of stock.values()) {
      if (!(card.quantity > 0)) continue;
      const key = card.member_name + '\u0000' + card.kind_name;
      if (!owned.has(key)) owned.set(key, new Set());
      owned.get(key).add(card.pose);
    }
    if (!owned.size) { showTradeFormError('所持写真がまだありません。', { reveal: false }); return; }
    setBtnLoading(button, true);
    try {
      const members = [...new Set([...owned.keys()].map(key => key.split('\u0000')[0]))];
      const results = [];
      // 人数で探索を打ち切らず、通信の同時数だけを絞る。
      for (let i = 0; i < members.length; i += 4) {
        if (!active() || $('#trade-editor').classList.contains('hidden')) return;
        results.push(...await Promise.all(members.slice(i, i + 4).map(member =>
          api('api/catalog.php?action=member_kinds&member=' + encodeURIComponent(member), { signal }).then(r => r.groups))));
      }
      if (!active() || $('#trade-editor').classList.contains('hidden')) return;
      const candidates = [];
      for (const group of results.flat()) {
        const have = owned.get(group.member_name + '\u0000' + group.kind_name);
        if (!have) continue;
        const missing = group.poses.filter(pose => !have.has(pose.pose));
        if (!missing.length) continue;
        candidates.push({ missing: missing.length, cards: missing.map(pose => ({ ...pose, member_name: group.member_name, kind_name: group.kind_name })) });
      }
      candidates.sort((a, b) => a.missing - b.missing);
      chooseWantedFrom(candidates.flatMap(c => c.cards), 'コンプに足りないポーズ');
    } catch (err) {
      if (active()) showTradeFormError(tradeError(err), { reveal: false });
    } finally { setBtnLoading(button, false); }
  });

  function renderGiveOptions() {
    const options = $('#give-options');
    options.replaceChildren();
    const duplicates = $('#give-duplicates').checked;
    const results = visibleGiveCards();
    choiceCells.give.clear();
    $('#give-add-duplicates').disabled = !results.some(card => card.quantity > 1 && !draft.want.has(Number(card.catalog_id)));
    let cursor = 0;
    const more = tradeButton('続きを表示', appendPage, 'btn');
    function appendPage() {
      more.remove();
      options.append(pickerMatrix(results.slice(cursor, cursor + 80), 'give'));
      cursor += 80;
      if (cursor < results.length) options.append(more);
    }
    if (results.length) appendPage();
    if (!results.length) options.textContent = duplicates ? '該当するダブりがありません。チェックを外すと全所持写真を探せます。' : '該当する所持写真がありません。';
    $('#give-add-duplicates').textContent = results.length > 80 ? '検索結果全体から1枚ずつ残して追加' : '1枚ずつ残して追加';
    renderPicked('give');
  }
  function renderTradeReviewSummary() {
    const summary = $('#trade-review-summary-items');
    if (!summary || !draft) return;
    summary.replaceChildren();
    for (const [side, label, step] of [['give', '譲る写真', 1], ['want', '求める写真', 2]]) {
      const cards = [...draft[side].values()];
      const panel = tradeElement('section', '', 'trade-review-summary-side');
      const total = cards.reduce((sum, card) => sum + Number(card.quantity || 0), 0);
      panel.append(tradeElement('h4', label));
      panel.append(tradeElement('p', cards.length ? `${cards.length}種・${total}枚` : '未選択', 'trade-review-summary-count'));
      if (cards.length) {
        const list = tradeElement('ul');
        for (const card of cards.slice(0, 4)) {
          list.append(tradeElement('li', `${photoLabel(card)} ×${Number(card.quantity || 1)}`));
        }
        if (cards.length > 4) list.append(tradeElement('li', `ほか${cards.length - 4}種`, 'muted'));
        panel.append(list);
      }
      panel.append(tradeButton('内容を編集', () => goTradeEditorStep(step), 'btn ghost'));
      summary.append(panel);
    }
  }

  function renderPicked(side) {
    for (const [id, { button, card }] of choiceCells[side]) {
      const selected = draft[side].get(id);
      choiceState(button, card, !!selected, side === 'give' ? (selected ? '譲る ' + selected.quantity + '枚' : '所持 ' + card.quantity + '枚') : '');
    }
    const itemsRequired = tradeError({ data: { error: 'trade_items_required' } });
    if ((draft.give.size || draft.want.size) && $('#trade-step-error')?.textContent === itemsRequired) {
      $('#trade-step-error').textContent = '';
      if ($('#trade-form-error').textContent === itemsRequired) $('#trade-form-error').textContent = '';
    }
    const list = $('#' + side + '-picked');
    const cards = [...draft[side].values()];
    list.replaceChildren();
    $('#' + side + '-count').textContent = cards.length ? cards.length + '種選択中' : '';
    const section = (host, entries, title) => {
      host.replaceChildren();
      if (!entries.length) return;
      const headline = tradeElement('h4', title);
      headline.append(tradeElement('span', entries.length + '種'));
      host.append(headline);
      for (const { name, kinds } of tradePhotoGroups(entries)) {
        const member = tradeElement('div', '', 'selected-member');
        member.append(tradeElement('strong', name));
        for (const { kind, poses } of kinds) {
          member.append(tradeElement('p', kind, 'selected-kind'));
          for (const card of poses.values()) member.append(pickedControls(card, side));
        }
        host.append(member);
      }
    };
    if (side === 'give') {
      const fromHome = cards.filter(c => c.fromCollection);
      section($('#give-from-home'), fromHome, '所持一覧から追加');
      section(list, cards.filter(c => !c.fromCollection), '譲るリスト');
    } else section(list, cards, '求めるリスト');
    renderTradeReviewSummary();
    saveTradeDraft();
  }

  function pickedControls(card, side) {
    const id = Number(card.catalog_id);
    const label = photoLabel(card);
    const block = tradeElement('div', '', 'selected-photo');
    const controls = tradeElement('div', '', 'selected-photo-row');
    const pose = tradeElement('span', card.pose, 'selected-pose');
    controls.append(pose);
    if (side === 'give') {
      const owned = stock.get(id);
      const amount = tradeButton(card.quantity + '枚', () => chooseGiveQuantity(owned), 'selected-amount', 'pencil');
      amount.setAttribute('aria-label', label + 'の譲る枚数 ' + card.quantity + '枚を変更');
      amount.disabled = !owned;
      pose.append(tradeElement('small', '所持 ' + (owned?.quantity || 0) + '枚'));
      controls.append(amount);
    } else {
      const amount = tradeButton(card.quantity + '枚', () => openTenkey(card.quantity, n => {
        card.quantity = n;
        showAmount();
        renderTradeReviewSummary();
        saveTradeDraft();
      }, 1, Infinity, 10), 'selected-amount');
      function showAmount() {
        amount.textContent = card.quantity + '枚';
        amount.setAttribute('aria-label', label + 'の希望枚数 ' + card.quantity + '枚を変更');
      }
      showAmount();
      const star = tradeButton('', () => {
        card.priority = !card.priority;
        star.setAttribute('aria-pressed', String(card.priority));
        saveTradeDraft();
      }, 'trade-priority-toggle', 'star');
      star.setAttribute('aria-pressed', String(!!card.priority));
      star.setAttribute('aria-label', label + 'を優先する');
      controls.append(amount, star);
    }
    const remove = tradeButton('', () => {
      draft[side].delete(id);
      const next = block.nextElementSibling?.querySelector('button') || block.previousElementSibling?.querySelector('button');
      renderPicked(side);
      const target = next && root.querySelector('[aria-label="' + CSS.escape(next.getAttribute('aria-label')) + '"]');
      (target || choiceCells[side].get(id)?.button || $('#' + side + '-count')).focus({ preventScroll: true });
    }, 'trade-picked-remove', 'x');
    remove.setAttribute('aria-label', label + 'を外す');
    controls.append(remove);
    block.append(controls);
    if (card.committed) block.append(tradeElement('small', '交換予定で ' + card.committed + '枚を非表示', 'trade-committed-note'));
    return block;
  }
  function pickTradePhoto(side, card, quantity = 1) {
    const id = Number(card.catalog_id);
    if (draft[side].has(id)) return false;
    if (draft[side === 'give' ? 'want' : 'give'].has(id)) {
      showTradeFormError('同じ写真を譲る側と求める側の両方には選べません。', { reveal: false });
      return false;
    }
    $('#trade-form-error').textContent = '';
    $('#trade-step-error').textContent = '';
    draft[side].set(id, { ...card, catalog_id: id, quantity });
    renderPicked(side);
    return true;
  }
  async function searchWants(query, version) {
    const options = $('#want-options');
    const status = $('#want-status');
    try {
      const { groups } = await api('api/catalog.php?action=search&q=' + encodeURIComponent(query));
      if (version !== wantSearchVersion) return;
      if (!groups.length) status.textContent = '候補がありません。衣装名の一部などで検索してください。';
      else status.textContent = groups.length >= 40 ? '候補が多い場合は、メンバーと衣装名を組み合わせてください。' : '探しているポーズを選んでください。';
      const entries = groups.flatMap(group => group.poses.map(pose => ({
        ...pose, member_name: group.member_name, kind_name: group.kind_name,
      })));
      if (entries.length) options.append(pickerMatrix(entries, 'want'));
      renderPicked('want');
    } catch (err) {
      if (version === wantSearchVersion) status.textContent = tradeError(err);
    }
  }
  function selectedModes() {
    return [$('#edit-mail').checked && 'mail', $('#edit-live-mode').checked && 'live'].filter(Boolean);
  }
  function selectedDates() {
    return [$('#edit-date'), ...$$('#edit-extra-dates input')].map(input => input.value).filter(Boolean);
  }
  function addTradeDate(value = '', focus = false) {
    const row = tradeElement('div', '', 'trade-extra-date');
    const label = tradeElement('label', '追加の日程', 'field-label');
    const input = tradeElement('input');
    input.type = 'date'; input.value = value; input.min = board.today;
    const remove = tradeButton('削除', () => {
      row.remove(); updateLiveFields(); saveTradeDraft();
      $('#edit-add-date').focus();
    }, 'btn ghost', 'trash-2');
    const syncRemoveLabel = () => remove.setAttribute('aria-label',
      input.value ? `${input.value}の日程を削除` : '追加の日程を削除');
    syncRemoveLabel();
    input.addEventListener('change', () => { syncRemoveLabel(); saveTradeDraft(); });
    label.append(input); row.append(label, remove);
    $('#edit-extra-dates').append(row);
    updateLiveFields();
    if (focus) input.focus();
  }
  function updateLiveFields() {
    const live = $('#edit-live-mode').checked;
    $('#edit-mode').value = live ? 'live' : 'mail';
    const mail = $('#edit-mail').checked;
    $$('#edit-terms [data-mail-term]').forEach(label => {
      label.classList.toggle('hidden', !mail);
      label.querySelector('input').disabled = !mail;
    });
    $('#edit-live').classList.toggle('hidden', !live);
    if ($('#trade-advanced-summary')) updateAdvancedSummary();
    $$('#edit-live input').forEach(input => { input.disabled = !live; });
    for (const id of ['edit-date', 'edit-event']) $('#' + id).required = live;
    const atLimit = $$('#edit-extra-dates input').length >= 29;
    $('#edit-add-date').disabled = !live || atLimit;
    $('#edit-date-limit').classList.toggle('hidden', !atLimit);
  }
  // 畳んだ「詳しい設定」の見出しに今の設定を1行で出し、開かなくても内容が分かるようにする
  function updateAdvancedSummary() {
    const parts = selectedTerms().map(key => TERM_LABELS[key]);
    if ($('#edit-note').value.trim()) parts.push('ひとことあり');
    $('#trade-advanced-summary').textContent = parts.join('・');
  }
  function collectTradeDraft() {
    const fields = Object.fromEntries(editorFields.map(key => [key, $('#edit-' + key).value]));
    return { step: tradeWizardStep, fields, give: [...draft.give], want: [...draft.want], token: draft.token, revision: draft.revision,
      modes: selectedModes(), dates: selectedDates(), terms: selectedTerms(),
      shareImages: $('#edit-share-images').checked, acceptComments: $('#edit-accept-comments').checked, listingImages: $('#edit-listing-images').checked };
  }
  function tradeDraftSignature(data) {
    const { step, ...content } = data;
    return JSON.stringify(content);
  }
  // 下書きは端末に自動保存し、タブを閉じても次回開いたときに復元する。
  function saveTradeDraft() {
    if (!draft || $('#trade-editor').classList.contains('hidden')) return;
    try {
      // 端末に書けない環境でも、このタブの間は下書きを覚えて復元できる。
      const saved = storageSet(draftKey, JSON.stringify(collectTradeDraft()));
      $('#trade-draft-status').textContent = saved
        ? '下書きを自動保存しました。'
        : '下書きはこのタブを開いている間だけ保持されます。';
    } catch { $('#trade-draft-status').textContent = '下書きを保存できませんでした。'; }
  }
  function restoreTradeDraft() {
    let saved;
    try { saved = JSON.parse(storageGet(draftKey)); } catch { return; }
    if (!saved?.fields || !Array.isArray(saved.give) || !Array.isArray(saved.want)) return;
    if (saved.token !== draft.token || saved.revision !== draft.revision) {
      storageRemove(draftKey);
      $('#trade-draft-status').textContent = '募集が更新されたため、公開中の内容を表示しています。';
      return;
    }
    if (Number.isInteger(saved.step) && saved.step >= 1 && saved.step <= 4) tradeWizardStep = saved.step;
    for (const key of editorFields) $('#edit-' + key).value = saved.fields[key] ?? $('#edit-' + key).value;
    // コレクションで作った写真だけの下書きは、募集の渡し方をそのまま引き継ぐ。
    if (saved.modes || saved.fields.mode) {
      const modes = saved.modes || [saved.fields.mode];
      $('#edit-mail').checked = modes.includes('mail');
      $('#edit-live-mode').checked = modes.includes('live');
    }
    if (saved.dates) { $('#edit-date').value = saved.dates[0] || ''; $('#edit-extra-dates').replaceChildren(); saved.dates.slice(1).forEach(addTradeDate); }
    if (Array.isArray(saved.terms)) setTerms(saved.terms);
    if (typeof saved.shareImages === 'boolean') $('#edit-share-images').checked = saved.shareImages;
    updateCommentSetting();
    if (typeof saved.acceptComments === 'boolean') $('#edit-accept-comments').checked = saved.acceptComments;
    if (typeof saved.listingImages === 'boolean') $('#edit-listing-images').checked = saved.listingImages;
    draft.give = new Map(saved.give);
    draft.want = new Map(saved.want);
    // 交換予定は下書きの保存後に変わる場合がある。枚数や由来を残し、予約数だけ更新する。
    for (const side of ['give', 'want']) {
      const committed = new Map((board.own?.[side] || []).map(c => [Number(c.catalog_id), c.committed]));
      for (const [id, card] of draft[side]) card.committed = committed.get(id) || 0;
    }
    $('#trade-draft-status').textContent = '下書きを復元しました。';
  }
  function validateTradeEditorStep(step) {
    // 非表示の入力欄でブラウザの検証が止まらないよう、先に該当ステップを開く。
    const invalid = $(`[data-trade-step-panel="${step}"] :invalid:is(input, select, textarea)`);
    let field = invalid;
    let message = '';
    if (step === 3 && !selectedModes().length) {
      field = $('#edit-mail');
      message = '郵送か公演日の手渡しを選んでください。';
    } else if (step === 3 && !$('#edit-alias').value.trim()) {
      field = $('#edit-alias');
      message = '募集に表示する名前を入力してください。';
    } else if (step === 3 && $('#edit-live-mode').checked && !$('#edit-event').value.trim()) {
      field = $('#edit-event');
      message = '公演名を入力してください。';
    }
    if (!field) return true;
    if (tradeWizardStep !== step) goTradeEditorStep(step, { skipValidation: true, focus: false });
    for (let parent = field.parentElement; parent; parent = parent.parentElement) {
      if (parent.matches('details')) parent.open = true;
    }
    if (message) showTradeFormError(message, { reveal: false });
    else field.reportValidity();
    field.focus();
    return false;
  }
  function updateTradeWizardUI({ focus = false } = {}) {
    const form = $('#trade-editor');
    form.noValidate = tradeWizardActive;
    form.classList.toggle('is-mobile-wizard', tradeWizardActive);
    for (const panel of $$('[data-trade-step-panel]')) {
      panel.hidden = tradeWizardActive && Number(panel.dataset.tradeStepPanel) !== tradeWizardStep;
    }
    for (const button of $$('[data-trade-step-go]')) {
      const step = Number(button.dataset.tradeStepGo);
      const current = step === tradeWizardStep;
      button.disabled = tradeWizardActive && step > tradeWizardStep + 1;
      button.classList.toggle('is-current', current);
      button.classList.toggle('is-complete', step < tradeWizardStep);
      if (current) button.setAttribute('aria-current', 'step');
      else button.removeAttribute('aria-current');
      button.setAttribute('aria-label', `ステップ${step}：${tradeStepNames[step - 1]}`);
    }
    const label = $('#trade-create-step-label');
    label.textContent = `ステップ${tradeWizardStep} / 4：${tradeStepNames[tradeWizardStep - 1]}`;
    const progress = $('.trade-create-progress-track');
    progress.setAttribute('aria-valuenow', String(tradeWizardStep));
    progress.setAttribute('aria-valuetext', `4ステップ中${tradeWizardStep}番目`);
    $('#trade-create-progress-fill').style.width = `${tradeWizardStep * 25}%`;
    renderTradeReviewSummary();
    updateLiveFields();
    updateTradeActions();
    if (focus) {
      const target = [$('#give-title'), $('#want-title'), $('#trade-contact-heading'), $('#trade-review-summary-title')][tradeWizardStep - 1] || label;
      if (target.matches('h2, h3')) target.tabIndex = -1;
      const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
      target.scrollIntoView({ behavior, block: 'start' });
      target.focus({ preventScroll: true });
    }
  }
  function goTradeEditorStep(target, { focus = true, skipValidation = false } = {}) {
    if ($('#trade-publish').disabled) return false;
    const next = Math.max(1, Math.min(4, Number(target) || 1));
    if (tradeWizardActive && !skipValidation && next > tradeWizardStep) {
      if (next > tradeWizardStep + 1 || !validateTradeEditorStep(tradeWizardStep)) return false;
      // 譲・求の両方が空なら、欲しい写真の手順を出るときに止める（受渡しまで進んでから1へ戻さない）
      if (next === 3 && !draft.give.size && !draft.want.size) {
        showTradeFormError(tradeError({ data: { error: 'trade_items_required' } }), { reveal: false });
        $('#want-query')?.focus();
        return false;
      }
      if (next === 4 && !draft.give.size && !draft.want.size) {
        tradeWizardStep = 1;
        updateTradeWizardUI({ focus: true });
        showTradeFormError(tradeError({ data: { error: 'trade_items_required' } }), { reveal: false });
        return false;
      }
    }
    tradeWizardStep = next;
    $('#trade-step-error').textContent = '';
    $('#trade-form-error').textContent = '';
    updateTradeWizardUI({ focus });
    saveTradeDraft();
    return true;
  }
  /* 公開・更新の応答が届かなかったとき、サーバーの自分の募集が送った内容になっているか */
  let publishUncertain = false;
  async function publishedOnServer(body) {
    try {
      const { own } = await api(tradeApi, { signal, cache: 'no-store' });
      if (!own || (body.token && own.token !== body.token)) return false;
      const same = side => {
        const sent = new Map(body[side].map(card => [Number(card.catalog_id), Number(card.quantity)]));
        return own[side].length === sent.size && own[side].every(card => sent.get(Number(card.catalog_id)) === Number(card.quantity));
      };
      const modes = list => [...list].sort().join(',');
      return same('give') && same('want') && own.alias === body.alias && (own.note || '') === body.note
        && modes(listingModes(own)) === modes(body.modes);
    } catch { return false; }
  }
  async function openTradeEditor(giveId, wanted) {
    publishUncertain = false;
    const own = board.own;
    tradeWizardActive = tradeWizardMedia.matches;
    tradeWizardStep = wanted && !giveId ? 2 : 1;
    draft = { give: new Map(), want: new Map(), revision: own?.revision || 0, token: own?.token || '' };
    for (const side of ['give', 'want']) {
      for (const card of own?.[side] || []) draft[side].set(Number(card.catalog_id), { ...card, catalog_id: Number(card.catalog_id) });
    }
    $('#trade-editor').reset();
    $('#edit-extra-dates').replaceChildren();
    $('#trade-editor-title').textContent = own ? '募集を編集' : '募集を作る';
    $('#trade-publish').textContent = own ? '募集を更新する' : '募集を公開する';
    $('#edit-alias').value = own?.alias || (state.user.display_name || state.user.username || '').slice(0, 30);
    for (const key of ['contact', 'note', 'date', 'event']) $('#edit-' + key).value = own?.[key] || '';
    $('#edit-contact').value = own?.contact || board.saved_contact || '';
    $('#edit-share-images').checked = own?.share_images !== false;
    $('#edit-accept-comments').checked = own?.accept_comments !== false;
    $('#trade-contact-status').textContent = '';
    const modes = own ? listingModes(own) : [$('#trade-mode').value === 'live' ? 'live' : 'mail'];
    $('#edit-mail').checked = modes.includes('mail');
    $('#edit-live-mode').checked = modes.includes('live');
    const dates = own ? listingDates(own) : [];
    $('#edit-date').value = dates[0] || '';
    dates.slice(1).forEach(addTradeDate);
    $('#edit-visibility').value = own?.visibility || 'public';
    updateCommentSetting();
    $('#edit-listing-images').checked = Boolean(own?.image_ids?.length);
    setTerms(own ? listingTerms(own) : []);
    if (!own && $('#trade-mode').value === 'live') $('#edit-date').value = $('#trade-date').value;
    $('#trade-form-error').textContent = '';
    $('#trade-step-error').textContent = '';
    $('#trade-draft-status').textContent = '入力内容はこの端末に自動保存されます。';
    restoreTradeDraft();
    if (giveId || wanted) tradeWizardStep = giveId ? 1 : 2;
    else if (tradeParams.get('compose') === '1') tradeWizardStep = 1;
    syncNoteCount();
    $('#trade-advanced').open = false;
    updateAdvancedSummary();
    $('#want-status').textContent = 'メンバーと衣装名を組み合わせると絞り込めます。';
    $('#want-options').replaceChildren();
    wantSearchVersion++;
    if (wanted && pickTradePhoto('want', wanted)) {
      draft.want.get(Number(wanted.catalog_id)).quantity = Number(wanted.quantity);
      renderTradeReviewSummary();
    }
    for (const side of ['give', 'want']) renderPicked(side);
    updateLiveFields();
    tradeEditorBaseline = tradeDraftSignature(collectTradeDraft());
    renderGiveOptions();
    $('#trade-board').classList.add('hidden');
    $('#trade-compose').classList.add('hidden');
    setTradePanelHidden(true);
    $('#trade-editor').classList.remove('hidden');
    $('#view-trade').classList.add('trade-composing');
    $('.trade-wishlist-link').classList.add('hidden');
    updateTradeWizardUI();
    $('#trade-editor-title').tabIndex = -1;
    $('#trade-editor-title').focus();
    const give = stock.get(giveId);
    const opening = draft;
    if (give && !opening.give.has(giveId) && await confirmLastTradeCopy(give, 1)
      && active() && draft === opening && !$('#trade-editor').classList.contains('hidden')) {
      pickTradePhoto('give', give);
    }
  }
  function updateTradeActions() {
    const form = $('#trade-editor');
    const submit = $('#trade-publish');
    const stepLabel = ['次へ：求める写真', '次へ：受渡し方法', '次へ：公開設定', submit.textContent];
    view.setActions(form.classList.contains('hidden') ? null : {
      label: tradeWizardActive ? stepLabel[tradeWizardStep - 1] : submit.textContent,
      disabled: submit.disabled,
      save: !tradeWizardActive || tradeWizardStep === 4,
      cancelLabel: '募集一覧に戻る', cancel: () => { if (!submit.disabled) requestHideTradeEditor(); },
      primary: () => tradeWizardActive && tradeWizardStep < 4
        ? goTradeEditorStep(tradeWizardStep + 1)
        : form.requestSubmit(submit),
    });
  }
  function hideTradeEditor() {
    $('#view-trade').classList.remove('trade-composing');
    $('.trade-wishlist-link').classList.remove('hidden');
    view.setActions(null);
    $('#trade-compose').classList.remove('hidden');
    $('#trade-editor').classList.add('hidden');
    $('#trade-board').classList.remove('hidden');
    setTradePanelHidden(false);
    $('#trade-compose').focus();
  }
  /** キャンセル時は、変更があれば下書きを保存するか確認してから閉じる。 */
  async function requestHideTradeEditor() {
    if (!draft || $('#trade-editor').classList.contains('hidden')) return;
    let current = '';
    try { current = tradeDraftSignature(collectTradeDraft()); } catch {}
    if (!current || current === tradeEditorBaseline) { hideTradeEditor(); return; }
    const choice = await draftChoiceDialog('入力途中の内容があります。下書きを保存しますか？');
    if (choice === 'stay' || !active()) return;
    if (choice === 'discard') storageRemove(draftKey);
    hideTradeEditor();
  }
  function exchangeDialog(title) {
    const dialog = tradeElement('dialog', '', 'surface-panel trade-copy-dialog trade-exchange-dialog');
    dialog.setAttribute('aria-label', title);
    const content = tradeElement('div', '', 'trade-fields');
    const status = tradeElement('p', '', 'muted trade-dialog-status');
    status.setAttribute('role', 'status');
    const close = tradeDialogClose(dialog);
    dialog.append(tradeElement('h2', title), status, content, close);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    root.append(dialog);
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    return { dialog, content, status, close };
  }

  /* 交換の待ち画面で、相手の操作を確かめる通信が通らないとき、そのことを画面に出す。
     黙って「読み取ってください」のまま待たせると、電波の弱い会場で止まったのか分からない。
     失敗が続くほど確認の間隔を空け（最大12秒）、つながったら（online）すぐ確かめ直す。 */
  function exchangeConnection(dialog, anchor, recheck) {
    const note = tradeElement('p', '', 'trade-net-note hidden');
    note.setAttribute('role', 'status');
    anchor.after(note);
    let failures = 0;
    const onOnline = () => { if (dialog.open && active()) recheck(); };
    window.addEventListener('online', onOnline, { signal });
    dialog.addEventListener('close', () => window.removeEventListener('online', onOnline), { once: true });
    return {
      ok() {
        if (!failures) return;
        failures = 0;
        note.classList.add('hidden');
        note.textContent = '';
      },
      fail() {
        failures++;
        note.textContent = navigator.onLine === false
          ? 'オフラインです。つながると自動で確認を再開します。'
          : '電波が弱く、相手の操作を確認できていません。つながり次第、自動で確認を続けます。';
        note.classList.remove('hidden');
      },
      delay(base) { return pollDelay(failures ? Math.min(base * 2 ** failures, 12000) : base); },
    };
  }

  /* 画像は複製しない。サーバーには「この写真を共有する」ことだけを伝え、
     相手が開いたときに自分の Google Drive から中継する */
  async function shareExchangePhotos(token, cards, status, button, listing = null) {
    button.disabled = true;
    try {
      const { holdings } = await api('api/holdings.php?action=list', { signal });
      const onDrive = new Set(holdings.filter(h => h.drive_file_id).map(h => Number(h.catalog_id)));
      const matches = cards.filter(card => onDrive.has(Number(card.catalog_id)));
      if (!matches.length) { status.textContent = '渡す写真に、Google Driveに保存した画像がありません。'; return 0; }
      if (!await requirePhotoDrive() || !active()) return;
      let sent = 0;
      for (const card of matches) {
        status.textContent = `画像を共有中（${sent}/${matches.length}）`;
        await post(tradeApi, listing
          ? { action: 'share_listing_image', token, revision: listing.revision, catalog_id: card.catalog_id }
          : { action: 'share_exchange_image', exchange: token, catalog_id: card.catalog_id });
        sent++;
      }
      status.textContent = listing ? `${sent}枚を募集に掲載しました。` : `${sent}枚を相手と共有できる状態にしました。`;
      return sent > 0;
    } catch (error) {
      status.textContent = tradeError(error);
    } finally {
      button.disabled = false;
    }
  }

  function showTradeImageUsage(element) {
    api(tradeApi + '?action=image_quota', { signal }).then(({ used, limit }) => {
      if (element.isConnected) element.textContent = `画像の共有 ${used} / ${limit}枚`;
    }).catch(() => { /* The server still enforces the limit. */ });
  }

  function openListingImages(listing) {
    const { content, status } = exchangeDialog('募集に写真画像を載せる');
    content.append(tradeElement('p', '譲に登録した写真の画像を、募集を見た人に公開します。画像は櫻フォトに複製せず、あなたのGoogle Driveから表示します。QRで交換が成立すると、相手が保存できるようになります。'));
    const usage = tradeElement('p', '', 'muted trade-hint');
    content.append(usage);
    showTradeImageUsage(usage);
    content.append(tradeButton('画像を掲載', async event => {
      if (await shareExchangePhotos(listing.token, listing.give, status, event.currentTarget, listing)) await loadTrade(true);
      showTradeImageUsage(usage);
    }, 'btn primary', 'image'));
    if (listing.image_ids?.length) {
      content.append(tradeButton('掲載した画像を取り下げる', async event => {
        if (!await confirmDialog('募集に載せた画像（' + listing.image_ids.length + '枚）を取り下げますか？', { okLabel: '取り下げる' })) return;
        event.currentTarget.disabled = true;
        try {
          await unshareListingImages(listing.token);
          status.textContent = '画像を取り下げました。';
          await loadTrade(true);
          showTradeImageUsage(usage);
        } catch (error) { status.textContent = tradeError(error); event.currentTarget.disabled = false; }
      }, 'btn danger', 'trash-2'));
    }
  }
  const unshareListingImages = token => post(tradeApi, { action: 'unshare_listing_images', token });

  function appendExchangeDownloads(content, status, exchange) {
    const pending = exchange.images.filter(image => !image.saved);
    if (!pending.length) return;
    const save = tradeButton(`受け取った画像を保存（${pending.length}枚）`, async () => {
      save.disabled = true;
      try {
        const { holdings } = await api('api/holdings.php?action=list', { signal });
        const imagedKeys = new Set(holdings.filter(h => h.drive_file_id)
          .map(h => photoPoseKey(h.member_name, h.kind_name, h.pose)));
        const imaged = new Set(exchange.want.filter(card => imagedKeys.has(photoPoseKey(card.member_name, card.kind_name, card.pose)))
          .map(card => Number(card.catalog_id)));
        if (pending.some(image => !imaged.has(image.catalog_id)) && (!await requirePhotoDrive() || !active())) return;
        let failure = null;
        for (const image of pending) {
          if (image.saved) continue;
          status.textContent = '受け取った画像を保存中…';
          let driveId;
          if (!imaged.has(image.catalog_id)) {
            const reservation = await post(tradeApi, { action: 'reserve_exchange_image', exchange: exchange.token, catalog_id: image.catalog_id });
            if (reservation.saved) { image.saved = true; continue; }
            driveId = reservation.id;
            const url = tradeApi + '?' + new URLSearchParams({ action: 'exchange_image', exchange: exchange.token, catalog_id: image.catalog_id });
            const response = await fetch(url, { signal: withTimeout(60000, signal), cache: 'no-store' });
            if (!response.ok) {
              const code = (await response.json().catch(() => null))?.error;
              failure = tradeError(Object.assign(new Error(code), { data: { error: code } }));
              continue;
            }
            await ensurePhotoScan();
            const blob = await storageBlobFromFile(await response.blob());
            const card = exchange.want.find(entry => Number(entry.catalog_id) === image.catalog_id);
            await uploadDrivePhoto(driveId, blob, card ? photoLabel(card) : '交換した生写真');
          }
          await post(tradeApi, { action: 'save_exchange_image', exchange: exchange.token, catalog_id: image.catalog_id, drive_file_id: driveId });
          image.saved = true;
        }
        if (failure) { status.textContent = failure; return; }
        save.remove();
        status.textContent = '受け取った画像を処理しました。';
      } catch (error) {
        status.textContent = tradeError(error);
      } finally {
        save.disabled = false;
      }
    }, 'btn primary');
    content.append(save);
  }

  // QR交換の完了確認。画面が見えていない間は確認を止めて通信と電池を節約し、
  // 戻った時点で即確認する。残り時間は分が変わったときだけ案内を更新し、
  // 期限が切れたらQRを残さず作り直しの案内に切り替える。
  /**
   * QR を見せた人の確認画面: 自分が渡す写真（自分で決めた内容）と、相手が入力した「相手が渡す写真」を並べ、
   * 確かめて「完了」を押したときに双方の所持が動く。違っていれば差し戻す。
   * onReturned: 差し戻したあと / onDone: 完了したあと
   */
  function reviewProposal(container, status, exchange, onReturned, onDone = () => {}) {
    const box = tradeElement('div', '', 'trade-exchange-review');
    box.append(tradeElement('strong', (exchange.counterparty ? exchange.counterparty + 'さん' : '相手') + 'が内容を入力しました'),
      tradeElement('p', '渡す写真と受け取る写真を確かめてください。「交換を完了」を押すと、双方の所持に反映されます。', 'muted'));
    const cards = tradeElement('div');
    exchangeCards(cards, { give: exchange.give, want: exchange.proposal.cards });
    const actions = tradeElement('div', '', 'trade-plan-actions');
    const finish = async completed => {
      onDone();
      container.replaceChildren();
      exchangeCards(container, completed);
      status.textContent = '交換を完了し、双方の所持枚数と履歴に反映しました。';
      appendExchangeDownloads(container, status, completed);
      await loadTrade(true);
    };
    const confirm = tradeButton('交換を完了', async () => {
      confirm.disabled = back.disabled = true;
      status.textContent = '双方の所持枚数を更新中…';
      try {
        const result = await post(tradeApi, { action: 'confirm_exchange', exchange: exchange.token, rev: exchange.proposal.rev });
        await finish(result.exchange);
      } catch (err) {
        // 応答だけが届かなかった場合は、完了していたかをサーバーで確かめる（完了の送り直しは二重に反映されない）
        if (responseLost(err)) {
          status.textContent = '通信が途切れました。完了できたかを確かめています…';
          try {
            const { exchange: latest } = await api(tradeApi + '?exchange=' + encodeURIComponent(exchange.token), { signal, cache: 'no-store' });
            if (latest.completed_at) { await finish(latest); return; }
          } catch {}
          status.textContent = '電波が弱く、まだ完了していません。電波の良い場所で、もう一度「交換を完了」を押してください。';
          confirm.disabled = back.disabled = false;
          return;
        }
        status.textContent = err.data?.error === 'exchange_proposal_changed' ? '相手が内容を直しました。もう一度確かめてください。' : tradeError(err);
        confirm.disabled = back.disabled = false;
        if (err.data?.error === 'exchange_proposal_changed') onReturned();
      }
    }, 'btn primary', 'check');
    const back = tradeButton('差し戻す', async () => {
      confirm.disabled = back.disabled = true;
      try {
        await post(tradeApi, { action: 'return_exchange', exchange: exchange.token });
        container.replaceChildren(tradeElement('p', '差し戻しました。相手が入力し直すと、ここに出ます。', 'muted'));
        onReturned();
      } catch (err) {
        status.textContent = tradeError(err);
        confirm.disabled = back.disabled = false;
      }
    }, 'btn', 'rotate-ccw');
    actions.append(confirm, back);
    box.append(cards, actions);
    container.append(box);
    status.textContent = '';
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    navigator.vibrate?.(30);
  }

  function watchExchangeQr(dialog, status, area, recreate) {
    let poll;
    let expiryTimer;
    let finished = false;
    let lastMinutes = null;
    let exchange = null;
    let shownRev = 0;
    const stop = () => { clearTimeout(poll); clearTimeout(expiryTimer); };
    const onVisibility = () => {
      if (!document.hidden && exchange && !finished && dialog.open && active()) check();
    };
    document.addEventListener('visibilitychange', onVisibility, { signal });
    dialog.addEventListener('close', () => {
      finished = true;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    }, { once: true });
    /* 相手が8桁を入力したら、ここに4桁のワンタイムパスワードを大きく出す（相手に見せて入力してもらう） */
    const connection = exchangeConnection(dialog, status, () => {
      if (finished || !exchange) return;
      clearTimeout(poll);
      check();
    });
    const joinBox = tradeElement('div', '', 'trade-otp hidden');
    joinBox.setAttribute('role', 'status');
    joinBox.setAttribute('aria-live', 'assertive');
    let shownOtp = '';
    function showJoin(latest) {
      const join = latest.join;
      if (!joinBox.isConnected) area.prepend(joinBox);
      if (join?.otp) {
        if (join.otp === shownOtp) return;
        shownOtp = join.otp;
        joinBox.replaceChildren(
          tradeElement('span', (join.name ? join.name + 'さんが' : '相手が') + 'コードを入力しました', 'trade-otp-lead'),
          tradeElement('strong', join.otp, 'trade-otp-digits'),
          tradeElement('span', 'この4桁を、相手のスマホに入力してもらってください', 'muted trade-otp-note'));
        joinBox.classList.remove('hidden', 'is-joined');
        joinBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        navigator.vibrate?.(30);
      } else if (shownOtp && latest.counterparty_id) {
        shownOtp = '';
        joinBox.replaceChildren(tradeElement('span', '相手が参加しました。相手の画面で交換を進めてもらってください。', 'trade-otp-lead'));
        joinBox.classList.add('is-joined');
      } else if (shownOtp) {
        shownOtp = '';
        joinBox.classList.add('hidden');
      }
    }
    function showRemaining() {
      const expires = Number(exchange?.expires_at) * 1000;
      if (!Number.isFinite(expires) || expires <= 0) return;
      const minutes = Math.ceil((expires - Date.now()) / 60000);
      if (minutes < 1 || minutes === lastMinutes) return;
      lastMinutes = minutes;
      status.textContent = '相手のスマホで読み取ってください。リンクはあと約' + minutes + '分有効です。';
    }
    function expire() {
      if (finished || !dialog.open || !active()) return;
      finished = true;
      stop();
      status.textContent = 'リンクの有効期限が切れました。QRコードを作り直してください。';
      area.replaceChildren(tradeButton('新しいQRコードを作る', () => { dialog.close(); recreate(); }, 'btn', 'qr-code'));
    }
    function schedule() {
      if (finished || !dialog.open || !active() || document.hidden) return;
      const expires = Number(exchange?.expires_at) * 1000;
      if (Number.isFinite(expires) && expires > 0 && expires <= Date.now()) { expire(); return; }
      showRemaining();
      poll = setTimeout(check, connection.delay(3000));
    }
    async function check() {
      if (finished || !dialog.open || !active() || document.hidden || !exchange) return;
      clearTimeout(poll);
      try {
        const { exchange: latest } = await api(tradeApi + '?exchange=' + encodeURIComponent(exchange.token), { signal });
        if (finished || !dialog.open || !active()) return;
        connection.ok();
        showJoin(latest);
        if (latest.proposal && !latest.completed_at) {
          // 相手が入力した。内容を確かめて完了するまで、期限は延びている
          if (Number(latest.expires_at) !== Number(exchange.expires_at)) {
            exchange = { ...exchange, expires_at: latest.expires_at };
            clearTimeout(expiryTimer);
            expiryTimer = setTimeout(expire, Math.max(0, latest.expires_at * 1000 - Date.now()));
          }
          if (shownRev !== latest.proposal.rev) {
            shownRev = latest.proposal.rev;
            area.replaceChildren();
            reviewProposal(area, status, latest, () => { shownRev = 0; }, () => {
              finished = true;
              stop();
            });
          }
          poll = setTimeout(check, connection.delay(3000));
          return;
        }
        if (latest.completed_at) {
          finished = true;
          stop();
          area.replaceChildren();
          status.textContent = '交換が完了しました。';
          appendExchangeDownloads(area, status, latest);
          await loadTrade(true);
          return;
        }
      } catch (error) {
        if (error.status === 404 && !finished && dialog.open && active()) {
          finished = true;
          stop();
          status.textContent = 'この交換リンクは使えなくなりました。募集が続いている場合は、QRコードを作り直せます。';
          area.replaceChildren(tradeButton('新しいQRコードを作る', () => { dialog.close(); recreate(); }, 'btn', 'qr-code'));
          return;
        }
        if (responseLost(error)) connection.fail();
      }
      schedule();
    }
    return {
      start(next) {
        exchange = next;
        finished = false;
        lastMinutes = null;
        stop();
        const expires = Number(exchange?.expires_at) * 1000;
        if (Number.isFinite(expires) && expires > 0) {
          expiryTimer = setTimeout(expire, Math.max(0, expires - Date.now()));
        }
        schedule();
      },
    };
  }

  function commentButtonLabel(total) {
    return total ? '公開コメント（' + total + '）' : '公開コメント';
  }

  function openComments(listing, trigger) {
    const { dialog, content, status } = exchangeDialog('公開コメント');
    dialog.classList.add('comment-dialog');
    mountComments(listing, { dialog, content, status, trigger, heading: dialog.querySelector('h2') });
  }

  function mountComments(listing, { dialog, content, status, heading, trigger }) {
    const entries = new Map();
    let replying = null;
    let canReply = false;
    const count = tradeElement('span', '', 'trade-tag');
    heading.append(count);
    let threaded = true;
    const order = tradeElement('div', '', 'comment-order hidden');
    order.setAttribute('role', 'group');
    order.setAttribute('aria-label', 'コメントの表示方法');
    for (const [value, label] of [[true, '返信をまとめる'], [false, '新着順']]) {
      const button = tradeButton(label, () => {
        if (value === threaded) return;
        threaded = value;
        for (const option of order.children) option.setAttribute('aria-pressed', String(button === option));
        paintComments();
        scroll.scrollTop = 0;
      }, 'comment-order-btn');
      button.setAttribute('aria-pressed', String(value === threaded));
      order.append(button);
    }
    const toolbar = tradeElement('div', '', 'comment-toolbar');
    const refresh = tradeButton('更新', () => update(), 'btn ghost', 'refresh-cw');
    if (dialog) toolbar.append(tradeElement('strong', listing.alias + 'さんの募集'), refresh);
    else { heading.append(refresh); toolbar.classList.add('hidden'); }
    const notice = tradeElement('p', '', 'comment-notice');
    notice.id = (dialog ? 'dialog-' : '') + 'comment-notice';
    notice.append(photoIcons.create('eye'), '全員に公開されます。住所・電話番号・追跡番号は書かないでください。');
    const scroll = tradeElement('div', '', 'comment-scroll');
    const list = tradeElement('ol', '', 'public-comments');
    const empty = tradeElement('p', 'まだコメントはありません', 'muted hidden');
    let next = null;
    const older = tradeButton('以前のコメントを見る', () => update(null, next), 'btn hidden', 'chevron-down');
    scroll.append(list, older, empty);

    const editor = tradeElement('div', '', 'comment-editor hidden');
    const input = tradeElement('textarea');
    input.rows = 2;
    input.maxLength = 400;
    input.placeholder = 'この募集にコメントする';
    input.setAttribute('aria-label', '公開コメントの本文');
    const counter = tradeElement('span', '', 'muted');
    counter.id = (dialog ? 'dialog-' : '') + 'public-comment-length';
    const syncLength = bindCharCount(input, counter);
    input.setAttribute('aria-describedby', notice.id + ' ' + counter.id);
    const send = tradeButton('公開する', () => {
      if (input.value.trim()) update({ action: 'comment_add', text: input.value.trim(), parent_id: replying?.id });
    }, 'btn primary', 'send');
    const bar = tradeElement('div', '', 'comment-toolbar');
    bar.append(counter, send);
    const note = tradeElement('p', '', 'muted');
    const replyBar = tradeElement('div', '', 'comment-reply-bar hidden');
    const replyTarget = tradeElement('span');
    const cancel = tradeButton('', () => { selectParent(null); input.focus(); }, 'btn ghost', 'x');
    cancel.setAttribute('aria-label', '返信をやめる');
    replyBar.append(replyTarget, cancel);
    editor.append(replyBar, input, bar);
    function selectParent(item) {
      replying = item;
      replyBar.classList.toggle('hidden', !item);
      replyTarget.textContent = item ? item.author + ' さんに返信' : '';
      input.placeholder = item ? '返信も全員に公開されます' : 'この募集にコメントする';
      send.replaceChildren(photoIcons.create('send'), item ? '返信を公開' : '公開する');
    }
    content.append(toolbar, order, scroll, status, note, editor);
    if (dialog) content.insertBefore(notice, order);
    else editor.insertBefore(notice, bar);
    let busy = false;
    const syncSend = () => { send.disabled = busy || !input.value.trim(); };
    input.addEventListener('input', syncSend);

    function commentRow(item) {
      const row = tradeElement('li');
      const header = tradeElement('div', '', 'comment-byline');
      const by = tradeElement('div');
      const time = new Date(item.at * 1000);
      const clock = time.toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' });
      const stamp = tradeElement('time', listingDay(item.at) + ' ' + clock);
      stamp.dateTime = time.toISOString();
      by.append(tradeElement('strong', item.author, item.author === '募集主' ? 'comment-owner' : ''));
      if (item.mine) by.append(tradeElement('span', 'あなた', 'trade-tag'));
      by.append(stamp);
      header.append(by);
      function action(name, icon, run) {
        const button = tradeButton('', run, 'btn ghost', icon);
        button.title = name;
        button.setAttribute('aria-label', name);
        header.append(button);
      }
      if (state.user && !item.mine) action('コメントを通報', 'flag', () => openTradeReport(listing, item));
      if (item.removable) action('コメントを削除', 'trash-2', async () => {
        if (await confirmDialog('公開コメントを削除しますか？', { okLabel: '削除する' })) {
          update({ action: 'comment_delete', id: item.id });
        }
      });
      row.append(header);
      row.dataset.commentId = item.id;
      if (item.parent_id) {
        const target = item.parent_deleted ? '元のコメントは削除されました'
          : (item.parent_author || '前のコメント') + ' への返信' + (entries.has(item.parent_id) ? '' : '（以前のコメント）');
        row.append(tradeElement('small', target, 'comment-parent'));
      }
      row.append(tradeElement('p', item.text));
      if (canReply) {
        const reply = tradeButton('返信', () => {
          if (busy) return;
          selectParent(item);
          input.focus({ preventScroll: true });
          input.scrollIntoView({ block: 'center', behavior: 'instant' });
        }, 'btn ghost comment-reply', 'message-circle');
        reply.setAttribute('aria-label', item.author + ' に返信');
        row.append(reply);
      }
      return row;
    }

    // 新しい親から表示し、各スレッドは古い返信からたどる。カーソルの境界を越えて
    // 親が読み込まれたら枝を接続し直す。深い返信も画面の幅は確保する。
    function paintComments() {
      const rows = [...entries.values()].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
      const children = new Map();
      const roots = [];
      for (const item of rows) {
        if (!threaded || !entries.has(item.parent_id)) { roots.push(item); continue; }
        if (!children.has(item.parent_id)) children.set(item.parent_id, []);
        children.get(item.parent_id).push(item);
      }
      const fragment = document.createDocumentFragment();
      const pending = roots.reverse().map(item => ({ item, depth: 0, group: fragment }));
      while (pending.length) {
        const { item, depth, group } = pending.pop();
        const row = commentRow(item);
        if (depth || item.parent_id) row.classList.add('is-reply');
        group.append(row);
        if (!children.has(item.id)) continue;
        let branch = group;
        if (depth < 24) {
          branch = tradeElement('ol', '', depth < 2 ? 'comment-branch' : 'comment-branch deep');
          row.append(branch);
        }
        for (const child of children.get(item.id)) pending.push({ item: child, depth: depth + 1, group: branch });
      }
      list.replaceChildren(fragment);
    }

    async function update(change, before) {
      if (busy) return;
      busy = refresh.disabled = older.disabled = input.readOnly = cancel.disabled = true;
      syncSend();
      status.textContent = change ? '更新中…' : '読み込み中…';
      try {
        const params = new URLSearchParams({ action: 'comments', token: listing.token });
        if (before) params.set('before', before);
        const data = change ? await post(tradeApi, { ...change, token: listing.token })
          : await api(tradeApi + '?' + params, { signal, cache: 'no-store' });
        listing.comment_count = data.total;
        trigger?.replaceChildren(photoIcons.create('message-circle'), commentButtonLabel(data.total));
        if (!active() || (dialog && !dialog.open)) return;
        const previousCursor = next;
        const extended = entries.size > 50;
        if (!before && !change) {
          entries.clear();
          scroll.scrollTop = 0;
        }
        if (change?.action === 'comment_add') {
          input.value = '';
          syncLength();
          selectParent(null);
        }
        if (change?.action === 'comment_delete') {
          entries.delete(change.id);
          for (const child of entries.values()) {
            if (child.parent_id === change.id) { child.parent_deleted = true; child.parent_author = null; }
          }
          if (replying?.id === change.id) selectParent(null);
        }
        for (const item of data.comments) entries.set(item.id, item);
        next = change && extended ? previousCursor : data.next;
        canReply = !!(state.user && data.open);
        older.classList.toggle('hidden', !next);
        empty.classList.toggle('hidden', data.total > 0);
        count.textContent = data.total + '件';
        order.classList.toggle('hidden', data.total < 2);
        paintComments();
        if (change?.action === 'comment_add') {
          const added = data.comments.find(item => item.mine);
          if (added) list.querySelector('[data-comment-id="' + added.id + '"]')?.scrollIntoView({ block: 'nearest' });
        }
        status.textContent = '';
        note.textContent = !data.open ? 'この募集では新しいコメントを受け付けていません。'
          : !state.user ? '投稿するにはログインしてください。'
          : '投稿名　' + data.author;
        editor.classList.toggle('hidden', !data.open || !state.user);
      } catch (err) {
        if (err.data?.error === 'parent_missing') {
          selectParent(null);
          status.textContent = '返信先が削除されました。本文は残してあります。';
          return;
        }
        if (err.status === 404 && !change) {
          entries.clear();
          list.replaceChildren();
          order.classList.add('hidden');
          count.textContent = note.textContent = '';
          older.classList.add('hidden');
          empty.classList.add('hidden');
        }
        if (err.status === 404 || err.status === 403) editor.classList.add('hidden');
        status.textContent = err.status === 429 ? '少し待ってから投稿してください。'
          : err.data?.error === 'closed' ? 'この募集のコメント受付は終了しました。'
          : err.status === 404 ? '募集またはコメントが見つかりません。更新してください。' : tradeError(err);
      } finally {
        busy = refresh.disabled = older.disabled = input.readOnly = cancel.disabled = false;
        syncSend();
      }
    }
    update();
  }

  function listingDay(at) {
    const dayKey = ms => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric' }).format(ms);
    const yearOf = ms => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric' }).format(ms);
    const ms = at * 1000;
    if (dayKey(ms) === dayKey(Date.now())) return '今日';
    if (dayKey(ms) === dayKey(Date.now() - 86400000)) return '昨日';
    return new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', ...(yearOf(ms) === yearOf(Date.now()) ? {} : { year: 'numeric' }), month: 'long', day: 'numeric', weekday: 'short' }).format(ms);
  }
  function freshnessLabel(at) {
    const days = Math.floor((Date.now() / 1000 - at) / 86400);
    if (listingDay(at) === '今日') return '今日更新';
    if (listingDay(at) === '昨日') return '昨日更新';
    if (days < 7) return days + '日前に更新';
    if (days < 30) return Math.floor(days / 7) + '週間前に更新';
    return Math.max(1, Math.floor(days / 30)) + 'か月前に更新';
  }
  async function fetchPlans() {
    const { plans } = await api(tradeApi + '?action=plans', { signal, cache: 'no-store' });
    return plans;
  }
  async function depositPlanImages(plan, status) {
    if (!plan.share_images || !plan.give.length) return true;
    const { token } = await post(tradeApi, { action: 'plan_handover', id: plan.id });
    const sent = await shareExchangePhotos(token, plan.give, status, { disabled: false });
    return sent !== undefined;
  }
  /** 提案への合意を押す（取り消す）。合意の前に画像を預け、ふたりそろうと交換予定として確定する */
  async function agreeToPlan(plan, button, status, reopen) {
    if (!plan.confirmed.me) {
      if (!await confirmDialog(plan.confirmed.peer
        ? 'この内容で合意しますか？相手は合意済みなので、合意すると交換予定として確定します。内容を変えると合意はやり直しになります。'
        : 'この内容で合意しますか？ふたりとも合意すると交換予定として確定します。内容を変えると合意はやり直しになります。', { okLabel: '合意する', danger: false })) return;
    }
    button.disabled = true;
    try {
      if (!plan.confirmed.me && !await depositPlanImages(plan, status)) { button.disabled = false; return; }
      const result = await post(tradeApi, { action: 'plan_agree', id: plan.id, revision: plan.revision, on: !plan.confirmed.me });
      if (result.done) {
        await loadTrade(true);
        toast('交換が完了しました。所持枚数に反映しました', 'success');
      } else if (result.agreed) {
        toast('交換予定として確定しました', 'success');
      } else if (!plan.confirmed.me) {
      }
      reopen();
    } catch (err) {
      toast(tradeError(err));
      button.disabled = false;
      if (err.data?.error === 'plan_changed') reopen();
    }
  }
  /** 手渡しの「受け渡し完了」を押す（合意した予定でのみ）。ふたりそろうと交換を確定する */
  async function handoverPlan(plan, button, status, reopen) {
    if (!plan.handover.me) {
      if (!await confirmDialog(plan.handover.peer
        ? '受け渡しが終わったら押してください。相手は押し済みなので、押すと交換が確定し、所持枚数と募集に反映されます。'
        : '受け渡しが終わったら押してください。相手も押すと交換が確定し、所持枚数と募集に反映されます。', { okLabel: '受け渡し完了', danger: false })) return;
    }
    button.disabled = true;
    try {
      if (!plan.handover.me && !await depositPlanImages(plan, status)) { button.disabled = false; return; }
      const result = await post(tradeApi, { action: 'plan_handover_confirm', id: plan.id, revision: plan.revision, on: !plan.handover.me });
      if (result.done) {
        await loadTrade(true);
        toast('交換が完了しました。所持枚数に反映しました', 'success');
        reopen();
        if (result.plan.want.length && result.plan.exchange_token) openExchange(result.plan.exchange_token);
        return;
      }
      reopen();
    } catch (err) {
      toast(tradeError(err));
      button.disabled = false;
      if (err.data?.error === 'plan_changed' || err.data?.error === 'plan_not_agreed') reopen();
    }
  }

  /** QR の下に出す「交換コード」（数字8桁）。QR が読めないときに相手が入力する */
  function appendExchangeCode(container, exchange) {
    if (!exchange.code) return;
    const box = tradeElement('div', '', 'trade-code-box');
    box.append(tradeElement('span', '読み取れないときは、相手に「コードで交換」からこの番号を入力してもらいます', 'muted'),
      tradeElement('strong', exchange.code, 'trade-code-text'));
    container.append(box);
  }

  function startQuickExchange(prefill = null) {
    openPlanEditor(null, plan => showPlanQr(plan), { quick: true, prefill });
  }

  /** 「交換」ボタン: QR・コード・手動（相手が櫻フォトを使っていないとき）から選ぶ */
  function chooseExchangeMethod() {
    const { dialog, content } = exchangeDialog('交換する');
    const list = tradeElement('div', '', 'trade-qr-plans');
    const option = (title, detail, run, icon) => {
      const button = tradeElement('button', '', 'trade-qr-plan trade-method');
      button.type = 'button';
      const glyph = photoIcons.create(icon);
      button.append(glyph, tradeElement('strong', title), tradeElement('span', detail, 'muted'));
      button.addEventListener('click', () => { dialog.close(); run(); });
      list.append(button);
    };
    const local = state.user && !sharedView;
    const group = text => list.append(tradeElement('h3', text, 'exchange-group'));
    group('自分が見せる');
    option('QR・8桁コードを表示', local ? (board.own ? '交換予定や募集から選ぶ' : '交換予定や写真から選ぶ') : '相手に読み取ってもらう', startQrExchange, 'qr-code');
    if (local && board.own) option('その場で写真を選ぶ', '渡す・受け取る写真からQRを作る', () => startQuickExchange(), 'images');
    group('相手のコードを使う');
    option('QRを読み取る', 'カメラでスキャン', openQrScanner, 'camera');
    if (local) {
      option('8桁のコードを入力', 'カメラを使わずにつなぐ', showEnterCode, 'key-round');
      group('相手がアプリを使っていないとき');
      option('自分の所持だけ更新', '交換した写真を手動で記録', () => startManualExchange(), 'check');
    }
    content.append(list);
  }
  /** 手動: 募集があればその内容から、無ければ写真を選んで、自分の所持だけに反映する */
  function startManualExchange(prefill = null) {
    if (board.own && !prefill) { openSettlement(board.own); return; }
    openPlanEditor(null, async plan => {
      try {
        await post(tradeApi, { action: 'plan_complete', id: plan.id });
        if (await loadTrade(true)) toast('あなたの所持に反映しました', 'success');
      } catch (err) { toast(tradeError(err), 'error'); }
      refreshPanelContext();
    }, { quick: true, manual: true, prefill });
  }
  /** QRで交換: 予定している相手がいれば、その予定の写真と枚数を引き継いで QR を出す（QR の画面から編集もできる） */
  async function startQrExchange() {
    let plans = [];
    if (state.user) {
      try { ({ plans } = await api(tradeApi + '?action=plans', { signal })); } catch {}
      if (!active()) return;
    }
    // 共有の予定はふたりの「受け渡し完了」で確定するので、ここには出さない
    const planned = (plans || []).filter(plan => plan.status === 'planned' && !plan.shared);
    if (!planned.length) { qrWithoutPlan(); return; }
    const { dialog, content } = exchangeDialog('だれと交換しますか？');
    content.append(tradeElement('p', '予定している相手なら、予定の写真と枚数でQRコードを出します。', 'muted'));
    const list = tradeElement('div', '', 'trade-qr-plans');
    for (const plan of planned) {
      const button = tradeElement('button', '', 'trade-qr-plan');
      button.type = 'button';
      const count = side => plan[side].reduce((sum, card) => sum + Number(card.quantity), 0);
      const detail = [planMeta(plan), `渡す${count('give')}枚・受け取る${count('want')}枚`].filter(Boolean).join(' ・ ');
      button.append(tradeElement('strong', plan.partner_name), tradeElement('span', detail, 'muted'));
      button.addEventListener('click', () => { dialog.close(); showPlanQr(plan); });
      list.append(button);
    }
    content.append(list, tradeButton(board.own ? '自分の募集から選ぶ' : '写真を選んで交換', () => { dialog.close(); qrWithoutPlan(); }, 'btn', 'plus'));
  }
  function qrWithoutPlan() {
    const own = board.own && availableListing(board.own);
    // 募集が無くても、数枚だけ選んですぐ QR 交換できる
    if (!own || (!own.give.length && !own.want.length)) { startQuickExchange(); return; }
    // 募集中は渡す写真を選んで QR を出し、一時停止・期限切れは自分の募集カードと同じ選択肢を出す
    if (!own.paused && !expired(own)) showExchangeQr(own);
    else chooseTradeCompletion(own);
  }

  /** 枚数を選ぶ1行（−・数・＋）。0〜max */
  function quantityRow(card, idPrefix, initial, onChange = () => {}) {
    const row = tradeElement('div', '', 'field-label settle-row');
    const caption = tradeElement('label', photoLabel(card) + '（最大 ' + card.quantity + '枚）');
    const amount = tradeElement('input');
    amount.type = 'number'; amount.inputMode = 'numeric'; amount.enterKeyHint = 'done';
    amount.id = idPrefix + card.catalog_id;
    caption.htmlFor = amount.id;
    amount.min = '0'; amount.max = String(card.quantity); amount.step = '1';
    amount.value = String(Math.min(card.quantity, initial));
    amount.required = true;
    const stepper = tradeElement('span', '', 'trade-settle-stepper');
    const minus = tradeButton('', () => step(-1), 'btn', 'minus');
    const plus = tradeButton('', () => step(1), 'btn', 'plus');
    minus.setAttribute('aria-label', photoLabel(card) + 'を1枚減らす');
    plus.setAttribute('aria-label', photoLabel(card) + 'を1枚増やす');
    const sync = () => {
      minus.disabled = (amount.valueAsNumber || 0) <= 0;
      plus.disabled = amount.valueAsNumber >= card.quantity;
    };
    const step = delta => {
      amount.value = Math.max(0, Math.min(card.quantity, (amount.valueAsNumber || 0) + delta));
      sync(); onChange();
    };
    amount.addEventListener('input', () => { amount.removeAttribute('aria-invalid'); sync(); onChange(); });
    stepper.append(minus, amount, plus);
    sync();
    row.append(caption, stepper);
    return { row, amount, card };
  }
  const selectedExchangeCards = entries => entries.filter(entry => entry.amount.valueAsNumber > 0)
    .map(({ card, amount }) => ({ ...card, quantity: amount.valueAsNumber }));

  const pickedCards = entries => entries.filter(entry => entry.amount.valueAsNumber > 0)
    .map(({ card, amount }) => ({ catalog_id: Number(card.catalog_id), quantity: amount.valueAsNumber }));

  /** 相手が櫻フォトを使っていないときの入口（QR の画面の下に置く） */
  function soloReflectBox(onReflect) {
    const box = tradeElement('div', '', 'trade-solo');
    box.append(tradeElement('p', '相手が櫻フォトを使っていないときは、QRを使わずに自分の所持だけに反映できます。', 'muted trade-hint'),
      tradeButton('自分の所持だけに反映', onReflect, 'btn', 'check'));
    return box;
  }

  /* コードで交換: 8桁を入れ終えると、相手の画面に4桁のワンタイムパスワードが出る。
     それを入れ終えると参加できる（どちらも入れ終えた時点で自動で進む） */
  function codeField(length, label) {
    const input = tradeElement('input', '', 'trade-code-input');
    input.type = 'text'; input.inputMode = 'numeric'; input.autocomplete = 'one-time-code';
    input.pattern = '[0-9]*'; input.maxLength = length; input.enterKeyHint = 'go';
    input.placeholder = '0'.repeat(length);
    input.setAttribute('aria-label', label);
    input.style.setProperty('--digits', length);
    input.addEventListener('input', () => {
      const digits = input.value.replace(/\D/g, '').slice(0, length);
      if (digits !== input.value) input.value = digits;
      input.removeAttribute('aria-invalid');
    });
    return input;
  }
  // 8桁の番号は相手のQRの下に表示される。
  function showEnterCode() {
    const { dialog, content, status } = exchangeDialog('コードで交換');
    const lead = tradeElement('p', '相手の画面に出ている8桁の番号を入力してください。', 'muted');
    const codeInput = codeField(8, '交換コード（8桁）');
    content.append(lead, codeInput);
    content.append(
      tradeButton('自分がコードを表示する', () => { dialog.close(); startQrExchange(); }, 'trade-panel-link', 'qr-code'),
      tradeButton('QRコードをカメラで読み取る', () => { dialog.close(); openQrScanner(); }, 'trade-panel-link', 'camera'));
    codeInput.focus();
    let code = '';
    let busy = false;
    codeInput.addEventListener('input', async () => {
      if (codeInput.value.length !== 8 || busy) return;
      busy = true;
      code = codeInput.value;
      status.textContent = '探しています…';
      try {
        const result = await post(tradeApi, { action: 'exchange_join', code });
        if (!dialog.open) return;
        if (result.token) { dialog.close(); openExchange(result.token); return; }
        askOtp();
      } catch (err) {
        status.textContent = err.status === 404 ? 'この番号の交換は見つかりません。期限切れか、入力の間違いです。'
          : err.status === 429 ? '入力の間違いが続いたため、しばらく待ってからお試しください。' : tradeError(err);
        codeInput.setAttribute('aria-invalid', 'true');
        codeInput.select();
      } finally { busy = false; }
    });
    function askOtp() {
      status.textContent = '';
      lead.textContent = '相手の画面に4桁のワンタイムパスワードが出ました。入力してください。';
      const otpInput = codeField(4, 'ワンタイムパスワード（4桁）');
      codeInput.replaceWith(otpInput);
      otpInput.focus();
      otpInput.addEventListener('input', async () => {
        if (otpInput.value.length !== 4 || busy) return;
        busy = true;
        status.textContent = '確認しています…';
        try {
          const { token } = await post(tradeApi, { action: 'exchange_join_confirm', code, otp: otpInput.value });
          if (!dialog.open) return;
          dialog.close();
          openExchange(token);
        } catch (err) {
          const reason = err.data?.error;
          if (reason === 'otp_wrong') {
            status.textContent = `番号が違います（あと${err.data.left}回）。相手の画面をもう一度確かめてください。`;
            otpInput.value = ''; otpInput.setAttribute('aria-invalid', 'true');
          } else {
            status.textContent = reason === 'otp_locked' ? '間違いが続いたため、8桁の番号から入力し直してください。'
              : reason === 'otp_expired' ? 'ワンタイムパスワードの期限が切れました。8桁の番号から入力し直してください。' : tradeError(err);
            if (reason === 'otp_locked' || reason === 'otp_expired') { dialog.close(); showEnterCode(); }
          }
        } finally { busy = false; }
      });
    }
  }

  /* ---- QRコード読み取り（サイト内のカメラで、櫻コードを読み取る） ----
     対応ブラウザでは BarcodeDetector を、無ければ同梱の jsQR でフレームごとに探す。
     読み取れたら、標準カメラで開いたときと同じ交換カード（showExchangeClip）を出す。 */
  function exchangeTokenFromQrText(text) {
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    try {
      const token = new URL(trimmed).searchParams.get('exchange');
      if (token && /^[a-f0-9]{32}$/.test(token)) return token;
    } catch {}
    const match = trimmed.match(/[a-f0-9]{32}/);
    return match ? match[0] : null;
  }
  function openQrScanner() {
    const { dialog, content, status } = exchangeDialog('QRコードを読み取る');
    const video = tradeElement('video', '', 'trade-qr-video');
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.muted = true;
    content.append(
      tradeElement('p', '相手の櫻コード（QRコード）をカメラに向けてください。', 'muted'),
      video,
      tradeElement('p', 'カメラで読み取れないときは「コードで交換」から8桁の番号を入力できます。', 'muted trade-hint'),
      tradeButton('コードを入力する', () => { dialog.close(); showEnterCode(); }, 'btn', 'key-round'));
    let detector = null;
    try { if ('BarcodeDetector' in window) detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; }
    // BarcodeDetector が無いときは jsQR をここで読む（カメラの許可を待つ間に並行して取得する）
    const decoderReady = detector || typeof window.jsQR === 'function'
      ? Promise.resolve(true)
      : ensureJsQr().then(() => typeof window.jsQR === 'function', () => false);
    const canvas = document.createElement('canvas');
    let stream = null;
    let timer = null;
    let stopped = false;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      if (stream) { stream.getTracks().forEach(track => track.stop()); stream = null; }
    };
    dialog.addEventListener('close', stop, { once: true });
    signal.addEventListener('abort', stop, { once: true });
    const schedule = () => { if (!stopped) timer = setTimeout(scanFrame, detector ? 250 : 120); };
    async function scanFrame() {
      if (stopped || !dialog.open) return;
      if (video.readyState >= 2 && video.videoWidth > 0) {
        try {
          let text = null;
          if (detector) {
            const codes = await detector.detect(video);
            text = codes?.[0]?.rawValue || null;
          } else if (typeof window.jsQR === 'function') {
            const scale = Math.min(1, 960 / video.videoWidth);
            canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
            canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
              const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
              text = window.jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })?.data || null;
            }
          }
          if (text) {
            const token = exchangeTokenFromQrText(text);
            if (token) {
              stop();
              dialog.close();
              showExchangeClip(token);
              return;
            }
            status.textContent = '櫻フォトのQRコードではありませんでした。相手の画面のQRコードを向けてください。';
          }
        } catch { /* 読み取りに失敗したフレームは飛ばして続ける */ }
      }
      schedule();
    }
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        status.textContent = 'このブラウザではカメラを使えません。「コードで交換」をお使いください。';
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      } catch (err) {
        status.textContent = err?.name === 'NotAllowedError'
          ? 'カメラが許可されていません。ブラウザの設定でカメラを許可してください。コードでの交換も使えます。'
          : err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError'
            ? '使えるカメラが見つかりませんでした。コードでの交換をお使いください。'
            : 'カメラを開けませんでした。コードでの交換をお使いください。';
        return;
      }
      if (stopped || !dialog.open) { stream.getTracks().forEach(track => track.stop()); stream = null; return; }
      video.srcObject = stream;
      try { await video.play(); } catch {}
      if (!detector) {
        status.textContent = '読み取りの準備をしています…';
        if (!await decoderReady) {
          stop();
          if (dialog.open) status.textContent = '読み取りの部品を読み込めませんでした。電波の良い場所でもう一度開くか、「コードを入力する」から8桁の番号で交換してください。';
          return;
        }
        if (stopped || !dialog.open) return;
      }
      status.textContent = 'QRコードを探しています…';
      scanFrame();
    })();
  }

  /* ---- 櫻コード: 交換用の QR を、墨1色・つながった角丸の模様で描く ----
     中身は普通の QR なので、iPhone / Android の標準カメラでそのまま読める。
     読み取りやすさのため、白地に濃い色・誤り訂正 M・ロゴは重ねない。残り時間は下に表示。 */
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svgNode = (name, attrs = {}) => {
    const node = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  };
  function qrMatrix(text) {
    if (typeof window.QRCode !== 'function') return null;
    const holder = document.createElement('div');
    const qr = new window.QRCode(holder, { text, width: 64, height: 64, correctLevel: window.QRCode.CorrectLevel.M });
    const model = qr._oQRCode;
    if (!model) return null;
    const size = model.getModuleCount();
    return { size, dark: (row, col) => model.isDark(row, col) };
  }
  function sakuraCode(url, expiresAt) {
    const wrap = tradeElement('figure', '', 'sakura-code');
    const matrix = qrMatrix(url);
    if (!matrix) {
      // QR の部品を読み込めないとき（通常は起きない）は、従来どおりの表示に任せる
      const fallback = tradeElement('div', '', 'exchange-qr');
      if (typeof window.QRCode === 'function') new window.QRCode(fallback, { text: url, width: 224, height: 224 });
      wrap.append(fallback);
      return wrap;
    }
    const quiet = 3;
    const n = matrix.size;
    const box = n + quiet * 2;
    const svg = svgNode('svg', { viewBox: `0 0 ${box} ${box}`, role: 'img', class: 'sakura-code-badge' });
    svg.setAttribute('aria-label', '交換用の櫻コード（QRコード）。相手のスマホのカメラで読み取ってください。');
    svg.append(svgNode('rect', { width: box, height: box, fill: '#fff' }));
    const code = svgNode('g', { class: 'sakura-code-modules', fill: 'currentColor' });
    const inFinder = (r, c) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
    const on = (r, c) => r >= 0 && c >= 0 && r < n && c < n && !inFinder(r, c) && matrix.dark(r, c);
    // 隣り合うマスはつなげ、外側の角だけを丸める（墨1色の、なめらかな模様）
    const k = .5;
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!on(r, c)) continue;
        const x = quiet + c, y = quiet + r;
        const up = on(r - 1, c), down = on(r + 1, c), left = on(r, c - 1), right = on(r, c + 1);
        const tl = !up && !left ? k : 0, tr = !up && !right ? k : 0, br = !down && !right ? k : 0, bl = !down && !left ? k : 0;
        d += `M${x + tl} ${y}H${x + 1 - tr}` + (tr ? `a${k} ${k} 0 0 1 ${k} ${k}` : '')
          + `V${y + 1 - br}` + (br ? `a${k} ${k} 0 0 1 ${-k} ${k}` : '')
          + `H${x + bl}` + (bl ? `a${k} ${k} 0 0 1 ${-k} ${-k}` : '')
          + `V${y + tl}` + (tl ? `a${k} ${k} 0 0 1 ${k} ${-k}` : '') + 'Z';
      }
    }
    code.append(svgNode('path', { d }));
    // 位置合わせの3つの角は、角丸の四角（形と濃さは読み取りの手がかりなので保つ）
    for (const [r, c] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      const x = quiet + c, y = quiet + r;
      code.append(svgNode('path', { d: `M${x + 2} ${y}h3a2 2 0 0 1 2 2v3a2 2 0 0 1 -2 2h-3a2 2 0 0 1 -2 -2v-3a2 2 0 0 1 2 -2Zm0 1a1 1 0 0 0 -1 1v3a1 1 0 0 0 1 1h3a1 1 0 0 0 1 -1v-3a1 1 0 0 0 -1 -1Z`, 'fill-rule': 'evenodd' }));
      code.append(svgNode('rect', { x: x + 2, y: y + 2, width: 3, height: 3, rx: .8 }));
    }
    svg.append(code);
    wrap.append(svg);
    const caption = tradeElement('figcaption', '', 'sakura-code-caption');
    const mark = tradeElement('img');
    mark.src = 'assets/icons/sakura-photo.svg?v=1'; mark.alt = ''; mark.width = 20; mark.height = 20;
    const captionText = tradeElement('span');
    caption.append(mark, captionText);
    wrap.append(caption);
    const lead = 'カメラで読み取るだけ';
    // 残り時間
    const expires = Number(expiresAt) * 1000;
    let timer;
    const tick = () => {
      if (!wrap.isConnected && timer) { clearInterval(timer); return; }
      const left = Math.max(0, expires - Date.now());
      const minutes = Math.floor(left / 60000);
      const seconds = Math.floor(left / 1000) % 60;
      captionText.textContent = left > 0 ? `${lead}　あと ${minutes}:${String(seconds).padStart(2, '0')}` : '期限が切れました';
      wrap.classList.toggle('is-expired', left <= 0);
      if (left <= 0) clearInterval(timer);
    };
    if (Number.isFinite(expires) && expires > 0) {
      tick();
      timer = setInterval(tick, 1000);
      signal.addEventListener('abort', () => clearInterval(timer), { once: true });
    } else {
      captionText.textContent = lead;
    }
    return wrap;
  }

  /* ---- 読み取った直後の交換カード（App Clip のように、開いた瞬間に中身が出る） ---- */
  async function showExchangeClip(token) {
    const dialog = tradeElement('dialog', '', 'surface-panel trade-copy-dialog trade-clip-dialog');
    dialog.setAttribute('aria-labelledby', 'trade-clip-title');
    const close = tradeDialogClose(dialog);
    const brand = tradeElement('div', '', 'trade-clip-brand');
    const icon = tradeElement('img');
    icon.src = 'assets/icons/sakura-photo.svg?v=1'; icon.alt = ''; icon.width = 40; icon.height = 40;
    const brandText = tradeElement('div', '', 'trade-clip-brand-text');
    brandText.append(tradeElement('strong', '櫻フォト'), tradeElement('small', 'トレード交換'));
    brand.append(icon, brandText);
    const body = tradeElement('div', '', 'trade-clip-body');
    body.append(tradeElement('p', '読み込み中…', 'muted'));
    dialog.append(brand, body, close);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    root.append(dialog);
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    let preview;
    try {
      ({ preview } = await api(tradeApi + '?action=exchange_preview&exchange=' + encodeURIComponent(token), { signal, cache: 'no-store' }));
    } catch (err) {
      if (!dialog.open) return;
      body.replaceChildren(
        tradeElement('h2', 'この交換は開けません', 'trade-clip-title'),
        tradeElement('p', err.status === 404 ? '期限が切れたか、すでに交換が終わっています。相手に新しい櫻コードを出してもらってください。' : tradeError(err), 'muted'),
      );
      return;
    }
    if (!dialog.open) return;
    const alias = String(preview.alias || '').replace(/さん$/, '') || '相手';
    const hero = tradeElement('div', '', 'trade-clip-hero');
    hero.append(tradeElement('span', alias.slice(0, 1), 'trade-clip-avatar'));
    const heading = tradeElement('h2', preview.mine ? 'あなたが表示している交換' : alias + 'さんとの交換', 'trade-clip-title');
    heading.id = 'trade-clip-title';
    hero.append(heading);
    const sides = tradeElement('div', '', 'trade-clip-sides');
    for (const [label, cards, cls] of [['受け取る', preview.receive, 'is-receive'], ['渡す', preview.give, 'is-give']]) {
      if (!cards.length) continue;
      const column = tradeElement('section', '', 'trade-clip-side ' + cls);
      const total = cards.reduce((sum, card) => sum + card.quantity, 0);
      column.append(tradeElement('h3', `${label}　${total}枚`));
      const list = tradeElement('ul');
      for (const card of cards.slice(0, 6)) {
        const item = tradeElement('li');
        item.append(tradeElement('strong', card.member_name || '写真'), tradeElement('span', [card.kind_name, card.pose].filter(Boolean).join(' ・ ') + (card.quantity > 1 ? ' ×' + card.quantity : '')));
        list.append(item);
      }
      if (cards.length > 6) list.append(tradeElement('li', `ほか ${cards.length - 6}種`, 'muted'));
      column.append(list);
      sides.append(column);
    }
    const timeLeft = tradeElement('p', '', 'trade-clip-time');
    const updateTime = () => {
      const left = preview.expires_at * 1000 - Date.now();
      timeLeft.textContent = left > 0 ? `あと ${Math.ceil(left / 60000)}分 有効` : '期限が切れました';
      return left > 0;
    };
    updateTime();
    const clock = setInterval(() => { if (!dialog.open || !updateTime()) clearInterval(clock); }, 15000);
    const action = preview.mine
      ? tradeButton('閉じる', () => dialog.close(), 'btn trade-clip-action', 'x')
      : preview.signed_in
        ? tradeButton('交換に進む', () => { dialog.close(); openExchange(token); }, 'btn primary trade-clip-action', 'arrow-right')
        : tradeButton('ログインして交換する', () => {
          rememberPvNext();
          location.assign('./?login=1');
        }, 'btn primary trade-clip-action', 'log-in');
    const note = tradeElement('p', preview.signed_in ? '内容は次の画面で1枚ずつ調整できます。' : 'アプリのインストールは不要です。ログインすると、このまま交換できます。', 'muted trade-clip-note');
    body.replaceChildren(hero, sides, timeLeft, action, note);
    action.focus({ preventScroll: true });
  }
  /* QR（櫻コード）を出して交換を待つ。画像を渡す設定なら、QR を出したまま裏で画像を用意する
     （画像の用意に失敗しても、写真の交換そのものは進められる） */
  async function presentExchange({ dialog, status, close, area, watcher, start, cards, shareImages }) {
    close.disabled = true;
    status.textContent = '交換の準備中…';
    try {
      const exchange = await start();
      if (!dialog.open || !active()) return;
      const url = new URL('trade', location.href);
      url.searchParams.set('exchange', exchange.token);
      area.replaceChildren(sakuraCode(url.href, exchange.expires_at));
      appendExchangeCode(area, exchange);
      area.append(tradeButton('交換リンクをコピー', () => copyTradeText(url.href), 'btn', 'link'));
      status.textContent = '相手のスマホで読み取ってください。リンクは発行から10分間有効です。';
      watcher.start(exchange);
      close.disabled = false;
      if (shareImages && cards.length) {
        const note = tradeElement('p', '画像を用意しています…', 'muted trade-hint trade-image-note');
        note.setAttribute('role', 'status');
        area.querySelector('.sakura-code')?.after(note);
        const sent = await shareExchangePhotos(exchange.token, cards, note, { disabled: false });
        if (!note.isConnected) return;
        if (sent) note.textContent = '渡す写真の画像も、交換が終わると相手が保存できます。';
        else note.textContent = (note.textContent && !note.textContent.startsWith('画像を') ? note.textContent + ' ' : '') + '写真の交換はこのまま進められます。';
      }
    } catch (error) {
      status.textContent = tradeError(error);
    } finally {
      close.disabled = false;
    }
  }

  /**
   * 募集の QR。渡す写真と枚数は、QR を見せる人（渡す側）が先に決める。
   * 相手が渡す写真（こちらの求）の枚数は、読み取った相手が決める。
   * give を渡すと選び直しの値として使い、show なら選ぶ画面を飛ばして QR を出す（QR の作り直し）
   */
  function showExchangeQr(listing, { give = null, show = false } = {}) {
    const { dialog, content, status, close } = exchangeDialog('QRコードでトレード');
    const preset = new Map((give || []).map(card => [Number(card.catalog_id), Number(card.quantity)]));
    if (show) { presentListingQr(listing, dialog, content, status, close, give || []); return; }
    content.append(tradeElement('p', '渡す写真と枚数を選んでから、QRコードを出します。', 'muted'));
    const entries = listing.give.map(card => quantityRow(card, 'qr-give-', preset.get(Number(card.catalog_id)) || 0, sync));
    const pickArea = tradeElement('div', '', 'trade-exchange-selection');
    pickArea.append(tradeElement('h3', '渡す写真'), ...entries.map(entry => entry.row));
    if (listing.want.length) {
      pickArea.append(tradeElement('p', '受け取る写真の枚数は、相手が自分の渡す分として選びます。', 'muted trade-hint'));
    }
    const show_ = tradeButton('QRコードを表示', () => {
      const invalid = entries.find(entry => !entry.amount.checkValidity());
      if (invalid) {
        invalid.amount.setAttribute('aria-invalid', 'true');
        status.textContent = '枚数は0〜' + invalid.card.quantity + '枚の整数で入力してください。';
        invalid.amount.focus();
        return;
      }
      const picked = pickedCards(entries);
      if (!picked.length && !listing.want.length) { status.textContent = '渡す写真を1枚以上選んでください。'; return; }
      status.textContent = '';
      content.replaceChildren();
      presentListingQr(listing, dialog, content, status, close, picked);
    }, 'btn primary', 'qr-code');
    function sync() {
      const total = entries.reduce((sum, entry) => sum + Math.max(0, entry.amount.valueAsNumber || 0), 0);
      show_.lastChild.textContent = total ? `QRコードを表示（渡す${total}枚）` : listing.want.length ? 'QRコードを表示（受け取るだけ）' : 'QRコードを表示';
    }
    sync();
    content.append(pickArea, show_, soloReflectBox(() => {
      dialog.close();
      openSettlement(listing, { give: pickedCards(entries) });
    }));
    // 募集に出していない写真で交換したいとき（イレギュラー）は、その場で写真を選んで交換できる
    content.append(tradeButton('所持リスト・カタログから追加', () => {
      if (entries.some(entry => !entry.amount.reportValidity())) return;
      dialog.close();
      startQuickExchange({ give: selectedExchangeCards(entries), want: [] });
    }, 'btn', 'images'));
  }
  function presentListingQr(listing, dialog, content, status, close, give) {
    const published = new Set(listing.image_ids || []);
    const area = tradeElement('div', '', 'trade-plan-qr-first');
    content.append(area);
    if (give.length) {
      const details = tradeElement('details', '', 'disclosure');
      details.append(tradeElement('summary', '渡す写真（' + give.reduce((sum, card) => sum + card.quantity, 0) + '枚）'));
      const body = tradeElement('div', '', 'disclosure-content');
      const byId = new Map(listing.give.map(card => [Number(card.catalog_id), card]));
      exchangeCards(body, { give: give.map(card => ({ ...byId.get(card.catalog_id), quantity: card.quantity })), want: [] });
      details.append(body);
      content.append(details);
    }
    if (listing.give.length) content.append(tradeButton('渡す写真を選び直す', () => { dialog.close(); showExchangeQr(listing, { give }); }, 'btn', 'sliders-horizontal'));
    content.append(soloReflectBox(() => { dialog.close(); openSettlement(listing, { give }); }));
    const watcher = watchExchangeQr(dialog, status, area, () => showExchangeQr(listing, { give, show: true }));
    dialog.addEventListener('cancel', event => { if (close.disabled) event.preventDefault(); });
    const chosen = new Set(give.map(card => card.catalog_id));
    presentExchange({
      dialog, status, close, area, watcher,
      start: () => post(tradeApi, { action: 'start_exchange', token: listing.token, revision: listing.revision, give }),
      cards: listing.give.filter(card => chosen.has(Number(card.catalog_id)) && !published.has(Number(card.catalog_id))),
      shareImages: listing.share_images !== false,
    });
  }

  function exchangeCards(content, exchange) {
    for (const [side, label] of [['give', '渡す写真'], ['want', '受け取る写真']]) {
      if (!exchange[side].length) continue;
      content.append(tradeElement('h3', label), tradePhotoTable(tradePhotoGroups(exchange[side]), label, (cell, card) => {
        cell.textContent = card.quantity + '枚';
      }));
    }
  }

  async function openExchange(token, onClose) {
    const { dialog, content, status, close } = exchangeDialog('交換内容を確認');
    if (onClose) dialog.addEventListener('close', () => { if (active()) onClose(); }, { once: true });
    status.textContent = '読み込み中…';
    try {
      const { exchange } = await api(tradeApi + '?exchange=' + encodeURIComponent(token), { signal });
      if (!dialog.open || !active()) return;
      status.textContent = '';
      if (exchange.counterparty) content.append(tradeElement('p', '交換相手　' + exchange.counterparty));
      if (exchange.completed_at) {
        exchangeCards(content, exchange);
        status.textContent = '交換済みです。';
        appendExchangeDownloads(content, status, exchange);
        return;
      }
      if (exchange.owner) {
        if (exchange.proposal) {
          reviewProposal(content, status, exchange, () => { dialog.close(); openExchange(token, onClose); });
          return;
        }
        exchangeCards(content, exchange);
        status.textContent = '交換相手のスマホでQRコードを読み取ってください。';
        return;
      }
      // 種類と枚数は渡す側が決める: 受け取る写真は QR を見せた人が決めた内容のまま、
      // 自分が渡す写真（相手の求）だけを、実際に渡す枚数で選ぶ
      const selectionArea = tradeElement('div', '', 'trade-exchange-selection');
      content.append(selectionArea);
      const fields = { give: [] };
      const summary = tradeElement('p', '', 'trade-exchange-summary');
      summary.setAttribute('role', 'status');
      const receiving = exchange.want.reduce((sum, card) => sum + Number(card.quantity), 0);
      const syncSummary = () => {
        const giving = fields.give.reduce((sum, entry) => sum + Math.max(0, entry.amount.valueAsNumber || 0), 0);
        summary.textContent = '渡す ' + giving + '枚 ／ 受け取る ' + receiving + '枚';
      };
      if (exchange.want.length) {
        selectionArea.append(tradeElement('h3', '受け取る写真'));
        const fixed = tradeElement('div');
        exchangeCards(fixed, { give: [], want: exchange.want });
        fixed.querySelector('h3')?.remove();
        selectionArea.append(fixed, tradeElement('p', '受け取る写真と枚数は、渡す相手が決めています。', 'muted trade-hint'));
      }
      if (exchange.give.length) {
        selectionArea.append(tradeElement('h3', '渡す写真'),
          tradeElement('p', '実際に渡す写真と枚数を選んでください。選ばなかった分は相手の募集に残ります。', 'muted'));
        for (const card of exchange.give) {
          const entry = quantityRow(card, 'exchange-give-', card.quantity, syncSummary);
          fields.give.push(entry);
          selectionArea.append(entry.row);
        }
      }
      syncSummary();
      selectionArea.append(summary);
      // 入力したら、QR を見せた人の確認を待つ（相手が完了を押した時点で双方の所持が動く）
      const waitBox = tradeElement('div', '', 'trade-exchange-wait hidden');
      waitBox.setAttribute('role', 'status');
      content.append(waitBox);
      let waitTimer;
      let waiting = false;
      dialog.addEventListener('close', () => { waiting = false; clearTimeout(waitTimer); }, { once: true });
      const connection = exchangeConnection(dialog, status, () => {
        if (!waiting) return;
        clearTimeout(waitTimer);
        checkWaiting();
      });
      function showWaiting(latest) {
        waiting = true;
        selectionArea.classList.add('hidden');
        status.textContent = '';
        waitBox.replaceChildren(
          tradeElement('strong', '相手の確認を待っています'),
          tradeElement('p', '相手が内容を確かめて「完了」を押すと、双方の所持に反映されます。', 'muted'));
        const mine = tradeElement('div');
        exchangeCards(mine, { give: latest.proposal?.cards || [], want: latest.want });
        waitBox.append(mine, tradeButton('入力し直す', () => {
          waiting = false;
          clearTimeout(waitTimer);
          waitBox.classList.add('hidden');
          selectionArea.classList.remove('hidden');
        }, 'btn', 'rotate-ccw'));
        waitBox.classList.remove('hidden');
        clearTimeout(waitTimer);
        waitTimer = setTimeout(checkWaiting, connection.delay(3000));
      }
      async function checkWaiting() {
        if (!waiting || !dialog.open || !active()) return;
        clearTimeout(waitTimer);
        if (!document.hidden) {
          try {
            const { exchange: latest } = await api(tradeApi + '?exchange=' + encodeURIComponent(token), { signal, cache: 'no-store' });
            if (!waiting || !dialog.open) return;
            connection.ok();
            if (latest.completed_at) {
              waiting = false;
              waitBox.replaceChildren();
              exchangeCards(waitBox, latest);
              appendExchangeDownloads(content, status, latest);
              status.textContent = '相手が確認し、交換が完了しました。双方の所持枚数と履歴に反映しました。';
              await loadTrade(true);
              return;
            }
            if (!latest.proposal) {
              waiting = false;
              waitBox.classList.add('hidden');
              selectionArea.classList.remove('hidden');
              status.textContent = '相手が内容を差し戻しました。相手と話して、入力し直してください。';
              return;
            }
          } catch (err) {
            if (err.status === 404) { waiting = false; status.textContent = 'この交換は使えなくなりました。'; return; }
            if (responseLost(err)) connection.fail();
          }
        }
        waitTimer = setTimeout(checkWaiting, connection.delay(3000));
      }
      /* 「確認を依頼」の応答が届かなかったとき、送れていたかをサーバーで確かめる。
         送れていれば待ち画面へ進め、届いていなければそのまま入力し直せるようにする。 */
      async function recoverSentProposal(selection) {
        try {
          const { exchange: latest } = await api(tradeApi + '?exchange=' + encodeURIComponent(token), { signal, cache: 'no-store' });
          if (!dialog.open || !active()) return true;
          if (latest.completed_at) {
            selectionArea.replaceChildren();
            exchangeCards(selectionArea, latest);
            appendExchangeDownloads(content, status, latest);
            status.textContent = '交換は完了しています。';
            return true;
          }
          const sent = new Map((latest.proposal?.cards || []).map(card => [Number(card.catalog_id), Number(card.quantity)]));
          const same = latest.proposal && sent.size === selection.give.length
            && selection.give.every(card => sent.get(card.catalog_id) === card.quantity);
          if (same) {
            showWaiting(latest);
            return true;
          }
        } catch {}
        return false;
      }
      const complete = tradeButton('この内容で相手に確認を依頼', async () => {
        const invalid = fields.give.find(entry => !entry.amount.checkValidity());
        if (invalid) {
          invalid.amount.setAttribute('aria-invalid', 'true');
          status.textContent = '枚数は0〜' + invalid.card.quantity + '枚の整数で入力してください。';
          invalid.amount.focus();
          invalid.amount.select();
          invalid.amount.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'center' });
          return;
        }
        const selection = { give: pickedCards(fields.give) };
        if (!selection.give.length && !receiving) {
          status.textContent = '実際に交換する枚数を1枚以上選んでください。';
          return;
        }
        complete.disabled = close.disabled = true;
        status.textContent = '送っています…';
        try {
          const result = await post(tradeApi, { action: 'complete_exchange', exchange: token, ...selection });
          if (result.exchange.completed_at) {
            selectionArea.replaceChildren();
            exchangeCards(selectionArea, result.exchange);
            appendExchangeDownloads(content, status, result.exchange);
            status.textContent = '交換は完了しています。';
          } else {
            showWaiting(result.exchange);
          }
        } catch (error) {
          if (responseLost(error)) {
            status.textContent = '通信が途切れました。送れたかを確かめています…';
            if (await recoverSentProposal(selection)) return;
            status.textContent = '電波が弱く、送れませんでした。電波の良い場所で、もう一度「確認を依頼」を押してください。';
          } else {
            status.textContent = tradeError(error);
          }
        } finally {
          complete.disabled = close.disabled = false;
        }
      }, 'btn primary', 'send');
      const share = exchange.give.length ? tradeButton('渡す写真の画像も共有', async event => {
        complete.disabled = true;
        try { await shareExchangePhotos(token, exchange.give, status, event.currentTarget); }
        finally { complete.disabled = false; }
      }, 'btn', 'image') : null;
      if (share) selectionArea.append(share);
      selectionArea.append(complete);
      if (exchange.proposal) showWaiting(exchange);
      dialog.addEventListener('cancel', event => { if (close.disabled) event.preventDefault(); });
    } catch (error) {
      status.textContent = tradeError(error);
      content.append(tradeButton('再試行', () => { dialog.close(); openExchange(token, onClose); }, 'btn', 'refresh-cw'));
    }
  }

  const exchangeMemoKey = exchange => `trade-history-note:${state.user?.id}:${exchange.token}`;
  function historyMemoLabel(button, hasNote) {
    if (button.lastChild?.nodeType === Node.TEXT_NODE) {
      button.lastChild.nodeValue = hasNote ? '自分用メモを確認・編集' : '自分用メモを残す';
    }
    button.setAttribute('aria-label', hasNote ? '交換の自分用メモを確認・編集' : '交換の自分用メモを残す');
  }
  function markReviewSubmitted(button) {
    if (!button) return;
    button.disabled = true;
    button.replaceChildren(document.createTextNode('評価済み'));
    button.setAttribute('aria-label', 'このトレードは評価済みです');
  }
  function openExchangeReview(exchange, reviewButton) {
    const { dialog, content, status } = exchangeDialog('トレードを評価');
    dialog.classList.add('trade-review-dialog');
    const intro = tradeElement('p', '受け渡しのやり取りを評価してください。お互いが評価した時点、または7日後に平均と件数へ反映されます。送信後は変更できません。', 'muted trade-review-intro');
    const starGroup = tradeElement('div', '', 'trade-review-stars');
    starGroup.setAttribute('role', 'group');
    starGroup.setAttribute('aria-label', '交換相手の評価。1から5つ星');
    const descriptions = ['不満', 'やや不満', 'ふつう', '満足', 'とても満足'];
    let rating = 0;
    let saved = false;
    const choices = [];
    const chosen = tradeElement('p', '星を選んでください。', 'muted trade-hint');
    chosen.setAttribute('aria-live', 'polite');
    descriptions.forEach((description, index) => {
      const value = index + 1;
      const choice = tradeElement('button', '', 'btn');
      choice.type = 'button';
      choice.setAttribute('aria-label', `${value}つ星、${description}`);
      choice.setAttribute('aria-pressed', 'false');
      choice.append(photoIcons.create('star'));
      choice.append(tradeElement('span', `${value} / 5`, 'trade-review-rating'));
      choice.addEventListener('click', () => {
        if (saved) return;
        rating = value;
        // 選んだ数まで星を塗る（押したボタンだけを選択中として読み上げる）
        choices.forEach((item, i) => {
          item.setAttribute('aria-pressed', String(item === choice));
          item.classList.toggle('is-filled', i < value);
        });
        chosen.textContent = `選択中：${value} / 5　${description}`;
      });
      choices.push(choice);
      starGroup.append(choice);
    });
    content.append(intro, starGroup, chosen);
    const submit = tradeButton('評価を送る', async () => {
      if (!rating) {
        status.textContent = '星を1〜5つから選んでください。';
        return;
      }
      submit.disabled = true;
      status.textContent = '評価を保存しています…';
      if (!saved) {
        try {
          await post(tradeApi, { action: 'review_submit', exchange: exchange.token, rating });
          saved = true;
          choices.forEach(choice => { choice.disabled = true; });
          markReviewSubmitted(reviewButton);
        } catch (error) {
          status.textContent = tradeError(error);
          submit.disabled = false;
          return;
        }
      }
        toast('評価を送りました。ありがとうございます', 'success');
        dialog.close();
    }, 'btn primary trade-review-submit', 'send');
    content.append(submit);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
  }
  async function openExchangeMemo(exchange, button) {
    const { dialog, content, status } = exchangeDialog('交換の振り返り');
    status.textContent = 'このメモはこの端末にだけ保存され、相手には表示されません。';
    const field = tradeElement('textarea');
    field.rows = 6;
    field.maxLength = 800;
    field.placeholder = '写真の状態、梱包、受け渡しで確認したことなど';
    field.setAttribute('aria-label', '交換の自分用メモ');
    const label = tradeElement('label', '次回のトレードに活かしたいこと', 'field-label');
    label.append(field);
    const save = tradeButton('メモを保存', async () => {
      save.disabled = true;
      try {
        const note = field.value.trim();
        if (note) await idbSet(exchangeMemoKey(exchange), note);
        else await idbDelete(exchangeMemoKey(exchange));
        historyMemoLabel(button, Boolean(note));
        status.textContent = note ? 'この端末に保存しました。相手には共有されません。' : 'メモを削除しました。';
        toast(note ? '自分用メモを保存しました' : '自分用メモを削除しました', 'success');
        dialog.close();
      } catch {
        status.textContent = '端末に保存できませんでした。空き容量やブラウザーの設定を確認してください。';
      } finally { save.disabled = false; }
    }, 'btn primary', 'bookmark');
    content.append(label, save);
    try {
      const saved = await idbGet(exchangeMemoKey(exchange));
      if (!dialog.open) return;
      field.value = typeof saved === 'string' ? saved : '';
      historyMemoLabel(button, Boolean(field.value));
      field.focus({ preventScroll: true });
    } catch {
      status.textContent = '端末の保存領域を読み込めませんでした。';
    }
  }

  async function showExchangeHistory() {
    const { dialog, content, status } = exchangeDialog('トレード履歴');
    status.textContent = '読み込み中…';
    try {
      const { history } = await api(tradeApi + '?action=history', { signal });
      if (!dialog.open || !active()) return;
      status.textContent = history.length ? '' : 'トレード履歴はまだありません。';
      for (const exchange of history) {
        const total = side => (exchange[side] || []).reduce((sum, card) => sum + Number(card.quantity || 0), 0);
        const label = new Date(exchange.completed_at * 1000).toLocaleDateString('ja-JP') + ' ・ ' + exchange.counterparty +
          ' ・ 渡した ' + total('give') + '枚／受け取った ' + total('want') + '枚' +
          (exchange.review?.can_submit ? ' ・ 未評価' : '');
        const details = tradeElement('details', '', 'disclosure');
        details.append(tradeElement('summary', label));
        const body = tradeElement('div', '', 'disclosure-content');
        exchangeCards(body, exchange);
        if (exchange.images.some(image => !image.saved)) body.append(tradeButton('受け取った画像を確認', () => {
          dialog.close();
          openExchange(exchange.token, () => showExchangeHistory());
        }, 'btn', 'image'));
        if (exchange.review?.can_submit) {
          const review = tradeButton('評価・ありがとうを送る', () => openExchangeReview(exchange, review), 'btn primary', 'heart');
          body.append(review);
        } else if (exchange.review?.completed) {
          const reviewed = tradeElement('p', 'このトレードは評価済みです。', 'muted trade-review-complete');
          body.append(reviewed);
        } else if (exchange.review?.expired) {
          body.append(tradeElement('p', '評価期間（交換完了から30日）は終了しました。', 'muted trade-review-complete'));
        }
        const memo = tradeButton('自分用メモを残す', () => openExchangeMemo(exchange, memo), 'btn', 'bookmark');
        body.append(memo);
        idbGet(exchangeMemoKey(exchange)).then(saved => {
          if (memo.isConnected) historyMemoLabel(memo, typeof saved === 'string' && Boolean(saved));
        }).catch(() => {});
        details.append(body);
        content.append(details);
      }
    } catch (error) {
      status.textContent = tradeError(error);
      content.append(tradeButton('再試行', () => { dialog.close(); showExchangeHistory(); }, 'btn', 'refresh-cw'));
    }
  }

  function planMeta(plan) {
    return [[plan.date, plan.time].filter(Boolean).join(' '), plan.place].filter(Boolean).join(' ・ ');
  }

  /* 郵送の進み具合。「発送済み」「到着」は状態を示す切り替え（押すと記録・もう一度で取り消し）。
     確定した予定（自分の予定、または合意した共有の提案）では、記録のたびに自分の分だけ所持と募集へ反映する。
  */
  function planProgress(plan, reopen) {
    const wrap = tradeElement('div');
    const row = tradeElement('div', '', 'trade-plan-progress');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', '郵送の進み具合');
    const date = at => at ? new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }).format(at * 1000) : '';
    for (const [step, label, at] of [['shipped', '発送済み', plan.shipped_at], ['received', '到着', plan.received_at]]) {
      if (!plan[step === 'shipped' ? 'give' : 'want'].length) continue;
      const pill = tradeElement('button', '', 'trade-progress-pill' + (at ? ' is-on' : ''));
      pill.type = 'button';
      pill.setAttribute('aria-pressed', String(Boolean(at)));
      pill.append(tradeElement('span', label), at ? tradeElement('small', date(at)) : '');
      pill.addEventListener('click', () => at ? clearProgress(step) : recordProgress(step));
      row.append(pill);
    }
    if (plan.tracking) row.append(tradeElement('small', '追跡番号 ' + plan.tracking, 'muted trade-progress-tracking'));
    wrap.append(row);
    if (plan.shared && !plan.agreed) {
      wrap.append(tradeElement('p', '提案にふたりとも合意すると、発送・到着の記録があなたの所持にも反映されます。', 'muted trade-hint'));
    }
    async function clearProgress(step) {
      try {
        const result = await post(tradeApi, { action: 'plan_progress', id: plan.id, step, on: false });
        if (result.applied) await loadTrade(true);
        reopen();
        toast(result.applied ? '記録を取り消し、所持も戻しました' : '記録を取り消しました', 'success');
      } catch (err) { toast(tradeError(err)); }
    }
    function recordProgress(step) {
      const { dialog, content, status } = exchangeDialog(step === 'shipped' ? '発送を記録' : '到着を記録');
      const reflects = !plan.shared || plan.agreed;
      content.append(tradeElement('p', step === 'shipped'
        ? reflects ? '発送を記録すると、渡す写真があなたの所持から外れます。' : '発送を記録します。提案への合意のあとで反映されます。'
        : reflects ? '到着を記録すると、受け取る写真があなたの所持に追加されます（郵送のQR交換は要りません）。' : '到着を記録します。提案への合意のあとで反映されます。', 'muted trade-hint'));
      let tracking = null;
      if (step === 'shipped') {
        const field = tradeElement('label', '追跡番号（任意）', 'field-label');
        tracking = tradeElement('input');
        tracking.inputMode = 'numeric'; tracking.autocomplete = 'off'; tracking.maxLength = 40;
        tracking.placeholder = '例　1234-5678-9012';
        field.append(tracking);
        content.append(field);
      }
      const submit = tradeButton('記録する', async () => {
        submit.disabled = true;
        status.textContent = '';
        const number = tracking?.value.trim() || '';
        try {
          // 共有の予定で合意済みなら、発送の記録のときに渡す写真の画像も預けておく
          if (step === 'shipped' && plan.shared && plan.agreed) await depositPlanImages(plan, status);
          const result = await post(tradeApi, { action: 'plan_progress', id: plan.id, step, tracking: number });
          dialog.close();
          if (result.applied || result.done) await loadTrade(true);
          reopen();
          toast(result.done ? '交換予定を完了にしました。所持に反映済みです'
            : result.applied ? (step === 'shipped' ? '発送を記録し、渡す写真を所持から外しました' : '到着を記録し、受け取る写真を所持に追加しました')
            : '記録しました', 'success');
        } catch (err) {
          status.textContent = err.data?.error === 'invalid_tracking' ? '追跡番号は数字・英字・ハイフンで入力してください。' : tradeError(err);
          submit.disabled = false;
        }
      }, 'btn primary', 'check');
      content.append(submit);
    }
    return wrap;
  }

  function planCard(plan, dialog, reopenWith = null) {
    const section = tradeElement('section', '', 'trade-plan');
    const head = tradeElement('div', '', 'trade-plan-head');
    head.append(tradeElement('h3', plan.partner_name));
    const statusLabel = plan.status === 'done' ? '完了' : plan.status === 'cancelled' ? '取消'
      : plan.shared ? (plan.agreed ? '確定' : '提案中') : '予定';
    head.append(tradeElement('span', statusLabel, 'trade-tag' + (plan.status === 'planned' ? ' trade-match' : '')));
    section.append(head);
    const meta = planMeta(plan);
    if (meta) section.append(tradeElement('p', meta, 'trade-live-name'));
    if (plan.partner_contact) section.append(tradeElement('p', 'X @' + plan.partner_contact, 'muted'));
    if (plan.note) section.append(tradeElement('p', plan.note, 'trade-note'));
    exchangeCards(section, plan);
    const reopen = reopenWith || (() => { dialog.close(); showTradePlans(); });
    if (plan.status === 'planned') {
      section.append(tradeElement('p', plan.reflect_listing ? '募集に反映中' : '募集は変更しない', 'plan-reflect-note'));
      section.append(planProgress(plan, reopen));
    }
    if (plan.shared) {
      sharedPlanActions(section, plan, dialog, reopen, !reopenWith);
      return section;
    }
    if (plan.status === 'planned') {
      const actions = tradeElement('div', '', 'trade-plan-actions');
      const inTransit = plan.applied?.give || plan.applied?.want;
      if (!inTransit) actions.append(tradeButton('QRを表示', () => { dialog.close(); showPlanQr(plan); }, 'btn primary', 'qr-code'));
      if (!inTransit) actions.append(tradeButton('編集', () => { dialog.close(); openPlanEditor(plan, () => showTradePlans()); }, 'btn', 'sliders-horizontal'));
      actions.append(tradeButton('完了にする', async event => {
        const button = event.currentTarget;
        if (!await confirmDialog(plan.reflect_listing ? '交換を完了して、所持と募集に反映しますか？' : '交換を完了して、所持に反映しますか？募集は変わりません。', { okLabel: '完了にする', danger: false })) return;
        button.disabled = true;
        try {
          await post(tradeApi, { action: 'plan_complete', id: plan.id });
          const loaded = await loadTrade(true);
          reopen();
          if (loaded) toast('交換予定を完了にしました', 'success');
        } catch (err) { toast(tradeError(err)); button.disabled = false; }
      }, 'btn', 'check'));
      if (!inTransit) actions.append(tradeButton('取り消す', async event => {
        const button = event.currentTarget;
        if (!await confirmDialog(plan.reflect_listing ? 'この予定を取り消すと、予定分が募集に戻ります。取り消しますか？' : 'この交換予定を取り消しますか？', { okLabel: '取り消す' })) return;
        button.disabled = true;
        try {
          await post(tradeApi, { action: 'plan_cancel', id: plan.id });
          const loaded = await loadTrade(true);
          reopen();
          if (loaded) toast('交換予定を取り消しました', 'success');
        } catch (err) { toast(tradeError(err)); button.disabled = false; }
      }, 'btn', 'rotate-ccw'));
      section.append(actions);
    }
    if (plan.status === 'planned') return section;
    const sub = tradeElement('div', '', 'trade-plan-actions');
    sub.append(tradeButton('削除', async event => {
      const button = event.currentTarget;
      if (!await confirmDialog('この交換予定を削除しますか？', { okLabel: '削除する' })) return;
      button.disabled = true;
      try {
        await post(tradeApi, { action: 'plan_delete', id: plan.id });
        const loaded = await loadTrade(true);
        reopen();
        if (loaded) toast('交換予定を削除しました', 'success');
      } catch (err) { toast(tradeError(err)); button.disabled = false; }
    }, 'btn ghost', 'trash-2'));
    section.append(sub);
    return section;
  }

  /** 共有の交換提案の操作。提案中は合意、確定後は受け渡し完了（手渡し）・郵送の記録 */
  function sharedPlanActions(section, plan, dialog, reopen, fromList) {
    const status = tradeElement('p', '', 'muted trade-hint');
    status.setAttribute('role', 'status');
    if (plan.status === 'planned') {
      const actions = tradeElement('div', '', 'trade-plan-actions');
      const edit = tradeButton('編集', () => {
        dialog.close();
        openPlanEditor(plan, saved => {
          reopen();
        });
      }, 'btn', 'sliders-horizontal');
      const cancel = tradeButton('取り消す', async event => {
        const button = event.currentTarget;
        if (!await confirmDialog(plan.agreed
          ? 'この交換予定を取り消しますか？相手の予定も取り消しになります。'
          : 'この提案を取り消しますか？相手の提案も取り消しになります。', { okLabel: '取り消す' })) return;
        button.disabled = true;
        try {
          await post(tradeApi, { action: 'plan_cancel', id: plan.id });
          await loadTrade(true);
          reopen();
          toast(plan.agreed ? '交換予定を取り消しました' : '提案を取り消しました', 'success');
        } catch (err) { toast(tradeError(err)); button.disabled = false; }
      }, 'btn', 'rotate-ccw');
      if (!plan.agreed) {
        const { me, peer } = plan.confirmed;
        status.textContent = me
          ? '合意しました。相手の合意を待っています。内容を変えると合意はやり直しになります。'
          : '提案中です。内容を確認して、ふたりとも合意すると交換予定として確定します。' + (peer ? '相手は合意済みです。' : '');
        section.append(status);
        const agree = tradeButton(me ? '合意を取り消す' : 'この内容に合意する',
          event => agreeToPlan(plan, event.currentTarget, status, reopen),
          me ? 'btn' : 'btn primary', me ? undefined : 'check');
        actions.append(agree, edit, cancel);
        section.append(actions);
        return;
      }
      const { me, peer } = plan.handover;
      status.textContent = me
        ? '受け渡し完了を押しました。相手が押すと交換が確定します。郵送のときは「発送済み」「到着」の記録でも、あなたの分が所持に反映されます。'
        : '交換予定として確定しました。手渡しのときは当日、ふたりとも「受け渡し完了」を押してください。郵送のときは「発送済み」「到着」を記録すると、あなたの分が所持に反映されます。' + (peer ? '相手は受け渡し完了を押しました。' : '');
      section.append(status);
      const done = tradeButton(me ? '受け渡し完了を取り消す' : '受け渡し完了',
        event => handoverPlan(plan, event.currentTarget, status, reopen),
        me ? 'btn' : 'btn primary', me ? undefined : 'check');
      actions.append(done, edit, cancel);
      section.append(actions);
      return;
    }
    const sub = tradeElement('div', '', 'trade-plan-actions');
    if (plan.status === 'done' && plan.exchange_token && plan.want.length) {
      sub.append(tradeButton('受け取った画像を見る', () => { dialog.close(); openExchange(plan.exchange_token); }, 'btn', 'image'));
    }
    sub.append(tradeButton('一覧から外す', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await post(tradeApi, { action: 'plan_delete', id: plan.id });
        dialog.close();
        if (fromList) showTradePlans();
      } catch (err) { toast(tradeError(err)); button.disabled = false; }
    }, 'btn ghost', 'eye-off'));
    section.append(sub);
  }

  async function refreshPanelContext() {
    const qr = $('#trade-panel-qr');
    if (!qr) return;
    // 募集があるうちは「交換」、無いうちは「募集を作る」を赤で目立たせる
    $('#trade-panel-tiles').classList.toggle('has-listing', Boolean(board.own));
    if (!state.user || sharedView) return;
    try {
      const { plans } = await api(tradeApi + '?action=plans', { signal });
      if (!active()) return;
      const count = plans.filter(plan => plan.status === 'planned').length;
      const target = $('#trade-plans span');
      target.textContent = count ? `交換予定 ${count}` : '交換予定';
      $('#trade-plans').setAttribute('aria-label', count ? `交換予定 ${count}件` : '交換予定');
    } catch {}
  }

  async function showTradePlans() {
    const { dialog, content, status } = exchangeDialog('交換予定');
    dialog.addEventListener('close', () => refreshPanelContext(), { once: true });
    content.append(tradeButton('交換予定を作る', () => {
      dialog.close();
      openPlanEditor(null, () => showTradePlans());
    }, 'btn primary', 'calendar-clock'));
    content.append(tradeElement('p', '相手・日時・場所は空欄のままでも作れます。数枚だけの交換もここから登録できます。', 'muted trade-hint'));
    const list = tradeElement('div', '', 'trade-plan-list');
    content.append(list);
    status.textContent = '読み込み中…';
    try {
      const { plans } = await api(tradeApi + '?action=plans', { signal });
      if (!dialog.open || !active()) return;
      status.textContent = plans.length ? '' : '交換予定はまだありません。事前に登録しておくと、QRコードは相手を選ぶだけで表示できます。';
      for (const plan of plans) list.append(planCard(plan, dialog));
    } catch (error) {
      status.textContent = tradeError(error);
      list.append(tradeButton('再試行', () => { dialog.close(); showTradePlans(); }, 'btn', 'refresh-cw'));
    }
  }

  function openPlanEditor(plan, onSaved, { quick = false, manual = false, prefill = null } = {}) {
    const { dialog, content, status, close } = exchangeDialog(manual ? '手動で反映' : quick ? '写真を選んで交換' : plan ? '交換予定を編集' : '交換予定を作る');
    const seed = plan || prefill;
    // 共有の予定は相手にも反映される。相手側からは相手の名前・連絡先は変えない（作った人の手元の呼び名）
    const sharedPeer = plan?.shared && !plan.mine;
    if (plan?.shared) content.append(tradeElement('p', plan.partner_name + 'さんとの' + (plan.agreed ? '交換予定' : '交換の提案') + 'です。保存すると相手にも反映され、合意と受け渡し完了の確認はやり直しになります。', 'muted'));
    if (quick) content.append(tradeElement('p', manual
      ? '実際に渡した写真と受け取った写真を選んでください。あなたの所持だけに反映します。'
      : '募集なしで交換できます。受け取る写真もここで選んでください。QR作成後は交換が終わるまで渡す分が予約されます。', 'muted'));
    const selected = { give: new Map(), want: new Map() };
    for (const side of ['give', 'want']) {
      for (const card of seed?.[side] || []) {
        selected[side].set(Number(card.catalog_id), { ...card, catalog_id: Number(card.catalog_id), quantity: Number(card.quantity) });
      }
    }
    const fields = {};
    const charSyncs = {};
    const textField = (key, label, value, attrs = {}) => {
      const wrap = tradeElement('label', label, 'field-label');
      const input = tradeElement('input');
      input.type = attrs.type || 'text';
      input.autocomplete = 'off';
      if (input.type === 'text') input.enterKeyHint = 'next';
      if (attrs.username) { input.autocapitalize = 'none'; input.spellcheck = false; }
      if (attrs.maxLength) input.maxLength = attrs.maxLength;
      if (attrs.placeholder) input.placeholder = attrs.placeholder;
      input.value = value || '';
      input.addEventListener('input', () => { input.removeAttribute('aria-invalid'); savePlanDraft(); });
      wrap.append(input);
      if (attrs.counter) {
        const counter = tradeElement('span', '', 'char-count');
        counter.id = 'plan-' + key + '-count';
        wrap.append(counter);
        charSyncs[key] = bindCharCount(input, counter);
      }
      fields[key] = input;
      content.append(wrap);
      return wrap;
    };
    const planFields = [
      textField('partner_name', '相手の名前（任意）', seed?.partner_name || (quick ? '相手' : ''), { maxLength: 80, placeholder: 'あとから入力できます' }),
      textField('partner_contact', '相手のXユーザー名（任意）', seed?.partner_contact, { maxLength: 16, placeholder: '@なしで入力', username: true }),
      textField('date', '日付（任意）', seed?.date, { type: 'date' }),
      textField('time', '時刻（任意）', seed?.time, { type: 'time' }),
      textField('place', '場所（任意）', seed?.place, { maxLength: 120, placeholder: '公演名・会場など' }),
      textField('note', 'メモ（任意）', seed?.note, { maxLength: 220, counter: true }),
    ];
    // 日付と時刻は1行に並べて、スマホでも入力欄の縦の長さを抑える
    const when = tradeElement('div', '', 'trade-plan-when');
    planFields[2].before(when);
    when.append(planFields[2], planFields[3]);
    if (quick) planFields.forEach(wrap => wrap.classList.add('hidden')); // かんたん交換は、写真を選ぶだけ
    if (sharedPeer) planFields.slice(0, 2).forEach(wrap => wrap.classList.add('hidden'));
    // 画像を渡すかは、この交換ごとに決められる（初期値は募集の設定）
    const shareWrap = tradeElement('label', '', 'check-round');
    const shareImages = tradeElement('input');
    shareImages.type = 'checkbox';
    shareImages.checked = seed?.share_images ?? board.own?.share_images ?? true;
    shareWrap.append(shareImages, document.createTextNode('渡す写真の画像も相手に渡す'));
    if (!manual) content.append(shareWrap);
    else shareImages.checked = false;
    /* 他の交換予定で確定済みの枚数は予約済み。残りだけを選べるようにして、二重の予定を作らせない */
    const reserved = new Map();
    const availableOf = card => Math.max(0,
      Number(stock.get(Number(card.catalog_id))?.quantity || 0) - (reserved.get(Number(card.catalog_id)) || 0));
    const maxFor = (side, card) => side === 'give' ? availableOf(card) : Infinity;
    const candidateBoxes = {};
    const candidateStatus = {};
    const selectedBoxes = {};
    const adjustButtons = {};
    const pages = ['give', 'want', 'review'];
    const labels = ['渡す', '受け取る', '確認'];
    let pageIndex = 0;
    let ownItems = board.own;
    const pagesByKey = {};
    const tabs = tradeElement('div', '', 'plan-steps');
    const review = tradeElement('section', '', 'plan-review trade-fields');
    const recap = tradeElement('div', '', 'plan-recap');
    const reflect = tradeElement('input');
    reflect.type = 'checkbox';
    reflect.checked = !manual && (seed?.reflect_listing ?? !quick);
    reflect.setAttribute('role', 'switch');
    const reflectLabel = tradeElement('label', '', 'check-control plan-reflect');
    reflectLabel.append(quick ? 'この交換を募集に反映' : 'この予定を募集に反映', reflect);
    const effect = tradeElement('p', '', 'plan-effect');
    effect.setAttribute('aria-live', 'polite');
    const rules = tradeElement('div', '', 'plan-reflection');
    rules.append(reflectLabel, effect);
    const info = tradeElement('div', '', 'trade-fields plan-optional');
    info.append(planFields[0], when, planFields[4], planFields[1], planFields[5]);
    if (quick) info.classList.add('hidden');
    review.append(recap, rules, info);
    if (!manual) review.append(shareWrap);
    else rules.classList.add('hidden');
    reflect.addEventListener('change', () => { renderRecap(); savePlanDraft(); });
    shareImages.addEventListener('change', () => savePlanDraft());
    dialog.classList.add('plan-editor');
    const summaries = {};
    const pageButtons = pages.map((key, index) => {
      const button = tradeButton('', () => go(index), 'plan-step');
      const caption = tradeElement('span', labels[index]);
      summaries[key] = tradeElement('small', '');
      button.append(caption, summaries[key]);
      tabs.append(button);
      return button;
    });
    dialog.querySelector('h2').after(tabs);
    const sideLabel = side => side === 'give' ? '渡す写真' : '受け取る写真';
    const totalOf = side => [...selected[side].values()].reduce((n, c) => n + Number(c.quantity), 0);
    // 編集中の予定分は予約数から外し、もう一度選べるようにする。
    function fromListing(side) {
      const existing = new Map((plan?.reflect_listing ? plan[side] : []).map(card => [Number(card.catalog_id), card.quantity]));
      return (ownItems?.[side] || []).map(card => ({
        ...card, quantity: Number(card.quantity) - Math.max(0, (card.committed || 0) - (existing.get(Number(card.catalog_id)) || 0)),
      })).filter(card => card.quantity > 0);
    }
    function renderRecap() {
      recap.replaceChildren();
      const impact = [];
      for (const side of ['give', 'want']) {
        const listed = new Map(fromListing(side).map(c => [Number(c.catalog_id), c.quantity]));
        const head = tradeElement('div', '', 'plan-recap-head');
        head.append(tradeElement('strong', sideLabel(side) + '　' + totalOf(side) + '枚'),
          tradeButton('変更', () => go(side === 'give' ? 0 : 1), 'btn ghost', 'pencil'));
        recap.append(head);
        if (!selected[side].size) recap.append(tradeElement('p', 'なし', 'muted'));
        for (const [id, card] of selected[side]) {
          const row = tradeElement('div', '', 'plan-recap-row');
          row.append(tradeElement('span', photoLabel(card)), tradeElement('b', card.quantity + '枚'));
          const count = listed.get(id);
          if (reflect.checked && count) {
            const diff = Math.min(count, card.quantity);
            impact.push(diff);
            row.append(tradeElement('small', diff === count ? '募集から非表示' : '募集に残るのは ' + (count - diff) + '枚'));
          } else if (reflect.checked && !count) {
            row.append(tradeElement('small', '現在の募集にはありません', 'muted'));
          }
          recap.append(row);
        }
      }
      effect.textContent = reflect.checked
        ? (impact.length ? '予定分を引き、残りがゼロになった写真を非表示にします。予定を取り消すと表示が戻ります。' : '募集と同じ写真だけが対象です。今の募集に変更はありません。')
        : '募集はそのまま残ります。渡す写真の枚数は予約し、交換した分だけ所持に反映します。';
      summaries.review.textContent = manual ? '所持に反映' : reflect.checked ? '募集に反映' : '募集は維持';
    }
    function renderSelected(side) {
      const container = selectedBoxes[side];
      container.replaceChildren();
      const count = selected[side].size;
      summaries[side].textContent = count ? count + '種・' + totalOf(side) + '枚' : '未選択';
      adjustButtons[side].classList.toggle('hidden', count === 0);
      if (!count) return;
      const h4 = tradeElement('h4', '選んだ写真');
      h4.tabIndex = -1;
      const heading = tradeElement('div', '', 'plan-selection-head');
      heading.append(h4, tradeButton('候補に戻る', () => {
        dialog.scrollTop = 0;
        adjustButtons[side].focus({ preventScroll: true });
      }, 'btn ghost', 'chevron-up'));
      container.append(heading);
      for (const [id, card] of selected[side]) {
        const row = tradeElement('div', '', 'plan-item');
        const caption = tradeElement('div', '', 'plan-item-title');
        caption.append(tradeElement('strong', card.member_name + '　' + card.pose), tradeElement('span', card.kind_name));
        const remove = tradeButton('', () => {
          selected[side].delete(id);
          renderSelected(side);
          renderCandidates(side);
          savePlanDraft();
        }, 'trade-picked-remove', 'x');
        remove.setAttribute('aria-label', photoLabel(card) + 'を外す');
        const max = maxFor(side, card);
        const problem = tradeElement('small', '予約分を除くと残り' + max + '枚です。選び直してください。', 'error');
        const amount = quantityPicker(photoLabel(card), card.quantity, Math.max(1, max), quantity => {
          problem.remove();
          card.quantity = quantity;
          summaries[side].textContent = selected[side].size + '種・' + totalOf(side) + '枚';
          const choice = candidateBoxes[side].querySelector('[data-plan-id="' + id + '"]');
          if (choice) choiceState(choice, card, true, quantity + '枚選択');
          savePlanDraft();
        });
        row.append(caption, amount.row, remove);
        if (max < Number(card.quantity)) row.append(problem);
        container.append(row);
      }
    }

    const source = { give: 'stock', want: fromListing('want').length ? 'listing' : 'catalog' };
    const sourceButtons = { give: new Map(), want: new Map() };
    const searches = {};
    const resultLimit = { give: 36, want: 36 };
    let wantResults = [];
    let wantVersion = 0;
    const candidatesFor = side => {
      if (source[side] === 'listing') return fromListing(side);
      if (source[side] === 'stock') return [...stock.values()];
      if (source[side] === 'wishes') return [...wishes.values()];
      return wantResults;
    };
    function renderCandidates(side) {
      const box = candidateBoxes[side];
      const note = candidateStatus[side];
      const search = searches[side];
      const mode = source[side];
      for (const [key, button] of sourceButtons[side]) {
        button.setAttribute('aria-pressed', String(mode === key));
      }
      const isCatalog = mode === 'catalog';
      search.placeholder = isCatalog ? 'メンバーと衣装名で検索' : 'メンバー・衣装・ポーズで絞り込み';
      box.replaceChildren();
      const results = candidatesFor(side).filter(card => isCatalog || textMatches(photoLabel(card), search.value));
      if (!results.length) {
        note.textContent = isCatalog && !search.value.trim() ? '募集にない写真も、カタログから選べます。'
          : search.value.trim() ? '条件に合う写真がありません。'
          : mode === 'listing' ? (side === 'want' ? '求めるリストは空です。カタログからも選べます。' : '譲るリストは空です。所持からも選べます。')
          : mode === 'wishes' ? '欲しい写真はまだありません。' : '所持写真はまだありません。';
        return;
      }
      note.textContent = results.length + '種の候補　・　' + (side === 'give' && reserved.size ? '予約分を除いた枚数' : 'ポーズを押して選択');
      const visible = results.slice(0, resultLimit[side]);
      box.append(photoChoices(visible, sideLabel(side), card => {
        const id = Number(card.catalog_id);
        const max = maxFor(side, card);
        const updateChoice = () => {
          const selectedCard = selected[side].get(id);
          const caption = selectedCard ? selectedCard.quantity + '枚選択'
            : side === 'give' ? max > 0 ? '残り ' + max + '枚' : '予約済み' : '';
          choiceState(button, card, !!selectedCard, caption);
        };
        const button = tradeButton('', () => {
          if (selected[side].has(id)) selected[side].delete(id);
          else {
            if (selected[side === 'give' ? 'want' : 'give'].has(id)) { note.textContent = '同じ写真を渡す側と受け取る側の両方には選べません。'; return; }
            const { member_name, kind_name, pose } = card;
            selected[side].set(id, { catalog_id: id, member_name, kind_name, pose, quantity: 1 });
          }
          updateChoice();
          renderSelected(side);
          savePlanDraft();
        }, 'photo-choice');
        button.disabled = max < 1 && !selected[side].has(id);
        button.dataset.planId = String(id);
        updateChoice();
        return button;
      }));
      if (results.length > visible.length) box.append(tradeButton('さらに表示', () => {
        resultLimit[side] += 36;
        renderCandidates(side);
      }, 'btn block'));
    }


    // 未登録の写真は利用者の確認後、通常の所持追加と同じAPIで登録する。
    // 交換を取り消しても、実物の所持記録は残す。
    const pendingAdds = new Map();
    function pickFromCatalog() {
      const picker = exchangeDialog('カタログから譲る写真を追加');
      const search = tradeElement('input');
      search.type = 'search';
      search.placeholder = 'メンバーと衣装名で検索';
      search.setAttribute('aria-label', search.placeholder);
      const list = tradeElement('div');
      picker.content.append(search, list);
      picker.status.textContent = '所持にない写真は確認後に1枚登録できます。';
      let timer, version = 0, saving = false;
      picker.dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
      picker.dialog.addEventListener('close', () => clearTimeout(timer));
      search.focus();
      bindSearchInput(search, () => {
        const current = ++version;
        clearTimeout(timer);
        list.replaceChildren();
        const query = search.value.trim();
        picker.status.textContent = query ? '検索中…' : 'メンバーや衣装名を入力してください。';
        if (!query) return;
        timer = setTimeout(async () => {
          try {
            const { groups } = await api('api/catalog.php?action=search&q=' + encodeURIComponent(query), { signal });
            if (!picker.dialog.open || current !== version) return;
            const cards = groups.flatMap(group => group.poses.map(pose => ({
              ...pose, member_name: group.member_name, kind_name: group.kind_name,
            })));
            picker.status.textContent = cards.length ? '譲るポーズを選んでください。' : '一致する写真がありません。';
            if (!cards.length) return;
            list.append(tradePhotoTable(tradePhotoGroups(cards), '譲る写真', (cell, card) => {
              const id = Number(card.catalog_id);
              const owned = stock.has(id);
              const button = tradeButton(owned ? '選択' : '登録', async () => {
                if (saving) return;
                const previous = selected.give.get(id)?.quantity || 0;
                if (selected.want.has(id)) {
                  picker.status.textContent = '受け取る写真と重複しないように選んでください。';
                  return;
                }
                if (!owned) {
                  if (!await confirmDialog(photoLabel(card) + 'を所持に1枚登録し、譲る写真に追加しますか？交換を取りやめても登録は残ります。',
                    { okLabel: '登録して追加', danger: false })) return;
                  saving = picker.content.inert = picker.close.disabled = true;
                  try {
                    if (!pendingAdds.has(id)) pendingAdds.set(id, uuid());
                    await post('api/holdings.php', { action: 'add', operation_id: pendingAdds.get(id), items: [{ catalog_id: id, quantity: 1 }] });
                    stock.set(id, { ...card, quantity: 1 });
                    if (!active() || !picker.dialog.open) return;
                  } catch (err) {
                    picker.status.textContent = friendlyError(err);
                    return;
                  } finally { saving = picker.content.inert = picker.close.disabled = false; }
                }
                if (previous >= maxFor('give', card)) {
                  picker.status.textContent = '予約済みの分を除くと、これ以上譲れる所持がありません。';
                  return;
                }
                selected.give.set(id, { ...card, quantity: Number(previous) + 1 });
                renderSelected('give');
                renderCandidates('give');
                savePlanDraft();
                picker.dialog.close();
                status.textContent = photoLabel(card) + 'を譲る写真に追加しました。';
              }, 'trade-matrix-choice', owned ? null : 'plus');
              button.setAttribute('aria-label', photoLabel(card) + (owned ? 'を選択' : 'を所持に登録して選択'));
              cell.append(button);
            }));
          } catch (err) { if (current === version) picker.status.textContent = friendlyError(err); }
        }, 250);
      });
    }

    let timer;
    for (const side of ['give', 'want']) {
      const panel = pagesByKey[side] = tradeElement('section', '', 'plan-pick');
      const caption = tradeElement('div', '', 'plan-selection-head');
      const adjust = adjustButtons[side] = tradeButton('枚数を調整', () => {
        const selectedTitle = selectedBoxes[side].querySelector('h4');
        selectedTitle?.focus({ preventScroll: true });
        selectedTitle?.scrollIntoView({ block: 'start' });
      }, 'btn ghost hidden', 'chevron-down');
      caption.append(tradeElement('h3', sideLabel(side)), adjust);
      panel.append(caption);
      const variants = side === 'give' ? [['stock', '所持から'], ['listing', '譲るリスト']]
        : [['listing', '求めるリスト'], ['wishes', '欲しい写真'], ['catalog', 'カタログ']];
      const tabs = tradeElement('div', '', 'plan-sources');
      const search = searches[side] = tradeElement('input');
      search.type = 'search';
      search.className = 'trade-plan-search';
      search.autocomplete = 'off';
      search.enterKeyHint = 'search';
      search.setAttribute('aria-label', sideLabel(side) + 'を探す');
      const note = candidateStatus[side] = tradeElement('p', '', 'trade-plan-candidate-status');
      note.setAttribute('role', 'status');
      const results = candidateBoxes[side] = tradeElement('div', '', 'plan-pool');
      const selection = selectedBoxes[side] = tradeElement('div', '', 'trade-plan-selected');
      for (const [key, name] of variants) {
        const button = tradeButton(name, () => {
          if (source[side] === key) return;
          source[side] = key;
          search.value = '';
          if (side === 'want') { wantVersion++; wantResults = []; clearTimeout(timer); }
          resultLimit[side] = 36;
          renderCandidates(side);
        }, 'plan-source');
        sourceButtons[side].set(key, button);
        tabs.append(button);
      }
      panel.append(tabs, search, note, results);
      if (side === 'give') panel.append(tradeButton('未登録の写真を追加', pickFromCatalog, 'btn ghost block', 'plus'));
      panel.append(selection);
      content.append(panel);
      search.addEventListener('input', () => {
        resultLimit[side] = 36;
        if (source[side] !== 'catalog') return renderCandidates(side);
        clearTimeout(timer);
        wantResults = [];
        const version = ++wantVersion;
        const query = search.value.trim();
        if (!query) return renderCandidates(side);
        results.replaceChildren();
        note.textContent = '検索中…';
        timer = setTimeout(async () => {
          try {
            const { groups } = await api('api/catalog.php?action=search&q=' + encodeURIComponent(query), { signal });
            if (version !== wantVersion || !dialog.open) return;
            wantResults = groups.flatMap(group => group.poses.map(pose => ({
              ...pose, member_name: group.member_name, kind_name: group.kind_name,
            })));
            renderCandidates('want');
          } catch {
            if (version === wantVersion) note.textContent = '検索できませんでした。通信を確認してもう一度入力してください。';
          }
        }, 250);
      });
      renderSelected(side);
      renderCandidates(side);
    }
    dialog.addEventListener('close', () => { clearTimeout(timer); wantVersion++; }, { once: true });
    pagesByKey.review = review;
    content.append(review);


    // 交換予定の下書き: 入力のたびに端末へ自動保存し、閉じるときは保存するか確認する。
    const planKey = quick ? (manual ? 'manual' : 'quick') : String(plan?.id || prefill?.draftKey || 'new');
    const collectPlanDraft = () => ({
      fields: Object.fromEntries(Object.entries(fields).map(([key, input]) => [key, input.value])),
      give: [...selected.give.values()],
      want: [...selected.want.values()],
      revision: plan?.revision,
      reflect_listing: reflect.checked, share_images: shareImages.checked,
    });
    const planSignature = data => JSON.stringify({
      fields: data.fields, reflect: data.reflect_listing, share: data.share_images,
      give: data.give.map(({ catalog_id, quantity }) => [Number(catalog_id), Number(quantity)]).sort((a, b) => a[0] - b[0]),
      want: data.want.map(({ catalog_id, quantity }) => [Number(catalog_id), Number(quantity)]).sort((a, b) => a[0] - b[0]),
    });
    function savePlanDraft() {
      if (!planDraftLive) return;
      const data = collectPlanDraft();
      if (planSignature(data) === planBaseline) storePlanDraft(planKey, null);
      else storePlanDraft(planKey, { saved: Date.now(), ...data });
    }
    const storedPlan = loadPlanDrafts()[planKey];
    if (storedPlan?.fields && !(quick && prefill) && (!plan || !storedPlan.revision || storedPlan.revision === plan.revision)) {
      if (!manual) {
        reflect.checked = storedPlan.reflect_listing ?? reflect.checked;
        shareImages.checked = storedPlan.share_images ?? shareImages.checked;
      }
      for (const [key, input] of Object.entries(fields)) {
        if (storedPlan.fields[key] != null) input.value = storedPlan.fields[key];
      }
      for (const side of ['give', 'want']) {
        selected[side].clear();
        for (const card of storedPlan[side] || []) {
          selected[side].set(Number(card.catalog_id), { ...card, catalog_id: Number(card.catalog_id), quantity: Number(card.quantity) || 1 });
        }
        renderSelected(side);
        renderCandidates(side);
      }
      status.textContent = '下書きを復元しました。';
    }
    for (const sync of Object.values(charSyncs)) sync();
    let planBaseline = planSignature(collectPlanDraft());
    let planDraftLive = true;
    let planCloseAsked = false;
    const requestPlanClose = async () => {
      if (planCloseAsked) return;
      if (planSignature(collectPlanDraft()) === planBaseline) { dialog.close(); return; }
      planCloseAsked = true;
      try {
        const choice = await draftChoiceDialog('入力途中の内容があります。下書きを保存しますか？');
        if (choice === 'stay') return;
        if (choice === 'discard') storePlanDraft(planKey, null);
        else savePlanDraft();
        dialog.close();
      } finally { planCloseAsked = false; }
    };
    dialog.addEventListener('click', event => {
      if (event.target.closest('.dialog-close-x')) {
        event.preventDefault();
        event.stopPropagation();
        requestPlanClose();
      }
    }, true);
    dialog.addEventListener('cancel', event => {
      if (planSignature(collectPlanDraft()) !== planBaseline) {
        event.preventDefault();
        requestPlanClose();
      }
    });

    api(tradeApi + '?action=plans', { signal }).then(({ plans }) => {
      if (!dialog.open || !active()) return;
      for (const other of plans) {
        if (other.status !== 'planned' || other.id === plan?.id || other.applied?.give) continue;
        for (const card of other.give) {
          const id = Number(card.catalog_id);
          reserved.set(id, (reserved.get(id) || 0) + Number(card.quantity));
        }
      }
      if (!reserved.size) return;
      renderSelected('give');
      renderCandidates('give');

    }).catch(() => {});
    const save = tradeButton(manual ? '所持に反映する' : quick ? 'QRコードで交換する' : plan ? '交換予定を更新' : '交換予定を登録', async () => {
      const body = {
        action: 'plan_save',
        id: plan?.id || '',
        ...(plan ? { revision: plan.revision } : {}),
        reflect_listing: reflect.checked,
        partner_user_id: plan?.partner_user_id || prefill?.partner_user_id || null,
        partner_name: fields.partner_name.value.trim() || '交換相手',
        partner_contact: fields.partner_contact.value.trim(),
        date: fields.date.value,
        time: fields.time.value,
        place: fields.place.value.trim(),
        note: fields.note.value.trim(),
        give: [...selected.give.values()].map(({ catalog_id, quantity }) => ({ catalog_id, quantity })),
        want: [...selected.want.values()].map(({ catalog_id, quantity }) => ({ catalog_id, quantity })),
        share_images: shareImages.checked,
      };
      if (body.partner_contact && !/^@?[a-zA-Z0-9_]{1,15}$/.test(body.partner_contact)) {
        status.textContent = 'Xユーザー名は英数字と下線で15文字以内にしてください。';
        fields.partner_contact.setAttribute('aria-invalid', 'true');
        fields.partner_contact.focus();
        return;
      }
      if (body.give.some(card => card.quantity > maxFor('give', card))) {
        go(0);
        status.textContent = 'ほかの予定分を除いた所持枚数を超えています。渡す写真を見直してください。';
        return;
      }
      if (!body.give.length && !body.want.length) {
        status.textContent = '譲る写真か受け取る写真を1種以上選んでください。';
        revealFeedback(status);
        return;
      }
      if (manual) {
        const count = side => body[side].reduce((sum, card) => sum + Number(card.quantity), 0);
        if (!await confirmDialog(`渡す${count('give')}枚・受け取る${count('want')}枚を、あなたの所持に反映しますか？`,
          { okLabel: '反映する', danger: false })) return;
      }
      save.disabled = close.disabled = true;
      try {
        const saved = await post(tradeApi, body);
        storePlanDraft(planKey, null);
        dialog.close();
        await loadTrade(true);
        if (active() && onSaved) await onSaved({
          ...body, id: saved.id, status: 'planned', plan: saved.plan || null,
          give: [...selected.give.values()], want: [...selected.want.values()],
        });
        if (!manual) toast(quick ? 'QRコードを準備します' : plan ? '交換予定を更新しました' : '交換予定を登録しました', 'success');
      } catch (error) {
        status.textContent = tradeError(error);
        revealFeedback(status);
      } finally {
        save.disabled = close.disabled = false;
      }
    }, 'btn primary');
    const saveBar = tradeElement('div', '', 'trade-plan-savebar');
    const back = tradeButton('戻る', () => go(pageIndex - 1), 'btn plan-back');
    const next = tradeButton('', () => go(pageIndex + 1), 'btn primary');
    saveBar.append(back, next, save);
    content.append(saveBar);
    function go(index) {
      if (save.disabled || index < 0 || index >= pages.length) return;
      pageIndex = index;
      status.textContent = '';
      for (const [i, name] of pages.entries()) {
        pagesByKey[name].classList.toggle('hidden', i !== index);
        if (index === i) pageButtons[i].setAttribute('aria-current', 'step');
        else pageButtons[i].removeAttribute('aria-current');
      }
      if (index !== 2) renderCandidates(pages[index]);
      renderRecap();
      back.classList.toggle('hidden', index === 0);
      next.classList.toggle('hidden', index === 2);
      save.classList.toggle('hidden', index !== 2);
      next.replaceChildren(index === 0 ? '受け取る写真を選ぶ' : '内容を確認する', photoIcons.create('arrow-right'));
      dialog.scrollTop = 0;
      pageButtons[index].focus({ preventScroll: true });
    }
    const restored = status.textContent;
    go(0);
    status.textContent = restored;
    if (sharedView && !ownItems) {
      api(tradeApi + '?action=own_items', { signal, cache: 'no-store' }).then(({ own }) => {
        if (!active() || !dialog.open || !own) return;
        ownItems = own;
        if (pageIndex === 0 && fromListing('want').length) source.want = 'listing';
        if (pageIndex < 2) renderCandidates(pages[pageIndex]);
        renderRecap();
      }).catch(() => { status.textContent = '自分の募集を読み込めません。カタログから写真を選べます。'; });
    }
  }

  function showPlanQr(plan) {
    const { dialog, content, status, close } = exchangeDialog('交換予定のQRコード');
    content.append(tradeElement('p', plan.partner_name + ' との交換予定です。'));
    const meta = planMeta(plan);
    if (meta) content.append(tradeElement('p', meta, 'trade-live-name'));
    const qrArea = tradeElement('div', '', 'trade-plan-qr-first');
    content.append(qrArea);
    const details = tradeElement('details', '', 'disclosure');
    details.append(tradeElement('summary', '交換予定の内容'));
    const detailsBody = tradeElement('div', '', 'disclosure-content');
    exchangeCards(detailsBody, plan);
    details.append(detailsBody);
    content.append(details);
    // 予定の写真と枚数はそのまま引き継ぐ。その場で変わったら、渡す側がここから直して QR を出し直す
    content.append(tradeButton('内容を編集', () => {
      dialog.close();
      openPlanEditor(plan, saved => showPlanQr({ ...plan, ...saved }));
    }, 'btn', 'sliders-horizontal'));
    content.append(soloReflectBox(async event => {
      const button = event.currentTarget;
      const count = side => plan[side].reduce((sum, card) => sum + Number(card.quantity), 0);
      if (!await confirmDialog(`この予定の内容（渡す${count('give')}枚・受け取る${count('want')}枚）を、あなたの所持と募集にだけ反映しますか？相手の側には何も起きません。`, { okLabel: '反映する', danger: false })) return;
      button.disabled = true;
      try {
        await post(tradeApi, { action: 'plan_complete', id: plan.id });
        dialog.close();
        if (await loadTrade(true)) toast('あなたの所持に反映しました', 'success');
        refreshPanelContext();
      } catch (err) { toast(tradeError(err), 'error'); button.disabled = false; }
    }));
    const watcher = watchExchangeQr(dialog, status, qrArea, () => showPlanQr(plan));
    dialog.addEventListener('cancel', event => { if (close.disabled) event.preventDefault(); });
    presentExchange({
      dialog, status, close, area: qrArea, watcher,
      start: () => post(tradeApi, { action: 'start_plan_exchange', plan_id: plan.id }),
      cards: plan.give, shareImages: plan.share_images !== false,
    });
  }

  function openTradeReport(listing, comment) {
    const target = comment ? '公開コメント' : '募集';
    const dialog = tradeElement('dialog', '', 'surface-panel trade-copy-dialog');
    dialog.setAttribute('aria-label', target + 'を通報する');
    const form = tradeElement('form', '', 'trade-fields');
    const reason = tradeElement('textarea');
    reason.maxLength = 600;
    reason.rows = 4;
    reason.required = true;
    const field = tradeElement('label', '通報理由', 'field-label');
    const counter = tradeElement('span', '', 'char-count');
    counter.id = 'trade-report-count';
    field.append(reason, counter);
    bindCharCount(reason, counter);
    const status = tradeElement('p', '', 'error');
    status.setAttribute('role', 'alert');
    const submit = tradeElement('button', '管理者に送る', 'btn primary');
    submit.type = 'submit';
    const close = tradeDialogClose(dialog);
    form.append(tradeElement('h2', target + 'を通報'),
      tradeElement('p', comment ? comment.author + 'のコメント本文と通報理由を管理者に送ります。' : listing.alias + 'の募集', 'muted'),
      field, status, submit);
    dialog.append(form, close);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.addEventListener('cancel', event => { if (submit.disabled) event.preventDefault(); });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = close.disabled = true;
      try {
        const result = await post(tradeApi, { token: listing.token, reason: reason.value.trim(),
          ...(comment ? { action: 'comment_report', id: comment.id } : { action: 'report' }) });
        dialog.close();
        if (result.already_reported) toast('この' + target + 'は通報済みです');
        else if (result.mail_sent) toast('管理者に通報しました', 'success');
        else toast('通報を保存しました。メール通知はあとで再試行します。');
      } catch (error) {
        status.textContent = tradeError(error);
      } finally {
        submit.disabled = close.disabled = false;
      }
    });
    root.append(dialog);
    dialog.showModal();
    dialog.focus({ preventScroll: true });
  }
  function chooseTradeCompletion(listing) {
    const { dialog, content } = exchangeDialog('交換を完了する');
    if (!listing.paused && !expired(listing)) {
      content.append(tradeButton('QRコードでトレード', () => {
        dialog.close();
        showExchangeQr(listing);
      }, 'btn', 'qr-code'));
    }
    content.append(tradeButton('交換した枚数を入力', () => {
      dialog.close();
      openSettlement(listing);
    }, 'btn', 'check'));
  }
  function openSettlement(listing, { give: presetGive = [] } = {}) {
    listing = availableListing(listing);
    if (!listing.give.length && !listing.want.length) return startManualExchange({ give: [], want: [] });
    const preset = new Map(presetGive.map(card => [Number(card.catalog_id), Number(card.quantity)]));
    const dialog = tradeElement('dialog', '', 'surface-panel trade-copy-dialog trade-settle-dialog');
    const title = tradeElement('h2', '交換済みを所持に反映');
    title.id = 'trade-settle-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const form = tradeElement('form');
    const error = tradeElement('p', '', 'error');
    error.setAttribute('role', 'alert');
    const fields = { give: [], want: [] };
    for (const [side, label] of [['give', '渡した写真'], ['want', '受け取った写真']]) {
      if (!listing[side].length) continue;
      form.append(tradeElement('h3', label));
      for (const card of listing[side]) {
        const field = tradeElement('div', '', 'field-label settle-row');
        const label = tradeElement('label', photoLabel(card) + '（最大 ' + card.quantity + '枚）');
        const amount = tradeElement('input');
        amount.type = 'number';
        amount.inputMode = 'numeric';
        amount.enterKeyHint = 'done';
        amount.id = 'settle-' + side + '-' + card.catalog_id;
        label.htmlFor = amount.id;
        amount.min = '0';
        amount.max = String(card.quantity);
        amount.step = '1';
        amount.value = String(side === 'give' ? Math.min(card.quantity, preset.get(Number(card.catalog_id)) || 0) : 0);
        amount.required = true;
        const stepper = tradeElement('span', '', 'trade-settle-stepper');
        const step = delta => {
          amount.value = Math.max(0, Math.min(card.quantity, (amount.valueAsNumber || 0) + delta));
          syncButtons();
        };
        const minus = tradeButton('', () => step(-1), 'btn', 'minus');
        const plus = tradeButton('', () => step(1), 'btn', 'plus');
        minus.setAttribute('aria-label', photoLabel(card) + 'を1枚減らす');
        plus.setAttribute('aria-label', photoLabel(card) + 'を1枚増やす');
        const syncButtons = () => {
          minus.disabled = (amount.valueAsNumber || 0) <= 0;
          plus.disabled = amount.valueAsNumber >= card.quantity;
        };
        amount.addEventListener('input', syncButtons);
        syncButtons();
        stepper.append(minus, amount, plus);
        field.append(label, stepper);
        fields[side].push({ card, amount });
        form.append(field);
      }
    }
    const controls = tradeElement('div', '', 'trade-actions');
    const cancel = tradeDialogClose(dialog);
    const save = tradeElement('button', '所持枚数を更新', 'btn primary');
    save.type = 'submit';
    controls.append(save);
    form.append(tradeButton('所持リスト・カタログから追加', () => {
      if (!form.reportValidity()) return;
      dialog.close();
      startManualExchange({ give: selectedExchangeCards(fields.give), want: selectedExchangeCards(fields.want) });
    }, 'btn', 'images'), error, controls);
    dialog.append(title, tradeElement('p', '実際に渡した枚数・受け取った枚数を入力します。残った分の募集は続きます。', 'muted'), form, cancel);
    bindEnterKey(form);

    let pending;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      const selection = {};
      for (const side of ['give', 'want']) {
        selection[side] = fields[side].filter(entry => entry.amount.valueAsNumber > 0).map(({ card, amount }) => ({
          catalog_id: Number(card.catalog_id), quantity: amount.valueAsNumber,
        }));
      }
      if (!selection.give.length && !selection.want.length) {
        error.textContent = '実際に交換した枚数を入力してください。';
        return;
      }
      const signature = JSON.stringify(selection);
      if (pending?.signature !== signature) pending = { signature, id: uuid() };
      save.disabled = cancel.disabled = true;
      error.textContent = '';
      try {
        await post(tradeApi, { action: 'settle', token: listing.token, revision: listing.revision, operation_id: pending.id, ...selection });
        dialog.close();
        if (await loadTrade(true)) toast('交換した枚数を所持リストに反映しました', 'success');
      } catch (err) {
        error.textContent = err.data?.error === 'trade_settlement_quantity' ? '募集にある枚数の範囲で入力してください。' : tradeError(err);
      } finally { save.disabled = cancel.disabled = false; }
    });
    dialog.addEventListener('cancel', event => { if (save.disabled) event.preventDefault(); });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    root.append(dialog);
    dialog.showModal();
    dialog.focus({ preventScroll: true });
  }

  async function rotateTradeLink(listing, button) {
    if (!await confirmDialog('共有リンクを更新すると、以前のリンクからは募集を開けなくなります。', {
      okLabel: 'リンクを更新する', danger: false,
    })) return;
    button.disabled = true;
    try {
      const result = await post(tradeApi, { action: 'rotate_link', token: listing.token, revision: listing.revision });
      if (sharedView) {
        view.navigate(listingUrl({ token: result.token }), { replace: true });
        return;
      }
      if (await loadTrade(true)) toast('共有リンクを更新しました');
    } catch (err) { showTradeMessage(tradeError(err)); }
    finally { button.disabled = false; }
  }
  async function closeTrade(listing) {
    if (!await confirmDialog('この募集を終了しますか？共有リンクからも表示されなくなります。', { okLabel: '募集を終了' })) return;
    try {
      await post(tradeApi, { action: 'close', token: listing.token, revision: listing.revision });
      if (await loadTrade(true)) toast('募集を終了しました', 'success');
    } catch (err) { showTradeMessage(tradeError(err)); }
  }
  async function toggleTradePause(listing, button) {
    button.disabled = true;
    try {
      await post(tradeApi, { action: 'set_paused', token: listing.token, revision: listing.revision, paused: !listing.paused });
      if (await loadTrade(true)) toast(listing.paused ? '募集を再開しました' : '募集を一時停止しました', 'success');
    } catch (err) { showTradeMessage(tradeError(err)); }
    finally { button.disabled = false; }
  }

  /* 主な操作は見出しの下に並べる（本文に重ならない） */
  const tradePanel = $('#trade-panel');
  const panelAvailable = Boolean(state.user) && !sharedView;
  function setTradePanelHidden(hidden) {
    if (panelAvailable) tradePanel.classList.toggle('hidden', hidden || detailView);
  }

  $('#trade-compose').addEventListener('click', () => openTradeEditor());
  $('#trade-cancel').addEventListener('click', requestHideTradeEditor);
  $$('[data-trade-step-go]').forEach(button => button.addEventListener('click', () => {
    goTradeEditorStep(Number(button.dataset.tradeStepGo));
  }));
  const syncTradeWizardViewport = () => {
    if ($('#trade-editor').classList.contains('hidden')) return;
    if (tradeWizardActive === tradeWizardMedia.matches) return;
    tradeWizardActive = tradeWizardMedia.matches;
    updateTradeWizardUI();
  };
  if (tradeWizardMedia.addEventListener) {
    tradeWizardMedia.addEventListener('change', syncTradeWizardViewport);
    signal.addEventListener('abort', () => tradeWizardMedia.removeEventListener('change', syncTradeWizardViewport), { once: true });
  } else if (tradeWizardMedia.addListener) {
    tradeWizardMedia.addListener(syncTradeWizardViewport);
    signal.addEventListener('abort', () => tradeWizardMedia.removeListener(syncTradeWizardViewport), { once: true });
  }
  for (const id of ['trade-circle', 'trade-skip-last']) {
    const control = $('#' + id);
    const key = id + ':' + (state.user?.id || 'guest');
    control.checked = storageGet(key) === '1';
    const apply = () => { if (id === 'trade-circle') root.classList.toggle('circle-matches', control.checked); };
    apply();
    control.addEventListener('change', () => {
      storageSet(key, control.checked ? '1' : '0');
      apply();
    });
  }
  $('#trade-refresh').addEventListener('click', () => loadTrade(true));
  const filterDialog = $('#trade-filter-panel');
  $('#trade-filter-open').addEventListener('click', () => {
    filterDialog.showModal();
    $('#trade-filter-title').focus({ preventScroll: true });
  });
  for (const id of ['#trade-filter-close', '#trade-filter-done']) {
    $(id).addEventListener('click', () => filterDialog.close());
  }
  filterDialog.addEventListener('click', event => {
    if (event.target === filterDialog) filterDialog.close();
  });
  filterDialog.addEventListener('close', () => {
    if (active()) $('#trade-filter-open').focus({ preventScroll: true });
  });
  $('#trade-clear').addEventListener('click', () => {
    for (const field of ['trade-mode', 'trade-date', 'trade-event-search', 'trade-find-give', 'trade-find-want']) $('#' + field).value = '';
    $('#trade-mutual').checked = false;
    $('#trade-mutual-only').checked = false;
    renderTradeBoard();
    $('#trade-mode').focus();
  });
  $('#trade-mode').addEventListener('change', renderTradeBoard);
  $('#trade-date').addEventListener('change', renderTradeBoard);
  $('#trade-sort').addEventListener('change', renderTradeBoard);
  const setTradeViewMode = mode => {
    tradeViewMode = mode;
    $('#trade-view-member').setAttribute('aria-pressed', String(mode === 'member'));
    $('#trade-view-kind').setAttribute('aria-pressed', String(mode === 'kind'));
    renderOwnTrade();
    renderTradeBoard();
  };
  $('#trade-view-member').addEventListener('click', () => setTradeViewMode('member'));
  $('#trade-view-kind').addEventListener('click', () => setTradeViewMode('kind'));
  $('#trade-mutual').addEventListener('change', renderTradeBoard);
  $('#trade-mutual-only').addEventListener('change', renderTradeBoard);
  let tradeSearchTimer;
  const scheduleTradeBoard = () => {
    clearTimeout(tradeSearchTimer);
    tradeSearchTimer = setTimeout(renderTradeBoard, 120);
  };
  for (const field of ['trade-find-give', 'trade-find-want', 'trade-event-search']) bindSearchInput($('#' + field), scheduleTradeBoard);
  $('#trade-match-toggle').addEventListener('click', () => {
    $('#trade-mutual').checked = !$('#trade-mutual').checked && !$('#trade-mutual-only').checked;
    $('#trade-mutual-only').checked = false;
    renderTradeBoard();
  });
  $('#trade-shortcuts').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || !boardLoaded) return;
    const method = button.getAttribute('aria-pressed') === 'true' ? '' : button.dataset.method;
    $('#trade-mode').value = method === 'today' ? 'live' : method;
    $('#trade-date').value = method === 'today' ? board.today : '';
    renderTradeBoard();
  });
  $('#trade-today').addEventListener('click', () => {
    if (!board.today) return;
    const todayActive = $('#trade-today').getAttribute('aria-pressed') === 'true';
    $('#trade-mode').value = todayActive ? '' : 'live';
    $('#trade-date').value = todayActive ? '' : board.today;
    renderTradeBoard();
  });
  $('#give-duplicates').addEventListener('change', renderGiveOptions);
  let giveSearchTimer;
  bindSearchInput($('#give-query'), () => {
    clearTimeout(giveSearchTimer);
    giveSearchTimer = setTimeout(renderGiveOptions, 120);
  });
  /* 公演名は櫻ノートのスケジュール（開催前のライブ）から候補を出す。候補にない公演も自由に入力できる */
  let eventSuggestions = null;
  function loadEventSuggestions() {
    eventSuggestions ??= fetch('../data/upcoming_lives.php', { signal, credentials: 'omit' })
      .then(response => response.ok ? response.json() : [])
      .then(rows => Array.isArray(rows) ? rows.filter(row => typeof row?.series === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date)) : [])
      .catch(() => { eventSuggestions = null; return []; });
    return eventSuggestions.then(rows => {
      if (!active()) return;
      const list = $('#edit-event-options');
      if (!list) return;
      const dates = new Map();
      for (const row of rows) {
        if (!dates.has(row.series)) dates.set(row.series, []);
        dates.get(row.series).push(row.date);
      }
      const picked = selectedDates();
      // 選んだ公演日にある公演を先に出す
      const entries = [...dates].sort(([, a], [, b]) => Number(b.some(day => picked.includes(day))) - Number(a.some(day => picked.includes(day))));
      list.replaceChildren(...entries.map(([series, days]) => {
        const option = document.createElement('option');
        option.value = series;
        option.label = days.map(day => Number(day.slice(5, 7)) + '/' + Number(day.slice(8))).join('・');
        return option;
      }));
      eventDates = dates;
    });
  }
  let eventDates = new Map();
  $('#edit-event').addEventListener('focus', loadEventSuggestions);
  $('#edit-event').addEventListener('change', () => {
    // 候補から選び、公演日が未入力なら最初の公演日を入れる
    const days = eventDates.get($('#edit-event').value.trim());
    if (days?.length && !$('#edit-date').value) { $('#edit-date').value = days[0]; saveTradeDraft(); }
  });
  $('#edit-date').addEventListener('change', loadEventSuggestions);
  $('#edit-contact').addEventListener('change', event => {
    const contact = event.target.value.trim().replace(/^@/, '');
    if (!/^[a-zA-Z0-9_]{1,15}$/.test(contact)) return;
    const status = $('#trade-contact-status');
    status.textContent = 'Xユーザー名を保存中…';
    contactSave = contactSave.then(async () => {
      if (contact === board.saved_contact) { status.textContent = 'Xユーザー名を保存しました。'; return; }
      try {
        await post(tradeApi, { action: 'save_contact', contact });
        board.saved_contact = contact;
        status.textContent = 'Xユーザー名を保存しました。';
      } catch {
        status.textContent = 'Xユーザー名を保存できませんでした。募集の公開時に再試行します。';
      }
    });
  });
  for (const id of ['edit-mail', 'edit-live-mode']) $('#' + id).addEventListener('change', () => { updateLiveFields(); saveTradeDraft(); });
  $('#edit-terms').addEventListener('change', saveTradeDraft);
  $('#edit-share-images').addEventListener('change', saveTradeDraft);
  function updateCommentSetting() {
    $('#edit-accept-comments').disabled = $('#edit-visibility').value !== 'public';
  }
  $('#edit-visibility').addEventListener('change', updateCommentSetting);
  $('#edit-accept-comments').addEventListener('change', saveTradeDraft);
  $('#edit-listing-images').addEventListener('change', saveTradeDraft);
  $('#edit-add-date').addEventListener('click', () => { if ($$('#edit-extra-dates input').length < 29) addTradeDate('', true); });
  $('#trade-editor').addEventListener('input', event => {
    if (event.target.id.startsWith('edit-')) saveTradeDraft();
  });
  $('#trade-editor').addEventListener('change', event => {
    if (event.target.matches('select[id^="edit-"]')) saveTradeDraft();
    if (event.target.closest('#trade-advanced')) updateAdvancedSummary();
  });
  $('#edit-note').addEventListener('input', updateAdvancedSummary);
  bindSearchInput($('#want-query'), event => {
    const query = event.target.value.trim();
    const version = ++wantSearchVersion;
    clearTimeout(wantTimer);
    $('#want-options').replaceChildren();
    renderPicked('want');
    $('#want-status').textContent = query ? '検索中…' : 'メンバーと衣装名を組み合わせると絞り込めます。';
    if (query) wantTimer = setTimeout(() => searchWants(query, version), 280);
  });
  bindEnterKey($('#trade-editor'));
  $('#trade-editor').addEventListener('submit', async event => {
    event.preventDefault();
    if (tradeWizardActive && tradeWizardStep < 4) {
      goTradeEditorStep(tradeWizardStep + 1);
      return;
    }
    const submit = $('#trade-publish');
    if (submit.disabled) return;
    if (tradeWizardActive && ![1, 2, 3, 4].every(validateTradeEditorStep)) return;
    const body = { action: 'publish', revision: draft.revision, token: draft.token };
    for (const side of ['give', 'want']) {
      body[side] = [...draft[side].values()].map(({ catalog_id, quantity, priority }) =>
        side === 'want' && priority ? { catalog_id, quantity, priority: true } : { catalog_id, quantity });
    }
    if (!body.give.length && !body.want.length) {
      if (tradeWizardActive) goTradeEditorStep(1, { skipValidation: true });
      showTradeFormError(tradeError({ data: { error: 'trade_items_required' } }), { reveal: !tradeWizardActive });
      return;
    }
    for (const key of editorFields) {
      body[key] = $('#edit-' + key).value.trim();
    }
    body.modes = selectedModes();
    body.dates = selectedDates();
    body.terms = selectedTerms();
    body.share_images = $('#edit-share-images').checked;
    body.accept_comments = $('#edit-accept-comments').checked;
    if (!body.modes.length) { showTradeFormError('渡し方を選択してください。'); return; }
    $('#trade-form-error').textContent = '';
    submit.disabled = $('#trade-cancel').disabled = true;
    updateTradeActions();
    try {
      await contactSave;
      try {
        await post(tradeApi, body);
      } catch (err) {
        // 応答だけが届かなかったとき（または、その後の送り直しが「別の画面で変更」になったとき）は、
        // 募集が保存できていたかをサーバーで確かめ、保存済みなら成功として続ける
        const uncertain = responseLost(err) || (publishUncertain && err.data?.error === 'trade_changed');
        if (!uncertain) throw err;
        $('#trade-form-error').textContent = '通信が途切れました。保存できたかを確かめています…';
        if (!await publishedOnServer(body)) {
          publishUncertain = true;
          throw err;
        }
        $('#trade-form-error').textContent = '';
      }
      publishUncertain = false;
      storageRemove(draftKey);
      if (sharedView || tradeParams.has('give') || tradeParams.has('want')) { view.navigate('trade', { replace: true }); return; }
      const updating = Boolean(board.own);
      const wantImages = $('#edit-listing-images').checked;
      hideTradeEditor();
      if (await loadTrade(true)) {
        toast(updating ? '募集を更新しました' : '募集を公開しました', 'success');
        // 募集に画像を載せる／取り下げる（トグルの状態に合わせる）
        const own = board.own;
        if (own && !wantImages && own.image_ids?.length) {
          await unshareListingImages(own.token).catch(error => toast(tradeError(error), 'error'));
          await loadTrade(true);
        } else if (own && wantImages && !own.paused && own.give.length) {
          const status = { set textContent(text) { $('#trade-feedback').textContent = text; } };
          if (await shareExchangePhotos(own.token, own.give, status, document.createElement('button'), own)) await loadTrade(true);
        }
      }
    } catch (err) {
      showTradeFormError(tradeError(err));
    } finally {
      submit.disabled = $('#trade-cancel').disabled = false;
      updateTradeActions();
    }
  });

  $('#trade-tour').hidden = !state.user || sharedView;
  $('#trade-tour').addEventListener('click', () => openPhotoGuide('trade'));
  $('#trade-history').classList.toggle('hidden', !state.user || sharedView);
  $('#trade-history').addEventListener('click', showExchangeHistory);
  $('#trade-plans').classList.toggle('hidden', !state.user || sharedView);

  $('#trade-plans').addEventListener('click', showTradePlans);
  if (panelAvailable && !detailView) {
    tradePanel.classList.remove('hidden');
    $('#trade-panel-qr').addEventListener('click', () => {
      if (!boardLoaded) {
        showTradeMessage('募集を読み込めていません。再試行してください。', true);
        toast('募集を読み込めていません');
        $('#trade-refresh').focus({ preventScroll: true });
        return;
      }
      chooseExchangeMethod();
    });
  }
  // 櫻コードを読み取って開いたとき: まず交換カードを出す（ログイン前でも中身が見える）
  if (tradeParams.has('exchange') && /^[a-f0-9]{32}$/.test(tradeParams.get('exchange'))) {
    const token = tradeParams.get('exchange');
    if (tradeParams.get('open') === '1' && state.user) openExchange(token, () => history.replaceState(history.state, '', 'trade'));
    else showExchangeClip(token);
  }

  mountTradeImport(view, {
    getDraft: () => draft, getStock: () => stock, photoLabel, renderPicked, renderGiveOptions, confirmLastTradeCopy, tradeElement, syncImportCount,
  });
  signal.addEventListener('abort', () => clearTimeout(wantTimer), { once: true });
  if (!state.user) {
    $('.trade-wishlist-link').classList.add('hidden');
    $('#trade-compose').classList.add('hidden');
    $('#trade-show-all').textContent = 'ログインして募集一覧を見る';
  }
  if (sharedView) {
    $('#trade-board-title').textContent = '共有された募集';
    $('#trade-board-title').classList.remove('screen-reader-only');
    $('#trade-show-all').classList.remove('hidden');
    $('#trade-filters').classList.add('hidden');
  }
  if (!state.user && !sharedView) {
    // ログイン前に櫻コードから開いた人。一覧は読み込まず、交換カードだけを見せる
    showTradeMessage('ログインすると、募集の一覧や交換の記録を見られます。');
    return;
  }
  return loadTrade().then(async loaded => {
    // 会場で読み取りを開いたときに困らないよう、表示が落ち着いてから読み取り部品を端末に入れておく
    if (active() && state.user) warmJsQr();
    if (!active() || !loaded || !state.user || sharedView || (!tradeParams.has('give') && !tradeParams.has('want') && tradeParams.get('compose') !== '1')) return;
    const wanted = wishes.get(Number(tradeParams.get('want')));
    if (active() && !restored) openTradeEditor(Number(tradeParams.get('give')), wanted);
  });
}
