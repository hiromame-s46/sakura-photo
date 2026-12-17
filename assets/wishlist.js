'use strict';

function mountWishlist(view) {
  const { $, active, signal, showError, toast } = view;

  let wishlist = [];
  let wishSearchVersion = 0;
  let wishSearchTimer;
  let wishMutation = false;
  let wishBusyId = null;
  let wishLoaded = false;
  let wishFocusId = null;
  const wishApi = 'api/wishlist.php';

  function wishNode(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  function wishButton(label, icon, onClick, className = 'btn') {
    const button = wishNode('button', '', className);
    button.type = 'button';
    const symbol = wishNode('i');
    symbol.setAttribute('data-lucide', icon);
    button.append(symbol, document.createTextNode(label));
    button.addEventListener('click', onClick);
    return button;
  }
  async function loadWishlist() {
    $('#wish-count').textContent = '読み込み中…';
    $('#wish-list').setAttribute('aria-busy', 'true');
    $('#wish-search').disabled = true;
    if (!photosOffline) {
      try {
        wishlist = (await api(wishApi)).items;
        await cachePhotoList('wishlist', wishlist);
        wishLoaded = true;
        renderWishlist();
        return;
      } catch (err) {
        if (!(err instanceof TypeError) && !(err.status >= 500)) throw err;
      }
    }
    const saved = await readOfflinePhotoList('wishlist');
    if (!saved) throw new Error('この端末に欲しい写真が保存されていません。');
    if (!active()) return;
    photosOffline = true;
    wishLoaded = true;
    wishlist = saved.data;
    showOfflineSnapshotTime(saved.saved);
    renderWishlist();
  }
  function renderWishlist() {
    $('#wish-editor').classList.toggle('hidden', photosOffline);
    const list = $('#wish-list');
    list.replaceChildren();
    list.removeAttribute('aria-busy');
    $('#wish-search').disabled = photosOffline;
    const totalQuantity = wishlist.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    $('#wish-count').textContent = wishlist.length ? `${wishlist.length}種・合計${totalQuantity}枚` : '';
    if (!wishlist.length) {
      // 空状態は「見出し（最初の p）→ 説明 → 次の一歩」の順にそろえる
      const empty = wishNode('div', '', 'empty-panel');
      const icon = wishNode('span', '', 'empty-icon');
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5"/></svg>';
      empty.append(
        icon,
        wishNode('p', '欲しい写真はまだありません'),
        wishNode('p', photosOffline ? 'オンラインに戻ると、欲しい写真を追加できます。' : 'メンバー名や衣装名で探して、欲しいポーズを追加できます。'),
      );
      if (!photosOffline) {
        const actions = wishNode('div', '', 'empty-actions');
        actions.append(wishButton('写真を探す', 'search', () => $('#wish-search').focus(), 'btn primary'));
        empty.append(actions);
      }
      list.append(empty);
    }
    for (const photo of wishlist) {
      const row = wishNode('article', '', 'surface-panel wish-row');
      row.dataset.catalogId = String(photo.catalog_id);
      if (wishMutation && Number(photo.catalog_id) === Number(wishBusyId)) row.setAttribute('aria-busy', 'true');
      const info = wishNode('div');
      info.append(wishNode('strong', photo.member_name), wishNode('p', photo.kind_name + ' ・ ' + photo.pose, 'muted'));
      row.append(info);
      if (photosOffline) row.append(wishNode('span', photo.quantity + '枚'));
      else {
        const amount = wishNode('input');
        amount.type = 'number';
        amount.inputMode = 'numeric';
        amount.min = '1';
        amount.max = '99';
        amount.step = '1';
        amount.enterKeyHint = 'done';
        amount.value = photo.quantity;
        amount.setAttribute('aria-label', photo.member_name + ' ' + photo.pose + ' の希望枚数');
        amount.disabled = wishMutation;
        const unit = wishNode('span', '枚', 'wish-unit');
        amount.addEventListener('input', () => amount.removeAttribute('aria-invalid'));
        amount.addEventListener('change', () => {
          if (!amount.checkValidity() || !amount.value) {
            amount.setAttribute('aria-invalid', 'true');
            toast('希望枚数は1〜99枚で入力してください。', 'error');
            amount.focus();
            amount.select();
            return;
          }
          wishFocusId = photo.catalog_id;
          saveWish(photo.catalog_id, amount.valueAsNumber, photo);
        });
        const actions = wishNode('div', '', 'wish-actions');
        const link = wishNode('a', '', 'btn');
        link.href = 'trade?want=' + encodeURIComponent(photo.catalog_id);
        const icon = wishNode('i');
        icon.dataset.lucide = 'arrow-left-right';
        link.append(icon, document.createTextNode('募集に使う'));
        const remove = wishButton('外す', 'x', () => saveWish(photo.catalog_id, 0, photo), 'btn ghost');
        remove.disabled = wishMutation;
        if (wishMutation) {
          link.removeAttribute('href');
          link.setAttribute('aria-disabled', 'true');
          link.tabIndex = -1;
        }
        actions.append(amount, unit, link, remove);
        row.append(actions);
      }
      list.append(row);
    }
    if (window.lucide) lucide.createIcons();
    if (wishFocusId != null && !wishMutation) {
      const input = [...list.querySelectorAll('.wish-row input')].find(node =>
        Number(node.closest('.wish-row')?.dataset.catalogId) === Number(wishFocusId));
      wishFocusId = null;
      if (input) { input.focus({ preventScroll: true }); input.select(); }
    }
  }
  function syncWishCandidates() {
    document.querySelectorAll('#wish-candidates [data-catalog-id]').forEach(button => {
      const added = wishlist.some(item => Number(item.catalog_id) === Number(button.dataset.catalogId));
      button.disabled = wishMutation || added;
      button.setAttribute('aria-pressed', String(added));
      const label = button.lastChild;
      if (label && label.nodeType === Node.TEXT_NODE) {
        label.textContent = added ? button.dataset.pose + ' 追加済み' : button.dataset.pose;
      }
    });
  }
  async function saveWish(id, quantity, photo) {
    if (photosOffline || wishMutation) { renderWishlist(); syncWishCandidates(); return; }
    wishMutation = true;
    wishBusyId = id;
    renderWishlist();
    syncWishCandidates();
    try {
      await post(wishApi, { catalog_id: id, quantity });
      const index = wishlist.findIndex(item => Number(item.catalog_id) === Number(id));
      if (quantity) {
        const next = { ...photo, catalog_id: id, quantity };
        if (index >= 0) wishlist[index] = next;
        else wishlist.push(next);
      } else if (index >= 0) wishlist.splice(index, 1);
      await cachePhotoList('wishlist', wishlist);
      toast(quantity ? '欲しい写真を更新しました' : '欲しい写真から外しました', 'success');
    } catch (err) { toast(friendlyError(err), 'error'); }
    finally {
      wishMutation = false;
      wishBusyId = null;
      renderWishlist();
      syncWishCandidates();
    }
  }
  async function queryWishlistCatalog(query, version) {
    try {
      const { groups } = await api('api/catalog.php?action=search&q=' + encodeURIComponent(query));
      if (version !== wishSearchVersion) return;
      $('#wish-search-status').textContent = groups.length ? '欲しいポーズを選んでください。' : '該当する写真がありません。';
      const results = $('#wish-candidates');
      for (const group of groups) {
        const box = wishNode('section', '', 'wish-candidate');
        box.append(wishNode('strong', group.member_name + ' ・ ' + group.kind_name));
        const actions = wishNode('div', '', 'trade-want-poses');
        for (const pose of group.poses) {
          const card = { ...pose, member_name: group.member_name, kind_name: group.kind_name };
          const button = wishButton(pose.pose, 'plus', () => {
            if (wishlist.some(item => Number(item.catalog_id) === Number(card.catalog_id))) {
              toast('欲しい写真に追加済みです');
              return;
            }
            saveWish(card.catalog_id, 1, card);
          });
          button.dataset.catalogId = String(card.catalog_id);
          button.dataset.pose = pose.pose;
          actions.append(button);
        }
        box.append(actions);
        results.append(box);
      }
      if (window.lucide) lucide.createIcons();
      syncWishCandidates();
    } catch (err) { if (version === wishSearchVersion) $('#wish-search-status').textContent = friendlyError(err); }
  }
  bindSearchInput($('#wish-search'), event => {
    const query = event.target.value.trim();
    const version = ++wishSearchVersion;
    clearTimeout(wishSearchTimer);
    $('#wish-candidates').replaceChildren();
    $('#wish-search-status').textContent = query ? '検索中…' : '';
    if (query) wishSearchTimer = setTimeout(() => queryWishlistCatalog(query, version), 260);
  });

  signal.addEventListener('abort', () => clearTimeout(wishSearchTimer), { once: true });
  return loadWishlist().catch(err => {
    $('#wish-list').removeAttribute('aria-busy');
    $('#wish-search').disabled = true;
    $('#wish-count').textContent = '';
    const panel = wishNode('div', '', 'empty-panel');
    panel.append(wishNode('p', '欲しい写真を読み込めませんでした'), wishNode('p', friendlyError(err)));
    const retry = wishButton('もう一度読み込む', 'rotate-cw', () => {
      loadWishlist().catch(retryErr => toast(friendlyError(retryErr), 'error'));
    });
    panel.append(retry);
    $('#wish-list').replaceChildren(panel);
    if (window.lucide) lucide.createIcons();
  });
}
