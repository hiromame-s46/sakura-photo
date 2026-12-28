'use strict';

function mountHome(view) {
  const { $, $$, params, active, signal, showError, toast } = view;
  const browse = ['member', 'kind'].includes(params.get('browse')) ? params.get('browse') : '';
  const pageName = browse ? (params.get('name') || '').trim() : '';
  const isDirectory = Boolean(browse && !pageName);
  const pageField = browse === 'member' ? 'member_name' : 'kind_name';
  const browseLabel = browse === 'member' ? 'メンバー別' : '衣装・シリーズ別';
  const collection = { holdings: [], detail: null };

  /* ============ 一覧 ============ */
  const POSES = ['ヨリ', 'チュウ', '座り', 'ヒキ'];
  const THUMB_CONCURRENCY = 4;
  let completeFilter = 'all';
  let homeLoading = true;
  let matrixMembers;
  let matrixOptionNames = '';
  const memberCatalogs = new Map();
  let matrixMember = browse === 'member' && pageName || storageGet('pv_home_matrix_member') || '';
  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  async function loadHome() {
    homeLoading = true;
    hidePageError();
    renderSkeleton();
    try {
      /* 回線が混み合う場所でも待たせない: 端末に保存済みの一覧があれば先に描き、
         通信が終わったら最新に差し替える（保存を有効にしている端末のみ）。 */
      if (!photosOffline && canKeepOffline()) {
        const early = await readOfflinePhotoList('holdings');
        if (early && active()) {
          collection.holdings = early.data;
          fillOwnedMembers();
          homeLoading = false;
          renderHome();
        }
      }
      try {
        if (photosOffline) throw new TypeError('Failed to fetch');
        await syncOutboxNow(); // 端末に積んだ変更があれば、一覧を取り直す前に送る
        const h = await api('api/holdings.php?action=list');
        collection.holdings = h.holdings;
        await cachePhotoList('holdings', collection.holdings);
      } catch (err) {
        if (!(err instanceof TypeError) && !(err.status >= 500)) throw err;
        const saved = await readOfflinePhotoList('holdings');
        if (!saved) throw err;
        if (!active()) return;
        photosOffline = true;
        collection.holdings = saved.data;
        showOfflineSnapshotTime(saved.saved);
        document.body.classList.add('collection-readonly');
        const queued = await refreshOutboxCount();
        if (queued) $('#photo-offline-notice')?.append(document.createTextNode(' 未同期の変更 ' + queued + '件は、接続後に自動で送信します。'));
      }
      fillOwnedMembers();
      homeLoading = false;
      renderHome();
    } catch (err) {
      $('#home-table').innerHTML = '';
      $('#home-grid').innerHTML = '';
      $('#home-summary').textContent = '読み込めませんでした';
      $('#view-home').classList.remove('is-empty-collection');
      $('#home-empty').classList.add('hidden');
      $('#home-noresult').classList.add('hidden');
      showError(friendlyError(err));
    } finally {
      homeLoading = false;
      setHomeToolsDisabled(false);
      const main = $('main');
      if (main) main.removeAttribute('aria-busy');
    }
  }
  function setHomeToolsDisabled(disabled) {
    for (const selector of ['#home-search', '#home-member', '#home-sort', '#home-duplicates',
      '#view-btn-table', '#view-btn-grid', '#view-btn-matrix',
      '#home-quick-complete', '#home-quick-near', '#home-quick-duplicates']) {
      const el = $(selector);
      if (!el) continue;
      // 読み込み完了時は、描画済みの件数やオフライン状態による無効化を残す。
      if (!disabled && (selector.startsWith('#home-quick-') || selector === '#view-btn-matrix')) continue;
      el.disabled = disabled;
    }
    $$('#home-chips button').forEach(button => { button.disabled = disabled; });
    const filters = $('#home-filters');
    if (filters) filters.toggleAttribute('inert', disabled);
  }
  /** 初回読込中のスケルトン（空に見えないようにする） */
  function renderSkeleton() {
    setHomeToolsDisabled(true);
    const main = $('main');
    if (main) main.setAttribute('aria-busy', 'true');
    $('#home-summary').textContent = '読み込み中…';
    renderChips(0, 0);
    $('#home-clear').classList.add('hidden');
    $('#home-empty').classList.add('hidden');
    $('#home-noresult').classList.add('hidden');
    const table = $('#home-table');
    const grid = $('#home-grid');
    $('#home-matrix').classList.add('hidden');
    if (homeView() !== 'grid') {
      grid.classList.add('hidden');
      table.classList.remove('hidden');
      table.innerHTML = Array.from({ length: 6 }, () => `
        <div class="hgroup skeleton-row">
          <div class="sk-thumb skeleton"></div>
          <div class="sk-lines"><div class="sk-line skeleton"></div><div class="sk-line short skeleton"></div></div>
        </div>`).join('');
    } else {
      table.classList.add('hidden');
      grid.classList.remove('hidden');
      grid.innerHTML = Array.from({ length: 8 }, () =>
        '<div class="photocard skeleton-card"><div class="skeleton sk-card-thumb"></div></div>').join('');
    }
  }
  /** メンバー選択は「実際に持っているメンバー」だけを並べる（所持数つき） */
  function fillOwnedMembers() {
    const sel = $('#home-member');
    const cur = sel.value;
    const stats = new Map();
    for (const h of collection.holdings) {
      if (!stats.has(h.member_name)) stats.set(h.member_name, { kinds: new Set(), qty: 0 });
      const s = stats.get(h.member_name);
      s.kinds.add(h.kind_name);
      s.qty += Number(h.quantity);
    }
    const owned = [...stats.keys()].sort((a, b) => a.localeCompare(b, 'ja'));
    sel.innerHTML = '<option value="">全員</option>' +
      owned.map(m => {
        const s = stats.get(m);
        return `<option value="${esc(m)}">${esc(m)}（${s.kinds.size}種別 / ${s.qty}枚）</option>`;
      }).join('');
    sel.value = owned.includes(cur) ? cur : '';
  }
  function homeView() {
    if (isDirectory) return 'table';
    const saved = storageGet('pv_home_view');
    return saved === 'grid' || (saved === 'matrix' && !photosOffline && browse !== 'kind') ? saved : 'table';
  }
  function compareHomeQuantity(a, b) { return $('#home-sort').value === 'quantity' ? Number(b) - Number(a) : 0; }
  function browseHref(axis, name) {
    const query = new URLSearchParams({ browse: axis });
    if (name) query.set('name', name);
    return 'home?' + query;
  }
  function addHref(values = {}) {
    const query = new URLSearchParams(values);
    if (pageName) query.set(browse === 'member' ? 'from_member' : 'from_kind', pageName);
    return query.size ? 'add?' + query : 'add';
  }
  function pageHoldings() {
    return pageName ? collection.holdings.filter(h => h[pageField] === pageName) : collection.holdings;
  }
  function imageRef(holding) { return holding.drive_file_id ? 'drive:' + holding.drive_file_id : null; }
  function canReadImage(ref) { return Boolean(ref) && hasPhotoDrive(); }
  function setKey(member, kind) { return JSON.stringify([member, kind]); }
  function groupKey(holding) { return setKey(holding.member_name, holding.kind_name); }
  const searchTextCache = new WeakMap();
  function holdingSearchText(h) {
    let text = searchTextCache.get(h);
    if (!text) {
      text = normalizeJa([h.member_name, h.kind_name, h.pose].join(' '));
      searchTextCache.set(h, text);
    }
    return text;
  }
  function baseFilteredHoldings() {
    const tokens = normalizeJa($('#home-search').value).split(/\s+/).filter(Boolean);
    const member = $('#home-member').value;
    const all = pageHoldings();
    const owned = member ? all.filter(h => h.member_name === member) : all;
    if (!tokens.length) return owned;
    // 検索したポーズ以外の所持枚数も表示し、未所持の表示と誤解されないようにする。
    const matches = new Set(owned.filter(h =>
      tokens.every(token => holdingSearchText(h).includes(token))
    ).map(groupKey));
    return owned.filter(h => matches.has(groupKey(h)));
  }
  function groupDuplicateCount(group) {
    return Object.values(group.poses).reduce((sum, pose) => sum + Math.max(0, pose.qty - 1), 0);
  }
  function groupComplete(g) {
    return !g.personalOnly && POSES.every(p => g.poses[p] && g.poses[p].qty > 0);
  }
  function groupNearComplete(g) {
    return !g.personalOnly && POSES.filter(p => g.poses[p]?.qty > 0).length === POSES.length - 1;
  }
  function filteredHoldings(list = baseFilteredHoldings(), groups = groupHoldings(list)) {
    if (completeFilter !== 'all' || $('#home-duplicates').checked) {
      const matchesProgress = g => {
        if (completeFilter === 'near') return groupNearComplete(g);
        if (completeFilter === 'all') return true;
        return groupComplete(g) === (completeFilter === 'complete');
      };
      const keys = new Set(groups
        .filter(g => matchesProgress(g) &&
          (!$('#home-duplicates').checked || groupDuplicateCount(g) > 0))
        .map(g => setKey(g.member, g.kind)));
      list = list.filter(h => keys.has(groupKey(h)));
    }
    return list;
  }
  function groupHoldings(list) {
    const map = new Map();
    for (const h of list) {
      const key = groupKey(h);
      if (!map.has(key)) map.set(key, { member: h.member_name, kind: h.kind_name, poses: Object.create(null), total: 0, thumbId: null, personalOnly: true });
      const g = map.get(key);
      if (!h.personal) g.personalOnly = false;
      const cur = g.poses[h.pose];
      if (!cur) g.poses[h.pose] = { qty: Number(h.quantity), holding: h, holdings: [h] };
      else {
        cur.qty += Number(h.quantity);
        cur.holdings.push(h);
        if (!imageRef(cur.holding) && imageRef(h)) cur.holding = h;
      }
      g.total += Number(h.quantity);
      if (!g.thumbId && imageRef(h)) g.thumbId = imageRef(h);
    }
    return [...map.values()].sort((a, b) =>
      compareHomeQuantity(a.total, b.total) || a.member.localeCompare(b.member, 'ja') || a.kind.localeCompare(b.kind, 'ja'));
  }
  /** サマリ・チップ・空表示だけを更新し、絞り込み後の一覧を返す */
  function updateHomeSummary() {
    const base = baseFilteredHoldings();
    const baseGroups = groupHoldings(base);
    const completeCount = baseGroups.filter(groupComplete).length;
    const incompleteCount = baseGroups.length - completeCount;
    const list = filteredHoldings(base, baseGroups);
    const listGroups = list === base ? baseGroups : groupHoldings(list);
    const listTotal = list.reduce((a, h) => a + Number(h.quantity), 0);
    const holdings = pageHoldings();
    const allGroups = holdings === base ? baseGroups : groupHoldings(holdings);
    const allTotal = holdings.reduce((a, h) => a + Number(h.quantity), 0);
    const advancedFilters = Boolean($('#home-member').value) || completeFilter !== 'all' || $('#home-duplicates').checked;
    const filtering = Boolean($('#home-search').value.trim()) || advancedFilters;
    $('#home-active-filters').classList.toggle('hidden', !advancedFilters);
    const nearCount = allGroups.filter(groupNearComplete).length;
    const allComplete = allGroups.filter(groupComplete).length;
    const allDuplicates = allGroups.reduce((sum, group) => sum + groupDuplicateCount(group), 0);
    $('#home-total').textContent = allTotal.toLocaleString('ja-JP');
    $('#home-total-near').textContent = nearCount.toLocaleString('ja-JP');
    $('#home-quick-near').disabled = !nearCount && completeFilter !== 'near';
    setPressed($('#home-quick-near'), completeFilter === 'near');
    $('#home-total-complete').textContent = allComplete.toLocaleString('ja-JP');
    $('#home-total-duplicates').textContent = allDuplicates.toLocaleString('ja-JP');
    $('#home-quick-complete').disabled = !allComplete && completeFilter !== 'complete';
    $('#home-quick-duplicates').disabled = !allDuplicates && !$('#home-duplicates').checked;
    setPressed($('#home-quick-complete'), completeFilter === 'complete');
    setPressed($('#home-quick-duplicates'), $('#home-duplicates').checked);
    const count = isDirectory ? new Set(list.map(h => h[pageField])).size : listGroups.length;
    const unit = isDirectory ? (browse === 'member' ? '人' : '種類') : 'セット';
    $('#home-summary').textContent = `${count} ${unit}` + (filtering ? ` · ${listTotal} 枚` : '');
    renderChips(completeCount, incompleteCount);
    $('#home-clear').classList.toggle('hidden', !filtering);
    $('#home-empty').classList.toggle('hidden', holdings.length > 0);
    // 1枚も無い間は、集計・検索・表示切り替えを出さずに始め方だけを見せる
    $('#view-home').classList.toggle('is-empty-collection', holdings.length === 0);
    $('#home-noresult').classList.toggle('hidden', !(holdings.length > 0 && list.length === 0));
    return { list, groups: listGroups };
  }
  function renderHome() {
    if (homeLoading) return;
    const { list, groups } = updateHomeSummary();
    const view = homeView();
    setPressed($('#view-btn-table'), view === 'table');
    setPressed($('#view-btn-grid'), view === 'grid');
    setPressed($('#view-btn-matrix'), view === 'matrix');
    $('#view-btn-matrix').disabled = photosOffline;
    $('#view-btn-matrix').title = photosOffline ? '所持表を開くには通信が必要です' : '';
    $('#home-table').classList.toggle('hidden', view !== 'table');
    $('#home-grid').classList.toggle('hidden', view !== 'grid');
    $('#home-matrix').classList.toggle('hidden', view !== 'matrix');
    $('#home-stats').classList.toggle('hidden', view === 'matrix');
    $('#home-filters').classList.toggle('hidden', view === 'matrix');
    $('#home-search').setAttribute('aria-label', view === 'matrix' ? '所持表を検索' : '所持写真を検索');
    const byMember = pageName && browse === 'member';
    $('#home-search').placeholder = view !== 'matrix' && matchMedia('(max-width: 375px)').matches ? '写真を検索'
      : view === 'matrix' || byMember ? '衣装・ポーズ'
      : pageName ? '名前・ポーズ' : '名前・衣装・ポーズ';
    if (view === 'matrix') {
      for (const selector of ['#home-clear', '#home-empty', '#home-noresult']) $(selector).classList.add('hidden');
      renderMatrix();
    } else if (view === 'table') {
      if (isDirectory) renderDirectory(groups);
      else renderTable(groups);
    } else renderGrid(list);
  }
  function setPressed(button, pressed) {
    button.classList.toggle('active', pressed);
    button.setAttribute('aria-pressed', pressed);
  }
  function renderChips(completeCount, incompleteCount) {
    const [complete, incomplete] = $$('#home-chips button');
    complete.textContent = 'コンプリート ' + completeCount + '件';
    incomplete.textContent = '未コンプリート ' + incompleteCount + '件';
    for (const button of [complete, incomplete]) setPressed(button, completeFilter === button.dataset.filter);
  }
  $('#home-chips').addEventListener('click', event => {
    const chip = event.target.closest('[data-filter]');
    if (!chip) return;
    completeFilter = completeFilter === chip.dataset.filter ? 'all' : chip.dataset.filter;
    renderHome();
  });
  function clearHomeFilters() {
    $('#home-search').value = '';
    if (homeView() === 'matrix') {
      $('#matrix-filter').value = 'all';
      renderMatrix();
      return;
    }
    $('#home-member').value = '';
    completeFilter = 'all';
    $('#home-duplicates').checked = false;
    renderHome();
  }
  /* 写真がある所持ポーズは、ポーズ名の下に写真を置き、大きな数字の代わりに右下のバッジで枚数を示す。
     クリックは #home-table に1つだけ付けた委譲で受ける（カードごとに付けない） */
  function posesHtml(g) {
    const poses = g.personalOnly ? Object.keys(g.poses) : [...new Set([...POSES, ...Object.keys(g.poses)])];
    return poses.map(p => {
      const e = g.poses[p];
      if (!e) return `<button type="button" class="hg-pose none" data-add-member="${esc(g.member)}" data-add-kind="${esc(g.kind)}" data-add-pose="${esc(p)}" aria-label="${esc(`${g.member}『${g.kind}』の${p}を追加`)}"><span>${esc(p)}</span><b>${photoIcons.markup('plus')}</b></button>`;
      const ref = imageRef(e.holding);
      const body = canReadImage(ref)
        ? `<span class="pose-photo" aria-hidden="true"><span class="pose-thumbnail" data-ref="${esc(ref)}"></span>${e.qty > 1 ? `<span class="pose-count-badge">×${e.qty}</span>` : ''}</span>`
        : `<b>${e.qty}</b>`;
      return `<button type="button" class="hg-pose${e.qty > 1 ? ' has-duplicates' : ''}" data-pose="${esc(p)}" aria-label="${esc(`${g.member}『${g.kind}』の${p} ${e.qty}枚`)}"><span>${esc(p)}</span>${body}</button>`;
    }).join('');
  }
  /** 描いた要素の中の写真枠（data-ref）にサムネイルを読み込む */
  function loadRefThumbs(root) {
    for (const el of root.querySelectorAll('[data-ref]')) loadThumb(el.dataset.ref, el);
  }
  let tableGroups = new Map();
  let gridHoldings = new Map();
  $('#home-table').addEventListener('click', event => {
    const btn = event.target.closest('.hg-pose');
    if (!btn) return;
    if (btn.dataset.addMember) {
      openCatalogPose(btn.dataset.addMember, btn.dataset.addKind, btn.dataset.addPose);
      return;
    }
    const entry = tableGroups.get(btn.closest('.hgroup')?.dataset.key)?.poses[btn.dataset.pose];
    if (entry) openDetail(entry);
  });
  $('#home-grid').addEventListener('click', event => {
    const card = event.target.closest('.photocard[data-holding-id]');
    const holding = card && gridHoldings.get(card.dataset.holdingId);
    if (holding) openDetail(holding);
  });
  const poseDialog = $('#pose-add');
  const poseForm = $('#pose-add-form');
  const poseFile = $('#pose-add-file');
  const poseSave = $('#pose-add-save');
  const poseClose = $('#pose-add-close');
  const poseError = $('#pose-add-error');
  const poseOwner = state.user.id;
  let poseAddition;
  // ポーズ追加の入力途中の内容も、下書きとして端末に自動保存する。
  const poseDraftKey = () => 'pose-add-draft:' + state.user.id;
  let poseRestoredFile = null;
  let poseDraftTimer = 0;
  async function savePoseDraft() {
    if (!poseAddition) return;
    const file = poseFile.files[0] || poseRestoredFile;
    const quantity = $('#pose-add-quantity').valueAsNumber || 1;
    try {
      if (quantity === 1 && !file) await idbDelete(poseDraftKey());
      else await idbSet(poseDraftKey(), { saved: Date.now(), ...poseAddition, quantity, file: file || null });
    } catch {}
    refreshDraftDot();
  }
  const queuePoseDraft = () => {
    clearTimeout(poseDraftTimer);
    poseDraftTimer = setTimeout(savePoseDraft, 700);
  };
  poseForm.addEventListener('input', queuePoseDraft);
  // 枚数は −／＋ でも変えられる（1〜999）
  poseForm.querySelectorAll('[data-pose-step]').forEach(button => button.addEventListener('click', () => {
    const input = $('#pose-add-quantity');
    input.value = String(Math.min(999, Math.max(1, (input.valueAsNumber || 1) + Number(button.dataset.poseStep))));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }));
  poseFile.addEventListener('change', () => { poseRestoredFile = null; queuePoseDraft(); });
  function openCatalogPose(member, kind, pose) {
    if (photosOffline || poseDialog.open) return;
    poseAddition = { member, kind, pose };
    poseRestoredFile = null;
    poseForm.reset();
    $('#pose-add-quantity').value = 1;
    $('#pose-add-label').textContent = [member, kind, pose].join(' ・ ');
    poseError.textContent = '';
    $('#pose-add-draft-status').textContent = '';
    poseDialog.setAttribute('tabindex', '-1');
    poseDialog.showModal();
    poseDialog.focus({ preventScroll: true });
    (async () => {
      try {
        const savedPose = await idbGet(poseDraftKey());
        if (!savedPose) return;
        if (savedPose.saved <= Date.now() - offlineLifetime) {
          await idbDelete(poseDraftKey()).catch(() => {});
          refreshDraftDot();
          return;
        }
        if (savedPose.member !== member || savedPose.kind !== kind || savedPose.pose !== pose) return;
        if (!poseDialog.open || poseAddition?.member !== member || poseAddition?.kind !== kind || poseAddition?.pose !== pose) return;
        $('#pose-add-quantity').value = savedPose.quantity || 1;
        poseRestoredFile = savedPose.file || null;
        syncFilePicker(poseFile, poseRestoredFile);
        $('#pose-add-draft-status').textContent = '下書きを復元しました。' + (poseRestoredFile ? '（選んだ画像も復元しました）' : '');
      } catch {}
    })();
  }
  const poseDirty = () => {
    if (!poseAddition) return false;
    const quantity = $('#pose-add-quantity').valueAsNumber || 1;
    return quantity !== 1 || Boolean(poseFile.files[0] || poseRestoredFile);
  };
  const requestPoseClose = async () => {
    if (poseSave.disabled) return;
    if (!poseDirty()) { poseDialog.close(); return; }
    const choice = await draftChoiceDialog('入力途中の内容があります。下書きを保存しますか？');
    if (choice === 'stay' || !poseDialog.open) return;
    if (choice === 'discard') {
      clearTimeout(poseDraftTimer);
      await idbDelete(poseDraftKey()).catch(() => {});
      refreshDraftDot();
    } else {
      await savePoseDraft();
    }
    poseDialog.close();
  };
  poseClose.addEventListener('click', requestPoseClose);
  poseDialog.addEventListener('cancel', event => {
    if (poseSave.disabled) { event.preventDefault(); return; }
    if (poseDirty()) { event.preventDefault(); requestPoseClose(); }
  });
  poseForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (poseSave.disabled || !poseAddition) return;
    const draft = poseAddition;
    const { member, kind, pose } = draft;
    const quantity = $('#pose-add-quantity').valueAsNumber;
    const file = poseFile.files[0] || poseRestoredFile;
    poseSave.disabled = poseClose.disabled = poseFile.disabled = true;
    poseError.textContent = '';
    try {
      const { groups } = await api('api/catalog.php?' + new URLSearchParams({ action: 'kind_members', kind }), { signal });
      const target = groups.find(group => group.member_name === member)?.poses.find(item => item.pose === pose);
      if (!target) {
        poseError.textContent = 'このポーズはカタログにありません。';
        return;
      }
      if (!active() || !poseDialog.open) return;
      let imageId;
      const labels = [member, kind, pose];
      const choices = file && await choosePhotoImages(
        (await api('api/holdings.php?action=list', { signal, cache: 'no-store' })).holdings,
        [{ id: 0, catalogId: target.catalog_id, key: photoPoseKey(...labels), label: labels.join(' ・ '), blob: file }], signal);
      if (!active() || !poseDialog.open || (file && !choices)) return;
      const choice = file && choices.get(0);
      if (choice) {
        if (!await requirePhotoDrive() || !active() || !poseDialog.open) return;
        if (draft.file !== file) {
          draft.file = file;
          draft.imageId = null;
          draft.uploaded = false;
        }
        if (!draft.uploaded) {
          await ensurePhotoScan();
          const blob = await storageBlobFromFile(file);
          if (photoUploads.available() && !draft.imageId) {
            clearTimeout(poseDraftTimer);
            await photoUploads.enqueue(poseOwner, { action: 'add', operation_id: uuid(), items: [{ catalog_id: target.catalog_id, quantity, ...choice }] },
              [{ index: 0, blob, name: [member, kind, pose].join('_') }], 'pose-add-draft:' + poseOwner);
            poseAddition = null;
            poseDialog.close();
            view.navigate('settings?uploads=1');
            return;
          }
          draft.imageId ||= await reserveDrivePhoto();
          await uploadDrivePhoto(draft.imageId, blob, [member, kind, pose].join('_'));
          draft.uploaded = true;
        }
        imageId = draft.imageId;
      }
      const item = { catalog_id: target.catalog_id, quantity, ...choice, ...(imageId ? { drive_file_id: imageId } : {}) };
      const signature = JSON.stringify(item);
      if (draft.signature !== signature) {
        draft.signature = signature;
        draft.operationId = uuid();
      }
      await api('api/holdings.php', {
        method: 'POST', signal, body: JSON.stringify({ action: 'add', operation_id: draft.operationId, items: [item] }),
      });
      clearTimeout(poseDraftTimer);
      poseAddition = null;
      await idbDelete('pose-add-draft:' + poseOwner).catch(() => {});
      refreshDraftDot();
      if (!active()) return;
      poseDialog.close();
      await loadHome();
      toast('コレクションに登録しました', 'success');
    } catch (error) {
      if (error.message === 'drive_required') setPhotoDriveConnected(false);
      poseError.textContent = friendlyError(error);
    } finally {
      poseSave.disabled = poseClose.disabled = poseFile.disabled = false;
    }
  });
  function hgroupHtml(g) {
    const memberLink = `<a href="${esc(browseHref('member', g.member))}">${esc(g.member)}</a>`;
    const kindLink = `<a href="${esc(browseHref('kind', g.kind))}">${esc(g.kind)}</a>`;
    const names = pageName
      ? `<div class="hg-member">${browse === 'member' ? kindLink : memberLink}</div>`
      : `<div class="hg-member">${memberLink}</div><div class="hg-kind">${kindLink}</div>`;
    return `<div class="hgroup" data-key="${esc(setKey(g.member, g.kind))}">
      <div class="hg-head">
        <div class="hg-names">${names}</div>
        <div class="hg-set-count">
          <span>${g.total}枚</span>
          ${setProgressHtml(g)}
        </div>
      </div>
      <div class="hg-poses">${posesHtml(g)}</div></div>`;
  }
  function setProgressHtml(group) {
    if (group.personalOnly) return '<span class="hg-progress">手入力</span>';
    const progress = POSES.filter(pose => group.poses[pose]?.qty > 0).length;
    return `<span class="hg-progress${progress === POSES.length ? ' is-complete' : ''}">${progress === POSES.length ? 'コンプ' : progress + '/' + POSES.length + ' ポーズ'}</span>`;
  }
  function renderTable(groups) {
    const wrap = $('#home-table');
    tableGroups = new Map(groups.map(g => [setKey(g.member, g.kind), g]));
    wrap.innerHTML = groups.map(hgroupHtml).join('');
    loadRefThumbs(wrap);
  }
  /** 写真が無い間の目印。メンバーは姓の1文字。衣装・シリーズは似た名前が並ぶので文字を出さない */
  function directoryInitial(title) {
    return browse === 'member' ? [...String(title).trim()][0] || '' : '';
  }
  function renderDirectory(groups) {
    const outer = new Map();
    for (const g of groups) {
      const key = browse === 'member' ? g.member : g.kind;
      if (!outer.has(key)) outer.set(key, { title: key, total: 0, sets: 0, thumbId: null });
      const o = outer.get(key);
      o.sets++;
      o.total += g.total;
      if (!o.thumbId && g.thumbId) o.thumbId = g.thumbId;
    }
    const rows = [...outer.values()].sort((a, b) => compareHomeQuantity(a.total, b.total) || a.title.localeCompare(b.title, 'ja'));
    const directory = document.createElement('ul');
    directory.className = 'collection-directory';
    for (const row of rows) {
      const item = document.createElement('li');
      item.innerHTML = `<a class="collection-directory-link" href="${esc(browseHref(browse, row.title))}">
        <span class="hg-thumb" aria-hidden="true"><span class="ph ph-initial">${esc(directoryInitial(row.title))}</span></span>
        <span class="collection-directory-name"><strong>${esc(row.title)}</strong><small>${row.sets} ${browse === 'member' ? '種類' : '人'} · ${row.total} 枚</small></span>
        ${photoIcons.markup('chevron-right')}
      </a>`;
      directory.append(item);
      if (row.thumbId) loadThumb(row.thumbId, item.querySelector('.hg-thumb'));
    }
    $('#home-table').replaceChildren(...(rows.length ? [directory] : []));
  }
  /* グリッド: 写真は実物と同じ縦横比で全体を見せ、2枚以上は右下に枚数を重ねる。
     写真が無い間はポーズ名を中央に、写真が出たら左上の札に出す。
     下はメンバー名と衣装名を1行ずつにして、カードの高さをそろえる。 */
  function renderGrid(list) {
    const grid = $('#home-grid');
    const sorted = [...list].sort((a, b) => compareHomeQuantity(a.quantity, b.quantity));
    gridHoldings = new Map(sorted.map(h => [String(h.id), h]));
    grid.innerHTML = sorted.map(h => {
      const qty = Number(h.quantity);
      const ref = imageRef(h);
      return `<button type="button" class="photocard" data-holding-id="${esc(h.id)}" aria-label="${esc(`${h.member_name} ${h.kind_name} ${h.pose} ${qty}枚`)}">
        <span class="thumb" aria-hidden="true"><span class="thumb-img"${canReadImage(ref) ? ` data-ref="${esc(ref)}"` : ''}><span class="ph">${esc(h.pose)}</span></span><span class="photocard-pose">${esc(h.pose)}</span>${qty > 1 ? `<span class="photocard-qty">×${qty}</span>` : ''}</span>
        <span class="meta" aria-hidden="true"><strong>${esc(h.member_name)}</strong><span>${esc(h.kind_name)}</span></span>
      </button>`;
    }).join('');
    loadRefThumbs(grid);
  }
  function loadMatrixData(url) {
    const request = { loading: true };
    api(url, { signal }).then(data => { request.data = data; })
      .catch(() => { request.failed = true; })
      .finally(() => {
        request.loading = false;
        if (active() && homeView() === 'matrix') renderMatrix();
      });
    return request;
  }
  function setMatrixStatus(message = '', retry = false) {
    const status = $('#matrix-status');
    status.textContent = message;
    status.classList.toggle('hidden', !message);
    $('#matrix-retry').classList.toggle('hidden', !retry);
  }
  function populateMatrixMembers(members) {
    const select = $('#matrix-member');
    const known = new Set(members.map(member => member.name));
    members = [...members, ...[...new Set(collection.holdings.filter(h => h.personal).map(h => h.member_name))]
      .filter(name => !known.has(name)).map(name => ({ name, graduated: 0, kana: '' }))];
    const names = JSON.stringify(members.map(member => member.name));
    if (matrixOptionNames !== names) {
      matrixOptionNames = names;
      select.replaceChildren(new Option('メンバーを選ぶ', ''));
      for (const member of [...members].sort((a, b) =>
        (a.graduated - b.graduated) || (a.kana || a.name).localeCompare(b.kana || b.name, 'ja'))) {
        select.add(new Option(member.name, member.name));
      }
    }
    if (matrixMember && !members.some(member => member.name === matrixMember)) matrixMember = '';
    select.value = matrixMember;
  }
  function renderMatrix() {
    const result = $('#matrix-result');
    const filter = $('#matrix-filter').value;
    $('#home-clear').classList.toggle('hidden', filter === 'all' && !$('#home-search').value.trim());
    for (const image of result.querySelectorAll('[data-thumb-id]')) thumbObserver.unobserve(image);
    $('#home-summary').textContent = '';
    $('#matrix-progress').classList.add('hidden');
    if (!pageName && (!matrixMembers || matrixMembers.loading || matrixMembers.failed)) {
      matrixMembers ||= loadMatrixData('api/catalog.php?action=members');
      result.replaceChildren();
      setMatrixStatus(matrixMembers.failed ? 'メンバーを読み込めませんでした。' : 'メンバーを読み込んでいます…', matrixMembers.failed);
      return;
    }
    if (!pageName) populateMatrixMembers(matrixMembers.data.members);
    if (!pageName && !matrixMember) {
      // 選ぶまで空のままにせず、いちばん多く持っているメンバーの表から見せる
      const select = $('#matrix-member');
      const choices = new Set([...select.options].map(option => option.value).filter(Boolean));
      const counts = new Map();
      for (const h of collection.holdings) {
        if (choices.has(h.member_name)) counts.set(h.member_name, (counts.get(h.member_name) || 0) + Number(h.quantity));
      }
      const top = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (top) select.value = matrixMember = top;
    }
    if (!matrixMember) {
      result.replaceChildren();
      setMatrixStatus('メンバーを選ぶと、衣装ごとの所持状況が表示されます。');
      return;
    }
    if (!memberCatalogs.has(matrixMember)) {
      memberCatalogs.set(matrixMember, loadMatrixData('api/catalog.php?action=member_kinds&member=' + encodeURIComponent(matrixMember)));
    }
    const catalog = memberCatalogs.get(matrixMember);
    if (catalog.loading || catalog.failed) {
      result.replaceChildren();
      setMatrixStatus(catalog.failed ? '衣装を読み込めませんでした。' : '衣装を読み込んでいます…', catalog.failed);
      return;
    }
    const owned = new Map(groupHoldings(collection.holdings.filter(photo => photo.member_name === matrixMember)).map(group => [group.kind, group]));
    const knownGroups = catalog.data.groups;
    const knownKinds = new Set(knownGroups.map(group => group.kind_name));
    const personalGroups = [...owned.values()].filter(group => !knownKinds.has(group.kind)).map(group => ({
      kind_name: group.kind, personal: true, poses: Object.keys(group.poses).map(pose => ({ pose })),
    }));
    const allGroups = [...knownGroups.map(group => {
      const registered = new Set(group.poses.map(card => card.pose));
      const additional = Object.keys(owned.get(group.kind_name)?.poses || {}).filter(pose => !registered.has(pose));
      return { ...group, poses: [...group.poses, ...additional.map(pose => ({ pose }))] };
    }), ...personalGroups];
    const columns = [...new Set([...POSES, ...allGroups.flatMap(group => group.poses.map(card => card.pose))])];
    const possible = knownGroups.reduce((sum, group) => sum + group.poses.length, 0);
    const activeCounts = knownGroups.map(group => group.poses.filter(card => owned.get(group.kind_name)?.poses[card.pose]?.qty > 0).length);
    if (possible) {
      const collected = activeCounts.reduce((sum, count) => sum + count, 0);
      const completed = knownGroups.filter((group, index) => activeCounts[index] === group.poses.length).length;
      $('#matrix-collected').textContent = `${collected} / ${possible} ポーズ`;
      $('#matrix-complete').textContent = `コンプ ${completed} / ${knownGroups.length} 衣装`;
      $('#matrix-progress-bar').max = possible;
      $('#matrix-progress-bar').value = collected;
      $('#matrix-progress').classList.remove('hidden');
    }
    const query = normalizeJa($('#home-search').value).trim().split(/\s+/).filter(Boolean);
    const rows = allGroups.map(group => {
      const holding = owned.get(group.kind_name);
      const totalOwned = group.poses.filter(card => holding?.poses[card.pose]?.qty > 0).length;
      return { group, holding, totalOwned };
    });
    // 持っているポーズの数で並べ替える（同じ数ならカタログの順のまま）
    const sort = $('#matrix-sort').value;
    if (sort !== 'catalog') {
      const direction = sort === 'owned-last' ? 1 : -1;
      rows.sort((a, b) => direction * (a.totalOwned - b.totalOwned));
    }
    const visibleRows = rows.filter(({ group, holding, totalOwned }) => {
      const haystack = normalizeJa([matrixMember, group.kind_name, ...group.poses.map(card => card.pose)].join(' '));
      if (!query.every(term => haystack.includes(term))) return false;
      if (filter === 'duplicates') return holding && groupDuplicateCount(holding) > 0;
      if (filter === 'near') return !group.personal && totalOwned > 0 && group.poses.length - totalOwned === 1;
      if (filter === 'missing') return totalOwned < group.poses.length;
      if (filter === 'none') return totalOwned === 0;
      if (filter === 'complete') return totalOwned === group.poses.length;
      return true;
    });
    $('#home-summary').textContent = `${visibleRows.length} 衣装`;
    if (!visibleRows.length) {
      result.replaceChildren();
      setMatrixStatus('条件に合う衣装がありません。');
      return;
    }
    setMatrixStatus();
    result.innerHTML = `
      <div class="matrix-scroll" role="region" aria-label="ポーズ別の所持状況" ${columns.length > POSES.length ? 'tabindex="0"' : ''}>
        <table class="pose-matrix" style="--pose-columns: ${columns.length}">
          <caption class="matrix-caption">${esc(matrixMember)}の衣装ごとの所持状況</caption>
          <colgroup><col>${columns.map(() => '<col class="matrix-pose-col">').join('')}</colgroup>
          <thead><tr><th scope="col">生写真名</th>${columns.map(pose => `<th scope="col">${esc(pose)}</th>`).join('')}</tr></thead>
          <tbody>${visibleRows.map(({ group, holding }) => matrixRow(group, holding, columns)).join('')}</tbody>
        </table>
      </div>`;
    const renderedRows = result.querySelectorAll('tbody tr');
    visibleRows.forEach(({ holding }, index) => {
      if (holding?.thumbId) loadThumb(holding.thumbId, renderedRows[index].querySelector('.hg-thumb'));
    });
  }
  function matrixRow(group, holding, columns) {
    const available = new Set(group.poses.map(card => card.pose));
    const cells = columns.map(pose => {
      const entry = holding?.poses[pose];
      if (entry?.qty > 0) return `<td><button class="matrix-cell" type="button" data-visit-pose="${esc(pose)}" aria-label="${esc(`${group.kind_name} ${pose} ${entry.qty}枚の詳細`)}"><span class="matrix-qty">${entry.qty}<small>枚</small></span></button></td>`;
      if (!available.has(pose)) return '<td><span class="matrix-na" aria-hidden="true">—</span><span class="matrix-caption">設定なし</span></td>';
      return `<td><button class="matrix-cell is-missing" type="button" data-add-pose="${esc(pose)}" aria-label="${esc(`${group.kind_name} ${pose}は未所持。登録する`)}">未所持</button></td>`;
    }).join('');
    return `<tr data-kind="${esc(group.kind_name)}"><th scope="row"><div class="matrix-name">
      ${holding?.thumbId && canReadImage(holding.thumbId) ? '<span class="hg-thumb" aria-hidden="true"></span>' : ''}
      <span>${esc(group.kind_name)}${group.personal ? '<small class="matrix-personal">手入力</small>' : ''}</span>
    </div></th>${cells}</tr>`;
  }
  $('#matrix-member').addEventListener('change', event => {
    matrixMember = event.currentTarget.value;
    storageSet('pv_home_matrix_member', matrixMember);
    renderMatrix();
  });
  $('#matrix-filter').addEventListener('change', renderMatrix);
  $('#matrix-sort').value = ['owned-first', 'owned-last'].includes(storageGet('pv_home_matrix_sort')) ? storageGet('pv_home_matrix_sort') : 'catalog';
  $('#matrix-sort').addEventListener('change', event => {
    storageSet('pv_home_matrix_sort', event.currentTarget.value);
    renderMatrix();
  });
  $('#matrix-retry').addEventListener('click', () => {
    if (matrixMembers?.failed) matrixMembers = null;
    else memberCatalogs.delete(matrixMember);
    renderMatrix();
  });
  $('#matrix-result').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { kind } = button.closest('tr').dataset;
    if (button.dataset.addPose) openCatalogPose(matrixMember, kind, button.dataset.addPose);
    else {
      const group = groupHoldings(collection.holdings.filter(photo => photo.member_name === matrixMember && photo.kind_name === kind))[0];
      if (group?.poses[button.dataset.visitPose]) openDetail(group.poses[button.dataset.visitPose]);
    }
  });
  for (const progress of ['complete', 'near']) {
    $('#home-quick-' + progress).addEventListener('click', () => {
      completeFilter = completeFilter === progress ? 'all' : progress;
      renderHome();
    });
  }
  $('#home-quick-duplicates').addEventListener('click', () => {
    const filter = $('#home-duplicates');
    filter.checked = !filter.checked;
    renderHome();
  });
  $('#home-sort').value = storageGet('pv_home_sort') === 'quantity' ? 'quantity' : 'name';
  $('#home-sort').addEventListener('change', event => {
    storageSet('pv_home_sort', event.target.value);
    renderHome();
  });
  $('#home-duplicates').addEventListener('change', renderHome);
  let homeSearchTimer;
  bindSearchInput($('#home-search'), () => {
    clearTimeout(homeSearchTimer);
    homeSearchTimer = setTimeout(renderHome, 120);
  });
  $('#home-member').addEventListener('change', renderHome);
  $('#home-clear').addEventListener('click', clearHomeFilters);
  $('#home-noresult-clear').addEventListener('click', clearHomeFilters);
  $('#view-btn-table').addEventListener('click', () => { storageSet('pv_home_view', 'table'); renderHome(); });
  $('#view-btn-grid').addEventListener('click', () => { storageSet('pv_home_view', 'grid'); renderHome(); });
  $('#view-btn-matrix').addEventListener('click', () => {
    if (!pageName) {
      matrixMember = $('#home-member').value || matrixMember;
      storageSet('pv_home_matrix_member', matrixMember);
    }
    storageSet('pv_home_view', 'matrix');
    renderHome();
  });
  $('#home-view-toggle').classList.toggle('hidden', isDirectory);
  $('#view-btn-matrix').classList.toggle('hidden', browse === 'kind');
  $('#matrix-member-field').classList.toggle('hidden', Boolean(pageName));
  $('#home-member-field').classList.toggle('hidden', browse === 'member');
  $('#home-browse').classList.toggle('hidden', Boolean(pageName));
  $('#home-browse a[data-browse="' + browse + '"]').setAttribute('aria-current', 'page');
  if (pageName) {
    $('#home-title').textContent = pageName;
    document.title = pageName + ' | 櫻フォト';
    const back = $('#home-browse-back');
    back.href = browseHref(browse);
    back.querySelector('span').textContent = browseLabel;
    back.classList.remove('hidden');
    $('#home-empty-add').href = addHref({ mode: 'manual' });
  }

  /* ============ サムネイル ============
     画面に近づいたものから取得する（同時 THUMB_CONCURRENCY 件まで）。
     取得済みは drive.js の共有キャッシュから即座に出すので、一覧へ戻っても取り直さない。 */
  const thumbObserver = new IntersectionObserver(entries => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      thumbObserver.unobserve(en.target);
      const id = en.target.dataset.thumbId;
      if (id) enqueueThumb(id, en.target);
    }
  }, { rootMargin: '320px 0px' });
  let thumbActive = 0;
  const thumbQueue = [];
  function enqueueThumb(imageId, el) {
    thumbQueue.push({ imageId, el });
    pumpThumbQueue();
  }
  /* 次に取るものを選ぶ。検索などで描き直して外れた要素の分は取らず、
     いま画面に見えている要素を先にする（速くスクロールしたとき、通り過ぎた分を後回しにする）。 */
  function nextThumbJob() {
    for (let i = thumbQueue.length - 1; i >= 0; i--) {
      if (!thumbQueue[i].el.isConnected) thumbQueue.splice(i, 1);
    }
    if (!thumbQueue.length) return null;
    const bottom = window.innerHeight;
    const visible = thumbQueue.findIndex(job => {
      const rect = job.el.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > 0 && rect.top < bottom;
    });
    return thumbQueue.splice(Math.max(visible, 0), 1)[0];
  }
  function pumpThumbQueue() {
    while (thumbActive < THUMB_CONCURRENCY) {
      const job = nextThumbJob();
      if (!job) return;
      thumbActive++;
      runThumb(job.imageId, job.el).finally(() => { thumbActive--; pumpThumbQueue(); });
    }
  }
  function thumbSize(el) {
    if (el.classList.contains('hg-thumb')) return el.closest('.collection-directory') ? [62, 86] : [46, 64];
    if (el.classList.contains('detail-thumb-img')) return [56, 80];
    return [356, 508];
  }
  function setThumbImg(el, url, imageId, fresh = false) {
    const [w, h] = thumbSize(el);
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.width = w;
    img.height = h;
    if (fresh) img.className = 'thumb-in';
    // 表示できることを確認してから代替表示（メンバー名・ポーズ名など）と入れ替える。
    // 先に入れ替えると、壊れた画像では壊れた画像アイコンだけが残り、名前も消える。
    // decode() で復号を描画の外で済ませてから差し込み、スクロール中のカクつきを避ける。
    img.src = url;
    const ready = typeof img.decode === 'function'
      ? img.decode()
      : new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
    return ready.then(() => {
      if (el.isConnected) el.replaceChildren(img);
    }, () => {
      // 壊れた画像の URL を覚えたままにすると、再描画しても同じ壊れた画像を出し続ける。
      // 覚えた分を捨て、次回の描画で取得し直せるようにする（その場では再試行しない）。
      if (imageId) forgetPhotoThumb(imageId.slice(6), url);
      const ph = el.querySelector('.ph');
      if (ph && ph.textContent === '読み込み中…') ph.textContent = '表示できません';
    });
  }
  function loadThumb(imageId, thumbEl) {
    if (!thumbEl || !canReadImage(imageId)) return;
    const cached = cachedPhotoThumb(imageId.slice(6));
    if (cached) { setThumbImg(thumbEl, cached, imageId); return; }
    thumbEl.dataset.thumbId = imageId;
    thumbObserver.observe(thumbEl);
  }
  /* 外した・削除した写真のサムネイルを共有キャッシュから捨てる */
  function revokeThumb(imageId) {
    if (!imageId) return;
    const id = imageId.slice(6);
    const url = cachedPhotoThumb(id);
    if (url) forgetPhotoThumb(id, url);
  }
  async function runThumb(imageId, thumbEl) {
    try {
      const url = await loadPhotoThumb(imageId.slice(6));
      if (!active() || !thumbEl.isConnected) return;
      await setThumbImg(thumbEl, url, imageId, true);
    } catch { /* サムネイルなし表示のまま */ }
  }
  async function fetchFullImage(imageId) {
    const blob = await fetchDrivePhoto(imageId.slice(6));
    return { blob, ext: blob.type === 'image/webp' ? 'webp' : blob.type === 'image/png' ? 'png' : 'jpg' };
  }

  /* ============ 詳細 ============ */
  const detailState = { imgToken: 0, fullUrl: null };
  function revokeDetailUrl() {
    if (detailState.fullUrl) {
      try { URL.revokeObjectURL(detailState.fullUrl); } catch {}
      detailState.fullUrl = null;
    }
  }
  function detailMeta(h) {
    $('#detail-member').textContent = h.member_name;
    $('#detail-kind').textContent = h.kind_name;
    $('#detail-pose').textContent = h.pose;
  }
  const transferForm = $('#detail-transfer-form');
  const transferQty = $('#detail-transfer-qty');
  const transferButton = $('#detail-trade');
  const transferStatus = $('#detail-transfer-state');
  const transferKey = 'pv_trade_draft_' + state.user?.id;
  const skipLastKey = 'trade-skip-last:' + state.user?.id;
  function showTransferForm(open) {
    transferForm.classList.toggle('hidden', !open);
    transferButton.classList.toggle('hidden', open);
    transferButton.setAttribute('aria-expanded', String(open));
    if (open) requestAnimationFrame(() => {
      if (!transferForm.classList.contains('hidden')) transferForm.scrollIntoView({ block: 'nearest' });
    });
  }
  function transferTarget(d) {
    return d.holdings.find(h => !h.personal && Number(h.catalog_id) > 0);
  }
  function transferOwned(d, id) {
    return d.holdings.reduce((sum, h) => sum + (!h.personal && Number(h.catalog_id) === id ? Number(h.quantity) : 0), 0);
  }
  function transferDraft(own) {
    const token = own?.token || '';
    const revision = own?.revision || 0;
    let saved;
    try { saved = JSON.parse(storageGet(transferKey) || 'null'); } catch { /* Start with the published list. */ }
    if (Array.isArray(saved?.give) && Array.isArray(saved.want) && saved.token === token && saved.revision === revision) return saved;
    const pairs = cards => (cards || []).map(card => [Number(card.catalog_id), card]);
    return { token, revision, fields: {}, give: pairs(own?.give), want: pairs(own?.want) };
  }
  let transferAmount = 1;
  let transferLimit = 0;
  let availableForDraft = 0;
  function validTransfer() {
    return Number.isInteger(transferAmount) && transferAmount >= 1 && transferAmount <= transferLimit;
  }
  function updateTransferButtons(quantity = transferAmount) {
    transferAmount = Math.max(1, Math.min(transferLimit, quantity));
    transferQty.textContent = transferAmount;
    transferQty.setAttribute('aria-label', '追加する枚数 ' + transferAmount + '枚。テンキーで変更');
    transferQty.disabled = transferLimit < 1;
    $('#detail-transfer-minus').disabled = transferAmount <= 1;
    $('#detail-transfer-plus').disabled = transferAmount >= transferLimit;
    $('#detail-transfer-left').textContent = '手元に残る ' + Math.max(0, availableForDraft - transferAmount) + '枚';
    const spares = availableForDraft - 1;
    $('#detail-transfer-spares').classList.toggle('hidden', spares <= 0 || spares > transferLimit || spares === transferAmount);
    $('#detail-transfer-spares').textContent = '1枚残して譲る（' + spares + '枚）';
    $('#detail-transfer-save').disabled = !validTransfer() || transferButton.disabled;
    $('#detail-transfer-save').textContent = transferAmount + '枚追加';
  }
  function renderTransfer(d) {
    if (collection.detail !== d) return;
    const card = transferTarget(d);
    $('#detail-transfer').classList.toggle('hidden', !card || !state.user);
    if (!card || !state.user || !d.transfer) return;
    const id = Number(card.catalog_id);
    const give = new Map(d.transfer.give);
    const count = Number(give.get(id)?.quantity || 0);
    const listed = Number(d.own?.give.find(item => Number(item.catalog_id) === id)?.quantity || 0);
    const owned = transferOwned(d, id);
    const left = Math.min(99, owned) - count;
    const reason = new Map(d.transfer.want).has(id) ? '「欲しい写真」に入っています。'
      : !count && give.size >= 30 ? '譲るリストは30種までです。'
      : left < 0 ? '所持枚数を超えています。募集を編集してください。' : '';
    transferStatus.textContent = [
      count ? `${count}枚が譲るリストに入っています。` : '',
      listed !== count ? `下書き${count}枚・現在の募集${listed}枚` : '', reason,
    ].filter(Boolean).join(' ');
    transferButton.disabled = left <= 0 || !!reason;
    availableForDraft = owned - count;
    transferLimit = Math.max(0, left);
    $('#detail-transfer-view').classList.toggle('hidden', !count);
    if (transferButton.disabled) showTransferForm(false);
    updateTransferButtons();
  }
  async function loadTransfer(d) {
    showTransferForm(false);
    transferButton.disabled = true;
    transferStatus.textContent = '';
    $('#detail-transfer-view').classList.add('hidden');
    if (!transferTarget(d) || !state.user || photosOffline) return;
    try {
      const { own } = await api('api/trade.php?action=own_items', { signal, cache: 'no-store' });
      if (!active() || collection.detail !== d) return;
      d.own = own;
      d.transfer = transferDraft(own);
      renderTransfer(d);
    } catch {
      if (collection.detail === d) {
        transferStatus.textContent = '譲るリストを取得できませんでした。タップして再試行できます。';
        transferButton.disabled = false;
      }
    }
  }
  transferButton.addEventListener('click', () => {
    const d = collection.detail;
    if (!d) return;
    if (!d.transfer) { loadTransfer(d); return; }
    updateTransferButtons(1);
    showTransferForm(true);
  });
  transferQty.addEventListener('click', () => {
    if (transferLimit) openTenkey(transferAmount, updateTransferButtons, 1, transferLimit);
  });
  $('#detail-transfer-spares').addEventListener('click', () => updateTransferButtons(availableForDraft - 1));
  for (const [id, delta] of [['minus', -1], ['plus', 1]]) {
    $('#detail-transfer-' + id).addEventListener('click', () => updateTransferButtons(transferAmount + delta));
  }
  $('#detail-transfer-cancel').addEventListener('click', () => { showTransferForm(false); transferButton.focus(); });
  transferForm.addEventListener('submit', async event => {
    event.preventDefault();
    const d = collection.detail;
    if (!d?.transfer || qtyConfirming || detailDeleting || transferButton.disabled || !validTransfer()) return;
    const card = transferTarget(d);
    const id = Number(card.catalog_id);
    const { member_name, kind_name, pose } = card;
    const quantity = transferAmount;
    const give = new Map(d.transfer.give);
    const total = Number(give.get(id)?.quantity || 0) + quantity;
    const owned = transferOwned(d, id);
    if (total === owned && storageGet(skipLastKey) !== '1' && !await confirmDialog('最後の1枚まで譲るリストに追加しますか？', {
      okLabel: '追加する', danger: false, rememberLabel: '今後は表示しない', onRemember: () => storageSet(skipLastKey, '1'),
    })) return;
    if (!active() || collection.detail !== d || !validTransfer()) return;
    if (JSON.stringify(transferDraft(d.own)) !== JSON.stringify(d.transfer)) {
      await loadTransfer(d);
      toast('下書きが変更されました。枚数を確認してください。');
      return;
    }
    give.set(id, { catalog_id: id, member_name, kind_name, pose, quantity: total, fromCollection: true });
    d.transfer = { ...d.transfer, give: [...give], step: 1 };
    const saved = storageSet(transferKey, JSON.stringify(d.transfer));
    showTransferForm(false);
    renderTransfer(d);
    toast(saved ? '募集の下書きに' + quantity + '枚追加しました' : 'このタブの下書きに追加しました。端末には保存できませんでした。', saved ? 'success' : 'error');
    if (!transferButton.disabled) transferButton.focus();
  });
  async function openDetail(entry) {
    const source = (entry && Array.isArray(entry.holdings)) ? entry.holdings[0] : entry;
    if (!source) return;
    const holdings = collection.holdings.filter(row => groupKey(row) === groupKey(source) && row.pose === source.pose);
    const selected = holdings.find(h => imageRef(h)) || holdings[0];
    if (!selected) return;
    detailState.opener = document.activeElement;
    collection.detail = { holdings, holding: selected, qty: 0 };
    loadTransfer(collection.detail);
    detailMeta(selected);
    $('#detail-modal').classList.remove('hidden');
    $('#detail-modal .modal-body').scrollTop = 0;
    setDetailInert(true);
    $('#detail-modal .modal-body').focus({ preventScroll: true });
    updateDetailCounts();
    renderDetailThumbs();
    await setDetailImage(selected);
  }
  function updateDetailCounts() {
    const d = collection.detail;
    if (!d || !d.holding) return;
    const total = d.holdings.reduce((a, h) => a + Number(h.quantity), 0);
    d.qty = total;
    $('#dq-num').textContent = total;
    $('#dq-num').setAttribute('aria-label', '所持枚数 ' + total + '枚、枚数を入力');
    $('#detail-qty-label').textContent = '所持枚数';
    renderAcquired(d);
    renderTransfer(d);
  }
  /* 取得日（このポーズを最初に手に入れた日）。同じポーズに複数行あるときは一番早い日を出す。 */
  function localYmd(date = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
  }
  function renderAcquired(d) {
    const input = $('#detail-acquired');
    const dates = d.holdings.map(row => row.acquired_on).filter(Boolean).sort();
    input.value = dates[0] || '';
    $('#detail-date-text').textContent = input.value ? input.value.replaceAll('-', '/') : '日付を選ぶ';
    input.max = localYmd();
    input.disabled = photosOffline || acquiredSaving;
  }
  let acquiredSaving = false;
  $('#detail-acquired').addEventListener('click', event => {
    try { event.currentTarget.showPicker?.(); } catch { /* Keep the native date control. */ }
  });
  $('#detail-acquired').addEventListener('change', async event => {
    const input = event.currentTarget;
    const detail = collection.detail;
    if (!detail?.holding || acquiredSaving) return;
    const date = input.value;
    const previous = detail.holdings.map(row => row.acquired_on).filter(Boolean).sort()[0] || '';
    if (!date || date === previous) { input.value = previous; return; }
    if (date > localYmd()) { input.value = previous; toast('今日より後の日付は選べません', 'error'); return; }
    acquiredSaving = true;
    input.disabled = true;
    try {
      const catalogId = detail.holding.catalog_id;
      // カタログの写真は同じ写真の行をまとめて、手入力の写真は行ごとに更新する
      const targets = catalogId ? [{ catalog_id: catalogId }] : detail.holdings.map(row => ({ id: row.id }));
      for (const target of targets) {
        await api('api/holdings.php', { method: 'POST', body: JSON.stringify({ action: 'acquired', date, ...target }) });
      }
      const ids = new Set(detail.holdings.map(row => row.id));
      for (const row of collection.holdings) if (ids.has(row.id) || (catalogId && row.catalog_id === catalogId)) row.acquired_on = date;
      for (const row of detail.holdings) row.acquired_on = date;
      if (active()) toast('取得日を更新しました', 'success');
    } catch (err) {
      if (collection.detail === detail) input.value = previous;
      toast(err.data?.error === 'invalid_acquired_date' ? '2000年以降、今日までの日付を選んでください' : friendlyError(err), 'error');
    } finally {
      acquiredSaving = false;
      if (collection.detail === detail) renderAcquired(detail);
    }
  });
  function renderDetailThumbs() {
    const d = collection.detail;
    if (!d) return;
    const wrap = $('#detail-images-wrap');
    const box = $('#detail-images');
    const imageCount = d.holdings.filter(h => imageRef(h)).length;
    if (!imageCount || (imageCount === 1 && imageRef(d.holding))) {
      wrap.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    $('#detail-images-label').textContent = `このポーズの写真 ${imageCount}件`;
    box.innerHTML = '';
    d.holdings.forEach((h, i) => {
      if (!imageRef(h)) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'detail-thumb' + (h === d.holding ? ' active' : '');
      btn.dataset.index = i;
      btn.setAttribute('aria-label', `${h.member_name} ${h.pose} ${i + 1}枚目`);
      const holder = document.createElement('div');
      holder.className = 'detail-thumb-img';
      holder.innerHTML = imageRef(h)
        ? '<span class="ph">' + (canReadImage(imageRef(h)) ? '読み込み中…' : 'Drive未接続') + '</span>'
        : `<span class="ph">${esc(h.member_name)}<br>${esc(h.pose)}</span>`;
      btn.appendChild(holder);
      btn.addEventListener('click', () => selectDetailHolding(i));
      box.appendChild(btn);
      loadThumb(imageRef(h), holder);
    });
  }
  async function selectDetailHolding(i) {
    const d = collection.detail;
    if (!d) return;
    const h = d.holdings[i];
    if (!h) return;
    d.holding = h;
    detailMeta(h);
    updateDetailCounts();
    $$('#detail-images .detail-thumb').forEach(btn => btn.classList.toggle('active', Number(btn.dataset.index) === i));
    await setDetailImage(h);
  }
  async function setDetailImage(h) {
    if (h) {
      $('#detail-add-copy').href = addHref(h.personal ? {
        mode: 'personal', member_name: h.member_name, kind_name: h.kind_name, pose: h.pose,
      } : { member: h.member_name, kind: h.kind_name, pose: h.pose });
      $('#detail-attach').href = addHref({ attach: h.id });
      $('#detail-attach').classList.toggle('hidden', collection.detail.holdings.some(entry => imageRef(entry)));
      $('#detail-connect').classList.toggle('hidden', !h.drive_file_id || hasPhotoDrive());
      $('#btn-detach').classList.toggle('hidden', !imageRef(h));
      $('#btn-export').classList.toggle('hidden', !canReadImage(imageRef(h)));
      $('#btn-delete-all').classList.toggle('hidden', collection.detail.holdings.length < 2);
    }
    const img = $('#detail-img');
    const wrap = $('#detail-img-wrap');
    const token = ++detailState.imgToken;
    revokeDetailUrl();
    img.removeAttribute('src');
    img.style.visibility = 'hidden';
    if (!h || !canReadImage(imageRef(h))) {
      wrap.classList.add('hidden');
      wrap.classList.remove('skeleton');
      return;
    }
    wrap.classList.remove('hidden');
    img.onload = img.onerror = null;
    // 一覧で取得済みの縮小画像があれば先に出し、原寸が届いたら差し替える（開いた直後から写真が見える）。
    const preview = cachedPhotoThumb(imageRef(h).slice(6));
    if (preview) {
      img.src = preview;
      img.style.visibility = '';
      wrap.classList.remove('skeleton');
    } else wrap.classList.add('skeleton');
    const failed = () => {
      if (token !== detailState.imgToken) return;
      revokeDetailUrl();
      if (preview) {
        if (img.getAttribute('src') !== preview) img.src = preview;
        return;
      }
      wrap.classList.add('hidden');
      wrap.classList.remove('skeleton');
      if (h.drive_file_id) $('#detail-connect').classList.toggle('hidden', hasPhotoDrive());
    };
    try {
      const { blob } = await fetchFullImage(imageRef(h));
      if (token !== detailState.imgToken) return;
      const url = URL.createObjectURL(blob);
      detailState.fullUrl = url;
      img.onload = () => {
        if (token !== detailState.imgToken) return;
        img.style.visibility = '';
        wrap.classList.remove('skeleton');
      };
      img.onerror = failed;
      img.src = url;
    } catch {
      failed();
    }
  }
  function setDetailInert(inert) {
    if (active()) document.querySelectorAll('.app-header, .tabbar, #app-view main').forEach(el => { el.inert = inert; });
  }
  function closeDetail() {
    $('#detail-modal').classList.add('hidden');
    setDetailInert(false);
    detailState.opener?.focus({ preventScroll: true });
    detailState.opener = null;
    collection.detail = null;
    detailState.imgToken++;
    revokeDetailUrl();
    const img = $('#detail-img');
    img.removeAttribute('src');
  }
  $('#detail-img-wrap').addEventListener('click', () => {
    const image = $('#detail-img');
    if (!image.naturalWidth || !image.getAttribute('src')) return;
    $('#detail-zoom-img').src = image.src;
    $('#detail-zoom').setAttribute('tabindex', '-1');
    $('#detail-zoom').showModal();
    $('#detail-zoom').focus({ preventScroll: true });
  });
  $('#detail-zoom-close').addEventListener('click', () => $('#detail-zoom').close());
  $('#detail-zoom').addEventListener('close', () => $('#detail-zoom-img').removeAttribute('src'));
  $('#detail-close').addEventListener('click', closeDetail);
  $('#detail-connect').addEventListener('click', () => showPhotoDrivePrompt());
  document.addEventListener('photo-drive-change', () => {
    clearPhotoThumbs();
    renderHome();
    if (collection.detail) {
      renderDetailThumbs();
      setDetailImage(collection.detail.holding);
    }
  }, { signal });
  $('#detail-modal').addEventListener('click', event => {
    if (event.target === event.currentTarget) closeDetail();
  });
  $('#detail-modal').addEventListener('keydown', event => {
    if (event.key === 'Escape' && !document.querySelector('dialog[open].confirm-dialog-native, dialog[open]#tenkey')) closeDetail();
  });
  $('#dq-plus').addEventListener('click', () => { if (collection.detail) setDetailQty(collection.detail.qty + 1); });
  $('#dq-minus').addEventListener('click', () => { if (collection.detail) setDetailQty(collection.detail.qty - 1); });
  $('#dq-num').addEventListener('click', () => { if (collection.detail) openTenkey(collection.detail.qty, v => setDetailQty(v)); });
  let qtyConfirming = false;
  /* ポーズ単位の枚数変更を送る。通信できない間は端末に積んで画面にだけ先に反映し、
     つながれば自動で送る。詳細画面の＋/−と、一覧の長押し＋1の両方がここを通る。 */
  async function submitPoseQuantity(rows, quantity, expected) {
    const { member_name, kind_name, pose } = rows[0];
    let holdings;
    let queued = false;
    const queueOffline = async () => {
      queued = true;
      await queuePoseQuantity({ member_name, kind_name, pose, quantity, expected_quantity: expected });
      let remaining = quantity;
      holdings = rows.map((row, i) => {
        const keep = i === rows.length - 1 ? remaining : Math.min(Number(row.quantity), remaining);
        remaining -= keep;
        return { id: row.id, quantity: keep };
      }).filter(row => row.quantity > 0);
      const kept = new Map(holdings.map(row => [String(row.id), row.quantity]));
      const touched = new Set(rows.map(row => row.id));
      await cachePhotoList('holdings', collection.holdings.map(row => touched.has(row.id)
        ? { ...row, quantity: kept.get(String(row.id)) ?? 0 } : row).filter(row => row.quantity > 0), true);
      toast('オフラインのため端末に保存しました。接続後に自動で反映します', 'success');
    };
    if (photosOffline) await queueOffline();
    else {
      try {
        ({ holdings } = await api('api/holdings.php', { method: 'POST', signal, body: JSON.stringify({
          action: 'update_pose', member_name, kind_name, pose, quantity, expected_quantity: expected,
        }) }));
      } catch (error) {
        const lostSignal = error instanceof TypeError || error.name === 'TimeoutError';
        if (!lostSignal || !state.user) throw error;
        await queueOffline();
      }
    }
    return { holdings, queued };
  }
  async function setDetailQty(value) {
    const detail = collection.detail;
    if (!detail?.holding || qtyConfirming || value === detail.qty) return;
    const quantity = Math.max(0, Math.min(2147483647, value));
    qtyConfirming = true;
    const controls = $$('#dq-plus, #dq-minus, #dq-num');
    controls.forEach(control => { control.disabled = true; });
    try {
      if (quantity === 0 && !await confirmDialog('枚数を0にすると、このポーズの所持記録を一覧から外します。', { okLabel: '一覧から外す' })) return;
      if (!active() || collection.detail !== detail) return;
      const { holdings, queued } = await submitPoseQuantity(detail.holdings, quantity, detail.qty);
      if (!active()) return;
      const quantities = new Map(holdings.map(row => [String(row.id), Number(row.quantity)]));
      const affected = new Set(detail.holdings.map(row => row.id));
      if (holdings.some(row => !affected.has(row.id))) {
        closeDetail();
        await loadHome();
        return;
      }
      collection.holdings = collection.holdings.filter(row => {
        if (!affected.has(row.id)) return true;
        const count = quantities.get(String(row.id));
        if (!count) return false;
        row.quantity = count;
        return true;
      });
      if (collection.detail === detail) {
        detail.holdings = detail.holdings.filter(row => quantities.has(String(row.id)));
        if (!detail.holdings.length) closeDetail();
        else if (!detail.holdings.includes(detail.holding)) {
          await selectDetailHolding(Math.max(0, detail.holdings.findIndex(row => imageRef(row))));
        } else updateDetailCounts();
        renderDetailThumbs();
      }
      renderHome();
      if (!queued) toast(quantity ? '枚数を更新しました' : '一覧から外しました', 'success');
    } catch (error) {
      if (!active()) return;
      if (error.data?.error === 'quantity_changed') {
        closeDetail();
        await loadHome();
        toast('別の画面で枚数が変更されたため、一覧を更新しました。', 'error');
      } else toast(friendlyError(error), 'error');
    } finally {
      qtyConfirming = false;
      controls.forEach(control => { control.disabled = false; });
    }
  }
  $('#btn-export').addEventListener('click', async () => {
    const h = collection.detail && collection.detail.holding;
    if (!h) return;
    if (!imageRef(h)) { toast('画像がありません', 'error'); return; }
    const btn = $('#btn-export');
    setBtnLoading(btn, true);
    let url = null;
    try {
      const ib = await fetchFullImage(imageRef(h));
      url = URL.createObjectURL(ib.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${h.member_name}_${h.kind_name}_${h.pose}.${ib.ext}`.replace(/[\\/:*?"<>|]/g, '_');
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { if (url) URL.revokeObjectURL(url); }, 1000);
    } catch (err) {
      toast(friendlyError(err), 'error');
    } finally {
      setBtnLoading(btn, false);
    }
  });
  let detailDeleting = false;
  $('#btn-detach').addEventListener('click', async event => {
    const button = event.currentTarget;
    const d = collection.detail;
    const h = d?.holding;
    if (detailDeleting || !h?.drive_file_id) return;
    if (!await confirmDialog('この写真の画像をコレクションから外しますか？所持枚数とGoogle Driveの原画は残ります。', { okLabel: '画像を外す' })) return;
    detailDeleting = true;
    setBtnLoading(button, true);
    try {
      await post('api/holdings.php', { action: 'detach', id: h.id, drive_file_id: h.drive_file_id });
      revokeThumb(imageRef(h));
      h.drive_file_id = null;
      await cachePhotoList('holdings', collection.holdings).catch(() => {});
      if (!active()) return;
      if (collection.detail === d) {
        renderDetailThumbs();
        await setDetailImage(d.holding);
      }
      renderHome();
      toast('画像を外しました', 'success');
    } catch (err) { toast(friendlyError(err), 'error'); }
    finally { detailDeleting = false; setBtnLoading(button, false); }
  });
  $('#btn-delete-holding').addEventListener('click', async event => {
    const button = event.currentTarget;
    const d = collection.detail;
    if (!d || !d.holding || detailDeleting) return;
    const h = d.holding;
    const label = `「${h.member_name} ・ ${h.pose}」`;
    const message = h.drive_file_id ? label + 'をコレクションから外します。Driveの画像は引き続き残ります。'
      : label + 'の所持記録を削除します。元に戻せません。';
    const ok = await confirmDialog(message, { okLabel: '削除する' });
    if (!ok || detailDeleting) return;
    detailDeleting = true;
    setBtnLoading(button, true);
    try {
      await post('api/holdings.php', { action: 'delete', id: h.id });
      revokeThumb(imageRef(h));
      collection.holdings = collection.holdings.filter(x => x.id !== h.id);
      d.holdings = d.holdings.filter(x => x.id !== h.id);
      if (!d.holdings.length) {
        closeDetail();
      } else {
        const next = d.holdings[0];
        d.holding = next;
        detailMeta(next);
        updateDetailCounts();
        renderDetailThumbs();
        await setDetailImage(next);
      }
      renderHome();
      toast('削除しました', 'success');
    } catch (err) {
      toast(friendlyError(err), 'error');
    } finally {
      detailDeleting = false;
      setBtnLoading(button, false);
    }
  });
  $('#btn-delete-all').addEventListener('click', async event => {
    const button = event.currentTarget;
    const d = collection.detail;
    if (!d || !d.holdings.length || detailDeleting) return;
    const first = d.holdings[0];
    const driveNote = d.holdings.some(h => h.drive_file_id) ? 'Driveの画像は引き続き残ります。' : '';
    const totalQuantity = d.holdings.reduce((sum, holding) => sum + Number(holding.quantity || 0), 0);
    const ok = await confirmDialog(`「${first.member_name} ・ ${first.pose}」の所持記録（${d.holdings.length}件・合計${totalQuantity}枚）をすべて削除します。${driveNote}`, { okLabel: '削除する' });
    if (!ok || detailDeleting) return;
    detailDeleting = true;
    setBtnLoading(button, true);
    const targets = d.holdings.slice();
    try {
      for (const h of targets) await post('api/holdings.php', { action: 'delete', id: h.id });
      const ids = new Set(targets.map(h => h.id));
      targets.forEach(h => revokeThumb(imageRef(h)));
      collection.holdings = collection.holdings.filter(x => !ids.has(x.id));
      closeDetail();
      renderHome();
      toast('削除しました', 'success');
    } catch (err) {
      toast('削除を完了できませんでした。一部削除された可能性があります。一覧を更新します。', 'error');
      closeDetail();
      await loadHome();
    } finally {
      detailDeleting = false;
      setBtnLoading(button, false);
    }
  });
  // サムネイルは共有キャッシュに残し、一覧へ戻ったときにすぐ出す。拡大用の原寸だけ解放する。
  const releaseImages = () => { revokeDetailUrl(); };
  view.leave = () => {
    if (poseDialog.open) poseDialog.close();
    closeDetail();
    thumbObserver.disconnect();
    thumbQueue.length = 0;
    releaseImages();

  };
  window.addEventListener('pagehide', releaseImages, { signal });
  outboxEvents.addEventListener('flushed', () => { if (active() && !homeLoading && !photosOffline) loadHome(); }, { signal });
  window.addEventListener('pageshow', e => { if (e.persisted) { closeDetail(); loadHome(); } }, { signal });
  document.addEventListener('photo-guide-saved', () => { if (active()) loadHome(); }, { signal });
  return loadHome();
}
