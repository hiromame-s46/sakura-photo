'use strict';

function mountTrade(view) {
  const { $, $$, root, active, signal, toast } = view;

  const tradeApi = 'api/trade.php';
  const tradeParams = view.params;
  const sharedToken = tradeParams.get('listing');
  const sharedView = sharedToken !== null;
  const detailView = sharedView && tradeParams.get('detail') === '1';
  const detailFromBoard = detailView && tradeParams.get('from') === 'board';
  // 「メッセージ」タブもこの画面の仕組み（暗号化・交換予定）を使う。一覧の部分は隠す
  const messagesMode = view.name === 'messages';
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
  const tradeStepNames = ['譲れる写真', '欲しい写真', '受渡し方法', '公開設定'];
  let pendingGiveConfirmation = false;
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
  const expandedListings = new Set();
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
      if (event.target.closest('.trade-matrix-photo-btn, .photo-viewer')) event.preventDefault();
    });
    document.addEventListener('dragstart', event => {
      if (event.target.closest('.trade-matrix-photo, .photo-viewer-img')) event.preventDefault();
    });
  }

  function tradeElement(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function lucideGlyph(name) {
    const glyph = tradeElement('i');
    glyph.dataset.lucide = name;
    glyph.setAttribute('aria-hidden', 'true');
    return glyph;
  }
  function tradeButton(label, onClick, className = 'btn', icon) {
    const button = tradeElement('button', '', className);
    if (icon) {
      const glyph = tradeElement('i');
      glyph.dataset.lucide = icon;
      glyph.setAttribute('aria-hidden', 'true');
      button.append(glyph);
    }
    button.append(document.createTextNode(label));
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }
  function tradeDialogClose(dialog) {
    // ダイアログの閉じる操作は右上の ✕ に統一する
    const button = tradeElement('button', '', 'dialog-close-x');
    button.type = 'button';
    button.setAttribute('aria-label', '閉じる');
    button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    dialog.setAttribute('tabindex', '-1');
    button.addEventListener('click', () => dialog.close());
    return button;
  }
  function openPhotoViewer(src, alt, onClose) {
    // 写真の拡大表示（サイト内のオーバーレイ。別タブで生画像は開かない）
    const dialog = tradeElement('dialog', '', 'photo-viewer');
    dialog.setAttribute('aria-label', alt || '写真の拡大表示');
    const image = tradeElement('img', '', 'photo-viewer-img');
    image.alt = alt || '';
    image.draggable = false;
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
      trade_items_limit: '譲・求はそれぞれ30種まで選べます。',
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
      plan_changed: '相手が先に交換予定を変えました。開き直して内容を確かめてください。',
      plan_shared_confirm: '共有の交換予定は、会話の提案を開いて合意し、受け渡し完了を押すか、郵送の記録で確定してください。',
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
    $('#trade-compose svg path').setAttribute('d', board.own
      ? 'm4 16-.5 4.5L8 20l11-11-4-4L4 16m9.5-9.5 4 4' : 'M12 5v14M5 12h14');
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
      const threads = loadThreads();
      if (messagesMode) requests.push(threads);
      const [data, holdings, wishlist] = await Promise.allSettled(requests);
      if (!active() || version !== loadVersion) return false;
      if (data.status === 'rejected') throw data.reason;
      const holdingsList = holdings.status === 'fulfilled' ? holdings.value.holdings : null;
      const wishItems = wishlist.status === 'fulfilled' ? wishlist.value.items : null;
      const previousThreads = threadCache.threads;
      applyTradeData(data.value, holdingsList, wishItems);
      // 一覧の初回描画は会話の鍵・未読数の取得を待たない。会話画面は上で取得済み。
      if (!messagesMode) threads.then(() => {
        if (!active() || version !== loadVersion || previousThreads === threadCache.threads) return;
        renderedUnread = unreadThreads();
        setTradeUnread(renderedUnread);
        if (previousThreads.length || threadCache.threads.length) {
          renderOwnTrade();
          renderTradeBoard();
        }
      });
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

  function matchingPhotos(listing) {
    const own = board.own;
    const sameHandoff = own && !own.paused && ((listingModes(own).includes('mail') && listingModes(listing).includes('mail')) ||
      (hasLive(own) && hasLive(listing) && listingDates(own).some(day => listingDates(listing).includes(day)) && textMatches(own.venue, listing.venue) && textMatches(listing.venue, own.venue)));
    const listedWant = new Map((sameHandoff ? own.want : []).map(card => [Number(card.catalog_id), Number(card.quantity)]));
    const listedGive = new Map((sameHandoff ? own.give : []).map(card => [Number(card.catalog_id), Number(card.quantity)]));
    const receive = listing.give.map(card => {
      const id = Number(card.catalog_id);
      const available = Math.max(0, Number(card.quantity) - Number(card.committed || 0));
      return { ...card, quantity: Math.min(available, Math.max(wishes.get(id)?.quantity || 0, listedWant.get(id) || 0)) };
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
        const poses = list.map(card => card.pose + (Number(card.quantity) > 1 ? '×' + card.quantity : '')).join('・');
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
  function wrapTradeText(ctx, text, maxWidth) {
    const lines = [];
    for (const paragraph of String(text).split('\n')) {
      let line = '';
      for (const ch of paragraph) {
        if (line && ctx.measureText(line + ch).width > maxWidth) {
          lines.push(line);
          line = ch;
        } else {
          line += ch;
        }
      }
      lines.push(line);
    }
    return lines;
  }
  function ellipsizeTradeText(ctx, text, maxWidth) {
    const chars = [...String(text)];
    if (ctx.measureText(text).width <= maxWidth) return text;
    while (chars.length && ctx.measureText(chars.join('').replace(/。$/, '') + '…').width > maxWidth) chars.pop();
    return chars.join('').replace(/。$/, '') + '…';
  }
  function fitTradeLines(lines, max, ctx, maxWidth) {
    if (lines.length <= max) return lines;
    const kept = lines.slice(0, max);
    kept[max - 1] = ctx && maxWidth
      ? ellipsizeTradeText(ctx, kept[max - 1] + '…', maxWidth)
      : kept[max - 1].replace(/。$/, '') + '…';
    return kept;
  }
  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function drawListingPages(listing, photosById, iconImage, mode = 'member') {
    const width = 1080;
    const pad = 64;
    const contentWidth = width - pad * 2;
    const maxHeight = 2000;
    const edge = 56;
    const family = getComputedStyle(document.body).fontFamily || 'sans-serif';
    const font = (size, weight = 400) => weight + ' ' + size + 'px ' + family;
    const probe = tradeElement('div');
    probe.style.cssText = 'position:absolute;visibility:hidden;'
      + 'color:var(--color-text-primary);background-color:var(--color-background-card);'
      + 'border-color:var(--color-border);outline-color:var(--color-text-secondary);'
      + 'text-decoration-color:var(--color-accent);caret-color:var(--color-accent-soft);'
      + 'column-rule-color:var(--color-text-accent);';
    document.body.append(probe);
    const pc = getComputedStyle(probe);
    const colors = {
      text: pc.color, bg: pc.backgroundColor, border: pc.borderColor,
      sub: pc.outlineColor, accent: pc.textDecorationColor,
      accentSoft: pc.caretColor, accentText: pc.columnRuleColor,
    };
    probe.remove();
    const measure = document.createElement('canvas').getContext('2d');
    const blocks = [];
    const addBlock = (h, draw, keepNext = false) => blocks.push({ h, draw, keepNext });
    const textBlock = (text, size, { color = colors.text, weight = 400, lineHeight = Math.round(size * 1.45) } = {}) => {
      measure.font = font(size, weight);
      const lines = wrapTradeText(measure, text, contentWidth);
      addBlock(lines.length * lineHeight, (c, top) => {
        c.font = font(size, weight);
        c.fillStyle = color;
        lines.forEach((line, i) => c.fillText(line, pad, top + size + i * lineHeight));
      });
    };
    addBlock(46, (c, top) => {
      c.font = font(28, 700);
      c.fillStyle = colors.accent;
      c.fillText('櫻フォト トレード募集', pad, top + 30);
    });
    addBlock(116, (c, top) => {
      c.fillStyle = colors.accentSoft;
      c.beginPath();
      c.arc(pad + 44, top + 44, 44, 0, Math.PI * 2);
      c.fill();
      if (iconImage) {
        c.save();
        c.beginPath();
        c.arc(pad + 44, top + 44, 44, 0, Math.PI * 2);
        c.clip();
        const scale = Math.max(88 / iconImage.naturalWidth, 88 / iconImage.naturalHeight);
        const sw = 88 / scale;
        const sh = 88 / scale;
        c.drawImage(iconImage, (iconImage.naturalWidth - sw) / 2, (iconImage.naturalHeight - sh) / 2, sw, sh, pad, top, 88, 88);
        c.restore();
      } else {
        c.fillStyle = colors.accentText;
        c.font = font(40, 700);
        c.textAlign = 'center';
        c.fillText([...(listing.alias || '？').trim()][0] || '？', pad + 44, top + 59);
        c.textAlign = 'left';
      }
      c.fillStyle = colors.text;
      c.font = font(42, 700);
      c.fillText(ellipsizeTradeText(c, listing.alias, contentWidth - 108), pad + 108, top + 42);
      c.fillStyle = colors.sub;
      c.font = font(32);
      if (listing.contact) c.fillText(ellipsizeTradeText(c, '@' + listing.contact, contentWidth - 108), pad + 108, top + 84);
    });
    textBlock(listingModes(listing).map(mode => mode === 'live' ? '手渡し' : '郵送').join('・'), 30, { color: colors.sub });
    if (hasLive(listing)) {
      textBlock([dateLabel(listing), listing.event, listing.venue].filter(Boolean).join(' ・ '), 34, { weight: 700 });
    }
    // 譲・求は表形式で描く（行=メンバー×衣装、列=ポーズ）。メンバー見出しは帯として結合し、衣装ごとに繰り返さない
    const poseOrder = ['ヨリ', 'チュウ', 'ヒキ', '座り'];
    const labelW = 356;
    const section = (label, entries) => {
      if (!entries.length) return;
      addBlock(64, (c, top) => {
        c.fillStyle = colors.accent;
        c.fillRect(pad, top + 8, 8, 40);
        c.fillStyle = colors.text;
        c.font = font(40, 700);
        c.fillText(label + ' ' + entries.length + '種', pad + 24, top + 46);
      }, true);
      const groups = tradePhotoGroups(entries);
      const extraPoses = [];
      for (const card of entries) {
        if (!poseOrder.includes(card.pose) && !extraPoses.includes(card.pose)) extraPoses.push(card.pose);
      }
      const poses = [...poseOrder, ...extraPoses];
      const poseW = Math.floor((contentWidth - labelW) / poses.length);
      const tableW = labelW + poseW * poses.length;
      const x0 = pad;
      const x1 = pad + tableW;
      const colCenter = i => x0 + labelW + poseW * i + poseW / 2;
      const drawGrid = (c, top, h, topLine = false) => {
        c.strokeStyle = colors.border;
        c.lineWidth = 2;
        c.beginPath();
        if (topLine) {
          c.moveTo(x0, top);
          c.lineTo(x1, top);
        }
        c.moveTo(x0, top + h);
        c.lineTo(x1, top + h);
        c.moveTo(x0, top);
        c.lineTo(x0, top + h);
        c.moveTo(x1, top);
        c.lineTo(x1, top + h);
        for (let i = 0; i <= poses.length; i++) {
          const x = x0 + labelW + poseW * i;
          c.moveTo(x, top);
          c.lineTo(x, top + h);
        }
        c.stroke();
        c.lineWidth = 1;
      };
      const headBlock = {
        h: 58,
        keepNext: true,
        draw: (c, top) => {
          c.fillStyle = colors.sub;
          c.font = font(27, 700);
          c.fillText('衣装', x0 + 14, top + 39);
          c.fillStyle = colors.text;
          c.font = font(30, 700);
          c.textAlign = 'center';
          poses.forEach((pose, i) => c.fillText(pose, colCenter(i), top + 40));
          c.textAlign = 'left';
          drawGrid(c, top, 58, true);
        },
      };
      blocks.push(headBlock);
      for (const member of groups) {
        const bandBlock = {
          h: 58,
          keepNext: true,
          repeat: [headBlock],
          draw: (c, top) => {
            c.fillStyle = colors.accentSoft;
            c.fillRect(x0, top, tableW, 58);
            c.fillStyle = colors.text;
            c.font = font(34, 700);
            const nameLine = fitTradeLines(wrapTradeText(c, member.name, tableW - 28), 1, c, tableW - 28);
            c.fillText(nameLine[0], x0 + 14, top + 41);
            drawGrid(c, top, 58);
          },
        };
        blocks.push(bandBlock);
        for (const group of member.kinds) {
          measure.font = font(27, 700);
          const kindLines = fitTradeLines(wrapTradeText(measure, group.kind, labelW - 28), 2, measure, labelW - 28);
          const hasImage = poses.some(pose => {
            const card = group.poses.get(pose);
            return !!card && photosById.has(Number(card.catalog_id));
          });
          const rowH = Math.max(92, kindLines.length * 38 + 30, hasImage ? 148 : 0);
          blocks.push({
            h: rowH,
            repeat: [headBlock, bandBlock],
            draw: (c, top) => {
              c.fillStyle = colors.text;
              c.font = font(27, 700);
              const labelTop = top + (rowH - kindLines.length * 38) / 2;
              kindLines.forEach((line, i) => c.fillText(line, x0 + 14, labelTop + 29 + i * 38));
              poses.forEach((pose, i) => {
                const card = group.poses.get(pose);
                const cx = colCenter(i);
                if (!card) {
                  c.fillStyle = colors.border;
                  c.font = font(30);
                  c.textAlign = 'center';
                  c.fillText('―', cx, top + rowH / 2 + 11);
                  c.textAlign = 'left';
                  return;
                }
                const image = photosById.get(Number(card.catalog_id));
                if (image) {
                  const th = 112;
                  const tw = Math.round(th * 2 / 3);
                  const ix = Math.round(cx - tw / 2);
                  const iy = top + Math.round((rowH - th) / 2);
                  c.save();
                  roundRectPath(c, ix, iy, tw, th, 8);
                  c.clip();
                  const scale = Math.max(tw / image.naturalWidth, th / image.naturalHeight);
                  const sw = tw / scale;
                  const sh = th / scale;
                  c.drawImage(image, (image.naturalWidth - sw) / 2, (image.naturalHeight - sh) / 2, sw, sh, ix, iy, tw, th);
                  c.restore();
                } else {
                  c.fillStyle = colors.accentText;
                  c.font = font(48, 700);
                  c.textAlign = 'center';
                  c.fillText('○', cx, top + rowH / 2 + 17);
                  c.textAlign = 'left';
                }
                if (Number(card.quantity) >= 2) {
                  const badge = '×' + card.quantity;
                  c.font = font(26, 700);
                  const bw = c.measureText(badge).width + 22;
                  const bx = x0 + labelW + poseW * (i + 1) - bw - 6;
                  c.fillStyle = 'rgba(15, 20, 25, 0.78)';
                  roundRectPath(c, bx, top + 6, bw, 38, 19);
                  c.fill();
                  c.fillStyle = '#ffffff';
                  c.textAlign = 'center';
                  c.fillText(badge, bx + bw / 2, top + 34);
                  c.textAlign = 'left';
                }
              });
              drawGrid(c, top, rowH);
            },
          });
        }
      }
    };
    // 衣装ごとの書き出し: 衣装の帯 → メンバーの行（ポーズ列に写真・枚数を並べる）
    const sectionByKind = (label, entries) => {
      if (!entries.length) return;
      addBlock(64, (c, top) => {
        c.fillStyle = colors.accent;
        c.fillRect(pad, top + 8, 8, 40);
        c.fillStyle = colors.text;
        c.font = font(40, 700);
        c.fillText(label + ' ' + entries.length + '種', pad + 24, top + 46);
      }, true);
      // 衣装 → メンバー → ポーズの階層にまとめる（衣装は帯として結合し、行ごとに繰り返さない）
      const kindGroups = [];
      const kindMap = new Map();
      for (const card of entries) {
        if (!kindMap.has(card.kind_name)) {
          const kindGroup = { kind: card.kind_name, members: new Map() };
          kindMap.set(card.kind_name, kindGroup);
          kindGroups.push(kindGroup);
        }
        const kindGroup = kindMap.get(card.kind_name);
        if (!kindGroup.members.has(card.member_name)) {
          kindGroup.members.set(card.member_name, { name: card.member_name, poses: new Map() });
        }
        kindGroup.members.get(card.member_name).poses.set(card.pose, card);
      }
      const extraPoses = [];
      for (const card of entries) {
        if (!poseOrder.includes(card.pose) && !extraPoses.includes(card.pose)) extraPoses.push(card.pose);
      }
      const poses = [...poseOrder, ...extraPoses];
      const poseW = Math.floor((contentWidth - labelW) / poses.length);
      const tableW = labelW + poseW * poses.length;
      const x0 = pad;
      const x1 = pad + tableW;
      const colCenter = i => x0 + labelW + poseW * i + poseW / 2;
      const drawGrid = (c, top, h, topLine = false) => {
        c.strokeStyle = colors.border;
        c.lineWidth = 2;
        c.beginPath();
        if (topLine) {
          c.moveTo(x0, top);
          c.lineTo(x1, top);
        }
        c.moveTo(x0, top + h);
        c.lineTo(x1, top + h);
        c.moveTo(x0, top);
        c.lineTo(x0, top + h);
        c.moveTo(x1, top);
        c.lineTo(x1, top + h);
        for (let i = 0; i <= poses.length; i++) {
          const x = x0 + labelW + poseW * i;
          c.moveTo(x, top);
          c.lineTo(x, top + h);
        }
        c.stroke();
        c.lineWidth = 1;
      };
      const headBlock = {
        h: 58,
        keepNext: true,
        draw: (c, top) => {
          c.fillStyle = colors.sub;
          c.font = font(27, 700);
          c.fillText('メンバー', x0 + 14, top + 39);
          c.fillStyle = colors.text;
          c.font = font(30, 700);
          c.textAlign = 'center';
          poses.forEach((pose, i) => c.fillText(pose, colCenter(i), top + 40));
          c.textAlign = 'left';
          drawGrid(c, top, 58, true);
        },
      };
      blocks.push(headBlock);
      for (const kindGroup of kindGroups) {
        const bandBlock = {
          h: 58,
          keepNext: true,
          repeat: [headBlock],
          draw: (c, top) => {
            c.fillStyle = colors.accentSoft;
            c.fillRect(x0, top, tableW, 58);
            c.fillStyle = colors.text;
            c.font = font(34, 700);
            const kindLine = fitTradeLines(wrapTradeText(c, kindGroup.kind, tableW - 28), 1, c, tableW - 28);
            c.fillText(kindLine[0], x0 + 14, top + 41);
            drawGrid(c, top, 58);
          },
        };
        blocks.push(bandBlock);
        for (const member of kindGroup.members.values()) {
          measure.font = font(27, 700);
          const nameLines = fitTradeLines(wrapTradeText(measure, member.name, labelW - 28), 2, measure, labelW - 28);
          const hasImage = poses.some(pose => {
            const card = member.poses.get(pose);
            return !!card && photosById.has(Number(card.catalog_id));
          });
          const rowH = Math.max(92, nameLines.length * 38 + 30, hasImage ? 148 : 0);
          blocks.push({
            h: rowH,
            repeat: [headBlock, bandBlock],
            draw: (c, top) => {
              c.fillStyle = colors.text;
              c.font = font(27, 700);
              const labelTop = top + (rowH - nameLines.length * 38) / 2;
              nameLines.forEach((line, i) => c.fillText(line, x0 + 14, labelTop + 29 + i * 38));
              poses.forEach((pose, i) => {
                const card = member.poses.get(pose);
                const cx = colCenter(i);
                if (!card) {
                  c.fillStyle = colors.border;
                  c.font = font(30);
                  c.textAlign = 'center';
                  c.fillText('―', cx, top + rowH / 2 + 11);
                  c.textAlign = 'left';
                  return;
                }
                const image = photosById.get(Number(card.catalog_id));
                if (image) {
                  const th = 112;
                  const tw = Math.round(th * 2 / 3);
                  const ix = Math.round(cx - tw / 2);
                  const iy = top + Math.round((rowH - th) / 2);
                  c.save();
                  roundRectPath(c, ix, iy, tw, th, 8);
                  c.clip();
                  const scale = Math.max(tw / image.naturalWidth, th / image.naturalHeight);
                  const sw = tw / scale;
                  const sh = th / scale;
                  c.drawImage(image, (image.naturalWidth - sw) / 2, (image.naturalHeight - sh) / 2, sw, sh, ix, iy, tw, th);
                  c.restore();
                } else {
                  c.fillStyle = colors.accentText;
                  c.font = font(48, 700);
                  c.textAlign = 'center';
                  c.fillText('○', cx, top + rowH / 2 + 17);
                  c.textAlign = 'left';
                }
                if (Number(card.quantity) >= 2) {
                  const badge = '×' + card.quantity;
                  c.font = font(26, 700);
                  const bw = c.measureText(badge).width + 22;
                  const bx = x0 + labelW + poseW * (i + 1) - bw - 6;
                  c.fillStyle = 'rgba(15, 20, 25, 0.78)';
                  roundRectPath(c, bx, top + 6, bw, 38, 19);
                  c.fill();
                  c.fillStyle = '#ffffff';
                  c.textAlign = 'center';
                  c.fillText(badge, bx + bw / 2, top + 34);
                  c.textAlign = 'left';
                }
              });
              drawGrid(c, top, rowH);
            },
          });
        }
      }
    };
    if (mode === 'kind') {
      sectionByKind('譲', listing.give);
      sectionByKind('求', listing.want);
    } else {
      section('譲', listing.give);
      section('求', listing.want);
    }
    if (listing.note) {
      addBlock(52, (c, top) => {
        c.font = font(30, 700);
        c.fillStyle = colors.text;
        c.fillText('メモ', pad, top + 36);
      }, true);
      textBlock(listing.note, 30, { lineHeight: 46 });
    }
    addBlock(70, (c, top) => {
      c.strokeStyle = colors.border;
      c.beginPath();
      c.moveTo(pad, top + 6);
      c.lineTo(width - pad, top + 6);
      c.stroke();
      c.fillStyle = colors.sub;
      const url = listingUrl(listing);
      let urlSize = 25;
      c.font = font(urlSize);
      while (urlSize > 14 && c.measureText(url).width > contentWidth) {
        urlSize -= 1;
        c.font = font(urlSize);
      }
      c.fillText(url, pad, top + 48);
    });
    const pages = [];
    let current = [];
    let used = 0;
    const limit = maxHeight - edge * 2;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const need = b.h + (b.keepNext && blocks[i + 1] ? blocks[i + 1].h : 0);
      if (current.length && used + need > limit) {
        pages.push(current);
        current = [];
        used = 0;
        // 表の途中ページでは、ポーズ見出し行（とメンバー帯）を先頭に繰り返す
        if (b.repeat) {
          for (const head of b.repeat) {
            current.push(head);
            used += head.h;
          }
        }
      }
      current.push(b);
      used += b.h;
    }
    if (current.length) pages.push(current);
    // 写真を含む場合は2倍の解像度で描き、読み込んだ元の写真（保存済みWebPそのもの）が粗くならないようにする。写真なしは従来どおり
    const renderScale = photosById.size ? 2 : 1;
    return pages.map((pageBlocks, index) => {
      const height = edge * 2 + pageBlocks.reduce((sum, b) => sum + b.h, 0);
      const canvas = document.createElement('canvas');
      canvas.width = width * renderScale;
      canvas.height = height * renderScale;
      const c = canvas.getContext('2d');
      if (renderScale !== 1) c.scale(renderScale, renderScale);
      c.imageSmoothingEnabled = true;
      c.imageSmoothingQuality = 'high';
      c.fillStyle = colors.bg;
      c.fillRect(0, 0, width, height);
      let y = edge;
      for (const b of pageBlocks) {
        b.draw(c, y);
        y += b.h;
      }
      if (pages.length > 1) {
        c.fillStyle = colors.sub;
        c.font = font(26);
        c.textAlign = 'right';
        c.fillText((index + 1) + ' / ' + pages.length, width - pad, 52);
        c.textAlign = 'left';
      }
      return canvas;
    });
  }
  function chooseListingImageMode(listing) {
    // 書き出し前に並びを選ぶ（初期値は画面で選んでいる並び。現在の並びを主ボタンにする）
    const { dialog, content } = exchangeDialog('募集を画像で保存');
    content.append(tradeElement('p', '画像の並びを選んでください。', 'muted'));
    content.append(
      tradeButton('メンバーごと', () => { dialog.close(); exportListingImage(listing, 'member'); }, tradeViewMode === 'member' ? 'btn primary' : 'btn'),
      tradeButton('衣装ごと', () => { dialog.close(); exportListingImage(listing, 'kind'); }, tradeViewMode === 'kind' ? 'btn primary' : 'btn'),
    );
  }
  async function exportListingImage(listing, mode = tradeViewMode) {
    try {
      const imageIds = new Set((listing.image_ids || []).map(Number));
      const photoIds = [...new Set(listing.give.map(card => Number(card.catalog_id))
        .filter(id => imageIds.has(id)))];
      toast(photoIds.length
        ? `画像を作成しています…（写真${photoIds.length}枚）`
        : '画像を作成しています…');
      if (document.fonts?.ready) await document.fonts.ready;
      const photosById = new Map();
      // 自分の募集は原本、他人の募集は透かし入りの閲覧用画像で書き出す。
      // 写真が多い募集でも直列待ちにならないよう、同時4件まで並行して読む。
      const ownListing = Boolean(board.own && board.own.token === listing.token);
      const jobs = photoIds.map(id => async () => {
        const image = await loadTradeImage(listingImageUrl(listing, id, ownListing ? 'orig' : 'full'));
        if (image) photosById.set(id, image);
      });
      let iconImage = null;
      if (listing.icon) jobs.push(async () => { iconImage = await loadTradeImage(listing.icon); });
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
        while (next < jobs.length) await jobs[next++]();
      }));
      const pages = drawListingPages(listing, photosById, iconImage, mode);
      if (!pages.length) throw new Error('image_failed');
      const base = 'sakura-trade-' + String(listing.token || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8);
      const files = [];
      for (let i = 0; i < pages.length; i++) {
        const blob = await new Promise(resolve => pages[i].toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('image_failed');
        files.push(new File([blob], base + (pages.length > 1 ? '-' + (i + 1) : '') + '.png', { type: 'image/png' }));
      }
      if (navigator.canShare && navigator.canShare({ files })) {
        try {
          await navigator.share({ files });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      for (const file of files) {
        const url = URL.createObjectURL(file);
        const link = tradeElement('a');
        link.href = url;
        link.download = file.name;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 15000);
      }
      if (active()) toast('画像を保存しました', 'success');
    } catch {
      if (active()) toast('画像を作成できませんでした');
    }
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
    const article = tradeElement('article', '', 'trade-card');
    const avatar = tradeElement('div', '', 'trade-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    renderAvatar(avatar, (listing.alias || '？').trim(), listing.icon);
    const main = tradeElement('div', '', 'trade-post-main');
    const head = tradeElement('div', '', 'trade-post-head');
    article.append(head, main);
    const isExpired = expired(listing);
    const canShare = !isExpired && !listing.paused;
    const meta = tradeElement('div', '', 'trade-card-meta');
    meta.append(tradeElement('span', own ? '自分の募集' : listingModes(listing).map(mode => mode === 'live' ? '手渡し' : '郵送').join('・'), 'trade-tag'));
    if (isExpired) meta.append(tradeElement('span', '公演日終了', 'trade-tag'));
    if (own && listing.paused) meta.append(tradeElement('span', '一時停止中', 'trade-tag'));
    if (own && listing.visibility === 'link') meta.append(tradeElement('span', 'リンク限定', 'trade-tag'));
    if (own && listing.accept_messages === false) meta.append(tradeElement('span', 'メッセージ受付なし', 'trade-tag'));
    const matchLabel = match?.receive.length && match?.offer.length ? '相互マッチ'
      : match?.receive.length ? '希望が一致'
      : match?.offer.length ? '所持が一致' : '';
    if (matchLabel) meta.append(tradeElement('span', matchLabel, 'trade-tag trade-match'));
    const rating = listing.rating;
    if (Number(rating?.count) > 0) {
      const score = tradeElement('span', `★ ${Number(rating.average).toFixed(1)}・${Number(rating.count)}件`, 'trade-rating');
      score.setAttribute('aria-label', `完了したトレードの評価、5点満点で${Number(rating.average).toFixed(1)}点、${Number(rating.count)}件`);
      meta.append(score);
    }
    // 他の人の募集には「いつ更新されたか」を最後に添え、動いている募集かを見分けやすくする（札の区切りを崩さないよう末尾に）
    if (!own && listing.updated_at) meta.append(tradeElement('span', freshnessLabel(listing.updated_at), 'trade-fresh'));
    if (own) {
      // 自分の募集に届いた相談。押すとメッセージ一覧を開く（届いたときだけ出る）
      const asked = threadCache.threads.filter(thread => thread.role === 'owner' && thread.listing === listing.token);
      if (asked.length) {
        const unread = asked.reduce((sum, thread) => sum + thread.unread, 0);
        const chip = tradeButton(unread ? `相談 ${asked.length}件・未読${unread}` : `相談 ${asked.length}件`, () => view.navigate('messages'),
          'trade-tag trade-thread-chip' + (unread ? ' has-unread' : ''), 'message-circle');
        meta.append(chip);
      }
    }
    const heading = tradeElement('div', '', 'trade-card-heading');
    const nameLine = tradeElement('div', '', 'trade-post-name');
    nameLine.append(tradeElement('h3', listing.alias));
    if (listing.contact) {
      const xLink = tradeElement('a', '', 'trade-x-link');
      // 文字の 𝕏 は端末の字形で大きさや太さが揃わないため、ロゴ形の図で出す
      xLink.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.47 21H2.4l7.17-8.2L2 3h6.33l4.36 5.77L17.75 3Zm-1.08 16.17h1.7L7.4 4.74H5.57l11.1 14.43Z"/></svg>';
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
      // 予約分を除いた枚数を、1枚から数字で表示する。
      const renderPose = card => {
        const item = tradeElement('li', '', 'trade-pose');
        const committed = type === 'give' ? Number(card.committed || 0) : 0;
        const left = Number(card.quantity) - committed;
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
        if (committed > 0 && left <= 0) {
          item.classList.add('trade-exhausted');
          item.title = '交換予定で確定済みのため、これ以上交換に出せません';
          item.append(tradeElement('small', '予定済み'));
        } else {
          if (committed > 0) item.title = 'うち' + committed + '枚は交換予定で確定済み';
          const count = tradeElement('small', String(left), 'trade-count');
          count.setAttribute('aria-label', (committed ? '残り' : '') + left + '枚');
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
      // 一覧では、一致した写真を先頭に表の4行（衣装またはメンバーの行）までを見せ、残りは「ほか N種」に畳む。
      // 1行だけ隠すのは手間が増えるだけなので、5行までは全部出す。自分・共有・詳細の画面では全部出す
      const ROW_LIMIT = 4;
      const totalRows = groups.reduce((sum, [, rows]) => sum + rows.size, 0);
      const shown = [];
      const folded = [];
      if (!own && !sharedView && totalRows > ROW_LIMIT + 1) {
        let budget = ROW_LIMIT;
        for (const [heading, rows] of groups) {
          const entries = [...rows];
          if (budget > 0) shown.push([heading, new Map(entries.slice(0, budget))]);
          if (entries.length > budget) folded.push([heading, new Map(entries.slice(Math.max(budget, 0)))]);
          budget -= entries.length;
        }
      } else shown.push(...groups);
      side.append(renderGroups(shown));
      if (folded.length) {
        const foldedCount = folded.reduce((sum, [, rows]) => sum + [...rows.values()].reduce((n, list) => n + list.length, 0), 0);
        const key = listing.token + ':' + type;
        const details = tradeElement('details', '', 'trade-more-photos');
        details.open = expandedListings.has(key);
        details.append(tradeElement('summary', 'ほか ' + foldedCount + '種'), renderGroups(folded));
        details.addEventListener('toggle', () => {
          if (!details.isConnected) return;
          if (details.open) expandedListings.add(key);
          else expandedListings.delete(key);
        });
        side.append(details);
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
    const moreLabel = tradeElement('summary', '⋯', 'btn');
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
      menu.append(tradeButton('募集を画像で保存', () => chooseListingImageMode(listing), 'btn', 'download'));
      if (canShare && (listing.give.length || listing.image_ids?.length)) menu.append(tradeButton(listing.image_ids?.length ? '募集の写真画像（掲載中）' : '募集に写真画像を載せる', () => openListingImages(listing), 'btn', 'image'));

      if (!isExpired) menu.append(tradeButton(listing.paused ? '募集を再開' : '一時停止',
        event => toggleTradePause(listing, event.currentTarget), listing.paused ? 'btn' : 'btn danger', listing.paused ? 'play' : 'pause'));
      menu.append(tradeButton('募集を終了', () => closeTrade(listing), 'btn danger', 'trash-2'));
    } else {
      menu.append(tradeButton('共有リンクをコピー', () => copyTradeText(listingUrl(listing)), 'btn', 'link'));
      menu.append(tradeButton('募集を画像で保存', () => chooseListingImageMode(listing), 'btn', 'download'));
      if (state.user) menu.append(tradeButton('通報する', () => openTradeReport(listing), 'btn', 'flag'));
      // 声かけ文は、一致した写真から自動で作る（アプリ内メッセージの下書き／Xに貼る文の両方に使う）
      const message = ['櫻フォトの募集を見てご連絡しました。'];
      if (match?.offer.length) message.push('【お譲りできます】', ...match.offer.map(card => photoLabel(card) + ' ×' + card.quantity));
      if (match?.receive.length) message.push('【希望】', ...match.receive.map(card => photoLabel(card) + ' ×' + card.quantity));
      message.push(hasLive(listing) ? '受け渡し方法や日時をご相談できますか？' : '郵送での受け渡しをご相談できますか？');
      const hasMatch = Boolean(match?.receive.length || match?.offer.length);
      const thread = state.user && canChat ? threadFor(listing.token) : null;
      // 募集主がメッセージを受け付けない設定なら、新しい相談は始められない（既にある会話は開ける）
      const chatOpen = listing.accept_messages !== false || Boolean(thread);
      if (state.user && canChat && chatOpen) {
        // ログイン中はアプリ内メッセージを主な連絡手段にする。X はメニューへ（ボタンの数は増やさない）
        const label = thread?.unread ? `メッセージ（未読${thread.unread}）` : thread ? 'メッセージを開く' : 'メッセージで相談';
        const chat = tradeButton(label, () => thread ? openThread(thread, { listing, draft: hasMatch ? message.join('\n') : '' }) : startListingChat(listing, hasMatch ? message.join('\n') : ''), 'btn primary', 'message-circle');
        actions.append(chat);
        if (listing.contact) menu.append(externalTradeLink('Xで @' + listing.contact + ' に連絡', 'https://x.com/' + listing.contact, 'btn'));
        if (hasMatch) menu.append(tradeButton('声かけ文をコピー（X用）', () => copyTradeText(message.join('\n')), 'btn', 'link'));
      } else {
        if (listing.contact) actions.append(externalTradeLink('Xで @' + listing.contact + ' に連絡', 'https://x.com/' + listing.contact, 'btn primary'));
        if (hasMatch) actions.append(tradeButton('声かけ文をコピー', () => copyTradeText(message.join('\n')), 'btn', 'link'));
        if (listing.accept_messages === false) actions.append(tradeElement('p', listing.contact
          ? 'この募集は櫻フォトのメッセージを受け付けていません。Xで連絡してください。'
          : 'この募集は櫻フォトのメッセージを受け付けていません。', 'muted trade-hint'));
      }
    }
    if (!detailView && !board.preview) {
      actions.append(tradeButton('詳細を見る', () => view.navigate(listingDetailUrl(listing)), 'btn', 'arrow-up-right'));
    }
    if (hasLive(listing)) menu.append(tradeButton('当日メモを保存', () => openTradeMemo(listing), 'btn', 'bookmark'));
    if (menu.childElementCount) heading.append(more);
    // 相談・連絡のボタンは、写真の表より先に目に入るようカードの上に置く
    if (actions.childElementCount) { if (own) main.append(actions); else main.prepend(actions); }
    return article;
  }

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
          ? '一致した写真があります。もう一方の希望はメッセージで相談できます。'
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
      page.append(summary);
    }
    page.append(renderTradeCard(listing, own, own ? { receive: [], offer: [] } : match));
    const checklist = tradeElement('section', '', 'trade-detail-checklist');
    checklist.append(tradeElement('h2', '相談・受け渡し前の確認'));
    const checks = tradeElement('ul');
    for (const item of [
      '写真のポーズと実際に交換する枚数',
      '募集に記載された取引条件（レート・スリーブ・追跡など）',
      hasLive(listing) ? '公演日・待ち合わせ場所と時間' : '発送日・梱包方法・追跡の有無',
    ]) checks.append(tradeElement('li', item));
    checklist.append(checks);
    checklist.append(tradeElement('p', '条件が変わったときは、交換を確定する前にメッセージで内容をそろえてください。', 'muted trade-hint'));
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
    matchToggle.textContent = $('#trade-mutual-only').checked ? '双方一致だけ' : '一致候補だけ';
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
        const end = Math.min(cursor ? cursor + 8 : Math.max(8, visibleCount), matches.length);
        while (cursor < end) {
          const { listing, match } = matches[cursor++];
          fragment.append(renderTradeCard(listing, false, match));
        }
        more.before(fragment);
        if (cursor === matches.length) { boardObserver?.disconnect(); more.remove(); }
        if (cursor > Math.max(8, visibleCount) && window.lucide) lucide.createIcons();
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
        if (window.lucide) lucide.createIcons();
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
    if (window.lucide) lucide.createIcons();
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

  function chooseGiveQuantity(card) {
    const id = Number(card.catalog_id);
    const current = draft.give.get(id);
    const owned = Number(card.quantity);
    const max = Math.min(99, owned);
    const { dialog, content, status } = exchangeDialog('譲る枚数を選択');
    status.textContent = photoLabel(card);
    const row = tradeElement('div', '', 'give-quantity-row');
    const input = tradeElement('input');
    input.type = 'number';
    input.inputMode = 'numeric';
    input.min = 1;
    input.max = max;
    input.required = true;
    input.value = current?.quantity ?? 1;
    input.setAttribute('aria-label', '譲る枚数');
    const summary = tradeElement('p', '', 'trade-dialog-status');
    summary.setAttribute('aria-live', 'polite');
    function setQuantity(value) {
      input.value = Math.max(1, Math.min(max, value));
      refresh();
    }
    const minus = tradeButton('−', () => setQuantity(input.valueAsNumber - 1), 'btn');
    const plus = tradeButton('＋', () => setQuantity(input.valueAsNumber + 1), 'btn');
    minus.setAttribute('aria-label', '1枚減らす');
    plus.setAttribute('aria-label', '1枚増やす');
    const apply = tradeButton(current ? '枚数を変更' : '譲リストに追加', async () => {
      const quantity = input.valueAsNumber;
      if (!input.validity.valid || !await confirmLastTradeCopy(card, quantity)) return;
      if (!active() || !dialog.open) return;
      dialog.close();
      if (current) {
        current.quantity = quantity;
        renderPicked('give');
      } else pickTradePhoto('give', card, quantity);
    }, 'btn primary');
    function refresh() {
      const n = input.valueAsNumber;
      apply.disabled = !input.validity.valid;
      minus.disabled = !Number.isFinite(n) || n <= 1;
      plus.disabled = !Number.isFinite(n) || n >= max;
      summary.textContent = apply.disabled ? '1〜' + max + '枚の整数で入力してください。'
        : '所持 ' + owned + '枚 → 手元に残るのは ' + (owned - n) + '枚';
    }
    input.addEventListener('input', refresh);
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); apply.click(); }
    });
    row.append(minus, input, plus);
    content.append(row, summary);
    if (owned - 1 <= max) content.append(tradeButton('1枚残して譲る（' + (owned - 1) + '枚）', () => setQuantity(owned - 1), 'btn'));
    content.append(apply);
    refresh();
  }

  /* 候補の表と選択中の表を分けず、1つの表で選ぶ・枚数を変える・外すまで行う。
     選んだセルは枚数の入力欄に変わる。検索や絞り込みで候補から外れた選択だけ、下の表に残す */
  const choiceCells = { give: new Map(), want: new Map() };
  function pickerMatrix(entries, side) {
    choiceCells[side].clear();
    return tradePhotoTable(tradePhotoGroups(entries), side === 'give' ? '譲れる写真' : '探している写真', (cell, card) => {
      choiceCells[side].set(Number(card.catalog_id), { cell, card });
      renderChoiceCell(cell, card, side);
    });
  }
  function renderChoiceCell(cell, card, side) {
    const picked = draft[side].get(Number(card.catalog_id));
    if (picked) {
      cell.replaceChildren();
      pickedControls(cell, picked, side);
      if (side === 'give') cell.append(tradeElement('small', '所持 ' + card.quantity + '枚', 'trade-owned-note'));
      return;
    }
    const button = tradeButton('', async () => {
      if (side === 'give' && card.quantity > 1) return chooseGiveQuantity(card);
      if (draft[side].has(Number(card.catalog_id))) return;
      button.disabled = true;
      try {
        if (side === 'give' && !await confirmLastTradeCopy(card, 1)) return;
        if (active() && button.isConnected) pickTradePhoto(side, card);
      } finally { button.disabled = false; }
    }, 'trade-matrix-choice');
    button.dataset.tradeChoice = card.catalog_id;
    button.dataset.caption = side === 'give' ? card.quantity + '枚' : '＋';
    button.dataset.label = photoLabel(card);
    markTradeChoice(button, side);
    cell.replaceChildren(button);
  }
  function markTradeChoice(button, side) {
    const selected = draft[side].has(Number(button.dataset.tradeChoice));
    button.setAttribute('aria-pressed', String(selected));
    button.setAttribute('aria-label', button.dataset.label + (side === 'give' ? ' 所持' + button.dataset.caption : ''));
    button.textContent = button.dataset.caption;
    if (side === 'give' && selected) {
      const quantity = draft.give.get(Number(button.dataset.tradeChoice)).quantity;
      button.setAttribute('aria-label', button.getAttribute('aria-label') + ' 譲' + quantity + '枚');
      button.append(tradeElement('small', '譲 ' + quantity + '枚', 'give-selected-count'));
    }
    if (side === 'want' && selected) button.textContent = '✓';
  }
  function visibleGiveCards() {
    const duplicates = $('#give-duplicates').checked;
    const query = $('#give-query').value;
    return [...stock.values()].filter(card =>
      (!duplicates || card.quantity > 1) && textMatches(photoLabel(card), query));
  }

  $('#give-add-duplicates').addEventListener('click', () => {
    const cards = visibleGiveCards().slice(0, 80).filter(card => card.quantity > 1 && !draft.want.has(Number(card.catalog_id)));
    let limited = 0;
    for (const card of cards) {
      const id = Number(card.catalog_id);
      const current = draft.give.get(id);
      const desired = Math.min(99, Number(card.quantity) - 1);
      if (!current && draft.give.size >= 30) { limited++; continue; }
      if (current) current.quantity = Math.max(Number(current.quantity), desired);
      else draft.give.set(id, { ...card, catalog_id: id, quantity: desired });
    }
    renderPicked('give');
    if (limited) showTradeFormError('譲れる写真は30種別までです。検索して追加してください。', { reveal: false });
    else $('#trade-form-error').textContent = '';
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
      const members = [...new Set([...owned.keys()].map(key => key.split('\u0000')[0]))].slice(0, 12);
      const results = await Promise.all(members.map(member =>
        api('api/catalog.php?action=member_kinds&member=' + encodeURIComponent(member), { signal }).then(r => r.groups).catch(() => [])));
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
      let added = 0; let limited = false;
      for (const card of candidates.flatMap(c => c.cards)) {
        const id = Number(card.catalog_id);
        if (draft.want.has(id) || draft.give.has(id)) continue;
        if (draft.want.size >= 30) { limited = true; break; }
        draft.want.set(id, { ...card, catalog_id: id, quantity: 1 });
        added++;
      }
      renderPicked('want');
      if (limited) showTradeFormError('探している写真は30種までのため、コンプ間近の衣装から順に入れました。', { reveal: false });
      else $('#trade-form-error').textContent = '';
      toast(added ? `足りないポーズを${added}種追加しました` : 'コンプに足りないポーズはありません', added ? 'success' : undefined);
    } finally { setBtnLoading(button, false); }
  });

  function renderGiveOptions() {
    const options = $('#give-options');
    options.replaceChildren();
    const duplicates = $('#give-duplicates').checked;
    const results = visibleGiveCards();
    $('#give-add-duplicates').disabled = !results.some(card => card.quantity > 1 && !draft.want.has(Number(card.catalog_id)));
    if (results.length) options.append(pickerMatrix(results.slice(0, 80), 'give'));
    if (!results.length) options.textContent = duplicates ? '該当するダブりがありません。チェックを外すと全所持写真を探せます。' : '該当する所持写真がありません。';
    if (results.length > 80) options.append(tradeElement('p', '候補が多いため、メンバーや衣装名で絞り込んでください。', 'trade-hint muted'));
    renderPicked('give');
  }
  function renderTradeReviewSummary() {
    const summary = $('#trade-review-summary-items');
    if (!summary || !draft) return;
    summary.replaceChildren();
    for (const [side, label, step] of [['give', '譲れる写真', 1], ['want', '欲しい写真', 2]]) {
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
    for (const { cell, card } of choiceCells[side].values()) if (cell.isConnected) renderChoiceCell(cell, card, side);
    // 「1種以上追加してください」は、写真を選んだ時点で消す
    const itemsRequired = tradeError({ data: { error: 'trade_items_required' } });
    if ((draft.give.size || draft.want.size) && $('#trade-step-error')?.textContent === itemsRequired) {
      $('#trade-step-error').textContent = '';
      if ($('#trade-form-error').textContent === itemsRequired) $('#trade-form-error').textContent = '';
    }
    const list = $('#' + side + '-picked');
    list.replaceChildren();
    $('#' + side + '-count').textContent = draft[side].size ? draft[side].size + '種選択中' : '';
    const shown = id => choiceCells[side].get(id)?.cell.isConnected;
    const entries = [...draft[side].values()].filter(card => !shown(Number(card.catalog_id)));
    if (entries.length) {
      list.append(tradeElement('p', '候補に表示されていない選択中の写真', 'muted trade-hint'),
        tradePhotoTable(tradePhotoGroups(entries), side === 'give' ? '選択した譲れる写真' : '選択した探している写真', (cell, card) => pickedControls(cell, card, side)));
    }
    renderTradeReviewSummary();
    saveTradeDraft();
  }
  function pickedControls(cell, card, side) {
      const controls = tradeElement('div', '', 'trade-picked-cell');
      const amount = tradeElement('input');
      amount.type = 'number';
      amount.inputMode = 'numeric';
      amount.enterKeyHint = 'done';
      amount.min = 1;
      amount.max = side === 'give' ? Math.min(99, stock.get(card.catalog_id)?.quantity || 0) : 99;
      amount.step = 1;
      amount.value = card.quantity;
      amount.required = true;
      amount.setAttribute('aria-label', photoLabel(card) + 'の枚数');
      amount.addEventListener('input', () => amount.removeAttribute('aria-invalid'));
      amount.addEventListener('change', async () => {
        const quantity = amount.valueAsNumber;
        if (!amount.validity.valid) {
          amount.setAttribute('aria-invalid', 'true');
          showTradeFormError('枚数は1〜' + amount.max + '枚の整数で入力してください。', { reveal: false });
          amount.focus();
          amount.select();
          return;
        }
        if ($('#trade-form-error').textContent.startsWith('枚数は')) {
          $('#trade-form-error').textContent = '';
          $('#trade-step-error').textContent = '';
        }
        const previous = card.quantity;
        if (side === 'give' && quantity > previous) {
          pendingGiveConfirmation = true;
          updateTradeActions();
          let accepted;
          try { accepted = await confirmLastTradeCopy(card, quantity); }
          finally { pendingGiveConfirmation = false; updateTradeActions(); }
          if (!active() || !amount.isConnected) return;
          if (!accepted) { amount.value = previous; return; }
        }
        card.quantity = quantity;
        renderTradeReviewSummary();
        saveTradeDraft();
      });
      const remove = tradeButton('×', () => {
        draft[side].delete(card.catalog_id);
        renderPicked(side);
        $('#' + side + '-query').focus();
      }, 'trade-picked-remove');
      remove.setAttribute('aria-label', photoLabel(card) + 'を外す');
      if (side === 'want') {
        // 「優先」はX の募集文でいう（優先）。相手の画面と投稿文で先頭に出る
        const star = tradeButton('★', () => {
          card.priority = !card.priority;
          star.setAttribute('aria-pressed', String(Boolean(card.priority)));
          saveTradeDraft();
        }, 'trade-priority-toggle');
        star.setAttribute('aria-pressed', String(Boolean(card.priority)));
        star.setAttribute('aria-label', photoLabel(card) + 'を優先にする');
        controls.append(amount, star, remove);
      } else controls.append(amount, remove);
      cell.append(controls);
      if (side === 'give' && Number(card.committed || 0) > 0) {
        cell.append(tradeElement('small', 'うち' + Number(card.committed) + '枚は交換予定で確定', 'trade-committed-note'));
      }
  }
  function pickTradePhoto(side, card, quantity = 1) {
    const id = Number(card.catalog_id);
    if (draft[side].has(id)) return false;
    if (draft[side].size >= 30 || draft[side === 'give' ? 'want' : 'give'].has(id)) {
      showTradeFormError('譲・求にダブりがないよう、それぞれ30種まで選んでください。', { reveal: false });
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
      shareImages: $('#edit-share-images').checked, acceptMessages: $('#edit-accept-messages').checked, listingImages: $('#edit-listing-images').checked };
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
    if (typeof saved.acceptMessages === 'boolean') $('#edit-accept-messages').checked = saved.acceptMessages;
    if (typeof saved.listingImages === 'boolean') $('#edit-listing-images').checked = saved.listingImages;
    draft.give = new Map(saved.give);
    draft.want = new Map(saved.want);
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
    if (pendingGiveConfirmation || $('#trade-publish').disabled) return false;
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
    $('#edit-accept-messages').checked = own?.accept_messages !== false;
    $('#trade-contact-status').textContent = '';
    const modes = own ? listingModes(own) : [$('#trade-mode').value === 'live' ? 'live' : 'mail'];
    $('#edit-mail').checked = modes.includes('mail');
    $('#edit-live-mode').checked = modes.includes('live');
    const dates = own ? listingDates(own) : [];
    $('#edit-date').value = dates[0] || '';
    dates.slice(1).forEach(addTradeDate);
    $('#edit-visibility').value = own?.visibility || 'public';
    $('#edit-listing-images').checked = Boolean(own?.image_ids?.length);
    setTerms(own ? listingTerms(own) : []);
    if (!own && $('#trade-mode').value === 'live') $('#edit-date').value = $('#trade-date').value;
    $('#trade-form-error').textContent = '';
    $('#trade-step-error').textContent = '';
    $('#trade-draft-status').textContent = '入力内容はこの端末に自動保存されます。';
    restoreTradeDraft();
    if (giveId || wanted) tradeWizardStep = giveId ? 1 : 2;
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
    const stepLabel = ['次へ：欲しい写真', '次へ：受渡し方法', '次へ：公開設定', submit.textContent];
    view.setActions(form.classList.contains('hidden') ? null : {
      label: tradeWizardActive ? stepLabel[tradeWizardStep - 1] : submit.textContent,
      disabled: submit.disabled || pendingGiveConfirmation,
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
  // 画面やダイアログに足されたボタンのアイコン（data-lucide）を、まとめて描く（描いた分は描き直さない）
  {
    let iconFrame = 0;
    const iconObserver = new MutationObserver(() => {
      if (iconFrame || !window.lucide) return;
      iconFrame = requestAnimationFrame(() => { iconFrame = 0; if (active()) lucide.createIcons(); });
    });
    iconObserver.observe(root, { childList: true, subtree: true });
    signal.addEventListener('abort', () => { iconObserver.disconnect(); cancelAnimationFrame(iconFrame); }, { once: true });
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
      if (await shareExchangePhotos(listing.token, listing.give, status, event.currentTarget, listing)) await loadTrade();
      showTradeImageUsage(usage);
    }, 'btn primary', 'image'));
    if (listing.image_ids?.length) {
      content.append(tradeButton('掲載した画像を取り下げる', async event => {
        if (!await confirmDialog('募集に載せた画像（' + listing.image_ids.length + '枚）を取り下げますか？', { okLabel: '取り下げる' })) return;
        event.currentTarget.disabled = true;
        try {
          await unshareListingImages(listing.token);
          status.textContent = '画像を取り下げました。';
          await loadTrade();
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
      await loadTrade();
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
          await loadTrade();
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

  /* ============ 交換相手とのメッセージ ============
     交換画面の中では話さず、その相手との会話（下のタブ「メッセージ」）にまとめる。
     同じ相手と募集の相談をしていればその会話に続け、無ければ交換から始まった会話を作る（api の thread_exchange）。 */
  const canChat = Boolean(window.crypto?.subtle);
  function mountExchangeChat(container, token, dialog, { owner = false, peerKnown = true } = {}) {
    if (!canChat || !state.user) return;
    if (owner && !peerKnown) return; // QR を出して待つ間は、まだ話す相手が決まっていない
    const link = tradeButton('メッセージで話す', async () => {
      link.disabled = true;
      try {
        const result = await post(tradeApi, { action: 'thread_exchange', exchange: token });
        const known = threadCache.threads.findIndex(thread => thread.id === result.thread.id);
        if (known >= 0) threadCache.threads[known] = result.thread; else threadCache.threads.unshift(result.thread);
        threadCache.myKey = result.my_key || null;
        dialog.close();
        openThread(result.thread);
      } catch (error) {
        toast(error.data?.error === 'chat_no_peer' ? '相手が参加すると、メッセージで話せます。'
          : error.data?.error === 'thread_unavailable' ? 'この交換の相手とはメッセージを送り合えません。' : tradeError(error), 'error');
      } finally { link.disabled = false; }
    }, 'btn trade-exchange-message', 'message-circle');
    const unread = threadCache.threads.find(thread => thread.exchange === token)?.unread;
    if (unread) link.append(' ', tradeElement('span', String(unread), 'trade-chat-unread'));
    container.append(link);
  }

  /* ============ メッセージの暗号化（ECDH） ============
     利用者ごとの P-256 の鍵はサーバーが作って暗号化して保管し、ログインした本人にだけ渡す（core.js の ensureChatKey）。
     本文は端末で暗号化してから送り、データベースには暗号文だけが残る。
     各メッセージには「どの公開鍵どうしで暗号化したか」を付ける（以前の鍵で書かれた分の見分けにも使う）。 */
  // server は API が返す my_key（{ pub }）。undefined なら core 側で取り直す
  const ensureMyKey = server => ensureChatKey(server);
  const { sealThread, openThreadMessage } = createChatCipher();

  let threadCache = { threads: [], deleted: [], blocked: [], myKey: null, loaded: false };
  let renderedUnread = 0;
  async function loadThreads() {
    if (!state.user || !canChat) return threadCache;
    try {
      const result = await api(tradeApi + '?action=threads', { signal, cache: 'no-store' });
      threadCache = { threads: result.threads || [], deleted: result.deleted || [], blocked: result.blocked || [], myKey: result.my_key || null, loaded: true };
      // 相手が鍵を取りに来られるよう、トレード画面を開いたら自分の公開鍵を必ず登録しておく
      ensureMyKey(threadCache.myKey).catch(() => {});
    } catch {}
    return threadCache;
  }
  const threadFor = token => threadCache.threads.find(thread => thread.role === 'guest' && thread.listing === token);
  const unreadThreads = () => threadCache.threads.reduce((sum, thread) => sum + (thread.blocked ? 0 : thread.unread), 0);
  /** 自分がブロックした相手のブロックを解除する（その相手との会話すべて） */
  async function unblockThread(threadId, alias) {
    if (!await confirmDialog(alias.replace(/さん$/, '') + 'さんのブロックを解除しますか？また相手とメッセージを送り合えるようになります。', { okLabel: '解除する', danger: false })) return false;
    try {
      await post(tradeApi, { action: 'thread_unblock', thread: threadId });
    } catch (err) {
      toast(tradeError(err), 'error');
      return false;
    }
    const peer = threadCache.blocked.find(entry => entry.thread === threadId)?.peer_id
      ?? threadCache.threads.find(thread => thread.id === threadId)?.peer_id;
    for (const thread of threadCache.threads) {
      if (thread.blocked_by_me && (thread.id === threadId || Number(thread.peer_id) === Number(peer))) thread.blocked = thread.blocked_by_me = false;
    }
    threadCache.blocked = threadCache.blocked.filter(entry => entry.thread !== threadId && Number(entry.peer_id) !== Number(peer));
    toast('ブロックを解除しました', 'success');
    return true;
  }
  /** 会話を自分の側だけ削除する（相手の履歴は残る） */
  async function deleteThreads(ids) {
    if (!ids.length) return false;
    const message = ids.length === 1 ? 'この会話を削除しますか？' : `選んだ${ids.length}件の会話を削除しますか？`;
    if (!await confirmDialog(message + '相手の画面には残ります。削除後7日間は「最近削除した会話」から復元できます。', { okLabel: '削除する' })) return false;
    try {
      await post(tradeApi, { action: 'thread_delete', threads: ids });
    } catch (err) {
      toast(tradeError(err), 'error');
      return false;
    }
    await loadThreads();
    const gone = new Set(ids);
    threadCache.threads = threadCache.threads.filter(thread => !gone.has(thread.id));
    for (const id of ids) encryptedChatDraft(state.user.id, id).clear();
    setTradeUnread(unreadThreads());
    toast(ids.length === 1 ? '会話を削除しました' : `${ids.length}件の会話を削除しました`, 'success');
    return true;
  }
  /** 相談した側の表示名。自分の募集があればその表示名、無ければ連絡先、どちらも無ければ「相談者」 */
  const myChatAlias = () => board.own?.alias || state.user?.display_name || (board.saved_contact ? '@' + board.saved_contact : '');

  const chatTime = at => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }).format(at * 1000);
  function chatDay(at) {
    const dayKey = ms => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric' }).format(ms);
    const yearOf = ms => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric' }).format(ms);
    const ms = at * 1000;
    if (dayKey(ms) === dayKey(Date.now())) return '今日';
    if (dayKey(ms) === dayKey(Date.now() - 86400000)) return '昨日';
    return new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', ...(yearOf(ms) === yearOf(Date.now()) ? {} : { year: 'numeric' }), month: 'long', day: 'numeric', weekday: 'short' }).format(ms);
  }
  function freshnessLabel(at) {
    const days = Math.floor((Date.now() / 1000 - at) / 86400);
    if (chatDay(at) === '今日') return '今日更新';
    if (chatDay(at) === '昨日') return '昨日更新';
    if (days < 7) return days + '日前に更新';
    if (days < 30) return Math.floor(days / 7) + '週間前に更新';
    return Math.max(1, Math.floor(days / 30)) + 'か月前に更新';
  }
  function chatClock(at) {
    const date = new Date(at * 1000);
    const today = new Date();
    const sameDay = date.toDateString() === today.toDateString();
    return new Intl.DateTimeFormat('ja-JP', sameDay ? { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }
      : { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
  }

  /* ---- 形のあるメッセージ（交換予定の提案・発送／到着の知らせ） ----
     本文と同じく暗号化して送る。先頭の目印（見えない区切り文字＋sp1:）の後ろが JSON。 */
  const RICH_PREFIX = '\u2063sp1:';
  const encodeRich = data => RICH_PREFIX + JSON.stringify(data);
  function decodeRich(text) {
    if (typeof text !== 'string' || !text.startsWith(RICH_PREFIX)) return null;
    try { const data = JSON.parse(text.slice(RICH_PREFIX.length)); return data && typeof data.t === 'string' ? data : null; } catch { return null; }
  }
  // 提案に載せる写真は、相手の端末で表示できるよう名前も持たせる（カタログを引き直さない）
  const packCards = cards => cards.map(card => ({ c: Number(card.catalog_id), q: Number(card.quantity) || 1, m: card.member_name, k: card.kind_name, p: card.pose }));
  const unpackCards = cards => (Array.isArray(cards) ? cards : []).slice(0, 30)
    .map(card => ({ catalog_id: Number(card.c), quantity: Math.max(1, Math.min(99, Number(card.q) || 1)), member_name: String(card.m || ''), kind_name: String(card.k || ''), pose: String(card.p || '') }))
    .filter(card => card.catalog_id > 0);
  /** 一覧のプレビューや通報に使う、形のあるメッセージの短い説明 */
  function richSummary(data, mine) {
    if (data.t === 'plan') return mine ? '交換予定を提案しました' : '交換予定の提案が届きました';
    if (data.t === 'splan') return ({
      new: mine ? '交換を提案しました' : '交換の提案が届きました',
      edit: mine ? '提案を変更しました' : '提案が変更されました',
      agree: mine ? '提案に合意しました' : '相手が提案に合意しました',
      agreed: '交換予定が確定しました',
      confirm: mine ? '受け渡し完了を押しました' : '相手が受け渡し完了を押しました',
      handover: mine ? '受け渡し完了を押しました' : '相手が受け渡し完了を押しました',
      done: '交換が完了しました',
      cancel: mine ? '提案を取り消しました' : '提案が取り消されました',
    })[data.ev] || '交換予定';
    if (data.t === 'ship') return '発送しました' + (data.tracking ? '（追跡番号 ' + data.tracking + '）' : '');
    if (data.t === 'recv') return '受け取りました';
    return '';
  }
  const messageText = (text, mine) => { const rich = decodeRich(text); return rich ? richSummary(rich, mine) : text; };
  /** 会話画面を開かずに送る（交換予定の画面から発送・到着を知らせるとき） */
  async function sendThreadText(thread, text) {
    const me = await ensureMyKey(threadCache.myKey);
    const { peer_pub: peerPub } = await api(tradeApi + '?action=thread&thread=' + thread.id + '&after=2147483647', { signal, cache: 'no-store' });
    if (!peerPub) throw Object.assign(new Error('peer_not_ready'), { code: 'peer_not_ready' });
    const sealed = await sealThread(me, peerPub, thread.id, text);
    return post(tradeApi, { action: 'thread_send', thread: thread.id, ...sealed });
  }
  const threadWithUser = userId => userId ? threadCache.threads.find(thread => Number(thread.peer_id) === Number(userId) && !thread.blocked) : null;

  /* ---- 共有の交換予定（メッセージの相手とふたりで持つ予定） ----
     どちらも編集でき、受け渡しが終わったらふたりが「受け渡し完了」を押すと、
     所持枚数・募集の反映と画像の受け渡しが確定する（api/trade-shared-plans.php）。
     作る・変える・押す・取り消すたびに、会話に短い知らせ（splan）を送る。 */
  async function fetchPlans() {
    const { plans } = await api(tradeApi + '?action=plans', { signal, cache: 'no-store' });
    return plans;
  }
  async function notifyPlan(plan, ev) {
    const thread = threadCache.threads.find(item => item.id === plan.thread_id) || threadWithUser(plan.partner_user_id);
    if (!thread) return false;
    return sendThreadText(thread, encodeRich({ t: 'splan', id: plan.id, ev })).then(() => true, () => false);
  }
  /** 共有の交換予定を1件だけ開く（会話の知らせから） */
  async function openSharedPlan(id) {
    const { dialog, content, status } = exchangeDialog('交換予定');
    status.textContent = '読み込み中…';
    try {
      const plan = (await fetchPlans()).find(item => item.id === id);
      if (!dialog.open || !active()) return;
      status.textContent = plan ? '' : 'この交換予定は見られません（削除された可能性があります）。';
      if (plan) content.append(planCard(plan, dialog, () => { dialog.close(); openSharedPlan(id); }));
      refreshPhotoIcons();
    } catch (error) { status.textContent = tradeError(error); }
  }
  /** 自分の渡す写真の画像を、共有の交換に預ける（合意・受け渡し完了の前に呼ぶ） */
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
        await loadTrade();
        notifyPlan(result.plan, 'done');
        toast('交換が完了しました。所持枚数に反映しました', 'success');
      } else if (result.agreed) {
        notifyPlan(result.plan, 'agreed');
        toast('交換予定として確定しました', 'success');
      } else if (!plan.confirmed.me) {
        notifyPlan(result.plan, 'agree');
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
        await loadTrade();
        notifyPlan(result.plan, 'done');
        toast('交換が完了しました。所持枚数に反映しました', 'success');
        reopen();
        if (result.plan.want.length && result.plan.exchange_token) openExchange(result.plan.exchange_token);
        return;
      }
      if (!plan.handover.me) notifyPlan(result.plan, 'handover');
      reopen();
    } catch (err) {
      toast(tradeError(err));
      button.disabled = false;
      if (err.data?.error === 'plan_changed' || err.data?.error === 'plan_not_agreed') reopen();
    }
  }

  /** 募集カードから相談を始める（既に会話があればそれを開く） */
  async function startListingChat(listing, draft) {
    if (!state.user) { toast('メッセージはログインすると使えます'); return; }
    try {
      const result = await post(tradeApi, { action: 'thread_open', listing: listing.token, alias: myChatAlias() });
      const known = threadCache.threads.findIndex(thread => thread.id === result.thread.id);
      if (known >= 0) threadCache.threads[known] = result.thread; else threadCache.threads.unshift(result.thread);
      threadCache.myKey = result.my_key || null;
      openThread(result.thread, { draft, listing });
    } catch (error) {
      toast(error.data?.error === 'rate_limited' ? '今日はこれ以上新しい相談を始められません'
        : error.data?.error === 'thread_closed' ? 'この募集はメッセージを受け付けていません' : tradeError(error), 'error');
    }
  }

  /** 会話を開く。会話は「メッセージ」タブの画面で読む（声かけ文と募集は画面をまたいで渡す） */
  function openThread(thread, { draft = '', listing = null } = {}) {
    try { sessionStorage.setItem('pv_thread_seed_' + thread.id, JSON.stringify({ draft, listing })); } catch {}
    view.navigate('messages?thread=' + thread.id);
  }
  function takeThreadSeed(threadId) {
    const key = 'pv_thread_seed_' + threadId;
    try {
      const seed = JSON.parse(sessionStorage.getItem(key) || 'null');
      sessionStorage.removeItem(key);
      return seed && typeof seed === 'object' ? seed : {};
    } catch { return {}; }
  }
  const peerName = thread => thread.peer_alias.replace(/さん$/, '');
  /** 会話のいちばん上に置く「何の募集についての相談か」の小さなカード（押すと募集を開く） */
  function listingSummary(listing, mine) {
    const card = tradeElement('a', '', 'msg-listing');
    card.href = mine ? 'trade' : 'trade?listing=' + listing.token;
    const title = tradeElement('span', mine ? 'あなたの募集' : (listing.alias || '相手') + 'さんの募集', 'msg-listing-title');
    title.prepend(lucideGlyph('images'));
    card.append(title);
    const total = cards => cards.reduce((sum, item) => sum + (Number(item.quantity) || 1), 0);
    for (const [label, cards, cls] of [['譲', listing.give || [], 'give'], ['求', listing.want || [], 'want']]) {
      if (!cards.length) continue;
      const row = tradeElement('span', '', 'msg-listing-row');
      // 同じメンバー・衣装はまとめ、ポーズだけを並べる（「勝又春 スタジャンコーデ（ヨリ・チュウ）」）
      const groups = new Map();
      for (const item of cards) {
        const key = [item.member_name, item.kind_name].filter(Boolean).join(' ');
        if (!groups.has(key)) groups.set(key, []);
        if (item.pose && !groups.get(key).includes(item.pose)) groups.get(key).push(item.pose);
      }
      const [firstName, poses] = groups.entries().next().value;
      const names = firstName + (poses.length ? '（' + poses.join('・') + '）' : '') + (groups.size > 1 ? ' ほか' + (groups.size - 1) + '種' : '');
      row.append(tradeElement('b', label, 'msg-listing-side is-' + cls),
        tradeElement('span', names, 'msg-listing-names'),
        tradeElement('span', total(cards) + '枚', 'msg-listing-count'));
      card.append(row);
    }
    const meta = [listingModes(listing).map(mode => mode === 'live' ? '手渡し' : '郵送').join('・'),
      hasLive(listing) ? [dateLabel(listing), listing.event].filter(Boolean).join(' ') : '',
      ...listingTerms(listing).map(key => TERM_LABELS[key])].filter(Boolean).join(' ・ ');
    if (meta) card.append(tradeElement('span', meta, 'msg-listing-meta'));
    const more = tradeElement('span', '募集を見る', 'msg-listing-more');
    more.append(lucideGlyph('chevron-right'));
    card.append(more);
    return card;
  }
  /** 1件の会話（メッセージ画面の中に全画面で出す） */
  function mountThreadView(page, thread, { draft = '', listing = null } = {}) {
    let closed = false;
    signal.addEventListener('abort', () => { closed = true; clearTimeout(timer); document.body.classList.remove('msg-thread-open'); }, { once: true });
    document.body.classList.add('msg-thread-open');
    const about = listing || board.listings.find(item => item.token === thread.listing) || (board.own?.token === thread.listing ? board.own : null);
    const head = tradeElement('header', '', 'msg-thread-head');
    // 上部は「戻る・相手・何の会話か」を1行にまとめる（相手の詳しい情報はその下に小さく）
    const back = tradeElement('a', '', 'msg-back');
    back.href = 'messages';
    back.setAttribute('aria-label', 'メッセージ一覧に戻る');
    back.innerHTML = '<i data-lucide="arrow-left" aria-hidden="true"></i>';
    back.addEventListener('click', event => {
      event.preventDefault();
      view.navigate('messages', { replace: true });
    });
    const titleAvatar = tradeElement('span', '', 'trade-avatar msg-thread-avatar');
    titleAvatar.setAttribute('aria-hidden', 'true');
    renderAvatar(titleAvatar, thread.peer_alias, thread.peer_icon || null);
    const title = tradeElement('h1', peerName(thread) + 'さん', 'msg-thread-title');
    // 相手の名前はすぐ上にあるので、ここは「何の会話か」だけを短く（受け渡し方法も添える）
    const modeText = about ? listingModes(about).map(mode => mode === 'live' ? '手渡し' : '郵送').join('・') : '';
    const context = tradeElement('p', thread.origin === 'exchange' ? '交換の相手'
      : thread.role === 'owner' ? 'あなたの募集' + (modeText ? '・' + modeText : '')
      : about ? '募集への相談・' + modeText : '終了した募集について', 'msg-thread-context');
    const titleText = tradeElement('div', '', 'msg-thread-name');
    titleText.append(title, context);
    // 右上の「⋯」: 相手の情報と通報・ブロックをここにしまい、上部を細く保つ
    const more = tradeElement('details', '', 'trade-card-menu msg-thread-menu');
    const moreLabel = tradeElement('summary', '⋯', 'btn');
    moreLabel.setAttribute('aria-label', 'この会話のその他の操作');
    const menu = tradeElement('div', '', 'trade-card-menu-items');
    more.append(moreLabel, menu);
    menu.addEventListener('click', event => {
      if (event.target.closest('button, a')) more.open = false;
    });
    const bar = tradeElement('div', '', 'msg-thread-bar');
    bar.append(back, titleAvatar, titleText, more);
    const report = tradeButton('通報する', () => openChatReport({ kind: 'thread', id: thread.id, peerAlias: thread.peer_alias, transcript }), 'btn danger', 'flag');
    // 話がまとまったら、この相手との交換予定をそのまま作る（一致した写真・連絡先・公演を下書きに入れる）
    // 交換中の相手なら、同じ場所を「交換内容を開く」にする（ボタンは増やさない）
    // 共有中の交換予定があれば、同じ場所を「交換予定を開く」にする
    let sharedPlan = null;
    // 会話を流しても隠れないよう、見出しの行（相手の名前の右）に置く
    const planLink = thread.exchange
      ? tradeButton('交換内容', () => view.navigate('trade?exchange=' + thread.exchange + '&open=1'), 'msg-plan-button', 'arrow-left-right')
      : tradeButton('交換を提案する', () => sharedPlan ? openSharedPlan(sharedPlan.id) : openPlanFromThread(), 'msg-plan-button', 'calendar-clock');
    planLink.setAttribute('aria-label', thread.exchange ? '交換内容を開く' : 'この相手に交換を提案する');
    const planCache = new Map();
    function syncPlanLink() {
      if (thread.exchange) return;
      planLink.lastChild.textContent = sharedPlan ? (sharedPlan.agreed ? '予定を開く' : '提案を開く') : '交換を提案する';
      planLink.setAttribute('aria-label', sharedPlan
        ? (sharedPlan.agreed ? '交換予定を開く' : '交換の提案を開く') : 'この相手に交換を提案する');
    }
    let plansLoading = null;
    function refreshPlans() {
      plansLoading = fetchPlans().then(plans => {
        planCache.clear();
        for (const item of plans) if (item.thread_id === thread.id) planCache.set(item.id, item);
        sharedPlan = [...planCache.values()].find(item => item.status === 'planned') || null;
        if (!closed) { syncPlanLink(); for (const fill of planFills) fill(); }
      }).catch(() => {});
      return plansLoading;
    }
    const planFills = new Set();
    if (state.user) refreshPlans();
    // 相手がどんな人か（送り主を受け取った側が確かめられるように）。最初の読み込みで「⋯」の中に埋める
    const profile = tradeElement('div', '', 'msg-profile hidden');
    profile.setAttribute('aria-label', peerName(thread) + 'さんについて');
    // 自分が止めた相手なら、ここから解除できる
    const unblock = tradeButton('ブロックを解除', async () => {
      if (await unblockThread(thread.id, thread.peer_alias)) { setBlocked(false, false); updatePeerState(); poll(); }
    }, 'btn ghost hidden', 'check');
    // 通報せずにブロックだけする（相手には知らされない）
    const blockOnly = tradeButton('ブロック', async () => {
      if (!await confirmDialog(peerName(thread) + 'さんをブロックしますか？お互いにメッセージを送れなくなります。相手には知らされません。', { okLabel: 'ブロックする' })) return;
      try {
        await post(tradeApi, { action: 'thread_block', thread: thread.id });
      } catch (err) {
        toast(tradeError(err), 'error');
        return;
      }
      setBlocked(true, true);
      if (!threadCache.blocked.some(entry => Number(entry.peer_id) === Number(thread.peer_id))) {
        threadCache.blocked.unshift({ thread: thread.id, peer_id: thread.peer_id, peer_alias: thread.peer_alias, peer_icon: thread.peer_icon || null });
      }
      toast('ブロックしました', 'success');
    }, 'btn danger', 'shield');
    const remove = tradeButton('この会話を削除', async () => {
      if (await deleteThreads([thread.id])) { closed = true; view.navigate('messages', { replace: true }); }
    }, 'btn danger', 'trash-2');
    menu.append(profile, unblock, blockOnly, report, remove);
    // 上に留めるのは「戻る・相手・⋯」の1行だけ。その下は交換予定のボタンだけを置き、会話と一緒に流す
    head.append(bar);
    more.before(planLink);
    const intro = tradeElement('div', '', 'msg-thread-intro');
    const status = tradeElement('p', '', 'muted trade-dialog-status');
    status.setAttribute('role', 'status');
    // 暗号化の話は利用者がすることが無いので出さない。困ったときの行き先だけを示す
    const safety = tradeElement('p', '困ったときは右上の「⋯」から通報・ブロックできます。', 'msg-safety');
    const log = tradeElement('div', '', 'trade-chat-log trade-thread-log');
    log.setAttribute('role', 'log');
    log.setAttribute('aria-live', 'polite');
    const form = tradeElement('form', '', 'trade-chat-form');
    const input = tradeElement('textarea');
    input.rows = 1; input.maxLength = 500; input.enterKeyHint = 'send';
    input.placeholder = 'メッセージを入力';
    input.setAttribute('aria-label', 'メッセージ');
    // 書きかけは端末に残し、閉じて開き直しても続きから書ける（送信したら消す）
    const localDraft = encryptedChatDraft(state.user.id, thread.id);
    input.disabled = true;
    const PRIVATE_INFO = /〒|\d{3}-?\d{4}(?!\d)|0\d{1,4}-?\d{1,4}-?\d{3,4}|丁目|番地|号室/;
    const syncComposerHints = () => {
      privacyHint.classList.toggle('hidden', Boolean(thread.exchange || sharedPlan?.agreed) || !PRIVATE_INFO.test(input.value));
      starters.classList.toggle('hidden', Boolean(transcript.length || input.value.trim() || blockState || !me));
    };
    input.addEventListener('input', () => { if (me) localDraft.save(me.draftKey, input.value); syncComposerHints(); });
    const send = tradeElement('button', '', 'msg-send');
    send.type = 'submit';
    send.setAttribute('aria-label', '送信');
    // アイコンは置き換え処理（lucide）を待たずに最初から SVG で描く。ブラウザや読み込みの順番によらず必ず出るように
    send.innerHTML = '<svg class="msg-send-icon" xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/></svg>';
    form.append(input, send);
    const error = tradeElement('p', '', 'error');
    error.setAttribute('role', 'alert');
    const composer = tradeElement('div', '', 'msg-composer');
    // 住所・電話番号らしきものを書いたときだけ出す、やんわりした注意（交換が決まった後は出さない）
    const privacyHint = tradeElement('p', '住所や電話番号は、交換が決まって相手を確かめてから伝えるのがおすすめです。', 'msg-privacy-hint hidden');
    privacyHint.setAttribute('role', 'note');
    // 最初のひとことに迷わないよう、まだやり取りが無い会話にだけ書き出しの候補を出す（押すと入力欄に入る）
    const starters = tradeElement('div', '', 'msg-starters hidden');
    starters.setAttribute('role', 'group');
    starters.setAttribute('aria-label', '書き出しの候補');
    const starterTexts = thread.origin === 'exchange' ? ['交換ありがとうございました！', 'よろしくお願いします。']
      : thread.role === 'owner' ? ['ご連絡ありがとうございます！', '確認してお返事しますね。', 'どの写真をお考えですか？']
      : ['はじめまして。募集を見てご連絡しました。', 'まだ募集中ですか？',
        about && hasLive(about) ? '当日の手渡しはできますか？' : '郵送での交換はできますか？'];
    for (const text of starterTexts) {
      starters.append(tradeButton(text, () => {
        input.value = input.value.trim() ? input.value.trimEnd() + '\n' + text : text;
        input.dispatchEvent(new Event('input'));
        input.focus();
      }, 'msg-starter'));
    }
    composer.append(error, privacyHint, starters, form);
    log.append(safety);
    // 募集から始まった会話は、何についての相談かを会話のいちばん上に小さく残す
    if (thread.origin !== 'exchange' && about) log.append(listingSummary(about, thread.role === 'owner'));
    page.replaceChildren(head, intro, status, log, composer);
    refreshPhotoIcons();
    // 会話は画面ごとスクロールする。いちばん下を見ているときだけ、新しい分へ追従する
    const nearEnd = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
    const scrollToEnd = () => window.scrollTo(0, document.documentElement.scrollHeight);
    function openPlanFromThread() {
      const match = thread.role === 'guest' && about ? matchingPhotos(about) : { offer: [], receive: [] };
      const live = about && hasLive(about);
      const nextDate = live ? listingDates(about).find(day => day >= board.today) || '' : '';
      const pick = cards => cards.map(card => ({ ...card, catalog_id: Number(card.catalog_id), quantity: Number(card.quantity) || 1 }));
      // 会話から作った交換予定は、相手と共有する（相手も同じ予定を見て編集できる）
      openPlanEditor(null, async saved => {
        // 共有しなかった予定は自分の手元だけ。相手には知らせない
        if (!saved.thread) return;
        sharedPlan = saved.plan || null;
        syncPlanLink();
        if (closed || !peerPub || !me) return;
        await sendText(encodeRich({ t: 'splan', id: saved.id, ev: 'new' }));
      }, { prefill: {
        thread: thread.id,
        draftKey: 'thread:' + thread.id,
        partner_name: peerName(thread),
        partner_user_id: thread.peer_id || null,
        partner_contact: thread.role === 'guest' ? about?.contact || '' : '',
        date: nextDate,
        place: live ? [about.event, about.venue].filter(Boolean).join(' ') : '',
        give: pick(match.offer || []),
        want: pick(match.receive || []),
      } });
    }

    const transcript = [];
    const seen = new Set();
    let lastId = 0;
    let me = null;
    let peerPub = thread.peer_pub;
    let timer;
    let lastActivity = Date.now();
    let firstPoll = true;
    const unblockInline = tradeButton('ブロックを解除', () => unblock.click(), 'btn', 'check');
    let blockState = '';
    const setBlocked = (blocked, byMe) => {
      const next = blocked ? (byMe ? 'mine' : 'peer') : '';
      if (next === blockState) return;
      blockState = next;
      thread.blocked = blocked;
      thread.blocked_by_me = blocked && byMe;
      composer.classList.toggle('hidden', blocked);
      unblock.classList.toggle('hidden', !(blocked && byMe));
      blockOnly.classList.toggle('hidden', blocked);
      if (blocked && byMe) {
        status.replaceChildren('この相手をブロックしています。新しいメッセージは送れません。', unblockInline);
      } else {
        status.textContent = blocked ? 'この会話は停止されています。新しいメッセージは送れません。' : '';
      }
    };
    // 相手の鍵はサーバーが用意するので、相手がまだ一度も開いていなくても送れる
    const updatePeerState = () => { send.disabled = !me || !peerPub; };
    /* 日が変わるところに日付を出す。1対1の会話で相手の名前は上に出ているので、発言ごとの名前は出さない
       （左が相手・右が自分。話し手が替わるところだけ CSS で間を空ける） */
    let lastDay = '';
    function placeMarkers(message, before = null) {
      const day = chatDay(message.at);
      if (day !== lastDay) {
        log.insertBefore(tradeElement('p', day, 'msg-day'), before);
        lastDay = day;
      }
    }
    let peerIcon = thread.peer_icon || null;
    function renderProfile(peer) {
      if (!peer) return;
      if (peer.icon && peer.icon !== peerIcon) { peerIcon = peer.icon; renderAvatar(titleAvatar, thread.peer_alias, peerIcon); }
      // 名前とアイコンは上に出ているので、ここは事実と行き先だけを1行に並べる
      const items = [];
      if (Number(peer.rating?.count) > 0) {
        items.push(tradeElement('span', `評価 ★${Number(peer.rating.average).toFixed(1)}（${Number(peer.rating.count)}件）`));
      }
      items.push(tradeElement('span', peer.trades ? '櫻フォトでの交換 ' + peer.trades + '回' : '櫻フォトでの交換はまだありません'));
      if (peer.since) items.push(tradeElement('span', new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long' }).format(peer.since * 1000) + 'から'));
      if (peer.contact) items.push(externalTradeLink('X @' + peer.contact, 'https://x.com/' + peer.contact, 'msg-profile-link'));
      if (peer.listing) {
        const open = tradeElement('a', '募集を見る', 'msg-profile-link');
        open.href = 'trade?listing=' + peer.listing;
        items.push(open);
      }
      profile.replaceChildren(...items);
      profile.classList.remove('hidden');
    }
    /* 吹き出しは id ごとに覚えておき、編集・リアクションが届いたら中身だけ描き直す */
    const bubbles = new Map();
    let lastEntry = null;
    let peerReadId = 0;
    let changeCursor = 0;
    async function fillBubble(entry) {
      const { bubble, message } = entry;
      const text = me ? await openThreadMessage(me, thread.id, message) : null;
      const rich = decodeRich(text);
      entry.text = text;
      entry.rich = Boolean(rich);
      const record = transcript.find(item => item.id === message.id);
      const shown = text === null ? null : messageText(text, message.mine);
      if (record) record.text = shown;
      else transcript.push({ id: message.id, mine: message.mine, text: shown, at: message.at });
      bubble.className = 'trade-chat-msg' + (message.mine ? ' mine' : '') + (rich ? ' trade-chat-rich' : '')
        + (entry.prevSame ? ' msg-prev-same' : '') + (entry.nextSame ? ' msg-next-same' : '');
      bubble.replaceChildren();
      if (rich) renderRich(bubble, rich, message);
      else bubble.append(tradeElement('p', text ?? '（このメッセージは表示できません）', text === null ? 'muted' : ''));
      const time = tradeElement('time', chatTime(message.at));
      if (message.edited) time.prepend(tradeElement('span', '編集済み', 'msg-edited'));
      bubble.append(time);
      if (message.mine && message.id <= peerReadId) time.prepend(readMarkNode());
      renderReactions(entry);
    }
    function renderReactions(entry) {
      entry.bubble.querySelector('.msg-reactions')?.remove();
      const list = entry.message.reactions || [];
      entry.bubble.classList.toggle('msg-has-reactions', Boolean(list.length));
      if (!list.length) return;
      const counts = new Map();
      for (const item of list) counts.set(item.emoji, { count: (counts.get(item.emoji)?.count || 0) + 1, mine: counts.get(item.emoji)?.mine || item.mine });
      const row = tradeElement('div', '', 'msg-reactions');
      for (const [emoji, { count, mine }] of counts) {
        const chip = tradeButton('', () => react(entry, mine ? '' : emoji), 'msg-reaction' + (mine ? ' mine' : ''));
        chip.replaceChildren(tradeElement('span', emoji, 'msg-reaction-emoji'));
        if (count > 1) chip.append(tradeElement('span', String(count)));
        chip.setAttribute('aria-pressed', String(mine));
        chip.setAttribute('aria-label', emoji + ' ' + count + '件' + (mine ? '（自分のリアクションを外す）' : ''));
        row.append(chip);
      }
      entry.bubble.append(row);
    }
    async function add(message) {
      if (seen.has(message.id)) return;
      seen.add(message.id);
      lastId = Math.max(lastId, message.id);
      const follow = message.mine || nearEnd();
      const bubble = tradeElement('div', '', 'trade-chat-msg');
      bubble.dataset.id = message.id;
      const entry = { bubble, message: { reactions: [], ...message } };
      bubbles.set(message.id, entry);
      bindMessageMenu(entry);
      await fillBubble(entry);
      placeMarkers(message);
      // 同じ人が続けて（5分以内に）送った吹き出しは1つのまとまりに見せる（角を詰め、時刻はまとまりの最後だけ）
      const prev = lastEntry && log.lastElementChild === lastEntry.bubble ? lastEntry : null;
      if (prev && prev.message.mine === message.mine && message.at - prev.message.at < 300) {
        prev.nextSame = entry.prevSame = true;
        prev.bubble.classList.add('msg-next-same');
        bubble.classList.add('msg-prev-same');
      }
      log.append(bubble);
      lastEntry = entry;
      syncComposerHints();
      if (follow) scrollToEnd();
      if (!message.mine) lastActivity = Date.now();
    }
    async function applyChange(message) {
      const entry = bubbles.get(message.id);
      if (!entry) return;
      const contentChanged = message.ct !== entry.message.ct || message.edited !== entry.message.edited;
      entry.message = { ...entry.message, ...message };
      if (contentChanged) await fillBubble(entry);
      else renderReactions(entry);
    }
    /* 長押し（PC は右クリック）で、リアクションと編集のメニューを出す */
    const REACTIONS = ['👍', '❤️', '😂', '😮', '🙏', '🎉'];
    const EDIT_WINDOW = 15 * 60;
    function bindMessageMenu(entry) {
      const { bubble } = entry;
      let press = 0;
      let start = null;
      const cancel = () => { clearTimeout(press); press = 0; };
      bubble.addEventListener('pointerdown', event => {
        if (event.button !== 0 || event.target.closest('button, a, input, summary')) return;
        start = [event.clientX, event.clientY];
        press = setTimeout(() => { press = 0; bubble.dataset.pressed = '1'; openMessageMenu(entry); }, 480);
      });
      bubble.addEventListener('pointermove', event => {
        if (press && start && Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 10) cancel();
      });
      for (const type of ['pointerup', 'pointercancel', 'pointerleave']) bubble.addEventListener(type, cancel);
      bubble.addEventListener('contextmenu', event => {
        if (event.target.closest('button, a, input')) return;
        event.preventDefault();
        cancel();
        openMessageMenu(entry);
      });
      // 長押しのあとの click（リンクやボタン）を拾わない
      bubble.addEventListener('click', event => {
        if (bubble.dataset.pressed) { delete bubble.dataset.pressed; event.preventDefault(); event.stopPropagation(); }
      }, true);
    }
    function openMessageMenu(entry) {
      if (closed || blockState || !me) return;
      const { dialog, content, status: menuStatus } = exchangeDialog('リアクション');
      // どのメッセージへの操作かを上に見せる（形のあるメッセージは要約）
      const previewText = entry.rich ? (entry.bubble.querySelector('.trade-chat-rich-title, .trade-chat-status')?.textContent || '') : entry.text;
      if (previewText) content.append(tradeElement('p', previewText, 'msg-menu-preview'));
      const mineReaction = (entry.message.reactions || []).find(item => item.mine)?.emoji || '';
      const row = tradeElement('div', '', 'msg-reaction-picker');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', 'リアクション');
      for (const emoji of REACTIONS) {
        const choice = tradeButton(emoji, async () => {
          dialog.close();
          await react(entry, emoji === mineReaction ? '' : emoji);
        }, 'msg-reaction-choice');
        choice.setAttribute('aria-pressed', String(emoji === mineReaction));
        row.append(choice);
      }
      content.append(row);
      const age = Date.now() / 1000 - entry.message.at;
      if (entry.message.mine && !entry.rich && entry.text !== null && age < EDIT_WINDOW) {
        content.append(tradeButton('メッセージを編集', () => { dialog.close(); openMessageEditor(entry); }, 'btn', 'sliders-horizontal'));
      }
      if (!entry.rich && entry.text) {
        content.append(tradeButton('テキストをコピー', () => { dialog.close(); copyTradeText(entry.text); }, 'btn', 'link'));
      }
      if (window.lucide) lucide.createIcons();
      menuStatus.textContent = '';
    }
    async function react(entry, emoji) {
      try {
        const result = await post(tradeApi, { action: 'thread_react', thread: thread.id, id: entry.message.id, emoji });
        if (result.message) await applyChange(result.message);
      } catch (err) { toast(tradeError(err), 'error'); }
    }
    function openMessageEditor(entry) {
      const { dialog, content, status: editStatus } = exchangeDialog('メッセージを編集');
      const field = tradeElement('textarea', '', 'msg-edit-input');
      field.maxLength = 500;
      field.rows = 4;
      field.value = entry.text || '';
      field.setAttribute('aria-label', '編集するメッセージ');
      const left = () => Math.max(0, Math.ceil((entry.message.at + EDIT_WINDOW - Date.now() / 1000) / 60));
      const hint = tradeElement('p', 'あと' + left() + '分まで編集できます。編集すると「編集済み」と表示されます。', 'muted trade-hint');
      const save = tradeButton('保存する', async () => {
        const text = field.value.trim();
        if (!text) { editStatus.textContent = 'メッセージを入力してください。'; return; }
        if (text === entry.text) { dialog.close(); return; }
        save.disabled = true;
        try {
          const sealed = await sealThread(me, peerPub, thread.id, text);
          const result = await post(tradeApi, { action: 'thread_edit', thread: thread.id, id: entry.message.id, ...sealed });
          await applyChange({ ...entry.message, ...sealed, edited: true, changed: result.at });
          dialog.close();
        } catch (err) {
          editStatus.textContent = err.data?.error === 'chat_edit_expired' ? '送信から15分を過ぎたため、編集できません。'
            : err.data?.error === 'thread_key_changed' ? '暗号鍵が切り替わったため保存できませんでした。開き直してください。' : tradeError(err);
          save.disabled = false;
        }
      }, 'btn primary', 'check');
      content.append(field, hint, save);
      if (window.lucide) lucide.createIcons();
      setTimeout(() => field.focus(), 50);
    }
    function renderRich(bubble, data, message) {
      if (data.t === 'splan' && typeof data.id === 'string') { renderPlanNotice(bubble, data, message); return; }
      if (data.t !== 'plan') { bubble.append(tradeElement('p', richSummary(data, message.mine), 'trade-chat-status')); return; }
      // 交換予定の提案。受け取った側から見ると、相手の「お渡し」が自分の「受け取り」になる
      const give = unpackCards(data.give);
      const want = unpackCards(data.want);
      const [mineGive, mineWant] = message.mine ? [give, want] : [want, give];
      bubble.append(tradeElement('strong', '交換の提案', 'trade-chat-rich-title'));
      for (const [label, cards] of [['あなたが渡す', mineGive], ['あなたが受け取る', mineWant]]) {
        if (!cards.length) continue;
        const list = tradeElement('ul', '', 'trade-chat-rich-list');
        list.setAttribute('aria-label', label);
        for (const card of cards) list.append(tradeElement('li', photoLabel(card) + ' ×' + card.quantity));
        const count = cards.reduce((sum, card) => sum + Number(card.quantity), 0);
        bubble.append(tradeElement('small', label + ' ' + count + '枚', 'trade-chat-rich-label'), list);
      }
      const when = [data.date, data.time, data.place].filter(value => typeof value === 'string' && value).join(' ');
      if (when) bubble.append(tradeElement('small', '日時・場所：' + when, 'trade-chat-rich-label'));
      if (message.mine) return;
      bubble.append(tradeButton('この内容で交換を提案する', () => openPlanEditor(null, async saved => {
        if (saved.thread && !closed && me && peerPub) await sendText(encodeRich({ t: 'splan', id: saved.id, ev: 'new' }));
      }, { prefill: {
        thread: thread.id,
        draftKey: 'proposal:' + thread.id + ':' + message.id,
        partner_name: peerName(thread),
        partner_user_id: thread.peer_id || null,
        partner_contact: thread.role === 'guest' ? about?.contact || '' : '',
        date: typeof data.date === 'string' ? data.date : '', time: typeof data.time === 'string' ? data.time : '',
        place: typeof data.place === 'string' ? data.place.slice(0, 120) : '',
        give: mineGive, want: mineWant,
      } }), 'btn primary trade-chat-rich-action', 'calendar-clock'));
    }
    /** 共有の交換予定の知らせ。中身はサーバーの予定から出す（最新の内容・状態を見せる） */
    // ボタンと中身は、同じ予定のいちばん新しい知らせにだけ出す（古い知らせは見出しだけ残す）
    const latestNotice = new Map();
    function renderPlanNotice(bubble, data, message) {
      bubble.classList.add('trade-chat-plan-notice');
      const previous = latestNotice.get(data.id);
      if (previous) { previous.detail.remove(); previous.open.remove(); planFills.delete(previous.fill); }
      bubble.append(tradeElement('strong', richSummary(data, message.mine), 'trade-chat-rich-title'));
      const detail = tradeElement('small', '', 'trade-chat-rich-label');
      const open = tradeButton('提案を開く', () => openSharedPlan(data.id), 'btn trade-chat-rich-action', 'calendar-days');
      bubble.append(detail, open);
      const fill = () => {
        const plan = planCache.get(data.id);
        if (!plan) { detail.textContent = ''; return; }
        const count = cards => cards.reduce((sum, card) => sum + Number(card.quantity || 0), 0);
        const parts = [];
        if (plan.give.length) parts.push('渡す ' + count(plan.give) + '枚');
        if (plan.want.length) parts.push('受け取る ' + count(plan.want) + '枚');
        const meta = planMeta(plan);
        if (meta) parts.push(meta);
        open.lastChild.textContent = plan.agreed ? '交換予定を開く' : '提案を開く';
        const state = plan.status === 'done' ? '完了' : plan.status === 'cancelled' ? '取消'
          : plan.agreed ? '確定' : '提案中';
        detail.textContent = (state ? '【' + state + '】 ' : '') + parts.join(' ・ ');
      };
      planFills.add(fill);
      latestNotice.set(data.id, { detail, open, fill });
      fill();
      // 新しく届いた知らせは、予定が変わったしるしなので取り直す（最初の読み込みは開いたときに取っている）
      if (!firstPoll) refreshPlans();
    }
    /** 本文を暗号化して送る（入力欄から・提案から共通） */
    async function sendText(text) {
      error.textContent = '';
      try {
        const sealed = await sealThread(me, peerPub, thread.id, text);
        const result = await post(tradeApi, { action: 'thread_send', thread: thread.id, ...sealed });
        await add({ id: result.id, mine: true, at: result.at, ...sealed });
        lastActivity = Date.now();
        return true;
      } catch (err) {
        const code = err.data?.error;
        if (code === 'thread_key_changed') {
          // 相手か自分の鍵が切り替わった。自分の鍵をサーバーから取り直し、相手の新しい鍵は次の poll で受け取る
          me = await ensureMyKey(undefined).catch(() => me);
          error.textContent = '送れませんでした。もう一度送ってください。';
          poll();
        } else if (code === 'thread_blocked') {
          setBlocked(true, thread.blocked_by_me);
        } else {
          error.textContent = err.status === 429 ? '送信が多すぎます。少し待ってください。' : tradeError(err);
        }
        return false;
      }
    }
    // 相手が読んだ自分の最後のメッセージにだけ「既読」を付ける（LINE と同じく1か所）
    // 既読は時刻の上のチェックマーク（読み上げでは「既読」）
    // 相手が読んだ自分のメッセージには、時刻の上にチェックを付ける。時刻はまとまりの最後にだけ出るので、
    // チェックも時刻が見えている吹き出しにだけ見える（まとまりの途中は CSS で時刻ごと隠れる）
    function readMarkNode() {
      const mark = tradeElement('small', '', 'trade-chat-read');
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', '既読');
      mark.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
      return mark;
    }
    function showRead(peerRead) {
      peerReadId = Math.max(peerReadId, peerRead);
      for (const { bubble, message } of bubbles.values()) {
        if (!message.mine || message.id > peerReadId) continue;
        const time = bubble.querySelector(':scope > time');
        if (time && !time.querySelector('.trade-chat-read')) time.prepend(readMarkNode());
      }
    }
    async function poll() {
      clearTimeout(timer);
      if (closed || !active()) return;
      if (!document.hidden) {
        try {
          const result = await api(tradeApi + '?action=thread&thread=' + thread.id + '&after=' + lastId + (changeCursor ? '&since=' + changeCursor : ''), { signal, cache: 'no-store' });
          if (closed) return;
          if (result.peer_pub !== peerPub) peerPub = result.peer_pub;
          if (result.peer) renderProfile(result.peer);
          for (const message of result.messages) await add(message);
          for (const message of result.changes || []) await applyChange(message);
          // 同じ秒の変更を取りこぼさないよう、次回はこの時刻「以降」を取る（重複して届いても描き直すだけ）
          if (result.now) changeCursor = result.now;
          showRead(result.peer_read || 0);
          // まだやり取りが無い会話だけ、一致した写真から作った声かけ文を下書きに入れる
          if (draft && !transcript.length && !input.value) { input.value = draft; draft = ''; }
          setBlocked(Boolean(result.blocked), Boolean(result.blocked_by_me));
          syncComposerHints();
          if (!result.blocked) updatePeerState();
          if (thread.unread) { thread.unread = 0; setTradeUnread(unreadThreads()); }
          if (firstPoll) {
            firstPoll = false;
            scrollToEnd();
          }
        } catch (err) {
          if (err.status === 404) { closed = true; status.textContent = 'この会話は見られなくなりました。'; composer.classList.add('hidden'); return; }
        }
      }
      const quiet = Date.now() - lastActivity > 120000;
      timer = setTimeout(poll, pollDelay(quiet ? 20000 : 5000));
    }
    // スマホ（ホーム画面のアプリを含む）で送信ボタンを押しても入力欄のフォーカスを外さない。
    // 外れるとキーボードが一度閉じて開き直し、画面が上下に跳ねる
    send.addEventListener('pointerdown', event => {
      if (document.activeElement === input) event.preventDefault();
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || send.disabled) return;
      const typing = document.activeElement === input;
      send.disabled = true;
      try {
        if (await sendText(text)) {
          if (input.value.trim() === text) {
            input.value = '';
            localDraft.clear();
            syncComposerHints();
          }
          offerPush();
        }
      } finally {
        // キーボードを閉じていた人に、送信のたびキーボードを出し直さない
        if (!composer.classList.contains('hidden')) { send.disabled = !me || !peerPub; if (typing) input.focus({ preventScroll: true }); }
      }
    });
    // キーボードが出て画面が狭くなったら、最後の発言が隠れないよう下へ合わせる（下を見ていたときだけ）
    if (window.visualViewport) {
      let atEnd = true;
      window.addEventListener('scroll', () => { atEnd = nearEnd(); }, { passive: true, signal });
      let lastHeight = window.visualViewport.height;
      window.visualViewport.addEventListener('resize', () => {
        const height = window.visualViewport.height;
        if (height < lastHeight && atEnd) requestAnimationFrame(scrollToEnd);
        lastHeight = height;
      }, { signal });
    }
    input.addEventListener('keydown', event => {
      // パソコンでは Enter で送信、Shift+Enter で改行。スマホのキーボードは改行のまま
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && matchMedia('(pointer: fine)').matches) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); }, { signal });
    send.disabled = true;
    status.textContent = '読み込み中…';
    // 鍵はログインしていればサーバーから受け取れる（どの端末でも同じ鍵）
    ensureMyKey(threadCache.myKey).then(async saved => {
      if (closed) return;
      const savedText = await localDraft.read(saved.draftKey);
      if (closed) return;
      input.value = savedText;
      input.disabled = false;
      me = saved;
      status.textContent = '';
      updatePeerState();
      poll();
    }).catch(err => {
      if (closed) return;
      status.textContent = err?.data?.error === 'chat_key_unavailable' ? friendlyError(err)
        : 'メッセージを読み込めませんでした。電波の良い場所でもう一度お試しください。';
      setTimeout(() => { if (!closed && !me) location.reload(); }, pollDelay(30000));
    });
    /* 送ったあと一度だけ、返事を通知で受け取れることを知らせる（オンにできる端末で、まだ決めていないときだけ） */
    async function offerPush() {
      if (closed || page.querySelector('.trade-push-offer')) return;
      try { if (localStorage.getItem('pv_push_offer')) return; } catch {}
      if (await pushState().catch(() => '') !== 'off' || Notification.permission !== 'default') return;
      const offer = tradeElement('p', '返事が来たら通知で知らせることができます。', 'muted trade-hint trade-push-offer');
      const turnOn = tradeElement('button', '通知をオンにする', 'trade-panel-link');
      turnOn.type = 'button';
      turnOn.addEventListener('click', async () => {
        try { localStorage.setItem('pv_push_offer', '1'); } catch {}
        try { await enablePush(); offer.textContent = '通知をオンにしました。設定からいつでもオフにできます。'; }
        catch (err) { offer.textContent = pushErrorText(err); }
      });
      offer.append(' ', turnOn);
      composer.before(offer);
      try { localStorage.setItem('pv_push_offer', '1'); } catch {}
    }
  }

  /** 一覧の「編集」: 選んだ会話をまとめて削除する */
  const inboxEdit = { on: false, selected: new Set() };
  /** 相談の一覧（自分の募集への相談と、自分が送った相談）。メッセージ画面の最初に出す */
  function renderThreadInbox(page) {
    // 「メッセージで相談」を開いただけで1通も無い会話は、一覧に並べない（相手側にも空の行が出ないように）。
    // 開いたままの交換や未読がある会話は残す
    const threads = threadCache.threads.filter(thread => thread.last || thread.exchange || thread.unread);
    for (const id of inboxEdit.selected) if (!threads.some(thread => thread.id === id)) inboxEdit.selected.delete(id);
    if (!threads.length) inboxEdit.on = false;
    const editing = inboxEdit.on;
    const heading = tradeElement('div', '', 'page-heading');
    heading.append(tradeElement('h1', 'メッセージ'));
    if (threads.length) {
      const toggle = tradeButton(editing ? '完了' : '編集', () => {
        inboxEdit.on = !inboxEdit.on;
        inboxEdit.selected.clear();
        renderThreadInbox(page);
      }, 'btn ghost msg-edit-toggle');
      toggle.setAttribute('aria-pressed', String(editing));
      heading.append(toggle);
    }
    const status = tradeElement('p', '', 'muted trade-dialog-status');
    status.setAttribute('role', 'status');
    status.textContent = !canChat ? 'この端末のブラウザではメッセージを使えません。'
      : !threadCache.loaded ? 'メッセージを読み込めませんでした。電波の良い場所でもう一度お試しください。'
      : threads.length ? '' : 'まだメッセージはありません。トレードの募集カードから相談を始められます。';
    const list = tradeElement('div', '', 'trade-thread-list' + (editing ? ' is-editing' : ''));
    const removeSelected = tradeButton('', async () => {
      if (await deleteThreads([...inboxEdit.selected])) {
        inboxEdit.selected.clear();
        if (!threadCache.threads.length) inboxEdit.on = false;
        renderThreadInbox(page);
      }
    }, 'btn danger msg-edit-delete', 'trash-2');
    const removeLabel = tradeElement('span');
    removeSelected.append(removeLabel);
    const syncRemove = () => {
      const count = inboxEdit.selected.size;
      removeLabel.textContent = count ? `削除（${count}件）` : '削除する会話を選択';
      removeSelected.disabled = !count;
    };
    for (const thread of threads) {
      const row = tradeElement('a', '', 'trade-thread-row');
      row.href = 'messages?thread=' + thread.id;
      if (editing) {
        const picked = inboxEdit.selected.has(thread.id);
        row.setAttribute('role', 'checkbox');
        row.setAttribute('aria-checked', String(picked));
        row.classList.toggle('is-selected', picked);
        const check = tradeElement('span', '', 'trade-thread-check');
        check.setAttribute('aria-hidden', 'true');
        row.append(check);
      }
      const avatar = tradeElement('div', '', 'trade-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      renderAvatar(avatar, thread.peer_alias, thread.peer_icon || null);
      // 1件は「名前・時刻」と「最新の1通・未読数」の2行だけ（何の相談かは会話の上部に出す）
      const text = tradeElement('div', '', 'trade-thread-text');
      const preview = tradeElement('span', thread.last ? '…' : 'まだメッセージはありません', 'trade-thread-preview');
      const top = tradeElement('div', '', 'trade-thread-top');
      top.append(tradeElement('strong', thread.peer_alias));
      // 何の会話かは小さな札で（交換中 → 自分の募集への相談 の順に目立たせる）
      const tag = thread.exchange ? ['交換中', ' is-exchange'] : thread.role === 'owner' ? ['あなたの募集', ''] : null;
      if (tag) top.append(tradeElement('span', tag[0], 'trade-thread-tag' + tag[1]));
      top.append(tradeElement('time', chatClock(thread.updated_at)));
      const bottom = tradeElement('div', '', 'trade-thread-bottom');
      bottom.append(preview);
      text.append(top, bottom);
      if (thread.last) {
        // 最新の1通は端末で復号して見せる（読めない端末では案内に置き換える）
        ensureMyKey(threadCache.myKey).then(me => openThreadMessage(me, thread.id, thread.last)).then(plain => {
          preview.textContent = plain === null ? '（表示できないメッセージ）' : (thread.last.mine ? 'あなた: ' : '') + messageText(plain, thread.last.mine).replace(/\s+/g, ' ');
        }, () => { preview.textContent = ''; });
      }
      if (thread.unread && !thread.blocked) row.classList.add('has-unread');
      row.append(avatar, text);
      if (thread.blocked) bottom.append(tradeElement('span', thread.blocked_by_me ? 'ブロック中' : '停止中', 'trade-thread-blocked'));
      else if (thread.unread) bottom.append(tradeElement('span', String(thread.unread), 'trade-chat-unread'));
      row.setAttribute('aria-label', thread.peer_alias + (thread.unread ? '、未読' + thread.unread + '件' : ''));
      row.addEventListener('click', event => {
        if (editing) {
          event.preventDefault();
          const picked = !inboxEdit.selected.has(thread.id);
          picked ? inboxEdit.selected.add(thread.id) : inboxEdit.selected.delete(thread.id);
          row.classList.toggle('is-selected', picked);
          row.setAttribute('aria-checked', String(picked));
          syncRemove();
          return;
        }
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        view.navigate(row.href);
      });
      if (editing) {
        row.addEventListener('keydown', event => {
          if (event.key === ' ') { event.preventDefault(); row.click(); }
        });
      }
      list.append(row);
    }
    // まだ会話が無いときは、空の一覧の代わりに「次の一歩」を1つだけ示す
    let inboxStart = status;
    if (canChat && threadCache.loaded && !threads.length) {
      inboxStart = tradeElement('div', '', 'empty-panel msg-inbox-empty');
      const icon = tradeElement('span', '', 'empty-icon');
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>';
      const lead = tradeElement('p', 'まだメッセージはありません');
      lead.setAttribute('role', 'status');
      const actions = tradeElement('div', '', 'empty-actions');
      actions.append(tradeLink('募集を見る', 'trade', 'btn primary'));
      inboxStart.append(icon, lead, tradeElement('p', '気になる募集カードの「メッセージで相談」から、相手と話し始められます。'), actions);
    }
    const parts = [heading, inboxStart, list];
    if (!editing && threadCache.loaded && threadCache.deleted.length) {
      const recent = tradeElement('details', '', 'msg-recent');
      recent.open = page.querySelector('.msg-recent')?.open || false;
      const entries = threadCache.deleted;
      recent.append(tradeElement('summary', `最近削除した会話（${entries.length}件）`));
      recent.append(tradeElement('p', entries.length
        ? '削除から7日間は履歴を復元できます。複数回削除した場合は、最初に期限を迎える日時を表示しています。'
        : '過去7日間に削除した会話はありません。', 'muted trade-hint'));
      const rows = tradeElement('ul', '', 'msg-blocked-list');
      for (const entry of entries) {
        const item = tradeElement('li', '', 'msg-blocked-row');
        const info = tradeElement('div');
        const deadline = new Date(entry.expires_at * 1000).toLocaleString('ja-JP', {
          month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });
        info.append(tradeElement('strong', entry.peer_alias, 'msg-blocked-name'),
          tradeElement('small', deadline + 'まで', 'muted'));
        const restore = tradeButton('復元', async () => {
          restore.disabled = true;
          try {
            await post(tradeApi, { action: 'thread_restore', thread: entry.id });
            toast('会話を復元しました', 'success');
          } catch (err) {
            toast(err?.data?.error === 'restore_unavailable' ? 'この会話はもう復元できません。' : tradeError(err), 'error');
          }
          await loadThreads();
          if (active()) {
            setTradeUnread(unreadThreads());
            renderThreadInbox(page);
          }
        });
        restore.setAttribute('aria-label', entry.peer_alias + 'との会話を復元');
        item.append(info, restore);
        rows.append(item);
      }
      recent.append(rows);
      parts.splice(1, 0, recent);
    }
    if (editing) {
      syncRemove();
      const bar = tradeElement('div', '', 'msg-edit-bar');
      bar.append(removeSelected);
      parts.push(bar);
    } else if (threadCache.blocked.length) {
      // ブロックした相手（会話を消した相手も含む）。ここから解除できる
      const blockedBox = tradeElement('section', '', 'msg-blocked');
      blockedBox.setAttribute('aria-labelledby', 'msg-blocked-title');
      const title = tradeElement('h2', 'ブロックした相手');
      title.id = 'msg-blocked-title';
      const rows = tradeElement('ul', '', 'msg-blocked-list');
      for (const entry of threadCache.blocked) {
        const item = tradeElement('li', '', 'msg-blocked-row');
        const avatar = tradeElement('span', '', 'trade-avatar');
        avatar.setAttribute('aria-hidden', 'true');
        renderAvatar(avatar, entry.peer_alias, entry.peer_icon || null);
        const release = tradeButton('解除', async () => {
          release.disabled = true;
          if (await unblockThread(entry.thread, entry.peer_alias)) renderThreadInbox(page);
          else release.disabled = false;
        }, 'btn', 'check');
        release.setAttribute('aria-label', entry.peer_alias.replace(/さん$/, '') + 'さんのブロックを解除');
        item.append(avatar, tradeElement('span', entry.peer_alias, 'msg-blocked-name'), release);
        rows.append(item);
      }
      blockedBox.append(title, rows);
      parts.push(blockedBox);
    }
    page.replaceChildren(...parts);
    refreshPhotoIcons();
  }

  /** メッセージ画面（下のタブ「メッセージ」）。?thread= があればその会話、無ければ一覧 */
  async function mountMessagesPage() {
    root.classList.add('is-messages');
    const page = tradeElement('section', '', 'msg-page');
    page.setAttribute('aria-label', 'メッセージ');
    page.append(tradeElement('p', '読み込み中…', 'muted trade-dialog-status'));
    $('#view-trade').prepend(page);
    const threadId = tradeParams.get('thread');
    if (!threadId) {
      await loadThreads();
      if (!active()) return;
      if (threadCache.loaded) setTradeUnread(unreadThreads());
      renderThreadInbox(page);
      // 開いている間はときどき一覧を確かめ直す（会話を開いていないときの新着に気づけるように）
      const inboxSnapshot = () => JSON.stringify([threadCache.deleted,
        threadCache.threads.map(thread => [thread.id, thread.unread, thread.updated_at, thread.blocked, thread.last?.id])]);
      const watch = async () => {
        if (!active()) return;
        if (!document.hidden) {
          const before = inboxSnapshot();
          await loadThreads();
          if (!active()) return;
          if (threadCache.loaded) setTradeUnread(unreadThreads());
          if (!inboxEdit.on && inboxSnapshot() !== before) renderThreadInbox(page);
        }
        setTimeout(watch, pollDelay(30000));
      };
      setTimeout(watch, pollDelay(30000));
      return;
    }
    // 会話は募集の情報（相手の募集・一致した写真）も使うので、一覧と一緒に読む
    await loadTrade();
    if (!active()) return;
    const thread = threadCache.threads.find(item => String(item.id) === threadId);
    if (!thread) {
      toast('この会話は見つかりませんでした');
      view.navigate('messages', { replace: true });
      return;
    }
    mountThreadView(page, thread, takeThreadSeed(thread.id));
  }

  /** チャットの通報。保存されている本文は暗号文なので、通報する人が復号した直近のやり取りを添える */
  function openChatReport({ kind, id, peerAlias, transcript }) {
    const { dialog, content, status, close } = exchangeDialog('相手を通報');
    const form = tradeElement('form', '', 'trade-fields');
    const reasonField = tradeElement('fieldset', '', 'trade-terms');
    reasonField.append(tradeElement('legend', '理由'));
    const reasons = ['迷惑・しつこい連絡', '詐欺・約束を守らない', '暴言・嫌がらせ', '個人情報をさらす・求める', 'その他'];
    reasons.forEach((label, index) => {
      const option = tradeElement('label');
      const radio = tradeElement('input');
      radio.type = 'radio'; radio.name = 'chat-report-reason'; radio.value = label; radio.required = true;
      if (index === 0) radio.checked = true;
      option.append(radio, tradeElement('span', label));
      reasonField.append(option);
    });
    const detail = tradeElement('textarea', '', 'trade-report-detail');
    detail.maxLength = 400; detail.rows = 3;
    detail.placeholder = '状況をくわしく（任意）';
    const detailLabel = tradeElement('label', '詳しい状況（任意）', 'field-label');
    detailLabel.append(detail);
    const readable = transcript.filter(entry => entry.text !== null).slice(-20);
    const attach = tradeElement('label', '', 'check-round');
    const attachBox = tradeElement('input');
    attachBox.type = 'checkbox'; attachBox.checked = readable.length > 0; attachBox.disabled = !readable.length;
    attach.append(attachBox, document.createTextNode(`直近のやり取り（${readable.length}件）を添える`));
    const block = tradeElement('label', '', 'check-round');
    const blockBox = tradeElement('input');
    blockBox.type = 'checkbox'; blockBox.checked = true;
    block.append(blockBox, document.createTextNode('この相手とのメッセージを止める'));
    const note = tradeElement('p', '管理者が確認するのは、あなたが添えたメッセージだけです。相手に通報したことは知らされません。', 'muted trade-hint');
    if (kind !== 'thread') block.classList.add('hidden');
    const error = tradeElement('p', '', 'error');
    error.setAttribute('role', 'alert');
    const submit = tradeElement('button', '管理者に送る', 'btn primary');
    submit.type = 'submit';
    form.append(tradeElement('p', peerAlias.replace(/さん$/, '') + 'さんとのメッセージ', 'muted'), reasonField, detailLabel, attach, block, note, error, submit);
    content.append(form);
    dialog.addEventListener('cancel', event => { if (submit.disabled) event.preventDefault(); });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = close.disabled = true;
      error.textContent = '';
      const reason = form.querySelector('input[name="chat-report-reason"]:checked')?.value || 'その他';
      const excerpt = attachBox.checked ? readable.map(entry => ({ id: entry.id, mine: entry.mine, at: entry.at, text: entry.text.slice(0, 500) })) : [];
      try {
        const result = await post(tradeApi, {
          action: 'chat_report', kind, [kind === 'thread' ? 'thread' : 'exchange']: id,
          reason: [reason, detail.value.trim()].filter(Boolean).join('\n'), excerpt,
          block: kind === 'thread' && blockBox.checked,
        });
        dialog.close();
        toast(result.already_reported ? 'この相手は通報済みです' : result.mail_sent ? '管理者に通報しました' : '通報を受け付けました', 'success');
        if (kind === 'thread' && blockBox.checked) {
          const known = threadCache.threads.find(thread => thread.id === id);
          if (known) known.blocked = true;
          if (messagesMode) view.navigate('messages', { replace: true });
        }
      } catch (err) {
        error.textContent = err.status === 429 ? '通報が多すぎます。時間をおいてお試しください。' : tradeError(err);
      } finally {
        submit.disabled = close.disabled = false;
      }
    });
    status.textContent = '';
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
      const glyph = tradeElement('i');
      glyph.dataset.lucide = icon;
      glyph.setAttribute('aria-hidden', 'true');
      button.append(glyph, tradeElement('strong', title), tradeElement('span', detail, 'muted'));
      button.addEventListener('click', () => { dialog.close(); run(); });
      list.append(button);
    };
    if (state.user && !sharedView) option('写真を選んで交換', '募集なしで、渡す・受け取る写真をその場で選んでQRを作ります', () => startQuickExchange(), 'images');
    option('QRで交換', state.user && !sharedView ? '公開中の募集や交換予定の内容で、自分のQRコードを出します' : '自分のQRコードを相手に読み取ってもらいます', startQrExchange, 'qr-code');
    option('QRコードを読み取る', '相手のQRコードをカメラで読み取ります', openQrScanner, 'camera');
    if (state.user && !sharedView && canChat) option('コードで交換', '相手のQRに表示された8桁の番号を入力します', chooseCodeRole, 'key-round');
    if (state.user && !sharedView) option('手動で反映', '相手が櫻フォトを使っていないときに、自分の所持だけに反映します', startManualExchange, 'check');
    content.append(list);
    if (window.lucide) lucide.createIcons();
  }
  /** 手動: 募集があればその内容から、無ければ写真を選んで、自分の所持だけに反映する */
  function startManualExchange(prefill = null) {
    if (board.own && !prefill) { openSettlement(board.own); return; }
    openPlanEditor(null, async plan => {
      try {
        await post(tradeApi, { action: 'plan_complete', id: plan.id });
        if (await loadTrade()) toast('あなたの所持に反映しました', 'success');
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
    content.append(list, tradeButton('予定にない相手と交換する', () => { dialog.close(); qrWithoutPlan(); }, 'btn', 'plus'));
  }
  function qrWithoutPlan() {
    const own = board.own;
    // 募集が無くても、数枚だけ選んですぐ QR 交換できる
    if (!own) { startQuickExchange(); return; }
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
    const minus = tradeButton('−', () => step(-1));
    const plus = tradeButton('＋', () => step(1));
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
  /* コードで交換: ふたりとも「入力する側」を選ぶとつながらないので、先にどちらの役かを選んでもらう。
     コードを出す側は、QR と同じ画面（QR の下に8桁のコード）を開く */
  function chooseCodeRole() {
    const { dialog, content } = exchangeDialog('コードで交換');
    content.append(tradeElement('p', 'ひとりがコードを表示し、もうひとりがそのコードを入力します。どちらか一方を選んでください。', 'muted'));
    const list = tradeElement('div', '', 'trade-qr-plans');
    for (const [title, detail, icon, run] of [
      ['コードを表示する', '自分の8桁のコードを相手に伝えます', 'qr-code', () => { if (boardLoaded) startQrExchange(); else toast('募集を読み込めていません'); }],
      ['相手のコードを入力する', '相手の画面に出ている8桁の番号を入力します', 'key-round', showEnterCode],
    ]) {
      const button = tradeElement('button', '', 'trade-qr-plan trade-method');
      button.type = 'button';
      const glyph = tradeElement('i');
      glyph.dataset.lucide = icon;
      glyph.setAttribute('aria-hidden', 'true');
      button.append(glyph, tradeElement('strong', title), tradeElement('span', detail, 'muted'));
      button.addEventListener('click', () => { dialog.close(); run(); });
      list.append(button);
    }
    content.append(list);
    if (window.lucide) lucide.createIcons();
  }
  function showEnterCode() {
    const { dialog, content, status } = exchangeDialog('コードで交換');
    const lead = tradeElement('p', '相手の画面に出ている8桁の番号を入力してください。', 'muted');
    const codeInput = codeField(8, '交換コード（8桁）');
    content.append(lead, codeInput);
    // 相手もこの入力画面を開いていると、どちらにもコードが出ずにつながらない
    content.append(tradeElement('p', '相手の画面にも入力欄が出ている場合は、どちらか一方が「コードを表示する」を選んでください。', 'muted trade-hint'),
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
    mark.src = 'assets/icons/icon-192.png'; mark.alt = ''; mark.width = 20; mark.height = 20;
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
    icon.src = 'assets/icons/icon-192.png'; icon.alt = ''; icon.width = 40; icon.height = 40;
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
      mountExchangeChat(content, token, dialog, { owner: exchange.owner, peerKnown: exchange.counterparty_id != null });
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
              await loadTrade();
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
  async function sendExchangeThanks(exchange, text) {
    if (!threadCache.loaded) await loadThreads();
    const result = await post(tradeApi, { action: 'thread_exchange', exchange: exchange.token });
    const known = threadCache.threads.findIndex(thread => thread.id === result.thread.id);
    if (known >= 0) threadCache.threads[known] = result.thread;
    else threadCache.threads.unshift(result.thread);
    threadCache.myKey = result.my_key || threadCache.myKey;
    try {
      await sendThreadText(result.thread, text);
      return true;
    } catch (error) {
      error.tradeThread = result.thread;
      throw error;
    }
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
    let thankPresets = null;
    const chosen = tradeElement('p', '星を選んでください。', 'muted trade-hint');
    chosen.setAttribute('aria-live', 'polite');
    descriptions.forEach((description, index) => {
      const value = index + 1;
      const choice = tradeElement('button', '', 'btn');
      choice.type = 'button';
      choice.setAttribute('aria-label', `${value}つ星、${description}`);
      choice.setAttribute('aria-pressed', 'false');
      choice.append(tradeElement('span', '★', 'trade-review-star'));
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
        thankPresets?.classList.toggle('hidden', value < 3);
      });
      choices.push(choice);
      starGroup.append(choice);
    });
    content.append(intro, starGroup, chosen);
    let thanks = null;
    if (canChat && Number(exchange.counterparty_id) > 0) {
      const hint = tradeElement('small', '相手との会話にだけ送信されます。公開評価には表示されません。', 'field-hint');
      thanks = tradeElement('textarea');
      thanks.rows = 3;
      thanks.maxLength = 300;
      thanks.placeholder = '例：丁寧に対応していただき、ありがとうございました！';
      thanks.setAttribute('aria-label', '相手に送るありがとうメッセージ（任意）');
      const label = tradeElement('label', 'ありがとうメッセージ（任意）', 'field-label');
      label.append(thanks, hint);
      content.append(label);
      thankPresets = tradeElement('div', '', 'trade-review-presets hidden');
      thankPresets.setAttribute('role', 'group');
      thankPresets.setAttribute('aria-label', 'ありがとうの定型文');
      for (const text of ['交換ありがとうございました！', '丁寧な対応をありがとうございました。', 'また機会があればよろしくお願いします！']) {
        const preset = tradeButton(text, () => { thanks.value = text; thanks.focus(); }, 'btn');
        thankPresets.append(preset);
      }
      content.append(thankPresets);
    }
    const submit = tradeButton('評価を送る', async () => {
      if (!rating) {
        status.textContent = '星を1〜5つから選んでください。';
        return;
      }
      submit.disabled = true;
      status.textContent = saved ? 'ありがとうメッセージを送っています…' : '評価を保存しています…';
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
      const message = thanks?.value.trim() || '';
      if (message) {
        try {
          await sendExchangeThanks(exchange, message);
          toast('評価とありがとうメッセージを送りました', 'success');
          dialog.close();
        } catch (error) {
          status.textContent = '評価は保存しましたが、ありがとうメッセージの送信結果を確認できませんでした。会話を開き、送信済みか確認してください。';
          submit.disabled = true;
          submit.textContent = '評価済み';
          content.append(tradeButton('閉じる', () => dialog.close(), 'btn'));
          if (error?.tradeThread) {
            content.append(tradeButton('会話を開いて確認', () => {
              const thread = error.tradeThread;
              dialog.close();
              openThread(thread, { draft: message });
            }, 'btn', 'message-circle'));
          } else {
            content.append(tradeButton('メッセージ一覧を開く', () => {
              dialog.close();
              view.navigate('messages');
            }, 'btn', 'message-circle'));
          }
        }
      } else {
        toast('評価を送りました。ありがとうございます', 'success');
        dialog.close();
      }
    }, 'btn primary trade-review-submit', 'send');
    content.append(submit);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    if (window.lucide) lucide.createIcons();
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
     メッセージでつながっている相手なら、記録と同時に知らせられる */
  function planProgress(plan, reopen) {
    const wrap = tradeElement('div');
    const row = tradeElement('div', '', 'trade-plan-progress');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', '郵送の進み具合');
    const date = at => at ? new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }).format(at * 1000) : '';
    for (const [step, label, at] of [['shipped', '発送済み', plan.shipped_at], ['received', '到着', plan.received_at]]) {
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
        if (result.applied) await loadTrade();
        reopen();
        toast(result.applied ? '記録を取り消し、所持も戻しました' : '記録を取り消しました', 'success');
      } catch (err) { toast(tradeError(err)); }
    }
    function recordProgress(step) {
      const linked = threadWithUser(plan.partner_user_id);
      const { dialog, content, status } = exchangeDialog(step === 'shipped' ? '発送を記録' : '到着を記録');
      const reflects = !plan.shared || plan.agreed;
      content.append(tradeElement('p', step === 'shipped'
        ? reflects ? '発送を記録すると、渡す写真があなたの所持から外れて募集にも反映されます。' : '発送を記録します。提案への合意のあとで反映されます。'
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
      let notify = null;
      if (linked) {
        const check = tradeElement('label', '', 'check-round');
        notify = tradeElement('input');
        notify.type = 'checkbox'; notify.checked = true;
        check.append(notify, document.createTextNode(`${linked.peer_alias.replace(/さん$/, '')}さんにメッセージで知らせる`));
        content.append(check);
      }
      const submit = tradeButton('記録する', async () => {
        submit.disabled = true;
        status.textContent = '';
        const number = tracking?.value.trim() || '';
        try {
          // 共有の予定で合意済みなら、発送の記録のときに渡す写真の画像も預けておく
          if (step === 'shipped' && plan.shared && plan.agreed) await depositPlanImages(plan, status);
          const result = await post(tradeApi, { action: 'plan_progress', id: plan.id, step, tracking: number });
          let told = false;
          if (notify?.checked) {
            told = await sendThreadText(linked, encodeRich(step === 'shipped' ? { t: 'ship', tracking: number } : { t: 'recv' })).then(() => true, () => false);
          }
          if (result.done && plan.shared) notifyPlan(result.plan, 'done');
          dialog.close();
          if (result.applied || result.done) await loadTrade();
          reopen();
          toast(result.done ? '交換予定を完了にしました。所持に反映済みです'
            : result.applied ? (step === 'shipped' ? '発送を記録し、渡す写真を所持から外しました' : '到着を記録し、受け取る写真を所持に追加しました')
            : told ? '記録して相手に知らせました'
            : notify?.checked ? '記録しました（メッセージは送れませんでした）' : '記録しました', 'success');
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
    if (plan.status === 'planned') section.append(planProgress(plan, reopen));
    if (plan.shared) {
      sharedPlanActions(section, plan, dialog, reopen, !reopenWith);
      return section;
    }
    if (plan.status === 'planned') {
      const actions = tradeElement('div', '', 'trade-plan-actions');
      actions.append(tradeButton('QRを表示', () => { dialog.close(); showPlanQr(plan); }, 'btn primary', 'qr-code'));
      actions.append(tradeButton('編集', () => { dialog.close(); openPlanEditor(plan, () => showTradePlans()); }, 'btn', 'sliders-horizontal'));
      actions.append(tradeButton('完了にする', async event => {
        const button = event.currentTarget;
        if (!await confirmDialog('この交換予定を完了にしますか？予定の内容が所持と募集に反映されます。', { okLabel: '完了にする', danger: false })) return;
        button.disabled = true;
        try {
          await post(tradeApi, { action: 'plan_complete', id: plan.id });
          const loaded = await loadTrade();
          reopen();
          if (loaded) toast('交換予定を完了にしました', 'success');
        } catch (err) { toast(tradeError(err)); button.disabled = false; }
      }, 'btn', 'check'));
      // メッセージでつながっている相手なら、この予定をふたりの予定にできる
      const linked = threadWithUser(plan.partner_user_id);
      if (linked) actions.append(tradeButton('相手と共有', async event => {
        const button = event.currentTarget;
        if (!await confirmDialog(peerName(linked) + 'さんと共有しますか？相手もこの予定を見て編集でき、受け渡し完了をふたりで押すと所持枚数と画像の受け渡しが確定します。', { okLabel: '共有する', danger: false })) return;
        button.disabled = true;
        try {
          const { plan: shared } = await post(tradeApi, { action: 'plan_share', id: plan.id, thread: linked.id });
          await sendThreadText(linked, encodeRich({ t: 'splan', id: shared.id, ev: 'new' })).catch(() => {});
          toast('相手と共有しました', 'success');
          reopen();
        } catch (err) { toast(tradeError(err)); button.disabled = false; }
      }, 'btn', 'send'));
      actions.append(tradeButton('取り消す', async event => {
        const button = event.currentTarget;
        if (!await confirmDialog('この交換予定を取り消しますか？確定していた枚数は募集の残りに戻ります。', { okLabel: '取り消す' })) return;
        button.disabled = true;
        try {
          await post(tradeApi, { action: 'plan_cancel', id: plan.id });
          const loaded = await loadTrade();
          reopen();
          if (loaded) toast('交換予定を取り消しました', 'success');
        } catch (err) { toast(tradeError(err)); button.disabled = false; }
      }, 'btn', 'rotate-ccw'));
      section.append(actions);
    }
    const sub = tradeElement('div', '', 'trade-plan-actions');
    sub.append(tradeButton('削除', async event => {
      const button = event.currentTarget;
      if (!await confirmDialog('この交換予定を削除しますか？', { okLabel: '削除する' })) return;
      button.disabled = true;
      try {
        await post(tradeApi, { action: 'plan_delete', id: plan.id });
        const loaded = await loadTrade();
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
          if (saved.plan) notifyPlan(saved.plan, 'edit');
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
          notifyPlan(plan, 'cancel');
          await loadTrade();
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

  /* メニューを今の状況に合わせる: 交換予定には件数を出す（未読のメッセージは下のタブのバッジで知らせる） */
  async function refreshPanelContext() {
    const qr = $('#trade-panel-qr');
    if (!qr) return;
    // 募集があるうちは「交換」、無いうちは「募集を作る」を赤で目立たせる
    $('#trade-panel-tiles').classList.toggle('has-listing', Boolean(board.own));
    const unread = unreadThreads();
    renderedUnread = unread;
    if (threadCache.loaded) setTradeUnread(unread);
    // 会話の一覧は下のタブ「メッセージ」が担うので、メニューの「メッセージ」リンクは出さない
    $('#trade-messages')?.classList.add('hidden');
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
      if (window.lucide) lucide.createIcons();
    } catch (error) {
      status.textContent = tradeError(error);
      list.append(tradeButton('再試行', () => { dialog.close(); showTradePlans(); }, 'btn', 'refresh-cw'));
    }
  }

  function openPlanEditor(plan, onSaved, { quick = false, manual = false, prefill = null } = {}) {
    const { dialog, content, status, close } = exchangeDialog(manual ? '手動で反映' : quick ? '写真を選んで交換' : plan ? '交換予定を編集' : prefill?.thread ? '交換を提案する' : '交換予定を作る');
    // prefill: メッセージの相手から作るときの初期値（相手の名前・連絡先・一致した写真）。保存までは新規扱い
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
      textField('partner_name', '相手の名前', seed?.partner_name || (quick ? '相手' : ''), { maxLength: 80 }),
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
    // メッセージの相手と作る予定は、相手と共有するかを選べる（共有すると相手も見て編集でき、受け渡し完了をふたりで確かめる）
    const sharePlan = tradeElement('input');
    sharePlan.type = 'checkbox';
    sharePlan.checked = true;
    if (!plan && prefill?.thread) {
      const sharePlanWrap = tradeElement('label', '', 'check-round');
      sharePlanWrap.append(sharePlan, document.createTextNode('この提案を相手と共有する'));
      content.append(sharePlanWrap, tradeElement('p', '共有すると、相手も内容を見て編集でき、ふたりとも合意した時点で交換予定として確定します。共有しなければ、あなたの手元だけの予定になります。', 'muted trade-hint'));
    }

    /* 他の交換予定で確定済みの枚数は予約済み。残りだけを選べるようにして、二重の予定を作らせない */
    const reserved = new Map();
    const availableOf = card => Math.max(0,
      Number(stock.get(Number(card.catalog_id))?.quantity || 0) - (reserved.get(Number(card.catalog_id)) || 0));
    const maxFor = (side, card) => side === 'give' ? Math.min(99, availableOf(card)) : 99;
    const candidateBoxes = {};
    const candidateStatus = {};
    const selectedBoxes = {};
    const queries = { give: '' };
    let wantResults = [];
    let wantVersion = 0;

    function renderSelected(side) {
      const container = selectedBoxes[side];
      container.replaceChildren();
      const entries = [...selected[side].values()];
      if (!entries.length) {
        container.append(tradeElement('p', 'まだ選ばれていません。', 'muted trade-hint'));
        return;
      }
      for (const card of entries) {
        const row = tradeElement('div', '', 'field-label settle-row');
        const caption = tradeElement('label', photoLabel(card));
        const amount = tradeElement('input');
        amount.type = 'number';
        amount.inputMode = 'numeric';
        amount.enterKeyHint = 'done';
        amount.min = '1';
        amount.max = String(maxFor(side, card));
        amount.step = '1';
        amount.value = String(card.quantity);
        amount.setAttribute('aria-label', photoLabel(card) + 'の枚数');
        const stepper = tradeElement('span', '', 'trade-settle-stepper');
        const minus = tradeButton('−', () => step(-1));
        const plus = tradeButton('＋', () => step(1));
        const remove = tradeButton('×', () => {
          selected[side].delete(Number(card.catalog_id));
          renderSelected(side);
          renderCandidates(side);
          savePlanDraft();
        }, 'trade-picked-remove');
        remove.setAttribute('aria-label', photoLabel(card) + 'を外す');
        const syncButtons = () => {
          minus.disabled = card.quantity <= 1;
          plus.disabled = card.quantity >= maxFor(side, card);
        };
        const step = delta => {
          card.quantity = Math.max(1, Math.min(maxFor(side, card), card.quantity + delta));
          amount.value = String(card.quantity);
          syncButtons();
          savePlanDraft();
        };
        amount.addEventListener('change', () => {
          const value = Math.floor(amount.valueAsNumber);
          if (!value || value < 1) { amount.value = String(card.quantity); return; }
          card.quantity = Math.min(maxFor(side, card), value);
          amount.value = String(card.quantity);
          syncButtons();
          savePlanDraft();
        });
        stepper.append(minus, amount, plus, remove);
        syncButtons();
        row.append(caption, stepper);
        container.append(row);
      }
    }

    function renderCandidates(side) {
      const box = candidateBoxes[side];
      if (!box) return;
      box.replaceChildren();
      const entries = side === 'give'
        ? [...stock.values()].filter(card => textMatches(photoLabel(card), queries.give)).slice(0, 80)
          .map(card => ({ ...card, held: Number(card.quantity), quantity: availableOf(card) }))
        : wantResults;
      if (candidateStatus[side]) {
        candidateStatus[side].textContent = entries.length ? ''
          : side === 'give'
            ? (queries.give ? '条件に合う所持写真がありません。' : '譲れる所持写真がありません。')
            : 'メンバーと衣装名で検索してください。';
      }
      if (!entries.length) return;
      box.append(tradePhotoTable(tradePhotoGroups(entries), side === 'give' ? '譲れる写真' : '探している写真', (cell, card) => {
        const id = Number(card.catalog_id);
        const button = tradeButton('', () => {
          const existing = selected[side].get(id);
          if (existing) {
            if (existing.quantity < maxFor(side, existing)) existing.quantity++;
          } else {
            if (selected[side].size >= 30) { status.textContent = '譲・求はそれぞれ30種まで選べます。'; return; }
            if (selected[side === 'give' ? 'want' : 'give'].has(id)) {
              status.textContent = '同じ生写真を譲と求の両方に入れることはできません。';
              return;
            }
            selected[side].set(id, { ...card, catalog_id: id, quantity: 1 });
          }
          status.textContent = '';
          renderSelected(side);
          renderCandidates(side);
          savePlanDraft();
        }, 'trade-matrix-choice');
        const isSelected = selected[side].has(id);
        button.setAttribute('aria-pressed', String(isSelected));
        const fullyReserved = side === 'give' && card.quantity < 1;
        button.textContent = side === 'give'
          ? (fullyReserved ? '予約済' : card.quantity + '枚' + (isSelected ? ' ✓' : ''))
          : (isSelected ? '✓' : '＋');
        button.disabled = fullyReserved;
        button.setAttribute('aria-label', photoLabel(card) + (side === 'give'
          ? (fullyReserved ? ' 他の交換予定で予約済み' : ' 譲れる' + card.quantity + '枚'
            + (card.held > card.quantity ? '（' + (card.held - card.quantity) + '枚は予約済み）' : '')) : ''));
        cell.append(button);
      }));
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
              const button = tradeButton(owned ? '選択' : '＋登録', async () => {
                if (saving) return;
                const previous = selected.give.get(id)?.quantity || 0;
                if (selected.want.has(id) || (!previous && selected.give.size >= 30)) {
                  picker.status.textContent = '受け取る写真と重複せず、30種以内で選んでください。';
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
              }, 'trade-matrix-choice');
              button.setAttribute('aria-label', photoLabel(card) + (owned ? 'を選択' : 'を所持に登録して選択'));
              cell.append(button);
            }));
          } catch (err) { if (current === version) picker.status.textContent = friendlyError(err); }
        }, 250);
      });
    }

    for (const [side, label] of [['give', '譲る写真'], ['want', '受け取る写真']]) {
      content.append(tradeElement('h3', label));
      if (side === 'give') content.append(tradeButton('カタログから追加（未登録も可）', pickFromCatalog, 'btn', 'plus'));
      const search = tradeElement('input');
      search.type = 'search';
      search.autocomplete = 'off';
      search.enterKeyHint = 'search';
      search.className = 'trade-plan-search';
      search.placeholder = side === 'give' ? 'メンバー・衣装・ポーズで絞り込み' : 'メンバーと衣装名で検索';
      search.setAttribute('aria-label', label + 'を探す');
      content.append(search);
      const picked = tradeElement('div', '', 'trade-plan-selected');
      selectedBoxes[side] = picked;
      content.append(picked);
      const note = tradeElement('p', '', 'trade-plan-candidate-status');
      note.setAttribute('role', 'status');
      candidateStatus[side] = note;
      content.append(note);
      const candidates = tradeElement('div');
      candidateBoxes[side] = candidates;
      content.append(candidates);
      if (side === 'give') {
        bindSearchInput(search, () => { queries.give = search.value; renderCandidates('give'); });
      } else {
        let timer;
        bindSearchInput(search, () => {
          clearTimeout(timer);
          const query = search.value.trim();
          timer = setTimeout(async () => {
            if (!query) { wantResults = []; renderCandidates('want'); return; }
            const version = ++wantVersion;
            candidateStatus.want.textContent = '検索中…';
            try {
              const { groups } = await api('api/catalog.php?action=search&q=' + encodeURIComponent(query), { signal });
              if (version !== wantVersion || !dialog.open) return;
              wantResults = groups.flatMap(group => group.poses.map(pose => ({
                ...pose, member_name: group.member_name, kind_name: group.kind_name,
              })));
              renderCandidates('want');
            } catch {
              if (version === wantVersion) candidateStatus.want.textContent = '検索できませんでした。通信を確認してもう一度入力してください。';
            }
          }, 250);
        });
      }
      renderSelected(side);
      renderCandidates(side);
    }

    // 交換予定の下書き: 入力のたびに端末へ自動保存し、閉じるときは保存するか確認する。
    const planKey = quick ? (manual ? 'manual' : 'quick') : String(plan?.id || prefill?.draftKey || 'new');
    const collectPlanDraft = () => ({
      fields: Object.fromEntries(Object.entries(fields).map(([key, input]) => [key, input.value])),
      give: [...selected.give.values()],
      want: [...selected.want.values()],
    });
    const planSignature = data => JSON.stringify({
      fields: data.fields,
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
    if (storedPlan?.fields && !(quick && prefill)) {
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
        if (other.status !== 'planned' || other.id === plan?.id) continue;
        for (const card of other.give) {
          const id = Number(card.catalog_id);
          reserved.set(id, (reserved.get(id) || 0) + Number(card.quantity));
        }
      }
      if (!reserved.size) return;
      for (const [id, card] of [...selected.give]) {
        const max = maxFor('give', card);
        if (max < 1) selected.give.delete(id); else card.quantity = Math.min(Number(card.quantity), max);
      }
      renderSelected('give');
      renderCandidates('give');
      if (!status.textContent) status.textContent = '他の交換予定で確定している枚数は、予約済みとして除いています。';
    }).catch(() => {});
    const save = tradeButton(manual ? '所持に反映する' : quick ? 'QRコードで交換する' : plan ? '交換予定を更新' : prefill?.thread ? '提案を送る' : '交換予定を登録', async () => {
      const body = {
        action: 'plan_save',
        id: plan?.id || '',
        ...(plan?.shared ? { revision: plan.revision } : {}),
        ...(!plan && prefill?.thread && sharePlan.checked ? { thread: prefill.thread } : {}),
        partner_user_id: plan?.partner_user_id || prefill?.partner_user_id || null,
        partner_name: fields.partner_name.value.trim(),
        partner_contact: fields.partner_contact.value.trim(),
        date: fields.date.value,
        time: fields.time.value,
        place: fields.place.value.trim(),
        note: fields.note.value.trim(),
        give: [...selected.give.values()].map(({ catalog_id, quantity }) => ({ catalog_id, quantity })),
        want: [...selected.want.values()].map(({ catalog_id, quantity }) => ({ catalog_id, quantity })),
        share_images: shareImages.checked,
      };
      if (!body.partner_name) {
        status.textContent = '相手の名前を入力してください。';
        fields.partner_name.setAttribute('aria-invalid', 'true');
        fields.partner_name.focus();
        fields.partner_name.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'center' });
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
        await loadTrade();
        if (onSaved) onSaved({
          ...body, id: saved.id, status: 'planned', plan: saved.plan || null,
          give: [...selected.give.values()], want: [...selected.want.values()],
        });
        if (!manual) toast(quick ? 'QRコードを準備します' : plan ? '交換予定を更新しました' : body.thread ? '提案を送りました。相手の合意を待っています' : '交換予定を登録しました', 'success');
      } catch (error) {
        status.textContent = tradeError(error);
      } finally {
        save.disabled = close.disabled = false;
      }
    }, 'btn primary');
    const saveBar = tradeElement('div', '', 'trade-plan-savebar');
    saveBar.append(save);
    content.append(saveBar);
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
        if (await loadTrade()) toast('あなたの所持に反映しました', 'success');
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

  function openTradeReport(listing) {
    const dialog = tradeElement('dialog', '', 'surface-panel trade-copy-dialog');
    dialog.setAttribute('aria-label', '募集を通報する');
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
    form.append(tradeElement('h2', '募集を通報'), tradeElement('p', listing.alias + 'の募集', 'muted'),
      field, status, submit);
    dialog.append(form, close);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.addEventListener('cancel', event => { if (submit.disabled) event.preventDefault(); });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = close.disabled = true;
      try {
        const result = await post(tradeApi, { action: 'report', token: listing.token, reason: reason.value.trim() });
        dialog.close();
        if (result.already_reported) toast('この募集は通報済みです');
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
        const minus = tradeButton('−', () => step(-1));
        const plus = tradeButton('＋', () => step(1));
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
        if (await loadTrade()) toast('交換した枚数を所持リストに反映しました', 'success');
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
      if (await loadTrade()) toast('共有リンクを更新しました');
    } catch (err) { showTradeMessage(tradeError(err)); }
    finally { button.disabled = false; }
  }
  async function closeTrade(listing) {
    if (!await confirmDialog('この募集を終了しますか？共有リンクからも表示されなくなります。', { okLabel: '募集を終了' })) return;
    try {
      await post(tradeApi, { action: 'close', token: listing.token, revision: listing.revision });
      if (await loadTrade()) toast('募集を終了しました', 'success');
    } catch (err) { showTradeMessage(tradeError(err)); }
  }
  async function toggleTradePause(listing, button) {
    button.disabled = true;
    try {
      await post(tradeApi, { action: 'set_paused', token: listing.token, revision: listing.revision, paused: !listing.paused });
      if (await loadTrade()) toast(listing.paused ? '募集を再開しました' : '募集を一時停止しました', 'success');
    } catch (err) { showTradeMessage(tradeError(err)); }
    finally { button.disabled = false; }
  }

  /* 主な操作は見出しの下に並べる（本文に重ならない） */
  const tradePanel = $('#trade-panel');
  const panelAvailable = Boolean(state.user) && !sharedView && !messagesMode;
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
  $('#edit-accept-messages').addEventListener('change', saveTradeDraft);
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
    if (submit.disabled || pendingGiveConfirmation) return;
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
    body.accept_messages = $('#edit-accept-messages').checked;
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
      if (await loadTrade()) {
        toast(updating ? '募集を更新しました' : '募集を公開しました', 'success');
        // 募集に画像を載せる／取り下げる（トグルの状態に合わせる）
        const own = board.own;
        if (own && !wantImages && own.image_ids?.length) {
          await unshareListingImages(own.token).catch(error => toast(tradeError(error), 'error'));
          await loadTrade();
        } else if (own && wantImages && !own.paused && own.give.length) {
          const status = { set textContent(text) { $('#trade-feedback').textContent = text; } };
          if (await shareExchangePhotos(own.token, own.give, status, document.createElement('button'), own)) await loadTrade();
        }
      }
    } catch (err) {
      showTradeFormError(tradeError(err));
    } finally {
      submit.disabled = $('#trade-cancel').disabled = false;
      updateTradeActions();
    }
  });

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
    // 届いたメッセージに気づけるよう、画面を開いている間はときどき未読を確かめる
    const watchThreads = async () => {
      if (!active()) return;
      if (!document.hidden && state.user && canChat ) {
        await loadThreads();
        const unread = unreadThreads();
        if (unread > renderedUnread) toast('新しいメッセージが届きました');
        if (unread !== renderedUnread) { refreshPanelContext(); renderOwnTrade(); renderTradeBoard(); }
      }
      setTimeout(watchThreads, pollDelay(90000));
    };
    setTimeout(watchThreads, pollDelay(90000));
  }
  // 櫻コードを読み取って開いたとき: まず交換カードを出す（ログイン前でも中身が見える）
  if (tradeParams.has('exchange') && /^[a-f0-9]{32}$/.test(tradeParams.get('exchange'))) {
    const token = tradeParams.get('exchange');
    // メッセージの「交換内容を開く」からは交換画面を直接開く（読み取った人向けの交換カードは出さない）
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
  if (messagesMode) return mountMessagesPage();
  return loadTrade().then(async loaded => {
    // 会場で読み取りを開いたときに困らないよう、表示が落ち着いてから読み取り部品を端末に入れておく
    if (active() && state.user) warmJsQr();
    if (!active() || !loaded || !state.user || sharedView || (!tradeParams.has('give') && !tradeParams.has('want'))) return;
    const wanted = wishes.get(Number(tradeParams.get('want')));
    if (active()) openTradeEditor(Number(tradeParams.get('give')), wanted);
  });
}
